// Scenario round 5 (store + orders + customers, new combinations):
// snapshot integrity after price/cost/name/visibility/settings change
// post-order, product hidden/deleted after cart, exact-stock + atomic
// multi-line cart, multi-branch allocation cancel, shipped cancel +
// transition skips, reservation expiry vs preparing, same phone with a
// different name, customer phone/name type confusion, deleting a
// customer with store orders, pickup-branch deactivation with a ready
// pickup order, active-order cap freeing, «عميل سأل» garbage customerId,
// pickup fee bundled with delivery, piece price rounding to zero.
// Simulation only: in-memory PGlite, invented data.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let slug = ''
let categoryId = ''
let mainBranchId = ''
let branch2Id = ''

function wrap(pg: PGlite): Db {
  const self: Db = {
    async query(sql, params = []) {
      const res = await pg.query(sql, params as any[])
      return res.rows as any[]
    },
    async tx(fn) {
      await pg.exec('BEGIN')
      try {
        const out = await fn(self)
        await pg.exec('COMMIT')
        return out
      } catch (e) {
        await pg.exec('ROLLBACK')
        throw e
      }
    },
  }
  return self
}

async function call(method: string, p: string, body?: any, useCookie = true) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(useCookie && cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data, text }
}

let phoneSeq = 0
const phone = () => `011${String(40000000 + (++phoneSeq))}`
let skuSeq = 0
async function makeProduct(opts: {
  name?: string, sellPrice?: number, costPrice?: number, quantity?: number,
  branchId?: string, onlineVisible?: boolean, saleUnitFactor?: number,
} = {}) {
  skuSeq++
  const res = await call('POST', '/api/products', {
    name: opts.name || `صنف سيناريو ٥-${skuSeq}`, categoryId,
    onlineVisible: opts.onlineVisible !== false,
    ...(opts.branchId ? { branchId: opts.branchId } : {}),
    variants: [{
      sku: `SC5-${skuSeq}`, size: 'L', barcode: `6225555555${String(100 + skuSeq)}`,
      costPrice: opts.costPrice ?? 40, sellPrice: opts.sellPrice ?? 100,
      quantity: opts.quantity ?? 10,
      ...(opts.saleUnitFactor ? { saleUnit: 'dozen', saleUnitFactor: opts.saleUnitFactor } : {}),
    }],
  })
  expect(res.status, JSON.stringify(res.data)).toBe(201)
  return { productId: res.data.id as string, variantId: res.data.variants[0].id as string }
}
async function order(variantId: string, body: any = {}) {
  return call('POST', `/api/shop/${slug}/orders`, {
    customerName: 'عميلة متجر ٥', customerPhone: phone(),
    fulfillment: 'delivery', city: 'الأقصر', address: 'شارع التلفزيون عمارة ٢',
    items: [{ variantId, quantity: 1 }],
    idempotencyKey: `sc5-${Math.random().toString(36).slice(2)}`,
    ...body,
  }, false)
}
async function adminOrder(orderNo: string) {
  const list = await call('GET', '/api/online-orders?pageSize=100')
  return list.data.items.find((o: any) => o.orderNo === orderNo)
}
async function stockOf(variantId: string, branchId?: string) {
  const rows = await db.query(
    `SELECT COALESCE(SUM(quantity),0)::int AS qty FROM branch_inventory
      WHERE variant_id=$1 AND ($2::uuid IS NULL OR branch_id=$2)`,
    [variantId, branchId || null])
  return Number(rows[0].qty)
}
async function walk(orderId: string, statuses: string[]) {
  for (const st of statuses) {
    const res = await call('PATCH', `/api/online-orders/${orderId}`, { status: st })
    expect(res.status, `${st}: ${JSON.stringify(res.data)}`).toBe(200)
  }
}
async function saveSettings(settings: Record<string, unknown>) {
  return call('POST', '/api/store-settings', { settings })
}
async function branchKey(branchId: string) {
  const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
  const branches = await db.query('SELECT id, name FROM branches ORDER BY code')
  const name = branches.find((b: any) => b.id === branchId).name
  return shop.data.branches.find((b: any) => b.name === name).key as string
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٥', slug: 'scenario5-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  slug = setup.data.organization.slug
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  categoryId = cat.data.id
  mainBranchId = (await db.query('SELECT id FROM branches ORDER BY code'))[0].id
  const b2 = await call('POST', '/api/branches', { code: 'B2', name: 'فرع الاستلام' })
  expect(b2.status, JSON.stringify(b2.data)).toBe(201)
  branch2Id = b2.data.id
  await saveSettings({ onlineDeliveryFee: '50', onlineFreeDeliveryAbove: '0' })
}, 60000)

