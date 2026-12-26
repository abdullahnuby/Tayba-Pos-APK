// Claude review #2 (2026-12-26): cross-shop min-quantity leak, drawer cash
// booked as treasury, stocktake resurrecting sold pieces, any PATCH voiding
// a purchase, partial transfer receipt hiding the shortage, warehouse
// reports mixing ex-tax revenue with tax-inclusive returns, recurring
// expenses skipping missed months, ops follow-ups ignoring order branch.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let orgId = ''
let branchId = ''
let variantId = ''
let whA = ''
let supplierId = ''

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

async function call(method: string, p: string, body?: any, ck?: string) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(ck === undefined && cookie ? { cookie } : ck ? { cookie: ck } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie && ck === undefined && !cookie) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data, setCookie: setCookie || '' }
}

const stockOf = async (wh: string, variant = variantId) => Number((await db.query(
  'SELECT quantity FROM warehouse_inventory WHERE warehouse_id=$1 AND variant_id=$2',
  [wh, variant]))[0]?.quantity || 0)

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort())
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل أ', slug: 'shop-a',
  }, '')
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  cookie = setup.setCookie.split(';')[0]
  orgId = setup.data.organization.id
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions',
    { openingFloat: 0, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'ملابس' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة', categoryId: cat.data.id,
    variants: [{ sku: 'A-001', size: 'L', costPrice: 40, sellPrice: 100, quantity: 100 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
  whA = (await call('GET', '/api/warehouses')).data.items[0].id
  supplierId = (await call('POST', '/api/suppliers', { name: 'مورد' })).data.id
}, 60000)

describe('P0-1 cross-shop variant via min-quantity', () => {
  it('rejects a foreign variantId and never leaks it in inventory', async () => {
    const signup = await call('POST', '/api/auth/signup', {
      username: 'ownerb', pin: '246810', password: 'KayanTest2026',
      name: 'مالك ب', storeName: 'محل ب', slug: 'shop-b',
    }, '')
    expect(signup.status, JSON.stringify(signup.data)).toBe(201)
    const ckB = signup.setCookie.split(';')[0]
    const catB = await call('POST', '/api/categories', { name: 'سرّي' }, ckB)
    const prodB = await call('POST', '/api/products', {
      name: 'منتج سرّي', categoryId: catB.data.id,
      variants: [{ sku: 'SECRET-1', size: 'M', costPrice: 77, sellPrice: 200, quantity: 5 }],
    }, ckB)
    expect(prodB.status, JSON.stringify(prodB.data)).toBe(201)
    const foreignVariant = prodB.data.variants[0].id

    const res = await call('POST', `/api/warehouses/${whA}/min-quantity`,
      { variantId: foreignVariant, minQuantity: 3 })
    expect(res.status).toBe(404)
    const rows = await db.query(
      'SELECT 1 FROM warehouse_inventory WHERE warehouse_id=$1 AND variant_id=$2',
      [whA, foreignVariant])
    expect(rows).toHaveLength(0)

    // Defense in depth: even a pre-existing foreign row (historical data)
    // must not surface name/SKU/barcode/cost in this shop's inventory read.
    await db.query(
      `INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity, min_quantity)
       VALUES ($1,$2,0,3)`, [whA, foreignVariant])
    const inv = await call('GET', `/api/warehouses/${whA}/inventory`)
    expect(inv.status).toBe(200)
    expect(inv.data.items.some((i: any) => i.variantId === foreignVariant)).toBe(false)
    expect(JSON.stringify(inv.data)).not.toContain('SECRET-1')
    await db.query(
      'DELETE FROM warehouse_inventory WHERE warehouse_id=$1 AND variant_id=$2',
      [whA, foreignVariant])
  })
})

describe('P1-2 drawer cash is not treasury cash', () => {
  it('cash sale with an open shift lands in drawerNet, not treasuryNet', async () => {
    const before = (await call('GET', '/api/treasury')).data
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 10, warehouseId: whA }],
      paymentMethod: 'cash', paid: 1000, idempotencyKey: 'rv2-drawer-sale',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    const after = (await call('GET', '/api/treasury')).data
    expect(after.drawerNet - before.drawerNet).toBe(1000)
    expect(after.treasuryNet - before.treasuryNet).toBe(0)
    const entry = (await db.query(
      `SELECT account FROM cash_ledger WHERE reference_id=$1 AND entry_type='SALE'`,
      [sale.data.id]))[0]
    expect(entry.account).toBe('drawer')
  })
})

