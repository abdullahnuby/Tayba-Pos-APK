// Adversarial backup-restore tests (2026-12-23 critical package).
// A crafted backup must never grant a subscription, steal a branch, write
// into another shop's invoice, or restore identity/session/Drive data.
// Signed v2 restores a full real shop; unsigned legacy v1 is platform-only
// and still allowlist/ownership/FK checked with forbidden tables stripped.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
const cookies: Record<string, string> = {}
const shops: Record<string, { orgId: string; branchId: string; userId: string }> = {}
const seeded: Record<string, any> = {}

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

async function call(who: string, method: string, p: string, body?: any) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookies[who] ? { cookie: cookies[who] } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie) cookies[who] = setCookie.split(';')[0]
  return { status: res.status, data: await res.json().catch(() => null) }
}

async function seedShop(key: string) {
  const { orgId, branchId, userId } = shops[key]
  const one = async (sql: string, params: any[] = []) => (await db.query(sql, params))[0]
  const category = await one(
    `INSERT INTO categories(organization_id, name) VALUES ($1,$2) RETURNING id`, [orgId, `تصنيف ${key}`])
  const brand = await one(
    `INSERT INTO brands(organization_id, name) VALUES ($1,$2) RETURNING id`, [orgId, `براند ${key}`])
  const product = await one(
    `INSERT INTO products(organization_id, name, category_id, brand_id) VALUES ($1,$2,$3,$4) RETURNING id`,
    [orgId, `منتج ${key}`, category.id, brand.id])
  const variant = await one(
    `INSERT INTO product_variants(organization_id, product_id, sku, barcode, size, color, cost_price, sell_price)
     VALUES ($1,$2,$3,$4,'L','أزرق',50,100) RETURNING id`,
    [orgId, product.id, `SKU-${key}`, `BC-${key}`])
  await db.query(
    `INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,20)`,
    [branchId, variant.id])
  const customer = await one(
    `INSERT INTO customers(organization_id, name, phone, phone_normalized, balance)
     VALUES ($1,$2,$3,$3,25) RETURNING id`, [orgId, `عميل ${key}`, key === 'platform' ? '01000000001' : '01000000002'])
  const supplier = await one(
    `INSERT INTO suppliers(organization_id, name, balance) VALUES ($1,$2,40) RETURNING id`,
    [orgId, `مورد ${key}`])
  const register = await one(
    `INSERT INTO register_sessions(organization_id, branch_id, user_id, opening_float, status)
     VALUES ($1,$2,$3,100,'closed') RETURNING id`, [orgId, branchId, userId])
  const purchase = await one(
    `INSERT INTO purchases(organization_id, branch_id, invoice_no, supplier_id, user_id, subtotal, total, paid, status, register_session_id)
     VALUES ($1,$2,$3,$4,$5,100,100,40,'completed',$6) RETURNING id`,
    [orgId, branchId, `PUR-${key}`, supplier.id, userId, register.id])
  const purchaseItem = await one(
    `INSERT INTO purchase_items(purchase_id, variant_id, quantity, unit_cost, total)
     VALUES ($1,$2,2,50,100) RETURNING id`, [purchase.id, variant.id])
  const sale = await one(
    `INSERT INTO sales(organization_id, branch_id, invoice_no, user_id, customer_id, register_session_id,
       subtotal, total, paid, payment_method, status, source)
     VALUES ($1,$2,$3,$4,$5,$6,100,100,75,'cash','completed','online') RETURNING id`,
    [orgId, branchId, `INV-${key}`, userId, customer.id, register.id])
  const saleItem = await one(
    `INSERT INTO sale_items(sale_id, variant_id, quantity, unit_price, unit_cost, total)
     VALUES ($1,$2,1,100,50,100) RETURNING id`, [sale.id, variant.id])
  await db.query(
    `INSERT INTO sale_payments(organization_id, branch_id, sale_id, method, amount) VALUES ($1,$2,$3,'cash',75)`,
    [orgId, branchId, sale.id])
  const order = await one(
    `INSERT INTO online_orders(organization_id, branch_id, customer_id, order_no, status, customer_name,
       customer_phone, subtotal, total, sale_id, pickup_branch_id)
     VALUES ($1,$2,$3,$4,'delivered',$5,'01000000000',100,100,$6,$2) RETURNING id`,
    [orgId, branchId, customer.id, `ORD-${key}`, `عميل ${key}`, sale.id])
  await db.query(`UPDATE sales SET online_order_id = $2 WHERE id = $1`, [sale.id, order.id])
  const orderItem = await one(
    `INSERT INTO online_order_items(order_id, variant_id, product_name, size, color, quantity, unit_price, unit_cost, total)
     VALUES ($1,$2,$3,'L','أزرق',1,100,50,100) RETURNING id`, [order.id, variant.id, `منتج ${key}`])
  await db.query(
    `INSERT INTO online_order_allocations(order_id, order_item_id, branch_id, variant_id, quantity)
     VALUES ($1,$2,$3,$4,1)`, [order.id, orderItem.id, branchId, variant.id])
  await db.query(
    `INSERT INTO offline_sale_sync(organization_id, device_id, idempotency_key, branch_id, sale_id, applied_by)
     VALUES ($1,'device-1',$2,$3,$4,$5)`, [orgId, `offline-${key}`, branchId, sale.id, userId])
  const saleReturn = await one(
    `INSERT INTO sale_returns(organization_id, branch_id, return_no, sale_id, customer_id, user_id, register_session_id, total, subtotal)
     VALUES ($1,$2,$3,$4,$5,$6,$7,10,10) RETURNING id`,
    [orgId, branchId, `RET-${key}`, sale.id, customer.id, userId, register.id])
  await db.query(
    `INSERT INTO sale_return_items(sale_return_id, sale_item_id, variant_id, quantity, unit_price, total)
     VALUES ($1,$2,$3,1,10,10)`, [saleReturn.id, saleItem.id, variant.id])
  await db.query(
    `INSERT INTO sale_return_refunds(organization_id, branch_id, sale_return_id, method, amount)
     VALUES ($1,$2,$3,'cash',10)`, [orgId, branchId, saleReturn.id])
  const purchaseReturn = await one(
    `INSERT INTO purchase_returns(organization_id, branch_id, return_no, purchase_id, supplier_id, total, user_id, register_session_id)
     VALUES ($1,$2,$3,$4,$5,10,$6,$7) RETURNING id`,
    [orgId, branchId, `PRET-${key}`, purchase.id, supplier.id, userId, register.id])
  await db.query(
    `INSERT INTO purchase_return_items(purchase_return_id, purchase_item_id, variant_id, quantity, unit_cost, total)
     VALUES ($1,$2,$3,1,50,10)`, [purchaseReturn.id, purchaseItem.id, variant.id])
  await db.query(
    `INSERT INTO customer_payments(organization_id, branch_id, customer_id, user_id, register_session_id, amount, method, sale_id, sale_return_id)
     VALUES ($1,$2,$3,$4,$5,25,'cash',$6,$7)`,
    [orgId, branchId, customer.id, userId, register.id, sale.id, saleReturn.id])
  const supplierPayment = await one(
    `INSERT INTO supplier_payments(organization_id, branch_id, supplier_id, user_id, amount, method, purchase_id, purchase_return_id, register_session_id)
     VALUES ($1,$2,$3,$4,40,'cash',$5,$6,$7) RETURNING id`,
    [orgId, branchId, supplier.id, userId, purchase.id, purchaseReturn.id, register.id])
  await db.query(
    `INSERT INTO supplier_payment_allocations(organization_id, supplier_payment_id, purchase_id, amount)
     VALUES ($1,$2,$3,40)`, [orgId, supplierPayment.id, purchase.id])
  await db.query(
    `INSERT INTO customer_ledger(organization_id, customer_id, entry_type, reference_type, reference_id, debit)
     VALUES ($1,$2,'SALE','sale',$3,25)`, [orgId, customer.id, sale.id])
  await db.query(
    `INSERT INTO supplier_ledger(organization_id, supplier_id, entry_type, reference_type, reference_id, credit)
     VALUES ($1,$2,'PURCHASE','purchase',$3,40)`, [orgId, supplier.id, purchase.id])
  await db.query(
    `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_in)
     VALUES ($1,$2,$3,$4,'SALE','sale',$5,75)`, [orgId, branchId, register.id, userId, sale.id])
  await db.query(
    `INSERT INTO stock_movements(organization_id, branch_id, variant_id, type, quantity, reference_type, reference_id, user_id)
     VALUES ($1,$2,$3,'SALE',-1,'sale',$4,$5)`, [orgId, branchId, variant.id, sale.id, userId])
  const recurring = await one(
    `INSERT INTO recurring_expenses(organization_id, branch_id, name, category, amount, frequency)
     VALUES ($1,$2,'إيجار','تشغيل',500,'monthly') RETURNING id`, [orgId, branchId])
  await db.query(
    `INSERT INTO expenses(organization_id, branch_id, category, amount, user_id, register_session_id, recurring_expense_id, period_month)
     VALUES ($1,$2,'تشغيل',500,$3,$4,$5,'2026-12')`, [orgId, branchId, userId, register.id, recurring.id])
  await db.query(
    `INSERT INTO budgets(organization_id, branch_id, period_month, category, planned_amount)
     VALUES ($1,$2,'2026-12','تشغيل',1000)`, [orgId, branchId])
  await db.query(
    `INSERT INTO owner_transactions(organization_id, branch_id, type, amount, user_id)
     VALUES ($1,$2,'withdrawal',50,$3)`, [orgId, branchId, userId])
  await db.query(
    `INSERT INTO customer_requests(organization_id, branch_id, user_id, customer_id, query, status)
     VALUES ($1,$2,$3,$4,'بيجامة شتوي','open')`, [orgId, branchId, userId, customer.id])
  const branch2 = await one(
    `INSERT INTO branches(organization_id, code, name) VALUES ($1,'SECOND',$2) RETURNING id`,
    [orgId, `فرع تاني ${key}`])
  await db.query(`INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,5)`,
    [branch2.id, variant.id])
  const transfer = await one(
    `INSERT INTO stock_transfers(organization_id, from_branch_id, to_branch_id, status, created_by, completed_at)
     VALUES ($1,$2,$3,'completed',$4,now()) RETURNING id`, [orgId, branchId, branch2.id, userId])
  await db.query(
    `INSERT INTO stock_transfer_items(transfer_id, variant_id, quantity) VALUES ($1,$2,1)`,
    [transfer.id, variant.id])
  await db.query(
    `INSERT INTO document_sequences(branch_id, document_type, date_key, current_value)
     VALUES ($1,'sale','2026-12-23',7)`, [branchId])
  await db.query(
    `INSERT INTO online_order_sequences(organization_id, date_key, current_value)
     VALUES ($1,'2026-12-23',3)`, [orgId])
  seeded[key] = { category, brand, product, variant, customer, supplier, register, purchase, sale, saleItem, order, branch2 }
}

