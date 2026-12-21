// Import the offline SQLite store backup into Neon/Postgres, full history.
// Usage:
//   DATABASE_URL=... IMPORT_ADMIN_PIN=7391 IMPORT_CASHIER_PIN=4815 \
//     node scripts/import-sqlite.mjs <backup.sqlite>
// Safety: runs migrations, refuses a non-empty target (unless IMPORT_FORCE=1),
// writes a JSON backup of the target first, imports in ONE transaction,
// verifies counts/totals/stock against the source, rolls back on mismatch.
// PIN hashes from offline are NOT copied; admin/cashier get fresh scrypt PINs
// (same format as server/auth.ts) while keeping their ids/usernames/names.
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, scryptSync } from 'node:crypto'
import initSqlJs from 'sql.js'

export const hashPin = (pin) => {
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${scryptSync(pin, salt, 64).toString('hex')}`
}
const isUuid = (v) => typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
const uuidOrNull = (v) => (isUuid(v) ? v : null)
const jsonOrNull = (v) => {
  if (v == null || v === '') return null
  try { JSON.parse(v); return v } catch { return JSON.stringify({ raw: String(v) }) }
}

export function readSqlite(SQL, bytes) {
  const db = new SQL.Database(new Uint8Array(bytes))
  const tables = {}
  const names = db.exec(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  )[0].values.map((r) => r[0])
  for (const name of names) {
    const res = db.exec(`SELECT * FROM "${name}"`)[0]
    tables[name] = res
      ? res.values.map((row) => Object.fromEntries(res.columns.map((c, i) => [c, row[i]])))
      : []
  }
  db.close()
  return tables
}

async function insertRows(q, table, cols, rows) {
  if (!rows.length) return
  const chunk = Math.max(1, Math.floor(30000 / cols.length))
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk)
    const values = part.map((_, r) =>
      `(${cols.map((_, c) => `$${r * cols.length + c + 1}`).join(',')})`).join(',')
    await q(`INSERT INTO ${table}(${cols.join(',')}) VALUES ${values}`,
      part.flatMap((row) => cols.map((c) => row[c] ?? null)))
  }
}

// q(sql, params) -> rows. Caller owns BEGIN/COMMIT/ROLLBACK.
export async function importData(q, t, { adminPin, cashierPin }) {
  const settings = Object.fromEntries((t.settings || []).map((r) => [r.key, r.value]))
  const branch = (await q(
    `INSERT INTO branches(code,name,address,phone) VALUES ('MAIN',$1,$2,$3) RETURNING id`,
    [settings.storeName || 'طيبه ستور', settings.storeAddress || null, settings.storePhone || null],
  ))[0]
  const B = branch.id

  // Users: same ids/usernames/names/roles, fresh server PINs.
  const users = (t.users || []).map((u) => ({
    id: u.id, username: String(u.username).toLowerCase(),
    pin_hash: hashPin(u.role === 'admin' ? adminPin : cashierPin),
    name: u.name, role: ['admin', 'manager', 'cashier'].includes(u.role) ? u.role : 'cashier',
    branch_id: B, active: !!u.active, created_at: u.created_at, updated_at: u.updated_at,
  }))
  await insertRows(q, 'users',
    ['id', 'username', 'pin_hash', 'name', 'role', 'branch_id', 'active', 'created_at', 'updated_at'], users)
  const userIds = new Set(users.map((u) => u.id))
  const uid = (v) => (userIds.has(v) ? v : null)

  await insertRows(q, 'categories', ['id', 'name', 'created_at'], t.categories)
  await insertRows(q, 'brands', ['id', 'name', 'created_at'], t.brands)
  await insertRows(q, 'products',
    ['id', 'name', 'description', 'category_id', 'brand_id', 'gender', 'season', 'material', 'image', 'created_at', 'updated_at'],
    t.products)
  await insertRows(q, 'product_variants',
    ['id', 'product_id', 'sku', 'barcode', 'size', 'color', 'material', 'cost_price', 'sell_price',
     'min_quantity', 'reorder_qty', 'base_unit', 'purchase_unit', 'purchase_unit_factor',
     'sale_unit', 'sale_unit_factor', 'quarter_dozen_price', 'half_dozen_price', 'dozen_price',
     'created_at', 'updated_at'], t.product_variants)
  await insertRows(q, 'branch_inventory', ['branch_id', 'variant_id', 'quantity'],
    t.product_variants.map((v) => ({ branch_id: B, variant_id: v.id, quantity: v.quantity ?? 0 })))
  await insertRows(q, 'customers',
    ['id', 'name', 'phone', 'address', 'notes', 'balance', 'loyalty_points', 'created_at', 'updated_at'], t.customers)
  await insertRows(q, 'suppliers',
    ['id', 'name', 'phone', 'address', 'notes', 'balance', 'created_at', 'updated_at'], t.suppliers)

  // Open legacy shifts are closed at import; no stale open shift on server.
  const lastActivity = '2026-10-30 18:25:00'
  await insertRows(q, 'register_sessions',
    ['id', 'branch_id', 'user_id', 'opened_at', 'closed_at', 'opening_float', 'closing_float',
     'expected_cash', 'difference', 'cash_sales', 'card_sales', 'transfer_sales', 'status', 'notes'],
    t.register_sessions.map((s) => ({
      ...s, branch_id: B,
      status: 'closed',
      closed_at: s.closed_at || lastActivity,
      notes: s.status === 'open' ? `${s.notes || ''} [أُغلقت عند الاستيراد]`.trim() : s.notes,
    })))

  const dedupeKey = (rows) => {
    const seen = new Set()
    return rows.map((r) => {
      if (!r.idempotency_key) return r
      if (seen.has(r.idempotency_key)) return { ...r, idempotency_key: null }
      seen.add(r.idempotency_key); return r
    })
  }
  await insertRows(q, 'sales',
    ['id', 'branch_id', 'invoice_no', 'user_id', 'customer_id', 'register_session_id', 'legacy_date',
     'subtotal', 'discount', 'tax_rate', 'tax_amount', 'total', 'paid', 'change_amount',
     'payment_method', 'status', 'void_reason', 'notes', 'created_at', 'idempotency_key',
     'created_role', 'manager_approved'],
    dedupeKey(t.sales).map((s) => ({
      ...s, branch_id: B, user_id: uid(s.user_id), legacy_date: s.date,
      change_amount: s.change ?? 0, manager_approved: !!s.manager_approved,
    })))
  await insertRows(q, 'sale_items',
    ['id', 'sale_id', 'variant_id', 'quantity', 'unit_price', 'unit_cost', 'total'], t.sale_items)
  await insertRows(q, 'purchases',
    ['id', 'branch_id', 'invoice_no', 'supplier_id', 'user_id', 'legacy_date', 'subtotal', 'discount',
     'tax_rate', 'tax_amount', 'total', 'paid', 'status', 'notes', 'created_at', 'idempotency_key',
     'register_session_id'],
    dedupeKey(t.purchases).map((p) => ({ ...p, branch_id: B, user_id: null, legacy_date: p.date })))
  await insertRows(q, 'purchase_items',
    ['id', 'purchase_id', 'variant_id', 'quantity', 'unit_cost', 'total', 'entered_quantity', 'unit', 'unit_factor'],
    t.purchase_items)
  await insertRows(q, 'sale_returns',
    ['id', 'branch_id', 'return_no', 'sale_id', 'customer_id', 'user_id', 'register_session_id',
     'legacy_date', 'subtotal', 'total', 'reason', 'notes', 'refund_method', 'status',
     'idempotency_key', 'manager_approved', 'created_at'],
    dedupeKey(t.sale_returns).map((r) => ({
      ...r, branch_id: B, user_id: null, legacy_date: r.date, manager_approved: !!r.manager_approved,
    })))
  const saleItemIds = new Set(t.sale_items.map((i) => i.id))
  await insertRows(q, 'sale_return_items',
    ['id', 'sale_return_id', 'sale_item_id', 'variant_id', 'quantity', 'unit_price', 'total'],
    t.sale_return_items.map((i) => ({ ...i, sale_item_id: saleItemIds.has(i.sale_item_id) ? i.sale_item_id : null })))
  await insertRows(q, 'purchase_returns',
    ['id', 'branch_id', 'return_no', 'purchase_id', 'supplier_id', 'legacy_date', 'total', 'reason',
     'notes', 'status', 'created_at', 'idempotency_key'],
    dedupeKey(t.purchase_returns || []).map((r) => ({ ...r, branch_id: B, legacy_date: r.date })))
  await insertRows(q, 'purchase_return_items',
    ['id', 'purchase_return_id', 'purchase_item_id', 'variant_id', 'quantity', 'unit_cost', 'total'],
    (t.purchase_return_items || []).map((i) => ({ ...i, purchase_item_id: null })))
  await insertRows(q, 'customer_payments',
    ['id', 'branch_id', 'customer_id', 'sale_id', 'sale_return_id', 'amount', 'method', 'legacy_date',
     'notes', 'created_at', 'idempotency_key', 'register_session_id'],
    dedupeKey(t.customer_payments || []).map((p) => ({ ...p, branch_id: B, legacy_date: p.date })))
  await insertRows(q, 'supplier_payments',
    ['id', 'branch_id', 'supplier_id', 'purchase_id', 'purchase_return_id', 'amount', 'method',
     'legacy_date', 'notes', 'created_at', 'idempotency_key'],
    dedupeKey(t.supplier_payments || []).map((p) => ({ ...p, branch_id: B, legacy_date: p.date })))
  await insertRows(q, 'stock_movements',
    ['id', 'branch_id', 'variant_id', 'type', 'quantity', 'reference_type', 'reference_id', 'created_at'],
    t.stock_movements.map((m) => ({ ...m, branch_id: B, reference_id: uuidOrNull(m.reference_id) })))
  await insertRows(q, 'cash_ledger',
    ['id', 'branch_id', 'register_session_id', 'user_id', 'entry_type', 'reference_type',
     'reference_id', 'amount_in', 'amount_out', 'note', 'created_at', 'idempotency_key'],
    dedupeKey(t.cash_ledger).map((r) => ({
      ...r, branch_id: B, user_id: uid(r.user_id), reference_id: uuidOrNull(r.reference_id),
    })))
  await insertRows(q, 'recurring_expenses',
    ['id', 'branch_id', 'name', 'category', 'amount', 'frequency', 'day_of_month', 'start_date',
     'end_date', 'active', 'note', 'last_generated_period', 'created_at', 'updated_at'],
    (t.recurring_expenses || []).map((r) => ({ ...r, branch_id: B, active: !!r.active })))
  await insertRows(q, 'expenses',
    ['id', 'branch_id', 'category', 'amount', 'note', 'user_id', 'register_session_id', 'legacy_date',
     'created_at', 'expense_type', 'recurring_expense_id', 'period_month'],
    (t.expenses || []).map((e) => ({ ...e, branch_id: B, user_id: uid(e.user_id), legacy_date: e.date })))
  await insertRows(q, 'budgets',
    ['id', 'branch_id', 'period_month', 'category', 'planned_amount', 'note', 'created_at', 'updated_at'],
    (t.budgets || []).map((r) => ({ ...r, branch_id: B })))
  await insertRows(q, 'owner_transactions',
    ['id', 'branch_id', 'type', 'amount', 'legacy_date', 'note', 'user_id', 'created_at'],
    (t.owner_transactions || []).map((r) => ({ ...r, branch_id: B, user_id: uid(r.user_id), legacy_date: r.date })))
  await insertRows(q, 'customer_ledger',
    ['id', 'customer_id', 'entry_type', 'reference_type', 'reference_id', 'debit', 'credit', 'note', 'created_at'],
    (t.customer_ledger || []).map((r) => ({ ...r, reference_id: uuidOrNull(r.reference_id) })))
  await insertRows(q, 'supplier_ledger',
    ['id', 'supplier_id', 'entry_type', 'reference_type', 'reference_id', 'debit', 'credit', 'note', 'created_at'],
    (t.supplier_ledger || []).map((r) => ({ ...r, reference_id: uuidOrNull(r.reference_id) })))
  await insertRows(q, 'audit_logs',
    ['id', 'branch_id', 'user_id', 'action', 'entity', 'entity_id', 'before_json', 'after_json', 'created_at'],
    t.audit_logs.map((r) => ({
      ...r, branch_id: B, user_id: uid(r.user_id), entity_id: uuidOrNull(r.entity_id),
      before_json: jsonOrNull(r.before_json), after_json: jsonOrNull(r.after_json),
    })))
  await insertRows(q, 'settings', ['key', 'value'],
    (t.settings || []).filter((r) => !['autoSyncEnabled', 'lastArchiveAt', 'lastArchiveKey', 'lastRestoreAt'].includes(r.key)))
  await insertRows(q, 'document_sequences', ['branch_id', 'document_type', 'date_key', 'current_value'],
    (t.document_sequences || []).map((r) => ({ ...r, branch_id: B, date_key: String(r.date_key) })))
  return { branchId: B, users: users.map(({ username, name, role }) => ({ username, name, role })) }
}

export async function verify(q, t) {
  const one = async (sql) => (await q(sql))[0]
  const checks = []
  const eq = (label, a, b) => checks.push({ label, source: a, target: b, ok: String(a) === String(b) })
  eq('products', t.products.length, Number((await one('SELECT count(*) n FROM products')).n))
  eq('variants', t.product_variants.length, Number((await one('SELECT count(*) n FROM product_variants')).n))
  eq('stock_qty', t.product_variants.reduce((s, v) => s + (v.quantity || 0), 0),
    Number((await one('SELECT COALESCE(sum(quantity),0) n FROM branch_inventory')).n))
  eq('sales', t.sales.length, Number((await one('SELECT count(*) n FROM sales')).n))
  eq('sale_items', t.sale_items.length, Number((await one('SELECT count(*) n FROM sale_items')).n))
  const srcTotal = t.sales.filter((s) => s.status === 'completed')
    .reduce((s, x) => s + x.total, 0).toFixed(2)
  const dstTotal = Number((await one(
    "SELECT COALESCE(sum(total),0) n FROM sales WHERE status='completed'")).n).toFixed(2)
  eq('completed_sales_total', srcTotal, dstTotal)
  eq('purchases', t.purchases.length, Number((await one('SELECT count(*) n FROM purchases')).n))
  eq('stock_movements', t.stock_movements.length,
    Number((await one('SELECT count(*) n FROM stock_movements')).n))
  eq('cash_ledger', t.cash_ledger.length, Number((await one('SELECT count(*) n FROM cash_ledger')).n))
  eq('budgets', (t.budgets || []).length, Number((await one('SELECT count(*) n FROM budgets')).n))
  eq('owner_transactions', (t.owner_transactions || []).length,
    Number((await one('SELECT count(*) n FROM owner_transactions')).n))
  eq('supplier_ledger', (t.supplier_ledger || []).length,
    Number((await one('SELECT count(*) n FROM supplier_ledger')).n))
  eq('open_sessions', 0,
    Number((await one("SELECT count(*) n FROM register_sessions WHERE status='open'")).n))
  return checks
}

async function main() {
  const file = process.argv[2]
  const url = process.env.DATABASE_URL
  const adminPin = process.env.IMPORT_ADMIN_PIN || ''
  const cashierPin = process.env.IMPORT_CASHIER_PIN || ''
  if (!file || !url) { console.error('need <backup.sqlite> and DATABASE_URL'); process.exit(1) }
  if (!/^\d{4,8}$/.test(adminPin) || !/^\d{4,8}$/.test(cashierPin)) {
    console.error('IMPORT_ADMIN_PIN / IMPORT_CASHIER_PIN (4-8 digits) required'); process.exit(1)
  }
  const { default: pg } = await import('pg')
  const client = new pg.Client({
    connectionString: url,
    ssl: /neon\.tech|sslmode=require/.test(url) ? { rejectUnauthorized: true } : undefined,
  })
  await client.connect()
  const q = async (sql, params = []) => (await client.query(sql, params)).rows
  try {
    // Migrations first (idempotent), then backup + guard + one transaction.
    const dir = path.join(process.cwd(), 'db', 'migrations')
    const { readdir } = await import('node:fs/promises')
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort())
      await client.query(await readFile(path.join(dir, f), 'utf8'))
    const existing = Number((await q(
      'SELECT (SELECT count(*) FROM products)+(SELECT count(*) FROM users) n'))[0].n)
    const backupPath = process.env.IMPORT_BACKUP_PATH ||
      `pre-import-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    const dump = {}
    for (const tbl of ['branches', 'users', 'products', 'sales', 'settings']) {
      dump[tbl] = tbl === 'users'
        ? await q('SELECT id,username,name,role,branch_id,active FROM users')
        : await q(`SELECT * FROM ${tbl}`)
    }
    await writeFile(backupPath, JSON.stringify(dump, null, 2))
    console.log('pre-import backup:', backupPath, 'existing rows:', existing)
    if (existing > 0 && process.env.IMPORT_FORCE !== '1') {
      console.error('target not empty; aborting (set IMPORT_FORCE=1 only after review)')
      process.exit(2)
    }
    const SQL = await initSqlJs()
    const t = readSqlite(SQL, await readFile(file))
    await client.query('BEGIN')
    try {
      const result = await importData(q, t, { adminPin, cashierPin })
      const checks = await verify(q, t)
      console.table(checks)
      if (checks.some((c) => !c.ok)) throw new Error('verification mismatch, rolling back')
      await client.query('COMMIT')
      console.log('IMPORT OK', JSON.stringify(result))
    } catch (e) {
      await client.query('ROLLBACK')
      throw e
    }
  } finally {
    await client.end()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error('IMPORT FAILED:', e.message); process.exit(1) })
}