describe('P1-3 stocktake settles against the count snapshot', () => {
  it('pieces sold between count and approval stay sold', async () => {
    // Stock is 90 after the drawer sale. Count 82 (shortage 8), then sell 7
    // before approving: final must be 75, not back up to 82.
    const session = await call('POST', `/api/warehouses/${whA}/stocktakes`, {})
    expect(session.status, JSON.stringify(session.data)).toBe(201)
    const save = await call('PATCH', `/api/warehouse-stocktakes/${session.data.id}/items`,
      { items: [{ variantId, countedQuantity: 82 }] })
    expect(save.status, JSON.stringify(save.data)).toBe(200)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 7, warehouseId: whA }],
      paymentMethod: 'cash', paid: 700, idempotencyKey: 'rv2-stocktake-sale',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(await stockOf(whA)).toBe(83)
    const done = await call('POST', `/api/warehouse-stocktakes/${session.data.id}/complete`, {})
    expect(done.status, JSON.stringify(done.data)).toBe(200)
    expect(await stockOf(whA)).toBe(75)
    expect(done.data.items[0].difference).toBe(-8)
  })
})

describe('P1-4 purchase PATCH only voids on action=void', () => {
  it('notes-only PATCH edits notes; empty PATCH is refused; void still works', async () => {
    const buy = await call('POST', '/api/purchases', {
      supplierId, paid: 0, taxRate: 0, idempotencyKey: 'rv2-patch-buy',
      items: [{ variantId, quantity: 1, unitCost: 40, warehouseId: whA }],
    })
    expect(buy.status, JSON.stringify(buy.data)).toBe(201)
    const notes = await call('PATCH', `/api/purchases/${buy.data.id}`, { notes: 'ملحوظة' })
    expect(notes.status, JSON.stringify(notes.data)).toBe(200)
    expect(notes.data.status).toBe('completed')
    expect(notes.data.notes).toContain('ملحوظة')
    const empty = await call('PATCH', `/api/purchases/${buy.data.id}`, {})
    expect(empty.status).toBe(400)
    const still = (await db.query('SELECT status FROM purchases WHERE id=$1', [buy.data.id]))[0]
    expect(still.status).toBe('completed')
    const voided = await call('PATCH', `/api/purchases/${buy.data.id}`,
      { action: 'void', voidReason: 'إلغاء' })
    expect(voided.status, JSON.stringify(voided.data)).toBe(200)
    expect(voided.data.status).toBe('voided')
  })
})

describe('P2-8 partial transfer receipt keeps the shortage visible', () => {
  it('ship 5, receive 2 stays shipped with 3 remaining; receiving the rest completes', async () => {
    const whB = (await call('POST', '/api/warehouses', { name: 'مخزن ب', branchId })).data.id
    const created = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: whA, toWarehouseId: whB, status: 'draft',
      items: [{ variantId, quantity: 5 }],
    })
    expect(created.status, JSON.stringify(created.data)).toBe(201)
    expect((await call('PATCH', `/api/stock-transfers/${created.data.id}`,
      { action: 'ship' })).status).toBe(200)
    const partial = await call('PATCH', `/api/stock-transfers/${created.data.id}`, {
      action: 'receive', items: [{ variantId, receivedQuantity: 2 }],
    })
    expect(partial.status, JSON.stringify(partial.data)).toBe(200)
    expect(partial.data.status).toBe('shipped')
    expect(partial.data.items[0].receivedQuantity).toBe(2)
    expect(partial.data.items[0].remainingQuantity).toBe(3)
    expect(await stockOf(whB)).toBe(2)
    // Cumulative receivedQuantity: 5 total, only the extra 3 move.
    const rest = await call('PATCH', `/api/stock-transfers/${created.data.id}`, {
      action: 'receive', items: [{ variantId, receivedQuantity: 5 }],
    })
    expect(rest.status, JSON.stringify(rest.data)).toBe(200)
    expect(rest.data.status).toBe('completed')
    expect(await stockOf(whB)).toBe(5)
  })

  it('cancelling after a partial receipt returns only the unreceived remainder', async () => {
    const whB = (await call('GET', '/api/warehouses')).data.items
      .find((w: any) => w.name === 'مخزن ب').id
    const beforeA = await stockOf(whA)
    const created = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: whA, toWarehouseId: whB, status: 'draft',
      items: [{ variantId, quantity: 4 }],
    })
    await call('PATCH', `/api/stock-transfers/${created.data.id}`, { action: 'ship' })
    await call('PATCH', `/api/stock-transfers/${created.data.id}`, {
      action: 'receive', items: [{ variantId, receivedQuantity: 1 }],
    })
    const cancelled = await call('PATCH', `/api/stock-transfers/${created.data.id}`,
      { action: 'cancel' })
    expect(cancelled.status, JSON.stringify(cancelled.data)).toBe(200)
    expect(await stockOf(whA)).toBe(beforeA - 1) // 1 stayed at destination
    expect(await stockOf(whB)).toBe(6)
  })
})

