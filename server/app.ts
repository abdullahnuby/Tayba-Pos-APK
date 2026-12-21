// Cloud API router. Same /api/* surface the UI already calls, but every rule
// (auth, roles, stock, money) is enforced here on the server against Postgres.
// The client is never trusted for prices, totals, stock, or identity.
import type { Db } from './db.js'
import {
  hashPin, verifyPin, createSession, sessionCookie, clearCookie,
  userFromRequest, destroySession, MAX_FAILED_LOGINS, LOCK_MINUTES,
  type SessionUser,
} from './auth.js'

type Json = Record<string, any> | any[] | null
const json = (body: Json, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const err = (message: string, status = 400) => json({ error: message }, status)
// Throw inside a transaction so partial writes roll back instead of committing.
class HttpError extends Error { constructor(message: string, public status = 400, public extra: Record<string, any> = {}) { super(message) } }
function fail(message: string, status = 400): never { throw new HttpError(message, status) }

const money = (v: unknown) => Math.round(Number(v || 0) * 100) / 100
const isUuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
const cairoDate = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date())

// UI contract: camelCase aliases alongside snake_case columns, numbers as numbers.
const ALIASES: Record<string,string> = {
  branch_id:'branchId', user_id:'userId', customer_id:'customerId', supplier_id:'supplierId',
  category_id:'categoryId', brand_id:'brandId', product_id:'productId', variant_id:'variantId',
  sale_id:'saleId', invoice_no:'invoiceNo', return_no:'returnNo', payment_method:'paymentMethod',
  refund_method:'refundMethod', opening_float:'openingFloat', closing_float:'closingFloat',
  expected_cash:'expectedCash', change_amount:'change', opened_at:'openedAt', closed_at:'closedAt',
  created_at:'createdAt', updated_at:'updatedAt', cost_price:'costPrice', sell_price:'sellPrice',
  min_quantity:'minQuantity', customer_name:'customerName', supplier_name:'supplierName',
  user_name:'userName', category_name:'categoryName', brand_name:'brandName',
  register_session_id:'registerSessionId', loyalty_points:'loyaltyPoints',
}
function aliasRow(row: any): any {
  if (!row || typeof row !== 'object') return row
  const out: any = { ...row }
  for (const [snake, camel] of Object.entries(ALIASES)) {
    if (snake in out && !(camel in out)) out[camel] = out[snake]
  }
  for (const k of ['subtotal','discount','total','paid','balance','openingFloat','closingFloat','expectedCash','difference','amount'])
    if (k in out) out[k] = Number(out[k] || 0)
  if (!out.date && out.created_at) out.date = out.created_at
  return out
}
const aliasRows = (rows: any[]) => rows.map(aliasRow)

async function nextInvoiceNo(db: Db, branchId: string, branchCode: string, type: string, prefix: string) {
  const rows = await db.query<{ current_value: number }>(
    `INSERT INTO document_sequences(branch_id, document_type, date_key, current_value)
     VALUES ($1, $2, $3, 1)
     ON CONFLICT (branch_id, document_type, date_key)
     DO UPDATE SET current_value = document_sequences.current_value + 1
     RETURNING current_value`,
    [branchId, type, cairoDate()],
  )
  const seq = String(rows[0].current_value).padStart(4, '0')
  return `${prefix}-${branchCode}-${cairoDate().replaceAll('-', '')}-${seq}`
}

async function audit(db: Db, user: SessionUser, action: string, entity: string, entityId: string | null, after: any) {
  await db.query(
    'INSERT INTO audit_logs(branch_id, user_id, action, entity, entity_id, after_json) VALUES ($1,$2,$3,$4,$5,$6)',
    [user.branch_id, user.id, action, entity, entityId, after ? JSON.stringify(after) : null],
  )
}