describe('snapshot integrity: everything changes after the order', () => {
  it('price/cost/name/visibility/fee/VAT edits post-order never rewrite the placed order or its sale', async () => {
    const { productId, variantId } = await makeProduct({ name: 'بيجامة اللقطة', quantity: 5 })
    const placed = await order(variantId, { items: [{ variantId, quantity: 2 }] })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    expect(placed.data.total).toBe(250) // 2x100 + 50 delivery
    const admin = await adminOrder(placed.data.orderNo)
    await walk(admin.id, ['confirmed'])

    // The shop reprices, renames, hides the product and changes fee+VAT
    // while the order is being prepared.
    await db.query('UPDATE product_variants SET sell_price=999, cost_price=1 WHERE id=$1', [variantId])
    await db.query("UPDATE products SET name='اسم جديد خالص' WHERE id=$1", [productId])
    expect((await call('PATCH', `/api/products/${productId}/online-visibility`,
      { onlineVisible: false })).status).toBe(200)
    await saveSettings({ onlineDeliveryFee: '500', vatEnabled: 'true', vatRate: '14' })

    await walk(admin.id, ['preparing', 'ready', 'shipped', 'delivered'])
    const done = await adminOrder(placed.data.orderNo)
    expect(done.total).toBe(250)
    expect(done.deliveryFee).toBe(50)
    expect(done.items[0].productName).toBe('بيجامة اللقطة')
    expect(done.items[0].unitPrice).toBe(100)
    const sale = (await db.query(
      'SELECT total, delivery_fee, tax_amount FROM sales WHERE id=$1', [done.saleId]))[0]
    expect(Number(sale.total)).toBe(250)
    expect(Number(sale.delivery_fee)).toBe(50)
    expect(Number(sale.tax_amount)).toBe(0)
    const saleItem = (await db.query(
      'SELECT unit_price, unit_cost FROM sale_items WHERE sale_id=$1', [done.saleId]))[0]
    expect(Number(saleItem.unit_price)).toBe(100)
    expect(Number(saleItem.unit_cost)).toBe(40)
    await saveSettings({ onlineDeliveryFee: '50', vatEnabled: 'false' })
  })
})

describe('product hidden / deleted after it entered the cart', () => {
  it('visibility toggle is boolean-or-refused; hidden and deleted variants cannot be ordered', async () => {
    const { productId, variantId } = await makeProduct({ quantity: 4 })
    // A stringly "false" must not silently SHOW the product (fail-open).
    for (const onlineVisible of ['false', 0, null, 'yes']) {
      const res = await call('PATCH', `/api/products/${productId}/online-visibility`,
        { onlineVisible })
      expect(res.status, JSON.stringify(onlineVisible)).toBe(400)
    }
    const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shop.data.products.map((p: any) => p.id)).toContain(productId)

    expect((await call('PATCH', `/api/products/${productId}/online-visibility`,
      { onlineVisible: false })).status).toBe(200)
    const p1 = phone()
    const hidden = await order(variantId, { customerPhone: p1 })
    expect(hidden.status).toBe(404)
    expect(await stockOf(variantId)).toBe(4)
    expect(await db.query(
      'SELECT id FROM customers WHERE phone_normalized=$1', [p1])).toHaveLength(0)

    // Deleted after cart (zero-stock product is deletable): same refusal.
    const gone = await makeProduct({ quantity: 0 })
    expect((await call('DELETE', `/api/products/${gone.productId}`)).status).toBe(200)
    const p2 = phone()
    const deleted = await order(gone.variantId, { customerPhone: p2 })
    expect(deleted.status).toBe(404)
    expect(await db.query(
      'SELECT id FROM customers WHERE phone_normalized=$1', [p2])).toHaveLength(0)
  })
})