describe('P2-14 recurring expenses backfill missed months after first generation', () => {
  it('months skipped while the app was unused are posted, oldest first', async () => {
    const rec = await call('POST', '/api/recurring-expenses', {
      name: 'إيجار', category: 'إيجار-rv2', amount: 10, dayOfMonth: 1,
      paymentMethod: 'card',
    })
    expect(rec.status, JSON.stringify(rec.data)).toBe(201)
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' })
      .format(new Date())
    const [y, m] = today.slice(0, 7).split('-').map(Number)
    const periodOf = (back: number) =>
      new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 7)
    // Simulate: last generated 3 months ago, app unused since.
    await db.query(
      `UPDATE recurring_expenses SET last_generated_period=$2,
         created_at=($3::date + time '12:00') AT TIME ZONE 'Africa/Cairo',
         start_date=$3::date
       WHERE id=$1`,
      [rec.data.id, periodOf(3), `${periodOf(3)}-01`])
    const gen = await call('POST', '/api/recurring-expenses/generate-due', {})
    expect(gen.status, JSON.stringify(gen.data)).toBe(200)
    const rows = await db.query(
      `SELECT period_month FROM expenses WHERE recurring_expense_id=$1
       ORDER BY period_month`, [rec.data.id])
    const periods = rows.map((r: any) => String(r.period_month).slice(0, 7))
    expect(periods).toContain(periodOf(2))
    expect(periods).toContain(periodOf(1))
    expect(periods).toContain(periodOf(0))
    // Idempotent: a second run posts nothing new.
    await call('POST', '/api/recurring-expenses/generate-due', {})
    const again = await db.query(
      'SELECT COUNT(*)::int AS n FROM expenses WHERE recurring_expense_id=$1',
      [rec.data.id])
    expect(again[0].n).toBe(rows.length)
  })

  it('a brand-new definition with an old start date still posts current month only', async () => {
    const rec = await call('POST', '/api/recurring-expenses', {
      name: 'قديم', category: 'إيجار-قديم-rv2', amount: 10, dayOfMonth: 1,
      startDate: '2025-01-01', paymentMethod: 'card',
    })
    expect(rec.status, JSON.stringify(rec.data)).toBe(201)
    const rows = await db.query(
      'SELECT COUNT(*)::int AS n FROM expenses WHERE recurring_expense_id=$1',
      [rec.data.id])
    expect(rows[0].n).toBeLessThanOrEqual(1)
  })
})

describe('ops follow-ups: store orders scoped to the branch', () => {
  it('an order fulfilled by another branch is not this branch\'s follow-up', async () => {
    const branch2 = await call('POST', '/api/branches', { code: 'B2', name: 'فرع تاني' })
    expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
    await db.query(
      `INSERT INTO online_orders(organization_id, branch_id, order_no, status,
         customer_name, customer_phone, total)
       VALUES ($1,$2,'RV2-OTHER','new','عميل فرع تاني','01012345678',100),
              ($1,$3,'RV2-MINE','new','عميل فرعي','01012345679',100)`,
      [orgId, branch2.data.id, branchId])
    const ov = await call('GET', '/api/ops-agent/overview')
    expect(ov.status, JSON.stringify(ov.data)).toBe(200)
    const nos = ov.data.followups.storeOrders.map((o: any) => o.orderNo)
    expect(nos).toContain('RV2-MINE')
    expect(nos).not.toContain('RV2-OTHER')
  })
})

describe('P2-9 warehouse reports with external VAT', () => {
  it('full return zeroes net sales and gross profit on every warehouse surface', async () => {
    const whTax = (await call('POST', '/api/warehouses',
      { name: 'مخزن ضريبة', branchId })).data.id
    const buy = await call('POST', '/api/purchases', {
      supplierId, paid: 0, taxRate: 0, idempotencyKey: 'rv2-tax-buy',
      items: [{ variantId, quantity: 10, unitCost: 40, warehouseId: whTax }],
    })
    expect(buy.status, JSON.stringify(buy.data)).toBe(201)
    for (const [k, v] of [['vatEnabled', 'true'], ['vatRate', '14'], ['vatInclusive', 'false']])
      await db.query(
        `INSERT INTO settings(organization_id, key, value) VALUES ($1,$2,$3)
         ON CONFLICT (organization_id, key) DO UPDATE SET value=$3`, [orgId, k, v])
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 10, warehouseId: whTax }],
      paymentMethod: 'cash', paid: 1140, idempotencyKey: 'rv2-tax-sale',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(Number(sale.data.total)).toBe(1140)
    const detail = await call('GET', `/api/sales/${sale.data.id}`)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'rv2-tax-return',
      items: [{ saleItemId: detail.data.items[0].id, quantity: 10 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    await db.query(
      `UPDATE settings SET value='false' WHERE organization_id=$1 AND key='vatEnabled'`,
      [orgId])

    const report = await call('GET', '/api/reports/warehouses')
    const row = report.data.warehouses.find((w: any) => w.id === whTax)
    expect(row.netSales).toBe(0)
    expect(row.grossProfit).toBe(0)

    const accounts = await call('GET', `/api/warehouses/${whTax}`)
    expect(accounts.data.accounts.salesRevenue).toBe(0)
    expect(accounts.data.accounts.grossProfit).toBe(0)

    const daily = await call('GET', `/api/warehouses/${whTax}/sales`)
    expect(daily.data.totals.netSales).toBe(0)
    expect(daily.data.totals.profit).toBe(0)
  })
})
