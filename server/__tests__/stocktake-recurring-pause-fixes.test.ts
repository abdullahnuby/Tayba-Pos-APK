// Follow-up to Claude's review of the review-#2 fixes (2026-12-26):
// 1) Warehouse stocktake double-counted movements that happened BEFORE the
//    count was saved: expected_quantity was the session-opening snapshot,
//    so opening 100, selling 7, counting 93 settled 93-100=-7 -> 86.
//    The count must settle against the book quantity AT COUNT TIME, while
//    movements after the count (before approval) stay moved.
// 2) A recurring expense paused for months backfilled the paused months on
//    resume (P2-14 backfill). Paused months must never post; months missed
//    while ACTIVE still backfill.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let branchId = ''
let whA = ''
let whB = ''
let supplierId = ''
const variant: Record<string, string> = {}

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

async function call(method: string, p: string, body?: any) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie && !cookie) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data }
}

const stockOf = async (wh: string, v: string) => Number((await db.query(
  'SELECT quantity FROM warehouse_inventory WHERE warehouse_id=$1 AND variant_id=$2',
  [wh, v]))[0]?.quantity || 0)

const sell = async (v: string, quantity: number, key: string) => {
  const sale = await call('POST', '/api/sales', {
    items: [{ variantId: v, quantity, warehouseId: whA }],
    paymentMethod: 'cash', paid: quantity * 100, idempotencyKey: key,
  })
  expect(sale.status, JSON.stringify(sale.data)).toBe(201)
  return sale
}

const openSession = async () => {
  const session = await call('POST', `/api/warehouses/${whA}/stocktakes`, {})
  expect(session.status, JSON.stringify(session.data)).toBe(201)
  return session.data.id as string
}

const saveCount = async (sessionId: string, v: string, countedQuantity: number) => {
  const save = await call('PATCH', `/api/warehouse-stocktakes/${sessionId}/items`,
    { items: [{ variantId: v, countedQuantity }] })
  expect(save.status, JSON.stringify(save.data)).toBe(200)
}

const complete = async (sessionId: string) => {
  const done = await call('POST', `/api/warehouse-stocktakes/${sessionId}/complete`, {})
  expect(done.status, JSON.stringify(done.data)).toBe(200)
  return done.data
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort())
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل الجرد', slug: 'stocktake-pause-shop',
  })
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions',
    { openingFloat: 0, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'ملابس' })
  const keys = ['saleBefore', 'saleAfter', 'purchaseAfter', 'transferAfter',
    'recount', 'purchaseBefore']
  const product = await call('POST', '/api/products', {
    name: 'بيجامة', categoryId: cat.data.id,
    variants: keys.map((k, i) => ({
      sku: `ST-${i + 1}`, size: k, costPrice: 40, sellPrice: 100, quantity: 100,
    })),
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  keys.forEach((k, i) => { variant[k] = product.data.variants[i].id })
  whA = (await call('GET', '/api/warehouses')).data.items[0].id
  whB = (await call('POST', '/api/warehouses', { name: 'مخزن ب', branchId })).data.id
  supplierId = (await call('POST', '/api/suppliers', { name: 'مورد' })).data.id
  for (const k of keys) expect(await stockOf(whA, variant[k])).toBe(100)
}, 60000)

describe('stocktake settles against book quantity at count time', () => {
  it('sale BEFORE the count is not subtracted twice (100 -7 sold, count 93 -> 93)', async () => {
    const sessionId = await openSession() // opening snapshot: 100
    await sell(variant.saleBefore, 7, 'st-sale-before')
    expect(await stockOf(whA, variant.saleBefore)).toBe(93)
    await saveCount(sessionId, variant.saleBefore, 93)
    const done = await complete(sessionId)
    expect(done.items[0].difference).toBe(0)
    expect(await stockOf(whA, variant.saleBefore)).toBe(93)
  })

  it('sale AFTER the count stays sold, even when the UI re-saves the same count on complete', async () => {
    const sessionId = await openSession()
    await saveCount(sessionId, variant.saleAfter, 92) // shortage 8 vs book 100
    await sell(variant.saleAfter, 7, 'st-sale-after')
    expect(await stockOf(whA, variant.saleAfter)).toBe(93)
    // warehouses-section complete() re-PATCHes the typed counts first.
    await saveCount(sessionId, variant.saleAfter, 92)
    const done = await complete(sessionId)
    expect(done.items[0].difference).toBe(-8)
    expect(await stockOf(whA, variant.saleAfter)).toBe(85)
  })

  it('purchase between count and approval stays received', async () => {
    const sessionId = await openSession()
    await saveCount(sessionId, variant.purchaseAfter, 95) // shortage 5
    const buy = await call('POST', '/api/purchases', {
      supplierId, paid: 0, taxRate: 0, idempotencyKey: 'st-buy-after',
      items: [{ variantId: variant.purchaseAfter, quantity: 10, unitCost: 40, warehouseId: whA }],
    })
    expect(buy.status, JSON.stringify(buy.data)).toBe(201)
    expect(await stockOf(whA, variant.purchaseAfter)).toBe(110)
    const done = await complete(sessionId)
    expect(done.items[0].difference).toBe(-5)
    expect(await stockOf(whA, variant.purchaseAfter)).toBe(105)
  })

  it('transfer out between count and approval stays transferred', async () => {
    const sessionId = await openSession()
    await saveCount(sessionId, variant.transferAfter, 98) // shortage 2
    const created = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: whA, toWarehouseId: whB, status: 'draft',
      items: [{ variantId: variant.transferAfter, quantity: 10 }],
    })
    expect(created.status, JSON.stringify(created.data)).toBe(201)
    expect((await call('PATCH', `/api/stock-transfers/${created.data.id}`,
      { action: 'ship' })).status).toBe(200)
    expect(await stockOf(whA, variant.transferAfter)).toBe(90)
    const done = await complete(sessionId)
    expect(done.items[0].difference).toBe(-2)
    expect(await stockOf(whA, variant.transferAfter)).toBe(88)
  })

  it('purchase BEFORE the count is not added twice (100 +10 bought, count 110 -> 110)', async () => {
    const sessionId = await openSession()
    const buy = await call('POST', '/api/purchases', {
      supplierId, paid: 0, taxRate: 0, idempotencyKey: 'st-buy-before',
      items: [{ variantId: variant.purchaseBefore, quantity: 10, unitCost: 40, warehouseId: whA }],
    })
    expect(buy.status, JSON.stringify(buy.data)).toBe(201)
    await saveCount(sessionId, variant.purchaseBefore, 110)
    const done = await complete(sessionId)
    expect(done.items[0].difference).toBe(0)
    expect(await stockOf(whA, variant.purchaseBefore)).toBe(110)
  })

  it('a changed count is a recount against the book quantity then', async () => {
    const sessionId = await openSession()
    await saveCount(sessionId, variant.recount, 100)
    await sell(variant.recount, 7, 'st-recount-sale')
    await saveCount(sessionId, variant.recount, 93) // recount after the sale
    const done = await complete(sessionId)
    expect(done.items[0].difference).toBe(0)
    expect(await stockOf(whA, variant.recount)).toBe(93)
  })
})