describe('exact stock and atomic multi-line cart', () => {
  it('one short line reserves nothing; exact-stock order succeeds, next is refused, cancel frees it', async () => {
    const a = await makeProduct({ quantity: 3 })
    const b = await makeProduct({ quantity: 1 })
    const p = phone()
    const short = await order(a.variantId, {
      customerPhone: p,
      items: [{ variantId: a.variantId, quantity: 3 }, { variantId: b.variantId, quantity: 2 }],
    })
    expect(short.status, JSON.stringify(short.data)).toBe(409)
    expect(short.data.code).toBe('INSUFFICIENT_STOCK')
    expect(short.data.available).toBe(1)
    expect(await stockOf(a.variantId)).toBe(3) // first line not half-reserved
    expect(await stockOf(b.variantId)).toBe(1)
    expect(await db.query(
      'SELECT id FROM customers WHERE phone_normalized=$1', [p])).toHaveLength(0)

    const exact = await order(a.variantId, { items: [{ variantId: a.variantId, quantity: 3 }] })
    expect(exact.status, JSON.stringify(exact.data)).toBe(201)
    expect(await stockOf(a.variantId)).toBe(0)
    const next = await order(a.variantId)
    expect(next.status).toBe(409)
    expect(next.data.available).toBe(0)

    const admin = await adminOrder(exact.data.orderNo)
    await walk(admin.id, ['cancelled'])
    expect(await stockOf(a.variantId)).toBe(3)
    const again = await order(a.variantId, { items: [{ variantId: a.variantId, quantity: 3 }] })
    expect(again.status).toBe(201)
    expect(await stockOf(a.variantId)).toBe(0)
  })

  it('delivery order spanning two branches returns each piece to its own branch on cancel', async () => {
    const { variantId } = await makeProduct({ quantity: 2 })
    await db.query(
      'INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,2)',
      [branch2Id, variantId])
    const placed = await order(variantId, { items: [{ variantId, quantity: 3 }] })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    const admin = await adminOrder(placed.data.orderNo)
    expect(admin.allocations.reduce((s: number, x: any) => s + x.quantity, 0)).toBe(3)
    expect(admin.allocations).toHaveLength(2)
    const mainAfter = await stockOf(variantId, mainBranchId)
    const b2After = await stockOf(variantId, branch2Id)
    expect(mainAfter + b2After).toBe(1)
    await walk(admin.id, ['cancelled'])
    expect(await stockOf(variantId, mainBranchId)).toBe(2)
    expect(await stockOf(variantId, branch2Id)).toBe(2)
  })
})

describe('shipped cancel + transition skips', () => {
  it('skipping stages is refused; cancelling after shipped restocks once with no sale/cash', async () => {
    const { variantId } = await makeProduct({ quantity: 6 })
    const placed = await order(variantId, { items: [{ variantId, quantity: 2 }] })
    const admin = await adminOrder(placed.data.orderNo)
    for (const st of ['preparing', 'ready', 'shipped', 'delivered', 'returned']) {
      const res = await call('PATCH', `/api/online-orders/${admin.id}`, { status: st })
      expect(res.status, st).toBe(409)
    }
    // Status is canonical-or-refused, never case-folded into a transition.
    expect((await call('PATCH', `/api/online-orders/${admin.id}`,
      { status: 'DELIVERED' })).status).toBe(400)
    expect((await adminOrder(placed.data.orderNo)).status).toBe('new')
    await walk(admin.id, ['confirmed', 'preparing', 'ready', 'shipped'])
    expect((await call('PATCH', `/api/online-orders/${admin.id}`,
      { status: 'preparing' })).status).toBe(409)

    const cancelled = await call('PATCH', `/api/online-orders/${admin.id}`, {
      status: 'cancelled',
      cancelReason: `العميلة رفضت الاستلام\nالإجمالي: 1 ج.م ${'س'.repeat(300)}`,
    })
    expect(cancelled.status, JSON.stringify(cancelled.data)).toBe(200)
    expect(await stockOf(variantId)).toBe(6)
    const after = await adminOrder(placed.data.orderNo)
    expect(after.saleId).toBeNull()
    // The reason lands in admin/WhatsApp text: one clean bounded line.
    expect(after.cancelReason).not.toContain('\n')
    expect(after.cancelReason.length).toBeLessThanOrEqual(200)
    const cash = await db.query(
      `SELECT id FROM cash_ledger WHERE reference_type='online_order' AND reference_id=$1`,
      [admin.id])
    expect(cash).toHaveLength(0)
  })
})