export async function handleRequest(db: Db, req: Request): Promise<Response> {
  const u = new URL(req.url)
  const p = u.pathname.replace(/^\/api/, '') || '/'
  const method = req.method.toUpperCase()
  const body: any = method === 'GET' ? {} : await req.json().catch(() => ({}))

  try {
    // ---- public ---------------------------------------------------------
    if (p === '/health' && method === 'GET') {
      await db.query('SELECT 1')
      return json({ ok: true })
    }

    if (p === '/auth/setup' && method === 'GET') {
      const existing = await db.query('SELECT 1 FROM users LIMIT 1')
      return json({ needsSetup: existing.length === 0 })
    }

    if (p === '/auth/setup' && method === 'POST') {
      const username = String(body.username || '').trim().toLowerCase()
      const pin = String(body.pin || '')
      const name = String(body.name || '').trim()
      const storeName = String(body.storeName || '').trim()
      if (!username || !name || !storeName || !/^\d{4,8}$/.test(pin))
        return err('اسم المستخدم والاسم واسم المحل وPIN من 4 إلى 8 أرقام مطلوبة')
      return await db.tx(async (tx) => {
        const existing = await tx.query('SELECT 1 FROM users LIMIT 1')
        if (existing.length) fail('النظام مُهيأ بالفعل', 409)
        const branch = (await tx.query(
          `INSERT INTO branches(code, name, address, phone) VALUES ('MAIN',$1,$2,$3) RETURNING id`,
          [storeName, body.storeAddress || null, body.storePhone || null],
        ))[0]
        const user = (await tx.query(
          `INSERT INTO users(username, pin_hash, name, role, branch_id)
           VALUES ($1,$2,$3,'admin',$4) RETURNING id, username, name, role, branch_id`,
          [username, hashPin(pin), name, branch.id],
        ))[0]
        await tx.query(
          `INSERT INTO settings(key, value) VALUES ('storeName',$1),('currency','EGP')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [storeName],
        )
        const token = await createSession(tx, user.id)
        return json({ ok: true, user }, 201, { 'Set-Cookie': sessionCookie(token) })
      })
    }

    if (p === '/auth/login' && method === 'POST') {
      const username = String(body.username || '').trim().toLowerCase()
      const pin = String(body.pin || '')
      if (!username || !/^\d{4,8}$/.test(pin)) fail('بيانات الدخول غير صحيحة', 401)
      const row = (await db.query(
        'SELECT * FROM users WHERE lower(username) = $1 AND active', [username],
      ))[0]
      if (!row || !verifyPin(pin, row.pin_hash)) {
        if (row) {
          await db.query(
            `UPDATE users SET failed_logins = failed_logins + 1,
               locked_until = CASE WHEN failed_logins + 1 >= $2
                 THEN now() + ($3 || ' minutes')::interval ELSE locked_until END
             WHERE id = $1`,
            [row.id, MAX_FAILED_LOGINS, String(LOCK_MINUTES)],
          )
        }
        fail('بيانات الدخول غير صحيحة', 401)
      }
      if (row.locked_until && new Date(row.locked_until) > new Date())
        fail('الحساب مقفل مؤقتًا بسبب محاولات كثيرة، حاول بعد قليل', 429)
      await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [row.id])
      const token = await createSession(db, row.id)
      const user = { id: row.id, username: row.username, name: row.name, role: row.role, branch_id: row.branch_id }
      return json({ ok: true, user }, 200, { 'Set-Cookie': sessionCookie(token) })
    }

    // ---- authenticated --------------------------------------------------
    const authed = await userFromRequest(db, req)
    if (!authed) return err('غير مصرح', 401)
    const user: SessionUser = authed
    const isManager = user.role === 'admin' || user.role === 'manager'
    const branchId = isUuid(body.branchId) && isManager ? body.branchId : user.branch_id
    const needBranch = () => (branchId ? null : err('المستخدم غير مرتبط بفرع', 400))

    if (p === '/auth/me' && method === 'GET') return json({ user })
    if (p === '/auth/logout' && method === 'POST') {
      await destroySession(db, req)
      return json({ ok: true }, 200, { 'Set-Cookie': clearCookie() })
    }

    if (p === '/branches' && method === 'GET')
      return json(await db.query('SELECT * FROM branches WHERE active ORDER BY code'))
    if (p === '/branches' && method === 'POST') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const code = String(body.code || '').trim().toUpperCase()
      const name = String(body.name || '').trim()
      if (!/^[A-Z0-9]{2,8}$/.test(code) || !name) fail('كود الفرع (حروف/أرقام) واسم الفرع مطلوبان')
      const rows = await db.query(
        'INSERT INTO branches(code, name, address, phone) VALUES ($1,$2,$3,$4) RETURNING *',
        [code, name, body.address || null, body.phone || null],
      )
      return json(rows[0], 201)
    }

    if (p === '/users' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return json(await db.query(
        'SELECT id, username, name, role, branch_id, active, created_at FROM users ORDER BY created_at'))
    }
    if (p === '/users' && method === 'POST') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const username = String(body.username || '').trim().toLowerCase()
      const pin = String(body.pin || '')
      const name = String(body.name || '').trim()
      const role = ['admin', 'manager', 'cashier'].includes(body.role) ? body.role : 'cashier'
      if (!username || !name || !/^\d{4,8}$/.test(pin)) fail('اسم المستخدم والاسم وPIN مطلوبة')
      const rows = await db.query(
        `INSERT INTO users(username, pin_hash, name, role, branch_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING id, username, name, role, branch_id, active`,
        [username, hashPin(pin), name, role, isUuid(body.branchId) ? body.branchId : user.branch_id],
      )
      return json(rows[0], 201)
    }

    // ---- catalog --------------------------------------------------------
    if ((p === '/categories' || p === '/brands') && method === 'GET')
      return json(await db.query(`SELECT * FROM ${p.slice(1)} ORDER BY name`))
    if ((p === '/categories' || p === '/brands') && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const name = String(body.name || '').trim()
      if (!name) fail('الاسم مطلوب')
      const rows = await db.query(
        `INSERT INTO ${p.slice(1)}(name) VALUES ($1)
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING *`, [name])
      return json(rows[0], 201)
    }

    if (p === '/products' && method === 'GET') {
      const q = (u.searchParams.get('q') || '').trim()
      const rows = await db.query(
        `SELECT pr.*, c.name AS category_name, b.name AS brand_name,
           COALESCE(json_agg(json_build_object(
             'id', v.id, 'sku', v.sku, 'barcode', v.barcode, 'size', v.size, 'color', v.color,
             'costPrice', v.cost_price, 'sellPrice', v.sell_price, 'minQuantity', v.min_quantity,
             'reorderQty', 10, 'material', v.material, 'baseUnit', v.base_unit, 'purchaseUnit', v.purchase_unit,
             'purchaseUnitFactor', v.purchase_unit_factor, 'saleUnit', v.sale_unit,
             'saleUnitFactor', v.sale_unit_factor, 'quarterDozenPrice', v.quarter_dozen_price,
             'halfDozenPrice', v.half_dozen_price, 'dozenPrice', v.dozen_price,
             'quantity', COALESCE(bi.quantity, 0)
           ) ORDER BY v.sku) FILTER (WHERE v.id IS NOT NULL), '[]') AS variants
         FROM products pr
         JOIN categories c ON c.id = pr.category_id
         LEFT JOIN brands b ON b.id = pr.brand_id
         LEFT JOIN product_variants v ON v.product_id = pr.id
         LEFT JOIN branch_inventory bi ON bi.variant_id = v.id AND bi.branch_id = $1
         WHERE ($2 = '' OR pr.name ILIKE '%' || $2 || '%' OR v.sku ILIKE '%' || $2 || '%' OR v.barcode = $2)
         GROUP BY pr.id, c.name, b.name
         ORDER BY pr.name LIMIT $3`,
        [branchId, q, Math.min(1000, Math.max(1, Math.trunc(Number(u.searchParams.get('pageSize')) || 500)))],
      )
      const items = rows.map((r: any) => ({
        ...aliasRow(r),
        category: { id: r.category_id, name: r.category_name },
        brand: r.brand_id ? { id: r.brand_id, name: r.brand_name } : null,
        variants: (r.variants || []).map((v: any) => ({
          ...v,
          costPrice: Number(v.costPrice || 0), sellPrice: Number(v.sellPrice || 0),
          quarterDozenPrice: v.quarterDozenPrice == null ? null : Number(v.quarterDozenPrice),
          halfDozenPrice: v.halfDozenPrice == null ? null : Number(v.halfDozenPrice),
          dozenPrice: v.dozenPrice == null ? null : Number(v.dozenPrice),
          minQuantity: Number(v.minQuantity || 0), material: v.material ?? null,
          quantity: Number(v.quantity || 0),
          product: { id: r.id, name: r.name },
        })),
      }))
      return json({ items, total: items.length, page: 1, pageSize: items.length })
    }

    if (p === '/products' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const name = String(body.name || '').trim()
      if (!name || !isUuid(body.categoryId)) fail('اسم المنتج والتصنيف مطلوبان')
      const variants = Array.isArray(body.variants) ? body.variants : []
      if (!variants.length) fail('أضف صنفًا واحدًا على الأقل (مقاس/لون)')
      return await db.tx(async (tx) => {
        const product = (await tx.query(
          `INSERT INTO products(name, description, category_id, brand_id, gender, season, material)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [name, body.description || null, body.categoryId, isUuid(body.brandId) ? body.brandId : null,
           body.gender || null, body.season || null, body.material || null],
        ))[0]
        const out = []
        for (const v of variants) {
          const sku = String(v.sku || '').trim() ||
            `TAYBA-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`
          const variant = (await tx.query(
            `INSERT INTO product_variants(product_id, sku, barcode, size, color, cost_price, sell_price, min_quantity,
               base_unit, purchase_unit, purchase_unit_factor, sale_unit, sale_unit_factor,
               quarter_dozen_price, half_dozen_price, dozen_price)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
            [product.id, sku, v.barcode || null, v.size || null, v.color || null,
             money(v.costPrice), money(v.sellPrice), Math.max(0, Math.trunc(Number(v.minQuantity ?? 5))),
             v.baseUnit || 'piece', v.purchaseUnit || 'piece', Math.max(1, Math.trunc(Number(v.purchaseUnitFactor) || 1)),
             v.saleUnit || 'piece', Math.max(1, Math.trunc(Number(v.saleUnitFactor) || 1)),
             v.quarterDozenPrice == null || v.quarterDozenPrice === '' ? null : money(v.quarterDozenPrice),
             v.halfDozenPrice == null || v.halfDozenPrice === '' ? null : money(v.halfDozenPrice),
             v.dozenPrice == null || v.dozenPrice === '' ? null : money(v.dozenPrice)],
          ))[0]
          const qty = Math.max(0, Math.trunc(Number(v.quantity || 0)))
          await tx.query(
            'INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,$3)',
            [branchId, variant.id, qty])
          if (qty > 0) await tx.query(
            `INSERT INTO stock_movements(branch_id, variant_id, type, quantity, reference_type, user_id)
             VALUES ($1,$2,'OPENING_STOCK',$3,'product',$4)`, [branchId, variant.id, qty, user.id])
          out.push({ ...variant, quantity: qty })
        }
        await audit(tx, user, 'create', 'product', product.id, { name })
        return json({ ...product, variants: out }, 201)
      })
    }

    // ---- parties --------------------------------------------------------
    if ((p === '/customers' || p === '/suppliers') && method === 'GET') {
      const q = (u.searchParams.get('q') || '').trim()
      const isCust = p === '/customers'
      const rows = await db.query(
        isCust
          ? `SELECT c.*,
               (SELECT COUNT(*)::int FROM sales s WHERE s.customer_id = c.id AND s.status='completed') AS sales_count,
               (SELECT COALESCE(SUM(total),0) FROM sales s WHERE s.customer_id = c.id AND s.status='completed') AS total_purchases,
               (SELECT COALESCE(SUM(amount),0) FROM customer_payments cp WHERE cp.customer_id = c.id) AS total_paid
             FROM customers c
             WHERE ($1 = '' OR c.name ILIKE '%' || $1 || '%' OR c.phone ILIKE '%' || $1 || '%')
             ORDER BY c.name LIMIT 500`
          : `SELECT sp.*,
               (SELECT COUNT(*)::int FROM purchases pu WHERE pu.supplier_id = sp.id) AS purchases_count,
               (SELECT COALESCE(SUM(total),0) FROM purchases pu WHERE pu.supplier_id = sp.id) AS total_purchases,
               (SELECT COALESCE(SUM(amount),0) FROM supplier_payments pay WHERE pay.supplier_id = sp.id) AS total_paid
             FROM suppliers sp
             WHERE ($1 = '' OR sp.name ILIKE '%' || $1 || '%' OR sp.phone ILIKE '%' || $1 || '%')
             ORDER BY sp.name LIMIT 500`, [q])
      return json(rows.map((r: any) => ({ ...aliasRow(r),
        balance: Number(r.balance || 0),
        totalPurchases: Number(r.total_purchases || 0),
        totalPaid: Number(r.total_paid || 0),
        _count: isCust ? { sales: Number(r.sales_count || 0) } : { purchases: Number(r.purchases_count || 0) } })))
    }
    if ((p === '/customers' || p === '/suppliers') && method === 'POST') {
      const name = String(body.name || '').trim()
      if (!name) fail('الاسم مطلوب')
      const rows = await db.query(
        `INSERT INTO ${p.slice(1)}(name, phone, address, notes) VALUES ($1,$2,$3,$4) RETURNING *`,
        [name, body.phone || null, body.address || null, body.notes || null])
      return json(rows[0], 201)
    }

    // ---- register sessions ---------------------------------------------
    if (p === '/register-sessions' && method === 'GET') {
      const bad = needBranch(); if (bad) return bad
      const rows = await db.query(
        `SELECT rs.*, u.name AS user_name,
           COALESCE((SELECT SUM(total) FILTER (WHERE payment_method='cash') FROM sales WHERE register_session_id = rs.id AND status='completed'),0) AS cash_sales,
           COALESCE((SELECT SUM(total) FILTER (WHERE payment_method='card') FROM sales WHERE register_session_id = rs.id AND status='completed'),0) AS card_sales,
           COALESCE((SELECT SUM(total) FILTER (WHERE payment_method='transfer') FROM sales WHERE register_session_id = rs.id AND status='completed'),0) AS transfer_sales
         FROM register_sessions rs
         JOIN users u ON u.id = rs.user_id
         WHERE rs.branch_id = $1 AND ($2 OR rs.user_id = $3)
         ORDER BY rs.opened_at DESC LIMIT 100`, [branchId, isManager, user.id])
      const items = rows.map((r: any) => ({ ...aliasRow(r),
        cashSales: money(r.cash_sales), cardSales: money(r.card_sales), transferSales: money(r.transfer_sales),
        user: { id: r.user_id, name: r.user_name || '' } }))
      return json({ items, total: items.length })
    }
    if (p === '/register-sessions' && method === 'POST') {
      const bad = needBranch(); if (bad) return bad
      if (body.pin !== undefined && body.pin !== '') {
        const me = (await db.query('SELECT pin_hash FROM users WHERE id = $1', [user.id]))[0]
        if (!me || !verifyPin(String(body.pin), me.pin_hash)) fail('PIN غير صحيح', 403)
      }
      const existing = (await db.query(
        `SELECT id FROM register_sessions WHERE user_id = $1 AND branch_id = $2 AND status = 'open'`,
        [user.id, branchId]))[0]
      if (existing) fail('عندك وردية مفتوحة بالفعل', 409)
      const rows = await db.query(
        `INSERT INTO register_sessions(branch_id, user_id, opening_float)
         VALUES ($1,$2,$3) RETURNING *`,
        [branchId, user.id, money(body.openingFloat)])
      return json(aliasRow(rows[0]), 201)
    }
    const closeMatch = p.match(/^\/register-sessions\/([0-9a-f-]{36})\/close$/i)
    if (closeMatch && method === 'POST') {
      return await db.tx(async (tx) => {
        const session = (await tx.query(
          'SELECT * FROM register_sessions WHERE id = $1 FOR UPDATE', [closeMatch[1]]))[0]
        if (!session) fail('الوردية غير موجودة', 404)
        if (session.status !== 'open') fail('الوردية مغلقة بالفعل', 409)
        if (session.user_id !== user.id && !isManager) fail('صلاحية غير كافية', 403)
        const cash = (await tx.query(
          `SELECT COALESCE(SUM(amount_in - amount_out),0) AS net
           FROM cash_ledger WHERE register_session_id = $1`, [session.id]))[0]
        const expected = money(Number(session.opening_float) + Number(cash.net))
        const closing = money(body.closingFloat)
        const rows = await tx.query(
          `UPDATE register_sessions SET status='closed', closed_at=now(),
             closing_float=$2, expected_cash=$3, difference=$4
           WHERE id=$1 RETURNING *`,
          [session.id, closing, expected, money(closing - expected)])
        return json(rows[0])
      })
    }

    // ---- sales ----------------------------------------------------------
    if (p === '/sales' && method === 'GET') {
      const bad = needBranch(); if (bad) return bad
      const status = u.searchParams.get('status') || ''
      const from = u.searchParams.get('from') || ''
      const to = u.searchParams.get('to') || ''
      const search = (u.searchParams.get('search') || u.searchParams.get('q') || '').trim()
      const limit = Math.min(1000, Math.max(1, Math.trunc(Number(u.searchParams.get('pageSize')) || 200)))
      const rows = await db.query(
        `SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, usr.name AS user_name,
           (SELECT COUNT(*)::int FROM sale_items si WHERE si.sale_id = s.id) AS items_count
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
         LEFT JOIN users usr ON usr.id = s.user_id
         WHERE s.branch_id = $1
           AND ($2 = '' OR s.status = $2)
           AND ($3 = '' OR (s.created_at AT TIME ZONE 'Africa/Cairo')::date >= $3::date)
           AND ($4 = '' OR (s.created_at AT TIME ZONE 'Africa/Cairo')::date <= $4::date)
           AND ($5 = '' OR s.invoice_no ILIKE '%' || $5 || '%' OR c.name ILIKE '%' || $5 || '%')
         ORDER BY s.created_at DESC LIMIT $6`, [branchId, status, from, to, search, limit])
      const items = rows.map((r: any) => ({ ...aliasRow(r), itemsCount: r.items_count,
        user: { name: r.user_name || '' },
        customer: r.customer_id ? { name: r.customer_name || '', phone: r.customer_phone || null } : null, items: [] }))
      return json({ items, total: items.length })
    }

    if (p === '/sales' && method === 'POST') {
      const bad = needBranch(); if (bad) return bad
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('الفاتورة فارغة')
      const paymentMethod = ['cash', 'card', 'transfer', 'credit'].includes(body.paymentMethod)
        ? body.paymentMethod : 'cash'
      const customerId = isUuid(body.customerId) ? body.customerId : null
      if (paymentMethod === 'credit' && !customerId) fail('البيع الآجل يحتاج عميلًا')
      const discount = money(body.discount)
      const paid = money(body.paid)
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null

      const isDraft = body.status === 'draft'
      // Merge only identical variant+pack factor: a dozen line must keep its
      // pack price instead of collapsing into piece pricing.
      const merged = new Map<string, { variantId: string; qty: number; factor: number }>()
      for (const it of items) {
        if (!isUuid(it.variantId)) fail('صنف غير صالح في الفاتورة')
        const qty = Math.trunc(Number(it.quantity))
        const factor = [1, 3, 6, 12].includes(Math.trunc(Number(it.factor))) ? Math.trunc(Number(it.factor)) : 1
        if (!Number.isFinite(qty) || qty <= 0) fail('كمية غير صالحة')
        if (qty % factor !== 0) fail('كمية وحدة الدستة غير صحيحة')
        const key = `${it.variantId}::${factor}`
        const cur = merged.get(key)
        if (cur) cur.qty += qty
        else merged.set(key, { variantId: it.variantId, qty, factor })
      }

      return await db.tx(async (tx) => {
        if (idempotencyKey) {
          const prev = await tx.query(
            'SELECT * FROM sales WHERE branch_id = $1 AND idempotency_key = $2',
            [branchId, idempotencyKey])
          if (prev.length) {
            const prevItems = await tx.query(
              `SELECT si.*, v.sku, v.size, v.color, pr.name AS product_name
               FROM sale_items si JOIN product_variants v ON v.id = si.variant_id
               JOIN products pr ON pr.id = v.product_id WHERE si.sale_id = $1`, [prev[0].id])
            const prevCustomer = prev[0].customer_id
              ? (await tx.query('SELECT name, phone FROM customers WHERE id = $1', [prev[0].customer_id]))[0]
              : null
            return json({ ...aliasRow(prev[0]), duplicate: true, customer: prevCustomer || null,
              items: prevItems.map((r: any) => ({ id: r.id, variantId: r.variant_id, quantity: Number(r.quantity),
                unitPrice: Number(r.unit_price), total: Number(r.total),
                variant: { sku: r.sku, size: r.size, color: r.color, product: { name: r.product_name } } })) })
          }
        }
        const session = (await tx.query(
          `SELECT * FROM register_sessions
           WHERE user_id = $1 AND branch_id = $2 AND status = 'open' FOR UPDATE`,
          [user.id, branchId]))[0]
        if (!session) fail('افتح وردية أولًا قبل البيع', 409)

        // Prices and cost come from the database, never from the client.
        let subtotal = 0
        const lines: any[] = []
        for (const { variantId, qty, factor } of [...merged.values()].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
          const v = (await tx.query(
            `SELECT v.*, pr.name AS product_name FROM product_variants v
             JOIN products pr ON pr.id = v.product_id WHERE v.id = $1`, [variantId]))[0]
          if (!v) fail('صنف غير موجود', 404)
          if (!isDraft) {
            const dec = await tx.query(
              `UPDATE branch_inventory SET quantity = quantity - $3, updated_at = now()
               WHERE branch_id = $1 AND variant_id = $2 AND quantity >= $3
               RETURNING quantity`,
              [branchId, variantId, qty])
            if (!dec.length) fail(`المخزون لا يكفي للصنف ${v.sku}`, 409)
          }
          const packPrice = factor === 3 ? v.quarter_dozen_price
            : factor === 6 ? v.half_dozen_price
            : factor === 12 ? v.dozen_price : null
          const lineTotal = factor > 1 && packPrice != null
            ? money(Number(packPrice) * (qty / factor))
            : money(Number(v.sell_price) * qty)
          const unitPrice = money(lineTotal / qty)
          subtotal = money(subtotal + lineTotal)
          lines.push({ variantId, qty, factor, unitPrice, unitCost: money(v.cost_price), total: lineTotal, sku: v.sku, size: v.size, color: v.color, productName: v.product_name })
        }
        if (discount < 0 || discount > subtotal) fail('خصم غير صالح')
        if (!isManager && !isDraft && subtotal > 0 && discount / subtotal > 0.05) {
          const mgr = body.managerUsername
            ? (await tx.query('SELECT * FROM users WHERE username = $1 AND active', [String(body.managerUsername).trim().toLowerCase()]))[0]
            : null
          const approved = mgr && ['admin', 'manager'].includes(mgr.role) &&
            verifyPin(String(body.managerPin || ''), mgr.pin_hash)
          if (!approved) {
            throw new HttpError('خصم أكبر من 5% يحتاج موافقة المدير', 403, { needsManagerApproval: true })
          }
        }
        const total = money(subtotal - discount)
        if (!isDraft && paymentMethod !== 'credit' && paid < total) fail('المبلغ المدفوع أقل من الإجمالي')
        const change = !isDraft && paymentMethod === 'cash' ? money(Math.max(0, paid - total)) : 0

        const branch = (await tx.query('SELECT code FROM branches WHERE id = $1', [branchId]))[0]
        const invoiceNo = await nextInvoiceNo(tx, branchId!, branch.code, 'sale', 'S')
        const sale = (await tx.query(
          `INSERT INTO sales(branch_id, invoice_no, user_id, customer_id, register_session_id,
             subtotal, discount, total, paid, change_amount, payment_method, notes, idempotency_key, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
          [branchId, invoiceNo, user.id, customerId, session.id, subtotal, discount, total,
           isDraft || paymentMethod === 'credit' ? 0 : paid, change, paymentMethod, body.notes || null, idempotencyKey,
           isDraft ? 'draft' : 'completed'],
        ))[0]
        for (const l of lines) {
          const inserted = await tx.query(
            `INSERT INTO sale_items(sale_id, variant_id, quantity, unit_price, unit_cost, total)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
            [sale.id, l.variantId, l.qty, l.unitPrice, l.unitCost, l.total])
          l.id = inserted[0]?.id
          if (!isDraft) await tx.query(
            `INSERT INTO stock_movements(branch_id, variant_id, type, quantity, reference_type, reference_id, user_id)
             VALUES ($1,$2,'SALE',$3,'sale',$4,$5)`,
            [branchId, l.variantId, -l.qty, sale.id, user.id])
        }
        if (!isDraft && paymentMethod === 'cash') {
          await tx.query(
            `INSERT INTO cash_ledger(branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_in)
             VALUES ($1,$2,$3,'SALE','sale',$4,$5)`,
            [branchId, session.id, user.id, sale.id, total])
        }
        if (!isDraft && paymentMethod === 'credit') {
          await tx.query('UPDATE customers SET balance = balance + $2, updated_at = now() WHERE id = $1',
            [customerId, total])
        }
        await audit(tx, user, 'create', 'sale', sale.id, { invoiceNo, total })
        const customer = customerId
          ? (await tx.query('SELECT name, phone FROM customers WHERE id = $1', [customerId]))[0]
          : null
        return json({ ...aliasRow(sale), customer: customer || null,
          items: lines.map((l: any) => ({ id: l.id, variantId: l.variantId, quantity: l.qty,
            unitPrice: l.unitPrice, unitCost: l.unitCost, total: l.total,
            variant: { sku: l.sku, size: l.size, color: l.color, product: { name: l.productName } } })) }, 201)
      })
    }

    // ---- purchases ------------------------------------------------------
    if (p === '/purchases' && method === 'GET') {
      const bad = needBranch(); if (bad) return bad
      const rows = await db.query(
        `SELECT pu.*, s.name AS supplier_name FROM purchases pu
         JOIN suppliers s ON s.id = pu.supplier_id
         WHERE pu.branch_id = $1 ORDER BY pu.created_at DESC LIMIT 200`, [branchId])
      const out = []
      for (const r of rows) {
        const its = await db.query(
          `SELECT pi.*, v.sku, v.size, v.color, pr.name AS product_name
           FROM purchase_items pi JOIN product_variants v ON v.id = pi.variant_id
           JOIN products pr ON pr.id = v.product_id WHERE pi.purchase_id = $1`, [r.id])
        out.push({ ...aliasRow(r), taxAmount: 0, supplier: { name: r.supplier_name || '' },
          items: its.map((i: any) => ({ id: i.id, variantId: i.variant_id, quantity: Number(i.quantity),
            unitCost: Number(i.unit_cost), total: Number(i.total),
            variant: { sku: i.sku, size: i.size, color: i.color, product: { name: i.product_name } } })) })
      }
      return json({ items: out, total: out.length })
    }
    if (p === '/purchases' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      if (!isUuid(body.supplierId)) fail('المورد مطلوب')
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('فاتورة الشراء فارغة')
      const discount = money(body.discount)
      const paid = money(body.paid)
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      return await db.tx(async (tx) => {
        if (idempotencyKey) {
          const prev = await tx.query(
            'SELECT * FROM purchases WHERE branch_id = $1 AND idempotency_key = $2',
            [branchId, idempotencyKey])
          if (prev.length) return json({ ...aliasRow(prev[0]), duplicate: true, items: [] })
        }
        let subtotal = 0
        const lines: any[] = []
        for (const it of items) {
          if (!isUuid(it.variantId)) fail('صنف غير صالح')
          const qty = Math.trunc(Number(it.quantity))
          const factor = Math.max(1, Math.trunc(Number(it.unitFactor) || 1))
          const enteredQty = Number(it.enteredQuantity) > 0 ? Number(it.enteredQuantity) : qty / factor
          const enteredUnitCost = money(it.unitCost)
          if (qty <= 0 || enteredUnitCost < 0) fail('كمية أو تكلفة غير صالحة')
          const lineTotal = money(enteredQty * enteredUnitCost)
          const unitCost = money(lineTotal / qty)
          subtotal = money(subtotal + lineTotal)
          lines.push({ variantId: it.variantId, qty, unitCost, total: lineTotal })
        }
        if (discount < 0 || discount > subtotal) fail('خصم غير صالح')
        const total = money(subtotal - discount)
        if (paid < 0 || paid > total) fail('مبلغ مدفوع غير صالح')
        const branch = (await tx.query('SELECT code FROM branches WHERE id = $1', [branchId]))[0]
        const invoiceNo = await nextInvoiceNo(tx, branchId!, branch.code, 'purchase', 'P')
        const purchase = (await tx.query(
          `INSERT INTO purchases(branch_id, invoice_no, supplier_id, user_id, subtotal, discount, total, paid, notes, idempotency_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [branchId, invoiceNo, body.supplierId, user.id, subtotal, discount, total, paid,
           body.notes || null, idempotencyKey],
        ))[0]
        for (const l of lines) {
          await tx.query(
            `INSERT INTO purchase_items(purchase_id, variant_id, quantity, unit_cost, total)
             VALUES ($1,$2,$3,$4,$5)`, [purchase.id, l.variantId, l.qty, l.unitCost, l.total])
          await tx.query(
            `INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,$3)
             ON CONFLICT (branch_id, variant_id)
             DO UPDATE SET quantity = branch_inventory.quantity + EXCLUDED.quantity, updated_at = now()`,
            [branchId, l.variantId, l.qty])
          await tx.query(
            `INSERT INTO stock_movements(branch_id, variant_id, type, quantity, reference_type, reference_id, user_id)
             VALUES ($1,$2,'PURCHASE',$3,'purchase',$4,$5)`,
            [branchId, l.variantId, l.qty, purchase.id, user.id])
          // weighted-average cost
          await tx.query(
            `UPDATE product_variants SET cost_price = CASE
               WHEN (SELECT COALESCE(SUM(quantity),0) FROM branch_inventory WHERE variant_id = $1) > 0
               THEN ROUND(((cost_price * GREATEST((SELECT COALESCE(SUM(quantity),0) FROM branch_inventory WHERE variant_id = $1) - $3, 0))
                     + $2 * $3) / (SELECT SUM(quantity) FROM branch_inventory WHERE variant_id = $1), 2)
               ELSE $2 END, updated_at = now() WHERE id = $1`,
            [l.variantId, l.unitCost, l.qty])
        }
        const due = money(total - paid)
        if (due > 0)
          await tx.query('UPDATE suppliers SET balance = balance + $2, updated_at = now() WHERE id = $1',
            [body.supplierId, due])
        await audit(tx, user, 'create', 'purchase', purchase.id, { invoiceNo, total })
        return json({ ...aliasRow(purchase), taxAmount: 0, items: lines.map((l: any) => ({ variantId: l.variantId, quantity: l.qty, unitCost: l.unitCost, total: l.total })) }, 201)
      })
    }

    // ---- sale returns ---------------------------------------------------
    if (p === '/sale-returns' && method === 'POST') {
      const bad = needBranch(); if (bad) return bad
      if (!isUuid(body.saleId)) fail('الفاتورة الأصلية مطلوبة')
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('لا توجد أصناف مرتجعة')
      const refundMethod = ['cash', 'card', 'transfer', 'credit'].includes(body.refundMethod)
        ? body.refundMethod : 'cash'
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      return await db.tx(async (tx) => {
        if (idempotencyKey) {
          const prev = await tx.query(
            'SELECT * FROM sale_returns WHERE branch_id = $1 AND idempotency_key = $2',
            [branchId, idempotencyKey])
          if (prev.length) return json({ ...aliasRow(prev[0]), duplicate: true, items: [] })
        }
        const sale = (await tx.query('SELECT * FROM sales WHERE id = $1 FOR UPDATE', [body.saleId]))[0]
        if (!sale || sale.branch_id !== branchId) fail('الفاتورة غير موجودة في هذا الفرع', 404)
        if (sale.status !== 'completed') fail('لا يمكن إرجاع فاتورة ملغاة')
        const discountRatio = Number(sale.subtotal) > 0 ? Number(sale.discount) / Number(sale.subtotal) : 0
        let total = 0
        const lines: any[] = []
        for (const it of items) {
          if (!isUuid(it.saleItemId)) fail('بند غير صالح')
          const qty = Math.trunc(Number(it.quantity))
          if (qty <= 0) fail('كمية غير صالحة')
          const item = (await tx.query(
            'SELECT * FROM sale_items WHERE id = $1 AND sale_id = $2', [it.saleItemId, sale.id]))[0]
          if (!item) fail('البند لا ينتمي لهذه الفاتورة', 404)
          const already = (await tx.query(
            `SELECT COALESCE(SUM(sri.quantity),0) AS q FROM sale_return_items sri
             JOIN sale_returns sr ON sr.id = sri.sale_return_id
             WHERE sri.sale_item_id = $1 AND sr.status = 'completed'`, [item.id]))[0]
          if (Number(already.q) + qty > Number(item.quantity))
            fail('الكمية المرتجعة تتجاوز المباع')
          // refund net of the invoice discount share
          const unitRefund = money(Number(item.unit_price) * (1 - discountRatio))
          total = money(total + unitRefund * qty)
          lines.push({ item, qty, unitRefund, total: money(unitRefund * qty) })
        }
        if (!isManager && refundMethod === 'cash' && total > 200)
          fail('مرتجع كاش أكبر من 200 يحتاج مديرًا', 403)
        const session = refundMethod === 'cash'
          ? (await tx.query(
              `SELECT * FROM register_sessions WHERE user_id = $1 AND branch_id = $2 AND status='open'`,
              [user.id, branchId]))[0]
          : null
        if (refundMethod === 'cash' && !session) fail('افتح وردية أولًا للمرتجع الكاش', 409)
        const branch = (await tx.query('SELECT code FROM branches WHERE id = $1', [branchId]))[0]
        const returnNo = await nextInvoiceNo(tx, branchId!, branch.code, 'sale_return', 'R')
        const ret = (await tx.query(
          `INSERT INTO sale_returns(branch_id, return_no, sale_id, customer_id, user_id, register_session_id,
             total, reason, refund_method, idempotency_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [branchId, returnNo, sale.id, sale.customer_id, user.id, session?.id || null,
           total, body.reason || null, refundMethod, idempotencyKey],
        ))[0]
        for (const l of lines) {
          await tx.query(
            `INSERT INTO sale_return_items(sale_return_id, sale_item_id, variant_id, quantity, unit_price, total)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [ret.id, l.item.id, l.item.variant_id, l.qty, l.unitRefund, l.total])
          await tx.query(
            `INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,$3)
             ON CONFLICT (branch_id, variant_id)
             DO UPDATE SET quantity = branch_inventory.quantity + EXCLUDED.quantity, updated_at = now()`,
            [branchId, l.item.variant_id, l.qty])
          await tx.query(
            `INSERT INTO stock_movements(branch_id, variant_id, type, quantity, reference_type, reference_id, user_id)
             VALUES ($1,$2,'SALE_RETURN',$3,'sale_return',$4,$5)`,
            [branchId, l.item.variant_id, l.qty, ret.id, user.id])
        }
        if (refundMethod === 'cash') {
          await tx.query(
            `INSERT INTO cash_ledger(branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_out)
             VALUES ($1,$2,$3,'SALE_RETURN','sale_return',$4,$5)`,
            [branchId, session.id, user.id, ret.id, total])
        }
        if (refundMethod === 'credit' && sale.customer_id) {
          await tx.query(
            'UPDATE customers SET balance = GREATEST(balance - $2, 0), updated_at = now() WHERE id = $1',
            [sale.customer_id, total])
        }
        await audit(tx, user, 'create', 'sale_return', ret.id, { returnNo, total })
        return json({ ...ret, items: lines.map(l => ({ saleItemId: l.item.id, quantity: l.qty, total: l.total })) }, 201)
      })
    }

    // ---- payments -------------------------------------------------------
    if ((p === '/customer-payments' || p === '/supplier-payments') && method === 'POST') {
      const bad = needBranch(); if (bad) return bad
      const isCustomer = p === '/customer-payments'
      const partyId = isCustomer ? body.customerId : body.supplierId
      if (!isUuid(partyId)) fail(isCustomer ? 'العميل مطلوب' : 'المورد مطلوب')
      const amount = money(body.amount)
      if (amount <= 0) fail('مبلغ غير صالح')
      const methodPay = ['cash', 'card', 'transfer'].includes(body.method) ? body.method : 'cash'
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      const table = isCustomer ? 'customers' : 'suppliers'
      const payTable = isCustomer ? 'customer_payments' : 'supplier_payments'
      const fk = isCustomer ? 'customer_id' : 'supplier_id'
      return await db.tx(async (tx) => {
        if (idempotencyKey) {
          const prev = await tx.query(
            `SELECT * FROM ${payTable} WHERE idempotency_key = $1`, [idempotencyKey])
          if (prev.length) return json({ ...aliasRow(prev[0]), duplicate: true, items: [] })
        }
        const party = (await tx.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [partyId]))[0]
        if (!party) fail('غير موجود', 404)
        if (amount > Number(party.balance)) fail('المبلغ أكبر من الرصيد المستحق')
        const session = methodPay === 'cash'
          ? (await tx.query(
              `SELECT * FROM register_sessions WHERE user_id = $1 AND branch_id = $2 AND status='open'`,
              [user.id, branchId]))[0]
          : null
        const cols = isCustomer
          ? 'branch_id, customer_id, user_id, register_session_id, amount, method, notes, idempotency_key'
          : 'branch_id, supplier_id, user_id, amount, method, notes, idempotency_key'
        const vals = isCustomer
          ? [branchId, partyId, user.id, session?.id || null, amount, methodPay, body.notes || null, idempotencyKey]
          : [branchId, partyId, user.id, amount, methodPay, body.notes || null, idempotencyKey]
        const placeholders = vals.map((_, i) => `$${i + 1}`).join(',')
        const payment = (await tx.query(
          `INSERT INTO ${payTable}(${cols}) VALUES (${placeholders}) RETURNING *`, vals))[0]
        await tx.query(`UPDATE ${table} SET balance = balance - $2, updated_at = now() WHERE id = $1`,
          [partyId, amount])
        if (methodPay === 'cash' && session) {
          await tx.query(
            `INSERT INTO cash_ledger(branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_in, amount_out)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [branchId, session.id, user.id, isCustomer ? 'CUSTOMER_PAYMENT' : 'SUPPLIER_PAYMENT',
             payTable, payment.id, isCustomer ? amount : 0, isCustomer ? 0 : amount])
        }
        return json(payment, 201)
      })
    }

    // ---- expenses & dashboard ------------------------------------------
    if (p === '/expenses' && method === 'GET')
      return json(await db.query('SELECT * FROM expenses ORDER BY created_at DESC LIMIT 200'))
    if (p === '/expenses' && method === 'POST') {
      const category = String(body.category || '').trim()
      const amount = money(body.amount)
      if (!category || amount <= 0) fail('تصنيف ومبلغ موجب مطلوبان')
      const session = (await db.query(
        `SELECT id FROM register_sessions WHERE user_id = $1 AND status='open'`, [user.id]))[0]
      const rows = await db.query(
        `INSERT INTO expenses(branch_id, category, amount, note, user_id, register_session_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [branchId, category, amount, body.note || null, user.id, session?.id || null])
      return json(rows[0], 201)
    }

    if (p === '/dashboard/stats' && method === 'GET') {
      const bad = needBranch(); if (bad) return bad
      const from = u.searchParams.get('from') || cairoDate()
      const to = u.searchParams.get('to') || cairoDate()
      const [period] = await db.query(
        `SELECT COALESCE(SUM(total),0) AS sales_total, COUNT(*)::int AS invoices,
           COALESCE(SUM(total) FILTER (WHERE payment_method='cash'),0) AS cash,
           COALESCE(SUM(total) FILTER (WHERE payment_method='card'),0) AS card,
           COALESCE(SUM(total) FILTER (WHERE payment_method='transfer'),0) AS transfer
         FROM sales WHERE branch_id = $1 AND status = 'completed'
           AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date`,
        [branchId, from, to])
      const [profit] = await db.query(
        `SELECT COALESCE(SUM(si.quantity * (si.unit_price - si.unit_cost)),0) AS gross,
           (SELECT COALESCE(SUM(amount),0) FROM expenses
             WHERE branch_id = $1
               AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS expenses
         FROM sale_items si JOIN sales s ON s.id = si.sale_id
         WHERE s.branch_id = $1 AND s.status = 'completed'
           AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date`,
        [branchId, from, to])
      const [stock] = await db.query(
        `SELECT COUNT(*) FILTER (WHERE bi.quantity <= v.min_quantity)::int AS low_stock,
           COUNT(*) FILTER (WHERE bi.quantity = 0)::int AS out_of_stock,
           COALESCE(SUM(bi.quantity * v.cost_price),0) AS inventory_value,
           COALESCE(SUM(bi.quantity * v.sell_price),0) AS retail_value
         FROM branch_inventory bi
         JOIN product_variants v ON v.id = bi.variant_id
         WHERE bi.branch_id = $1`, [branchId])
      const lowList = await db.query(
        `SELECT v.id, pr.name, v.sku, bi.quantity, v.min_quantity, c.name AS category
         FROM branch_inventory bi
         JOIN product_variants v ON v.id = bi.variant_id
         JOIN products pr ON pr.id = v.product_id
         LEFT JOIN categories c ON c.id = pr.category_id
         WHERE bi.branch_id = $1 AND bi.quantity <= v.min_quantity
         ORDER BY bi.quantity ASC LIMIT 20`, [branchId])
      const [debts] = await db.query(
        `SELECT (SELECT COALESCE(SUM(balance),0) FROM customers WHERE balance > 0) AS customer_debt,
                (SELECT COALESCE(SUM(balance),0) FROM suppliers WHERE balance > 0) AS supplier_debt`)
      const recent = await db.query(
        `SELECT s.*, COALESCE(c.name,'عميل نقدي') AS customer_name,
           (SELECT COUNT(*)::int FROM sale_items si WHERE si.sale_id = s.id) AS items_count
         FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
         WHERE s.branch_id = $1 AND s.status = 'completed'
         ORDER BY s.created_at DESC LIMIT 8`, [branchId])
      const top = await db.query(
        `SELECT pr.name, v.sku, SUM(si.quantity)::int AS qty, SUM(si.total) AS revenue,
           SUM(si.quantity * (si.unit_price - si.unit_cost)) AS profit
         FROM sale_items si JOIN sales s ON s.id = si.sale_id
         JOIN product_variants v ON v.id = si.variant_id
         JOIN products pr ON pr.id = v.product_id
         WHERE s.branch_id = $1 AND s.status = 'completed'
           AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date
         GROUP BY pr.name, v.sku ORDER BY revenue DESC LIMIT 5`, [branchId, from, to])
      const trend = await db.query(
        `SELECT (created_at AT TIME ZONE 'Africa/Cairo')::date AS day,
           COALESCE(SUM(total),0) AS sales
         FROM sales WHERE branch_id = $1 AND status = 'completed'
           AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date
         GROUP BY day ORDER BY day`, [branchId, from, to])
      const gross = money(profit.gross), expenses = money(profit.expenses)
      const inventoryValue = money(stock.inventory_value), retailValue = money(stock.retail_value)
      const lowMapped = lowList.map((r: any) => ({ id: r.id, name: r.name, sku: r.sku,
        quantity: Number(r.quantity), minQuantity: Number(r.min_quantity), reorderQty: 10,
        suggestedOrder: Math.max(10, Number(r.min_quantity) * 2 - Number(r.quantity)), category: r.category }))
      return json({
        from, to,
        todaySales: money(period.sales_total), todaySalesCount: period.invoices,
        todayGrossProfit: gross, todayNetProfit: money(gross - expenses), todayProfit: money(gross - expenses),
        todayExpenses: expenses,
        lowStockCount: stock.low_stock, outOfStockCount: stock.out_of_stock,
        inventoryValue, retailValue, potentialProfit: money(retailValue - inventoryValue),
        customerBalance: money(debts.customer_debt), supplierBalance: money(debts.supplier_debt),
        periodNetSales: money(period.sales_total), periodGrossProfit: gross,
        periodNetProfit: money(gross - expenses), periodExpenses: expenses,
        salesTrend: trend.map((r: any) => ({ date: String(r.day).slice(0, 10), label: String(r.day).slice(5, 10), sales: money(r.sales), profit: 0 })),
        lowStockList: lowMapped, reorderList: lowMapped,
        topProducts: top.map((r: any) => ({ name: r.name, sku: r.sku, qty: Number(r.qty),
          revenue: money(r.revenue), profit: money(r.profit) })),
        recentSales: recent.map((r: any) => ({ ...aliasRow(r), itemsCount: r.items_count })),
        todayByMethod: { cash: money(period.cash), card: money(period.card), transfer: money(period.transfer) },
      })
    }

    if (p === '/reports/pnl' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const from = u.searchParams.get('from') || cairoDate()
      const to = u.searchParams.get('to') || cairoDate()
      const [row] = await db.query(
        `SELECT
           (SELECT COALESCE(SUM(total),0) FROM sales WHERE branch_id=$1 AND status='completed'
              AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS revenue,
           (SELECT COALESCE(SUM(si.quantity * si.unit_cost),0) FROM sale_items si
              JOIN sales s ON s.id = si.sale_id
              WHERE s.branch_id=$1 AND s.status='completed'
              AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS cogs,
           (SELECT COALESCE(SUM(total),0) FROM sale_returns WHERE branch_id=$1 AND status='completed'
              AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS returns,
           (SELECT COALESCE(SUM(amount),0) FROM expenses WHERE branch_id=$1
              AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS expenses`,
        [branchId, from, to])
      const revenue = money(Number(row.revenue) - Number(row.returns))
      return json({
        from, to, revenue, cogs: money(row.cogs), returns: money(row.returns),
        expenses: money(row.expenses),
        netProfit: money(revenue - Number(row.cogs) - Number(row.expenses)),
      })
    }

    // ---- UI compatibility endpoints ------------------------------------
    if (p === '/store-settings' && method === 'GET') {
      const rows = await db.query('SELECT key, value FROM settings')
      const out: Record<string, string> = { storeName: 'طيبه ستور', currency: 'EGP' }
      for (const r of rows) out[r.key] = r.value
      return json(out)
    }
    if (p === '/store-settings' && (method === 'POST' || method === 'PATCH')) {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const input = (body && typeof body.settings === 'object' && body.settings) ? body.settings : (body || {})
      for (const [k, v] of Object.entries(input)) {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) continue
        const value = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
          ? String(v) : JSON.stringify(v)
        await db.query(
          `INSERT INTO settings(key, value) VALUES ($1,$2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, value])
      }
      return json({ ok: true })
    }

    // UI closes a shift with PATCH + sessionId; server core uses POST /:id/close
    if (p === '/register-sessions' && method === 'PATCH') {
      const sessionId = isUuid(body.sessionId) ? body.sessionId : null
      if (!sessionId) fail('الوردية مطلوبة')
      return await db.tx(async (tx) => {
        const session = (await tx.query(
          'SELECT * FROM register_sessions WHERE id = $1 FOR UPDATE', [sessionId]))[0]
        if (!session) fail('الوردية غير موجودة', 404)
        if (session.status !== 'open') fail('الوردية مغلقة بالفعل', 409)
        if (session.user_id !== user.id && !isManager) fail('صلاحية غير كافية', 403)
        const [agg] = await tx.query(
          `SELECT COUNT(*)::int AS invoices, COALESCE(SUM(total),0) AS total_sales,
             COALESCE(SUM(total) FILTER (WHERE payment_method='cash'),0) AS cash_sales,
             COALESCE(SUM(total) FILTER (WHERE payment_method='card'),0) AS card_sales,
             COALESCE(SUM(total) FILTER (WHERE payment_method='transfer'),0) AS transfer_sales,
             COALESCE(SUM(total) FILTER (WHERE payment_method='credit'),0) AS credit_sales
           FROM sales WHERE register_session_id = $1 AND status = 'completed'`, [session.id])
        const [cash] = await tx.query(
          `SELECT COALESCE(SUM(amount_in - amount_out),0) AS net,
             COALESCE(SUM(amount_in) FILTER (WHERE entry_type='CUSTOMER_PAYMENT'),0) AS customer_cash,
             COALESCE(SUM(amount_out) FILTER (WHERE entry_type='SALE_RETURN'),0) AS cash_refunds,
             COALESCE(SUM(amount_in) FILTER (WHERE entry_type='CASH_IN'),0) AS cash_in,
             COALESCE(SUM(amount_out) FILTER (WHERE entry_type='CASH_OUT'),0) AS cash_out
           FROM cash_ledger WHERE register_session_id = $1`, [session.id])
        const [exp] = await tx.query(
          'SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE register_session_id = $1', [session.id])
        const expected = money(Number(session.opening_float) + Number(cash.net))
        const closing = money(body.closingFloat)
        const rows = await tx.query(
          `UPDATE register_sessions SET status='closed', closed_at=now(),
             closing_float=$2, expected_cash=$3, difference=$4, notes=COALESCE($5, notes)
           WHERE id=$1 RETURNING *`,
          [session.id, closing, expected, money(closing - expected), body.notes || null])
        const report = {
          invoiceCount: agg.invoices, totalSales: money(agg.total_sales),
          cashSales: money(agg.cash_sales), cardSales: money(agg.card_sales),
          transferSales: money(agg.transfer_sales), creditSales: money(agg.credit_sales),
          customerCash: money(cash.customer_cash), cashRefunds: money(cash.cash_refunds),
          openingFloat: money(session.opening_float), expectedCash: expected,
          closingFloat: closing, difference: money(closing - expected),
          cashIn: money(cash.cash_in), cashOut: money(cash.cash_out), expenses: money(exp.total),
          openedAt: session.opened_at, closedAt: rows[0].closed_at,
        }
        return json({ ...aliasRow(rows[0]), report })
      })
    }

    const saleMatch = p.match(/^\/sales\/([0-9a-f-]{36})$/i)
    if (saleMatch && method === 'GET') {
      const sale = (await db.query(
        `SELECT s.*, c.name AS customer_name, c.phone AS customer_phone FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = $1`, [saleMatch[1]]))[0]
      if (!sale) fail('الفاتورة غير موجودة', 404)
      const items = await db.query(
        `SELECT si.*, v.sku, v.size, v.color, pr.name AS product_name
         FROM sale_items si JOIN product_variants v ON v.id = si.variant_id
         JOIN products pr ON pr.id = v.product_id WHERE si.sale_id = $1`, [sale.id])
      return json({ ...aliasRow(sale),
        customer: sale.customer_id ? { name: sale.customer_name || '', phone: sale.customer_phone || null } : null,
        items: items.map((r: any) => ({ id: r.id, variantId: r.variant_id, quantity: Number(r.quantity),
          product_name: r.product_name, sku: r.sku,
          unitPrice: Number(r.unit_price), unitCost: Number(r.unit_cost), total: Number(r.total),
          variant: { sku: r.sku, size: r.size, color: r.color, product: { name: r.product_name } } })) })
    }

    if (p === '/sale-returns' && method === 'GET') {
      const rows = await db.query(
        `SELECT * FROM sale_returns WHERE branch_id = $1 ORDER BY created_at DESC LIMIT 200`, [branchId])
      return json({ items: aliasRows(rows), total: rows.length })
    }
    if (p === '/audit-logs' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const rows = await db.query(
        `SELECT a.*, u.name AS user_name FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         WHERE a.branch_id = $1 ORDER BY a.created_at DESC LIMIT 200`, [branchId])
      return json({ items: aliasRows(rows), total: rows.length })
    }
    if (p === '/cash-movements' && method === 'POST') {
      const amount = money(body.amount)
      const type = body.direction === 'out' || body.type === 'out' || body.entryType === 'CASH_OUT' ? 'CASH_OUT' : 'CASH_IN'
      if (amount <= 0) fail('مبلغ غير صالح')
      const session = (await db.query(
        `SELECT id FROM register_sessions WHERE user_id = $1 AND branch_id = $2 AND status='open'`,
        [user.id, branchId]))[0]
      if (!session) fail('افتح وردية أولًا', 409)
      const rows = await db.query(
        `INSERT INTO cash_ledger(branch_id, register_session_id, user_id, entry_type, reference_type, amount_in, amount_out)
         VALUES ($1,$2,$3,$4,'manual',$5,$6) RETURNING *`,
        [branchId, session.id, user.id, type, type === 'CASH_IN' ? amount : 0, type === 'CASH_OUT' ? amount : 0])
      return json(aliasRow(rows[0]), 201)
    }
    if (p === '/stock-adjustments' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('لا توجد بنود جرد')
      return await db.tx(async (tx) => {
        for (const it of items) {
          if (!isUuid(it.variantId)) fail('صنف غير صالح')
          const hasDelta = it.quantityChange !== undefined && it.quantityChange !== null
          const delta = Math.trunc(Number(it.quantityChange || 0))
          const cur = (await tx.query(
            `SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2 FOR UPDATE`,
            [branchId, it.variantId]))[0]
          const before = Number(cur?.quantity || 0)
          const actual = hasDelta ? Math.max(0, before + delta)
            : Math.max(0, Math.trunc(Number(it.actualQuantity ?? it.quantity ?? before)))
          await tx.query(
            `INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,$3)
             ON CONFLICT (branch_id, variant_id)
             DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = now()`,
            [branchId, it.variantId, actual])
          await tx.query(
            `INSERT INTO stock_movements(branch_id, variant_id, type, quantity, reference_type, user_id)
             VALUES ($1,$2,'ADJUSTMENT',$3,'stocktake',$4)`,
            [branchId, it.variantId, actual - before, user.id])
        }
        await audit(tx, user, 'stocktake', 'inventory', null, { count: items.length })
        return json({ ok: true, count: items.length, applied: items.length })
      })
    }

    // Generic party/catalog edit+delete used by the UI
    const partyMatch = p.match(/^\/(categories|brands|customers|suppliers)\/([0-9a-f-]{36})$/i)
    if (partyMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (!isManager && partyMatch[1] !== 'customers') fail('صلاحية غير كافية', 403)
      const table = partyMatch[1]
      if (method === 'DELETE') {
        await db.query(`DELETE FROM ${table} WHERE id = $1`, [partyMatch[2]])
        return json({ ok: true })
      }
      const fields = table === 'categories' || table === 'brands'
        ? ['name'] : ['name', 'phone', 'address', 'notes']
      const sets: string[] = []; const vals: any[] = []
      for (const f of fields) if (body[f] !== undefined) { vals.push(body[f] || null); sets.push(`${f} = $${vals.length}`) }
      if (!sets.length) fail('لا توجد تعديلات')
      vals.push(partyMatch[2])
      const rows = await db.query(
        `UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals)
      if (!rows.length) fail('غير موجود', 404)
      return json(aliasRow(rows[0]))
    }
    const productMatch = p.match(/^\/products\/([0-9a-f-]{36})$/i)
    if (productMatch && method === 'DELETE') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      await db.query('DELETE FROM products WHERE id = $1', [productMatch[1]])
      return json({ ok: true })
    }
    if (productMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return await db.tx(async (tx) => {
        const rows = await tx.query(
          `UPDATE products SET name = COALESCE($2, name), description = COALESCE($3, description),
             category_id = COALESCE($4, category_id), brand_id = $5, gender = COALESCE($6, gender),
             season = COALESCE($7, season), material = COALESCE($8, material), updated_at = now()
           WHERE id = $1 RETURNING *`,
          [productMatch[1], body.name || null, body.description || null,
           isUuid(body.categoryId) ? body.categoryId : null,
           isUuid(body.brandId) ? body.brandId : null,
           body.gender || null, body.season || null, body.material || null])
        if (!rows.length) fail('المنتج غير موجود', 404)
        for (const v of (Array.isArray(body.variants) ? body.variants : [])) {
          if (isUuid(v.id)) {
            await tx.query(
              `UPDATE product_variants SET size=$2, color=$3, cost_price=$4, sell_price=$5,
                 min_quantity=$6, barcode=COALESCE($7, barcode),
                 base_unit=COALESCE($8, base_unit), purchase_unit=COALESCE($9, purchase_unit),
                 purchase_unit_factor=COALESCE($10, purchase_unit_factor),
                 sale_unit=COALESCE($11, sale_unit), sale_unit_factor=COALESCE($12, sale_unit_factor),
                 quarter_dozen_price=$13, half_dozen_price=$14, dozen_price=$15,
                 updated_at=now() WHERE id=$1`,
              [v.id, v.size || null, v.color || null, money(v.costPrice), money(v.sellPrice),
               Math.max(0, Math.trunc(Number(v.minQuantity ?? 5))), v.barcode || null,
               v.baseUnit || null, v.purchaseUnit || null,
               v.purchaseUnitFactor == null ? null : Math.max(1, Math.trunc(Number(v.purchaseUnitFactor) || 1)),
               v.saleUnit || null,
               v.saleUnitFactor == null ? null : Math.max(1, Math.trunc(Number(v.saleUnitFactor) || 1)),
               v.quarterDozenPrice == null || v.quarterDozenPrice === '' ? null : money(v.quarterDozenPrice),
               v.halfDozenPrice == null || v.halfDozenPrice === '' ? null : money(v.halfDozenPrice),
               v.dozenPrice == null || v.dozenPrice === '' ? null : money(v.dozenPrice)])
          }
        }
        return json(aliasRow(rows[0]))
      })
    }


    // ---- missing UI endpoints: voids, payments list, reports, users ----
    const purchaseMatch = p.match(/^\/purchases\/([0-9a-f-]{36})$/i)
    if (purchaseMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return await db.tx(async (tx) => {
        const pu = (await tx.query('SELECT * FROM purchases WHERE id=$1 FOR UPDATE', [purchaseMatch[1]]))[0]
        if (!pu) fail('فاتورة الشراء غير موجودة', 404)
        if (pu.status === 'voided') fail('الفاتورة ملغاة بالفعل', 409)
        const its = await tx.query('SELECT * FROM purchase_items WHERE purchase_id=$1', [pu.id])
        for (const i of its) {
          const dec = await tx.query(
            `UPDATE branch_inventory SET quantity = quantity - $3, updated_at = now()
             WHERE branch_id=$1 AND variant_id=$2 AND quantity >= $3 RETURNING quantity`,
            [pu.branch_id, i.variant_id, i.quantity])
          if (!dec.length) fail('لا يمكن الإلغاء: جزء من الكمية اتباع بالفعل', 409)
          await tx.query(
            `INSERT INTO stock_movements(branch_id, variant_id, type, quantity, reference_type, reference_id, user_id)
             VALUES ($1,$2,'PURCHASE_VOID',$3,'purchase',$4,$5)`,
            [pu.branch_id, i.variant_id, -Number(i.quantity), pu.id, user.id])
        }
        const due = money(Number(pu.total) - Number(pu.paid))
        if (due > 0) await tx.query(
          'UPDATE suppliers SET balance = GREATEST(balance - $2, 0), updated_at = now() WHERE id=$1',
          [pu.supplier_id, due])
        const rows = await tx.query(
          "UPDATE purchases SET status='voided' WHERE id=$1 RETURNING *", [pu.id])
        await audit(tx, user, 'void', 'purchase', pu.id, {})
        return json(aliasRow(rows[0]))
      })
    }
    if (saleMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return await db.tx(async (tx) => {
        const sale = (await tx.query('SELECT * FROM sales WHERE id=$1 FOR UPDATE', [saleMatch[1]]))[0]
        if (!sale) fail('الفاتورة غير موجودة', 404)
        if (body.status === 'voided' || body.action === 'void') {
          if (sale.status === 'voided') fail('الفاتورة ملغاة بالفعل', 409)
          if (sale.status === 'completed') {
            const its = await tx.query('SELECT * FROM sale_items WHERE sale_id=$1', [sale.id])
            for (const i of its) {
              await tx.query(
                `INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,$3)
                 ON CONFLICT (branch_id, variant_id)
                 DO UPDATE SET quantity = branch_inventory.quantity + EXCLUDED.quantity, updated_at = now()`,
                [sale.branch_id, i.variant_id, i.quantity])
              await tx.query(
                `INSERT INTO stock_movements(branch_id, variant_id, type, quantity, reference_type, reference_id, user_id)
                 VALUES ($1,$2,'SALE_VOID',$3,'sale',$4,$5)`,
                [sale.branch_id, i.variant_id, Number(i.quantity), sale.id, user.id])
            }
            if (sale.payment_method === 'credit' && sale.customer_id) await tx.query(
              'UPDATE customers SET balance = GREATEST(balance - $2, 0), updated_at = now() WHERE id=$1',
              [sale.customer_id, sale.total])
            if (sale.payment_method === 'cash' && sale.register_session_id) await tx.query(
              `INSERT INTO cash_ledger(branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_out)
               VALUES ($1,$2,$3,'SALE_VOID','sale',$4,$5)`,
              [sale.branch_id, sale.register_session_id, user.id, sale.id, sale.total])
          }
          const rows = await tx.query(
            "UPDATE sales SET status='voided', void_reason=$2 WHERE id=$1 RETURNING *",
            [sale.id, body.voidReason || body.reason || null])
          await audit(tx, user, 'void', 'sale', sale.id, {})
          return json(aliasRow(rows[0]))
        }
        const rows = await tx.query(
          'UPDATE sales SET notes = COALESCE($2, notes) WHERE id=$1 RETURNING *',
          [sale.id, body.notes ?? null])
        return json(aliasRow(rows[0]))
      })
    }
    if ((p === '/customer-payments' || p === '/supplier-payments') && method === 'GET') {
      const isCustomer = p === '/customer-payments'
      const partyId = u.searchParams.get(isCustomer ? 'customerId' : 'supplierId') || ''
      const table = isCustomer ? 'customer_payments' : 'supplier_payments'
      const fk = isCustomer ? 'customer_id' : 'supplier_id'
      const rows = await db.query(
        `SELECT * FROM ${table} WHERE ($1 = '' OR ${fk}::text = $1)
         ORDER BY created_at DESC LIMIT 500`, [partyId])
      return json({ items: aliasRows(rows), total: rows.length })
    }
    if (p === '/reports' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })
      const from = u.searchParams.get('from') || today
      const to = u.searchParams.get('to') || today
      const [agg] = await db.query(
        `SELECT
           (SELECT COUNT(*)::int FROM sales WHERE branch_id=$1 AND status='completed'
              AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS sales_count,
           (SELECT COALESCE(SUM(total),0) FROM sales WHERE branch_id=$1 AND status='completed'
              AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS total_sales,
           (SELECT COALESCE(SUM(total),0) FROM sale_returns WHERE branch_id=$1 AND status='completed'
              AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS total_returns,
           (SELECT COALESCE(SUM(total),0) FROM purchases WHERE branch_id=$1 AND status='completed'
              AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS total_purchases,
           (SELECT COALESCE(SUM(quantity),0)::int FROM sale_items si JOIN sales s ON s.id=si.sale_id
              WHERE s.branch_id=$1 AND s.status='completed'
              AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS total_units,
           (SELECT COALESCE(SUM(si.quantity*si.unit_cost),0) FROM sale_items si JOIN sales s ON s.id=si.sale_id
              WHERE s.branch_id=$1 AND s.status='completed'
              AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS cogs_gross,
           (SELECT COALESCE(SUM(sri.quantity*si.unit_cost),0) FROM sale_return_items sri
              JOIN sale_returns sr ON sr.id=sri.sale_return_id
              JOIN sale_items si ON si.id=sri.sale_item_id
              WHERE sr.branch_id=$1 AND sr.status='completed'
              AND (sr.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS return_cogs,
           (SELECT COALESCE(SUM(amount),0) FROM expenses WHERE branch_id=$1
              AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date) AS expenses,
           (SELECT COALESCE(SUM(balance),0) FROM customers WHERE balance>0) AS customer_balance,
           (SELECT COALESCE(SUM(balance),0) FROM suppliers WHERE balance>0) AS supplier_balance`,
        [branchId, from, to])
      const [stock] = await db.query(
        `SELECT COUNT(*)::int AS variants,
           COUNT(*) FILTER (WHERE bi.quantity <= v.min_quantity)::int AS low_stock,
           COUNT(*) FILTER (WHERE bi.quantity = 0)::int AS out_of_stock,
           COALESCE(SUM(bi.quantity*v.cost_price),0) AS cost_value,
           COALESCE(SUM(bi.quantity*v.sell_price),0) AS retail_value
         FROM branch_inventory bi JOIN product_variants v ON v.id=bi.variant_id
         WHERE bi.branch_id=$1`, [branchId])
      const best = await db.query(
        `SELECT v.id, pr.name, v.sku, SUM(si.quantity)::int AS qty,
           SUM(si.total) AS revenue, SUM(si.quantity*(si.unit_price-si.unit_cost)) AS profit
         FROM sale_items si JOIN sales s ON s.id=si.sale_id
         JOIN product_variants v ON v.id=si.variant_id
         JOIN products pr ON pr.id=v.product_id
         WHERE s.branch_id=$1 AND s.status='completed'
           AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date
         GROUP BY v.id, pr.name, v.sku ORDER BY revenue DESC LIMIT 30`, [branchId, from, to])
      const byCat = await db.query(
        `SELECT COALESCE(c.name,'بدون تصنيف') AS name, SUM(si.total) AS value
         FROM sale_items si JOIN sales s ON s.id=si.sale_id
         JOIN product_variants v ON v.id=si.variant_id
         JOIN products pr ON pr.id=v.product_id
         LEFT JOIN categories c ON c.id=pr.category_id
         WHERE s.branch_id=$1 AND s.status='completed'
           AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date
         GROUP BY c.name ORDER BY value DESC`, [branchId, from, to])
      const byMethod = await db.query(
        `SELECT payment_method AS name, SUM(total) AS value FROM sales
         WHERE branch_id=$1 AND status='completed'
           AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date
         GROUP BY payment_method`, [branchId, from, to])
      const trend = await db.query(
        `SELECT d::date AS day,
           COALESCE((SELECT SUM(total) FROM sales WHERE branch_id=$1 AND status='completed'
             AND (created_at AT TIME ZONE 'Africa/Cairo')::date = d::date),0) AS sales,
           COALESCE((SELECT SUM(total) FROM sale_returns WHERE branch_id=$1 AND status='completed'
             AND (created_at AT TIME ZONE 'Africa/Cairo')::date = d::date),0) AS returns,
           COALESCE((SELECT SUM(total) FROM purchases WHERE branch_id=$1 AND status='completed'
             AND (created_at AT TIME ZONE 'Africa/Cairo')::date = d::date),0) AS purchases,
           COALESCE((SELECT SUM(si.quantity*(si.unit_price-si.unit_cost)) FROM sale_items si
             JOIN sales s ON s.id=si.sale_id WHERE s.branch_id=$1 AND s.status='completed'
             AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date = d::date),0) AS profit
         FROM generate_series($2::date, $3::date, interval '1 day') d ORDER BY d`,
        [branchId, from, to])
      const expCat = await db.query(
        `SELECT category, '' AS type, SUM(amount) AS total, COUNT(*)::int AS count
         FROM expenses WHERE branch_id=$1
           AND (created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date
         GROUP BY category ORDER BY total DESC`, [branchId, from, to])
      const totalSales = money(agg.total_sales), totalReturns = money(agg.total_returns)
      const netSales = money(totalSales - totalReturns)
      const cogs = money(Number(agg.cogs_gross) - Number(agg.return_cogs))
      const grossProfit = money(netSales - cogs)
      const totalExpenses = money(agg.expenses)
      const netProfit = money(grossProfit - totalExpenses)
      return json({ from, to, salesCount: agg.sales_count, totalUnits: agg.total_units,
        totalSales, netSales, totalReturns, totalPurchases: money(agg.total_purchases),
        cogs, grossProfit, totalExpenses, netProfit,
        profitMargin: netSales > 0 ? Math.round((netProfit / netSales) * 1000) / 10 : 0,
        grossMargin: netSales > 0 ? Math.round((grossProfit / netSales) * 1000) / 10 : 0,
        bestSelling: best.map((r: any) => ({ id: r.id, name: r.name, sku: r.sku, qty: Number(r.qty), revenue: money(r.revenue), profit: money(r.profit) })),
        salesByCategory: byCat.map((r: any) => ({ name: r.name, value: money(r.value) })),
        salesByMethod: byMethod.map((r: any) => ({ name: r.name, value: money(r.value) })),
        dailyTrend: trend.map((r: any) => ({ date: String(r.day).slice(0, 10), sales: money(r.sales), profit: money(r.profit), purchases: money(r.purchases), returns: money(r.returns) })),
        expensesByCategory: expCat.map((r: any) => ({ category: r.category, type: r.type, total: money(r.total), count: r.count })),
        inventory: { cost_value: money(stock.cost_value), retail_value: money(stock.retail_value),
          potential_profit: money(Number(stock.retail_value) - Number(stock.cost_value)),
          variants: stock.variants, low_stock: stock.low_stock, out_of_stock: stock.out_of_stock },
        customerBalance: money(agg.customer_balance), supplierBalance: money(agg.supplier_balance) })
    }
    if (p === '/sync/report-export' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })
      const from = u.searchParams.get('from') || today
      const to = u.searchParams.get('to') || today
      const rows = await db.query(
        `SELECT s.invoice_no, (s.created_at AT TIME ZONE 'Africa/Cairo')::date AS day,
           COALESCE(c.name,'') AS customer, s.payment_method, s.subtotal, s.discount, s.total, s.status
         FROM sales s LEFT JOIN customers c ON c.id=s.customer_id
         WHERE s.branch_id=$1 AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date
         ORDER BY s.created_at`, [branchId, from, to])
      const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`
      const csv = ['invoice_no,date,customer,payment_method,subtotal,discount,total,status',
        ...rows.map((r: any) => [r.invoice_no, String(r.day).slice(0,10), r.customer, r.payment_method, r.subtotal, r.discount, r.total, r.status].map(esc).join(','))].join('\n')
      return new Response('﻿' + csv, { status: 200, headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="kayan-sales-${from}-${to}.csv"` } })
    }
    const userMatch = p.match(/^\/users\/([0-9a-f-]{36})$/i)
    if (userMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      if (userMatch[1] === user.id) fail('لا يمكنك تعديل أو حذف حسابك الحالي', 409)
      if (method === 'DELETE') {
        await db.query('UPDATE users SET active=false WHERE id=$1', [userMatch[1]])
        return json({ ok: true })
      }
      const sets: string[] = []; const vals: any[] = []
      if (body.name !== undefined) { vals.push(String(body.name).trim()); sets.push(`name=$${vals.length}`) }
      if (body.role !== undefined && ['admin','manager','cashier'].includes(body.role)) { vals.push(body.role); sets.push(`role=$${vals.length}`) }
      if (body.active !== undefined) { vals.push(Boolean(body.active)); sets.push(`active=$${vals.length}`) }
      if (body.pin !== undefined) {
        if (!/^\d{4,8}$/.test(String(body.pin))) fail('PIN يجب أن يكون 4 إلى 8 أرقام')
        vals.push(hashPin(String(body.pin))); sets.push(`pin_hash=$${vals.length}`)
      }
      if (!sets.length) fail('لا توجد تعديلات')
      vals.push(userMatch[1])
      const rows = await db.query(
        `UPDATE users SET ${sets.join(', ')} WHERE id=$${vals.length}
         RETURNING id, username, name, role, branch_id, active`, vals)
      if (!rows.length) fail('المستخدم غير موجود', 404)
      return json(aliasRow(rows[0]))
    }


    fail(`Unknown API route: ${p}`, 404)
  } catch (e: any) {
    if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status)
    // Unique violations surface as friendly conflicts, not 500s with internals.
    if (e?.code === '23505') return err('قيمة مكررة (SKU/باركود/اسم مستخدم موجود بالفعل)', 409)
    if (e?.code === '23503') return err('مرجع غير موجود (تصنيف/فرع/طرف)', 400)
    if (e?.code === '23514') return err('قيمة خارج الحدود المسموحة', 400)
    console.error('[TAYBA_CLOUD_API_ERROR]', p, method, e)
    return err('حدث خطأ غير متوقع في السيرفر', 500)
  }
}