describe('recurring expense pause/resume', () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' })
    .format(new Date())
  const [y, m] = today.slice(0, 7).split('-').map(Number)
  const periodOf = (back: number) =>
    new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 7)
  const periodsOf = async (id: string) => (await db.query(
    `SELECT period_month FROM expenses WHERE recurring_expense_id=$1
     ORDER BY period_month`, [id]))
    .map((r: any) => String(r.period_month).slice(0, 7))

  // Create a definition, then rewind it to a known generated state with no
  // posted expenses, so the timeline below is fully simulated.
  const makeRecurring = async (name: string, dayOfMonth: number, lastGeneratedBack: number) => {
    const rec = await call('POST', '/api/recurring-expenses', {
      name, category: `ثابت-${name}`, amount: 10, dayOfMonth, paymentMethod: 'card',
    })
    expect(rec.status, JSON.stringify(rec.data)).toBe(201)
    await db.query('DELETE FROM expenses WHERE recurring_expense_id=$1', [rec.data.id])
    await db.query(
      `UPDATE recurring_expenses SET last_generated_period=$2,
         created_at=($3::date + time '12:00') AT TIME ZONE 'Africa/Cairo',
         start_date=$3::date
       WHERE id=$1`,
      [rec.data.id, periodOf(lastGeneratedBack), `${periodOf(lastGeneratedBack)}-01`])
    return rec.data.id as string
  }

  const toggle = async (id: string, active: boolean) => {
    const res = await call('POST', `/api/recurring-expenses/${id}/toggle`, { active })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    return res
  }

  it('months paused never post on resume; active-missed months still do', async () => {
    // Generated through periodOf(4). Active-missed: periodOf(3) and
    // periodOf(2) (due on the 1st, paused on the 15th). Paused month:
    // periodOf(1). Resume now: current month posts, periodOf(1) never does.
    const id = await makeRecurring('إيجار-إيقاف', 1, 4)
    await toggle(id, false)
    await db.query(
      `UPDATE recurring_expenses
       SET updated_at=($2::date + time '12:00') AT TIME ZONE 'Africa/Cairo'
       WHERE id=$1`, [id, `${periodOf(2)}-15`])
    await toggle(id, false) // repeated off must not move the pause start
    await toggle(id, true)
    const gen = await call('POST', '/api/recurring-expenses/generate-due', {})
    expect(gen.status, JSON.stringify(gen.data)).toBe(200)
    expect(await periodsOf(id)).toEqual([periodOf(3), periodOf(2), periodOf(0)])
  })

  it('pausing before the due day skips that month and the next paused ones', async () => {
    // Generated through periodOf(3); paused on the 10th of periodOf(2)
    // with due day 28, so periodOf(2) and periodOf(1) are paused months.
    const id = await makeRecurring('اشتراك-إيقاف', 28, 3)
    await toggle(id, false)
    await db.query(
      `UPDATE recurring_expenses
       SET updated_at=($2::date + time '12:00') AT TIME ZONE 'Africa/Cairo'
       WHERE id=$1`, [id, `${periodOf(2)}-10`])
    await toggle(id, true)
    await call('POST', '/api/recurring-expenses/generate-due', {})
    const periods = await periodsOf(id)
    expect(periods).not.toContain(periodOf(2))
    expect(periods).not.toContain(periodOf(1))
    // Current month posts only if its due day (28th) has arrived.
    expect(periods).toEqual(Number(today.slice(8, 10)) >= 28 ? [periodOf(0)] : [])
  })

  it('toggling on an already-active expense does not skip missed months (P2-14 guard)', async () => {
    const id = await makeRecurring('إيجار-نشط', 1, 2)
    await toggle(id, true) // already active: no pause ever happened
    await call('POST', '/api/recurring-expenses/generate-due', {})
    expect(await periodsOf(id)).toEqual([periodOf(1), periodOf(0)])
  })

  it('pause and resume inside the same month still posts that month', async () => {
    const id = await makeRecurring('إيجار-نفس-الشهر', 1, 1)
    await toggle(id, false)
    await toggle(id, true)
    await call('POST', '/api/recurring-expenses/generate-due', {})
    expect(await periodsOf(id)).toEqual([periodOf(0)])
  })
})