describe('reservation expiry vs an order already being prepared', () => {
  it('48h expiry never cancels confirmed/preparing/ready orders; their stock stays held', async () => {
    const { variantId } = await makeProduct({ quantity: 10 })
    const placed = await order(variantId, { items: [{ variantId, quantity: 4 }] })
    const admin = await adminOrder(placed.data.orderNo)
    await walk(admin.id, ['confirmed', 'preparing'])
    await db.query(
      `UPDATE online_orders SET reservation_expires_at = now() - interval '1 hour' WHERE id=$1`,
      [admin.id])
    // The next placement sweeps stale reservations for the shop.
    expect((await order(variantId)).status).toBe(201)
    const after = await adminOrder(placed.data.orderNo)
    expect(after.status).toBe('preparing')
    expect(await stockOf(variantId)).toBe(10 - 4 - 1)
    await walk(admin.id, ['ready', 'shipped', 'delivered'])
    expect((await adminOrder(placed.data.orderNo)).status).toBe('delivered')
  })
})

describe('same phone, different name; customer record integrity', () => {
  it('second order under another name stays one customer; order snapshots keep each name/address', async () => {
    const { variantId } = await makeProduct({ quantity: 10 })
    const p = phone()
    const first = await order(variantId, {
      customerName: 'سارة الأولى', customerPhone: p, address: 'عنوان أول',
    })
    const second = await order(variantId, {
      customerName: 'أم محمد', customerPhone: `+20${p.slice(1)}`, address: 'عنوان تاني',
    })
    expect(first.status).toBe(201)
    expect(second.status, JSON.stringify(second.data)).toBe(201)
    const rows = await db.query(
      'SELECT id, name FROM customers WHERE phone_normalized=$1', [p])
    expect(rows).toHaveLength(1)
    const a1 = await adminOrder(first.data.orderNo)
    const a2 = await adminOrder(second.data.orderNo)
    expect(a1.customerId).toBe(rows[0].id)
    expect(a2.customerId).toBe(rows[0].id)
    expect(a1.customerName).toBe('سارة الأولى')
    expect(a2.customerName).toBe('أم محمد')
    expect(a2.address).toBe('عنوان تاني')
  })

  it('garbage phone / object name on customer edit is refused, identity never silently split', async () => {
    const p = phone()
    const cust = await call('POST', '/api/customers', { name: 'عميلة هوية', phone: p })
    expect(cust.status, JSON.stringify(cust.data)).toBe(201)
    const id = cust.data.id
    for (const body of [
      { phone: 'abc' }, { phone: '---' }, { name: { x: 1 } },
      { address: { x: 1 } },
      { name: 'س'.repeat(201) },
    ]) {
      const res = await call('PATCH', `/api/customers/${id}`, body)
      expect(res.status, JSON.stringify(body).slice(0, 50)).toBe(400)
    }
    // A newline in the name is collapsed to one line, never stored raw.
    expect((await call('PATCH', `/api/customers/${id}`,
      { name: 'عميلة\nهوية' })).status).toBe(200)
    const row = (await db.query(
      'SELECT name, phone, phone_normalized FROM customers WHERE id=$1', [id]))[0]
    expect(row.name).toBe('عميلة هوية')
    expect(row.phone_normalized).toBe(p)
    // A real phone change still works and is the identity from then on.
    const p2 = phone()
    expect((await call('PATCH', `/api/customers/${id}`, { phone: `+20${p2.slice(1)}` })).status).toBe(200)
    const { variantId } = await makeProduct({ quantity: 5 })
    const placed = await order(variantId, { customerPhone: p2 })
    expect(placed.status).toBe(201)
    expect((await adminOrder(placed.data.orderNo)).customerId).toBe(id)
  })

  it('a customer with store orders cannot be deleted out from under them', async () => {
    const { variantId } = await makeProduct({ quantity: 5 })
    const p = phone()
    const placed = await order(variantId, { customerPhone: p })
    expect(placed.status).toBe(201)
    const admin = await adminOrder(placed.data.orderNo)
    const del = await call('DELETE', `/api/customers/${admin.customerId}`)
    expect(del.status, JSON.stringify(del.data)).toBe(409)
    const still = await db.query('SELECT id FROM customers WHERE id=$1', [admin.customerId])
    expect(still).toHaveLength(1)
    expect((await adminOrder(placed.data.orderNo)).customerId).toBe(admin.customerId)
    // Even after cancellation the order is a record: still not deletable.
    await walk(admin.id, ['cancelled'])
    expect((await call('DELETE', `/api/customers/${admin.customerId}`)).status).toBe(409)
  })
})