function legacyFrom(exported: any, mutate: (backup: any) => void) {
  const backup = JSON.parse(JSON.stringify(exported))
  backup.version = 1
  delete backup.signature
  mutate(backup)
  backup.counts = Object.fromEntries(
    Object.entries<any>(backup.tables).map(([t, rows]) => [t, rows.length]))
  backup.checksum = createHash('sha256').update(JSON.stringify(backup.tables)).digest('hex')
  return backup
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('platform', 'POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل المنصة', slug: 'platform-shop',
  })
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  shops.platform = {
    orgId: setup.data.organization.id,
    branchId: setup.data.user.branch_id,
    userId: setup.data.user.id,
  }
  const signup = await call('attacker', 'POST', '/api/auth/signup', {
    username: 'attacker', pin: '246801', password: 'KayanTest2026',
    name: 'مهاجم', storeName: 'محل المهاجم', slug: 'attacker-shop',
  })
  expect(signup.status, JSON.stringify(signup.data)).toBe(201)
  shops.attacker = {
    orgId: signup.data.organization.id,
    branchId: signup.data.user.branch_id,
    userId: signup.data.user.id,
  }
  await seedShop('platform')
  await seedShop('attacker')
  await db.query(
    `INSERT INTO settings(organization_id, key, value) VALUES ($1,'onlineStoreDomain','attacker.example.com')
     ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [shops.attacker.orgId])
}, 60000)

describe('signed backup export', () => {
  it('exports only allowlisted tables, signed, with no identity/subscription data', async () => {
    const exported = await call('attacker', 'GET', '/api/backups/export')
    expect(exported.status, JSON.stringify(exported.data)).toBe(200)
    expect(exported.data.version).toBe(2)
    expect(exported.data.signature.alg).toBe('HMAC-SHA256')
    for (const forbidden of ['subscriptions', 'payment_transactions', 'sessions',
      'drive_connections', 'organizations', 'users', 'user_branches',
      'organization_onboarding', 'audit_logs', 'backup_records', 'eta_documents']) {
      expect(exported.data.tables[forbidden], forbidden).toBeUndefined()
    }
    expect(exported.data.tables.sales).toHaveLength(1)
    expect(exported.data.tables.sale_items).toHaveLength(1)
    expect(exported.data.tables.online_orders[0].sale_id).toBe(seeded.attacker.sale.id)
  })
})

describe('crafted backups are refused', () => {
  it('unsigned crafted subscription-2099 backup: shop admin refused, subscription untouched', async () => {
    const exported = (await call('attacker', 'GET', '/api/backups/export')).data
    const crafted = legacyFrom(exported, (b) => {
      b.tables.subscriptions = [{
        id: randomUUID(), organization_id: shops.attacker.orgId, plan_code: 'legacy',
        status: 'active', trial_ends_at: null, current_period_start: new Date().toISOString(),
        current_period_end: '2099-01-01T00:00:00.000Z', cancel_at_period_end: false,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }]
      b.tables.payment_transactions = [{
        id: randomUUID(), organization_id: shops.attacker.orgId, provider: 'instapay',
        purpose: 'subscription', plan_code: 'legacy', amount: '1', currency: 'EGP',
        status: 'approved', months: 1200, created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }]
      b.tables.users = [{ id: shops.attacker.userId, platform_admin: true }]
      b.tables.sessions = [{ token_hash: 'x'.repeat(64), user_id: shops.attacker.userId }]
      b.tables.drive_connections = [{ organization_id: shops.attacker.orgId, refresh_token_encrypted: 'evil' }]
      b.tables.organizations = [{ id: shops.attacker.orgId, name: 'مسروق' }]
    })
    const res = await call('attacker', 'POST', '/api/backups/restore', { backup: crafted, confirm: 'RESTORE' })
    expect(res.status).toBe(403)
    const sub = (await db.query(
      'SELECT plan_code, status, current_period_end FROM subscriptions WHERE organization_id = $1',
      [shops.attacker.orgId]))[0]
    expect(sub.plan_code).not.toBe('legacy')
    expect(String(sub.current_period_end || '')).not.toContain('2099')
    const user = (await db.query('SELECT platform_admin FROM users WHERE id = $1', [shops.attacker.userId]))[0]
    expect(user.platform_admin).toBe(false)
  })

  it('signed backup tampered with a subscription table or branch transfer fails HMAC', async () => {
    const exported = (await call('attacker', 'GET', '/api/backups/export')).data
    const withSub = JSON.parse(JSON.stringify(exported))
    withSub.tables.subscriptions = [{ id: randomUUID(), organization_id: shops.attacker.orgId, plan_code: 'legacy', status: 'active', current_period_end: '2099-01-01T00:00:00.000Z' }]
    const r1 = await call('attacker', 'POST', '/api/backups/restore', { backup: withSub, confirm: 'RESTORE' })
    expect(r1.status).toBe(400)
    const branchSteal = JSON.parse(JSON.stringify(exported))
    branchSteal.tables.branches.push({
      ...branchSteal.tables.branches[0], id: shops.platform.branchId, code: 'STOLEN',
    })
    branchSteal.counts.branches += 1
    const r2 = await call('attacker', 'POST', '/api/backups/restore', { backup: branchSteal, confirm: 'RESTORE' })
    expect(r2.status).toBe(400)
    const branch = (await db.query('SELECT organization_id FROM branches WHERE id = $1', [shops.platform.branchId]))[0]
    expect(branch.organization_id).toBe(shops.platform.orgId)
  })

  it('legacy platform path strips forbidden tables instead of applying them', async () => {
    const exported = (await call('platform', 'GET', '/api/backups/export')).data
    const before = (await db.query(
      'SELECT plan_code, current_period_end FROM subscriptions WHERE organization_id = $1',
      [shops.platform.orgId]))[0]
    const sessionsBefore = (await db.query('SELECT COUNT(*)::int AS n FROM sessions'))[0].n
    const legacy = legacyFrom(exported, (b) => {
      b.tables.subscriptions = [{
        id: randomUUID(), organization_id: shops.platform.orgId, plan_code: 'growth',
        status: 'active', trial_ends_at: null, current_period_start: new Date().toISOString(),
        current_period_end: '2099-01-01T00:00:00.000Z', cancel_at_period_end: false,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }]
      b.tables.sessions = [{ token_hash: 'y'.repeat(64), user_id: shops.platform.userId }]
      b.tables.drive_connections = [{ organization_id: shops.platform.orgId, refresh_token_encrypted: 'evil' }]
      delete b.tables.products[0].online_visible // older schema column: default applies
    })
    const res = await call('platform', 'POST', '/api/backups/restore', { backup: legacy, confirm: 'RESTORE' })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(res.data.legacyUnsigned).toBe(true)
    const after = (await db.query(
      'SELECT plan_code, current_period_end FROM subscriptions WHERE organization_id = $1',
      [shops.platform.orgId]))[0]
    expect(after.plan_code).toBe(before.plan_code)
    expect(String(after.current_period_end || '')).not.toContain('2099')
    expect((await db.query('SELECT COUNT(*)::int AS n FROM sessions'))[0].n).toBe(sessionsBefore)
    const drive = await db.query('SELECT 1 FROM drive_connections WHERE organization_id = $1', [shops.platform.orgId])
    expect(drive).toHaveLength(0)
  })

  it('platform_admin can restore a legacy backup into its own shop, stripped; shop admin cannot target another shop', async () => {
    const exported = (await call('attacker', 'GET', '/api/backups/export')).data
    const legacy = legacyFrom(exported, (b) => {
      b.tables.subscriptions = [{
        id: randomUUID(), organization_id: shops.attacker.orgId, plan_code: 'legacy',
        status: 'active', trial_ends_at: null, current_period_start: new Date().toISOString(),
        current_period_end: '2099-01-01T00:00:00.000Z', cancel_at_period_end: false,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }]
    })
    const forbidden = await call('attacker', 'POST', '/api/backups/restore', {
      backup: legacy, confirm: 'RESTORE', targetOrganizationId: shops.platform.orgId,
    })
    expect(forbidden.status).toBe(403)
    const res = await call('platform', 'POST', '/api/backups/restore', {
      backup: legacy, confirm: 'RESTORE', targetOrganizationId: shops.attacker.orgId,
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(res.data.legacyUnsigned).toBe(true)
    const sub = (await db.query(
      'SELECT plan_code, current_period_end FROM subscriptions WHERE organization_id = $1',
      [shops.attacker.orgId]))[0]
    expect(sub.plan_code).not.toBe('legacy')
    expect(String(sub.current_period_end || '')).not.toContain('2099')
  })

  it('legacy platform path rejects branch transfer and sale-item injection from another shop', async () => {
    const exported = (await call('platform', 'GET', '/api/backups/export')).data
    const branchSteal = legacyFrom(exported, (b) => {
      b.tables.branches.push({
        id: shops.attacker.branchId, code: 'STOLEN', name: 'فرع مسروق', address: null,
        phone: null, active: true, created_at: new Date().toISOString(),
        organization_id: shops.platform.orgId,
      })
    })
    const r1 = await call('platform', 'POST', '/api/backups/restore', { backup: branchSteal, confirm: 'RESTORE' })
    expect(r1.status, JSON.stringify(r1.data)).toBe(400)
    expect((await db.query('SELECT organization_id FROM branches WHERE id = $1', [shops.attacker.branchId]))[0]
      .organization_id).toBe(shops.attacker.orgId)

    const itemInject = legacyFrom(exported, (b) => {
      b.tables.sale_items.push({
        id: randomUUID(), sale_id: seeded.attacker.sale.id,
        variant_id: seeded.platform.variant.id, quantity: 99,
        unit_price: '100', unit_cost: '50', total: '9900',
      })
    })
    const r2 = await call('platform', 'POST', '/api/backups/restore', { backup: itemInject, confirm: 'RESTORE' })
    expect(r2.status, JSON.stringify(r2.data)).toBe(400)
    const items = await db.query('SELECT COUNT(*)::int AS n FROM sale_items WHERE sale_id = $1', [seeded.attacker.sale.id])
    expect(items[0].n).toBe(1)

    // Same attack with the foreign sale row copied in too: id ownership fires.
    const saleCopy = legacyFrom(exported, (b) => {
      const foreignSale = {
        ...b.tables.sales[0], id: seeded.attacker.sale.id,
        invoice_no: 'INV-copied', online_order_id: null,
      }
      b.tables.sales.push(foreignSale)
      b.tables.sale_items.push({
        id: randomUUID(), sale_id: seeded.attacker.sale.id,
        variant_id: seeded.platform.variant.id, quantity: 99,
        unit_price: '100', unit_cost: '50', total: '9900',
      })
    })
    const r3 = await call('platform', 'POST', '/api/backups/restore', { backup: saleCopy, confirm: 'RESTORE' })
    expect(r3.status, JSON.stringify(r3.data)).toBe(400)
  })

  it('rejects partial, empty, unknown-table/column, foreign-org row, dangling FK and domain steal', async () => {
    const exported = (await call('platform', 'GET', '/api/backups/export')).data
    const cases: Array<[string, any]> = [
      ['partial', legacyFrom(exported, (b) => { delete b.tables.products })],
      ['empty', legacyFrom(exported, (b) => {
        for (const t of Object.keys(b.tables)) b.tables[t] = []
      })],
      ['unknown table', legacyFrom(exported, (b) => { b.tables.evil_table = [] })],
      ['unknown column', legacyFrom(exported, (b) => { b.tables.products[0].is_admin = true })],
      ['foreign org row', legacyFrom(exported, (b) => {
        b.tables.products[0].organization_id = shops.attacker.orgId
      })],
      ['dangling FK', legacyFrom(exported, (b) => {
        b.tables.sale_items[0].variant_id = randomUUID()
      })],
      ['domain steal', legacyFrom(exported, (b) => {
        b.tables.settings.push({
          key: 'onlineStoreDomain', value: 'attacker.example.com',
          organization_id: shops.platform.orgId,
        })
      })],
      ['forbidden settings key', legacyFrom(exported, (b) => {
        b.tables.settings.push({
          key: 'platformAdmin', value: 'true', organization_id: shops.platform.orgId,
        })
      })],
    ]
    for (const [name, backup] of cases) {
      const res = await call('platform', 'POST', '/api/backups/restore', { backup, confirm: 'RESTORE' })
      expect(res.status, `${name}: ${JSON.stringify(res.data)}`).toBe(400)
    }
    // Data untouched by every rejected attempt.
    const products = await db.query('SELECT name FROM products WHERE organization_id = $1', [shops.platform.orgId])
    expect(products.map((r: any) => r.name)).toContain('منتج platform')
  })

  it('enforces the row cap', async () => {
    const exported = (await call('attacker', 'GET', '/api/backups/export')).data
    process.env.BACKUP_MAX_ROWS = '10'
    try {
      const res = await call('attacker', 'POST', '/api/backups/restore', { backup: exported, confirm: 'RESTORE' })
      expect(res.status).toBe(413)
    } finally {
      delete process.env.BACKUP_MAX_ROWS
    }
  })
})

describe('full signed restore of a real shop', () => {
  it('round-trips rich data, removes later additions, keeps online cycle and safety snapshot', async () => {
    const exported = (await call('attacker', 'GET', '/api/backups/export')).data
    await db.query(`UPDATE products SET name = 'اتغير بعد النسخة' WHERE organization_id = $1`, [shops.attacker.orgId])
    const extraCategory = (await db.query(
      `INSERT INTO categories(organization_id, name) VALUES ($1,'تصنيف إضافي') RETURNING id`,
      [shops.attacker.orgId]))[0]
    const extraProduct = (await db.query(
      `INSERT INTO products(organization_id, name, category_id) VALUES ($1,'منتج إضافي',$2) RETURNING id`,
      [shops.attacker.orgId, extraCategory.id]))[0]
    const extraVariant = (await db.query(
      `INSERT INTO product_variants(organization_id, product_id, sku, cost_price, sell_price)
       VALUES ($1,$2,'SKU-EXTRA',1,2) RETURNING id`, [shops.attacker.orgId, extraProduct.id]))[0]
    await db.query(`INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,3)`,
      [shops.attacker.branchId, extraVariant.id])

    const res = await call('attacker', 'POST', '/api/backups/restore', { backup: exported, confirm: 'RESTORE' })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(res.data.signed).toBe(true)
    expect(res.data.safetySnapshotId).toBeTruthy()
    expect(res.data.restored.sales).toBe(1)
    expect(res.data.restored.online_orders).toBe(1)
    expect(res.data.restored.offline_sale_sync).toBe(1)

    const products = await db.query(
      'SELECT name FROM products WHERE organization_id = $1 ORDER BY name', [shops.attacker.orgId])
    expect(products.map((r: any) => r.name)).toEqual(['منتج attacker'])
    const sale = (await db.query(
      'SELECT online_order_id FROM sales WHERE id = $1', [seeded.attacker.sale.id]))[0]
    expect(sale.online_order_id).toBe(seeded.attacker.order.id)
    const order = (await db.query(
      'SELECT sale_id FROM online_orders WHERE id = $1', [seeded.attacker.order.id]))[0]
    expect(order.sale_id).toBe(seeded.attacker.sale.id)
    const sync = await db.query(
      'SELECT 1 FROM offline_sale_sync WHERE organization_id = $1 AND sale_id = $2',
      [shops.attacker.orgId, seeded.attacker.sale.id])
    expect(sync).toHaveLength(1)
    const items = await db.query('SELECT COUNT(*)::int AS n FROM sale_items WHERE sale_id = $1', [seeded.attacker.sale.id])
    expect(items[0].n).toBe(1)

    // Safety snapshot holds the pre-restore (mutated) state and is itself a
    // signed, restorable backup; another shop cannot download it.
    const list = await call('attacker', 'GET', '/api/backups/safety-snapshots')
    expect(list.data.items[0].id).toBe(res.data.safetySnapshotId)
    const foreign = await call('platform', 'GET',
      `/api/backups/safety-snapshots/${res.data.safetySnapshotId}/download`)
    expect(foreign.status).toBe(404)
    const download = await handleRequest(db, new Request(
      `http://test/api/backups/safety-snapshots/${res.data.safetySnapshotId}/download`,
      { headers: { cookie: cookies.attacker } }))
    expect(download.status).toBe(200)
    const safety = await download.json()
    expect(safety.version).toBe(2)
    expect(safety.signature.alg).toBe('HMAC-SHA256')
    expect(safety.tables.products.map((r: any) => r.name)).toContain('اتغير بعد النسخة')
    expect(safety.tables.products.map((r: any) => r.name)).toContain('منتج إضافي')

    // Session/user survived; subscription was not rolled back or granted.
    const me = await call('attacker', 'GET', '/api/auth/me')
    expect(me.status).toBe(200)
    const sub = (await db.query(
      'SELECT plan_code FROM subscriptions WHERE organization_id = $1', [shops.attacker.orgId]))[0]
    expect(sub.plan_code).not.toBe('legacy')
  })
})