describe('pickup branch lifecycle', () => {
  it('branch with a ready pickup order cannot be deactivated until the order resolves', async () => {
    const { variantId } = await makeProduct({ quantity: 3, branchId: branch2Id })
    const placed = await order(variantId, {
      fulfillment: 'pickup', pickupBranchKey: await branchKey(branch2Id),
      address: undefined, city: undefined,
    })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    const admin = await adminOrder(placed.data.orderNo)
    await walk(admin.id, ['confirmed', 'preparing', 'ready'])

    const disable = await call('PATCH', `/api/branches/${branch2Id}`, { active: false })
    expect(disable.status, JSON.stringify(disable.data)).toBe(409)
    const branch = (await db.query('SELECT active FROM branches WHERE id=$1', [branch2Id]))[0]
    expect(Boolean(branch.active)).toBe(true)

    // Fee bundled with pickup delivery: refused atomically, stays ready.
    const fee = await call('PATCH', `/api/online-orders/${admin.id}`,
      { status: 'delivered', deliveryFee: 30 })
    expect(fee.status).toBe(409)
    expect((await adminOrder(placed.data.orderNo)).status).toBe('ready')
    await walk(admin.id, ['delivered'])
    // Resolved: deactivation now allowed (stock escape hatch exists).
    expect((await call('PATCH', `/api/branches/${branch2Id}`, { active: false })).status).toBe(200)
    expect((await call('PATCH', `/api/branches/${branch2Id}`, { active: true })).status).toBe(200)
  })
})

describe('active-order cap per phone', () => {
  it('replay at the cap dedupes; cancelling one active order frees exactly one slot', async () => {
    const { variantId } = await makeProduct({ quantity: 20 })
    const p = phone()
    const placed: any[] = []
    for (let i = 0; i < 3; i++) {
      const res = await order(variantId, {
        customerPhone: p, idempotencyKey: `sc5-cap-${i}`,
      })
      expect(res.status, JSON.stringify(res.data)).toBe(201)
      placed.push(res.data)
    }
    // Age them past the hourly window so only the ACTIVE cap is in play.
    await db.query(
      `UPDATE online_orders SET created_at = now() - interval '2 hours'
        WHERE customer_phone_normalized=$1`, [p])
    const fourth = await order(variantId, { customerPhone: p })
    expect(fourth.status).toBe(429)
    // An exact replay of an existing order is not a new reservation.
    const replay = await order(variantId, {
      customerPhone: p, idempotencyKey: 'sc5-cap-0',
    })
    expect(replay.status, JSON.stringify(replay.data)).toBe(200)
    expect(replay.data.duplicate).toBe(true)
    expect(replay.data.orderNo).toBe(placed[0].orderNo)

    const first = await adminOrder(placed[0].orderNo)
    await walk(first.id, ['cancelled'])
    const freed = await order(variantId, { customerPhone: p })
    expect(freed.status, JSON.stringify(freed.data)).toBe(201)
    const cappedAgain = await order(variantId, { customerPhone: p })
    expect(cappedAgain.status).toBe(429)
  })
})

describe('«عميل سأل» identity + close/reopen', () => {
  it('garbage customerId is refused instead of silently unlinking the request', async () => {
    const res = await call('POST', '/api/customer-requests', {
      query: 'عباية مطرزة', customerId: 'not-a-uuid',
      customerName: 'منى', customerPhone: phone(),
    })
    expect(res.status, JSON.stringify(res.data)).toBe(400)
    const list = await call('GET', '/api/customer-requests')
    expect(list.data.items.find((g: any) => g.query.includes('مطرزة'))).toBeUndefined()
  })

  it('closing a group then reopening one request brings exactly it back to the notify list', async () => {
    const p = phone()
    const r1 = await call('POST', '/api/customer-requests',
      { query: 'إسدال صلاة', customerName: 'هبة', customerPhone: p })
    const r2 = await call('POST', '/api/customer-requests',
      { query: 'إسدال صلاة', customerName: 'هبة', customerPhone: p })
    expect(r1.status).toBe(201)
    expect(r2.status).toBe(201)
    const closed = await call('POST', '/api/customer-requests/close', {
      status: 'fulfilled',
      ids: [r1.data.id, r2.data.id, '00000000-0000-4000-8000-000000000000'],
    })
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)
    expect(closed.data.closed).toBe(2)
    let list = await call('GET', '/api/customer-requests')
    expect(list.data.items.find((g: any) => g.query.includes('إسدال'))).toBeUndefined()
    const reopen = await call('PATCH', `/api/customer-requests/${r1.data.id}`,
      { status: 'open' })
    expect(reopen.status).toBe(200)
    list = await call('GET', '/api/customer-requests')
    const group = list.data.items.find((g: any) => g.query.includes('إسدال'))
    expect(group.requests).toBe(1)
    expect(group.customers).toHaveLength(1)
    expect(group.customers[0].phone).toBe(p)
  })
})

describe('piece price rounding to zero + customer export', () => {
  it('a variant whose effective piece price rounds to 0.00 is not a free order', async () => {
    const { productId, variantId } = await makeProduct({
      sellPrice: 0.01, saleUnitFactor: 12, quantity: 24,
    })
    const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    const listed = shop.data.products.find((pr: any) => pr.id === productId)
    // Either unlisted, or listed with a real (>0) piece price.
    if (listed) expect(listed.variants[0].price).toBeGreaterThan(0)
    const p = phone()
    const placed = await order(variantId, { customerPhone: p })
    expect(placed.status, JSON.stringify(placed.data)).toBeGreaterThanOrEqual(400)
    expect(await stockOf(variantId)).toBe(24)
    expect(await db.query(
      'SELECT id FROM customers WHERE phone_normalized=$1', [p])).toHaveLength(0)
  })

  it('customer export neutralizes spreadsheet formulas in names', async () => {
    const cust = await call('POST', '/api/customers',
      { name: '=2+5+cmd', phone: phone() })
    expect(cust.status, JSON.stringify(cust.data)).toBe(201)
    const res = await call('GET', '/api/customers/export.csv')
    expect(res.status).toBe(200)
    expect(res.text).toContain(`"'=2+5+cmd"`)
    expect(res.text).not.toContain('"=2+5')
  })

  it('uppercase shop slug still resolves catalog and orders', async () => {
    const { variantId } = await makeProduct({ quantity: 2 })
    const shop = await call('GET', `/api/shop/${slug.toUpperCase()}`, undefined, false)
    expect(shop.status).toBe(200)
    expect(shop.data.open).toBe(true)
    const placed = await call('POST', `/api/shop/${slug.toUpperCase()}/orders`, {
      customerName: 'عميلة', customerPhone: phone(), fulfillment: 'delivery',
      city: 'الأقصر', address: 'شارع أ', items: [{ variantId, quantity: 1 }],
      idempotencyKey: `sc5-upper-${Math.random().toString(36).slice(2)}`,
    }, false)
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
  })
})
