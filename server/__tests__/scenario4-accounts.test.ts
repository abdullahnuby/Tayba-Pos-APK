// Scenario-4 accounts: reports/accounting/treasury/import-export/backup
// in NEW combinations (exclusive-VAT sale + partial return across every
// report, multi-month budget vs actual, backup restore + expense
// idempotency retry, product export->import round-trip of online
// visibility/image + unknown units, recurring toggle with a string).
// Simulation only: in-memory PGlite, no real shop data, no publishing.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

process.env.BACKUP_SIGNING_KEY = 'scenario4-test-signing-key-0123456789abcdef'

let db: Db
let cookie = ''
let variantId = ''
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })

function wrap(pg: PGlite): Db {
  const self: Db = {
    async query(sql, params = []) {
      const res = await pg.query(sql, params as any[])
      return res.rows as any[]
    },
    async tx(fn) {
      await pg.exec('BEGIN')
      try { const out = await fn(self); await pg.exec('COMMIT'); return out }
      catch (e) { await pg.exec('ROLLBACK'); throw e }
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
  if (setCookie) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* csv/xlsx */ }
  return { status: res.status, data, text }
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو4', slug: 'scenario4-shop',
  })
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  const shift = await call('POST', '/api/register-sessions', { openingFloat: 1000, pin: '135790' })
  expect(shift.status, JSON.stringify(shift.data)).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة س4', categoryId: cat.data.id, onlineVisible: true,
    image: 'https://example.com/s4.jpg',
    variants: [{ sku: 'S4-001', size: 'L', costPrice: 40, sellPrice: 100, quantity: 20 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
}, 60000)

describe('scenario4 exclusive VAT + partial return in every report', () => {
  it('revenue/profit/tax are net of the returned tax share, not double-subtracted', async () => {
    await call('POST', '/api/store-settings', { settings: {
      vatEnabled: 'true', vatRate: '14', vatInclusive: 'false' } })
    // 2 x 100 + 14% exclusive VAT = 228 collected, tax 28.
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 2 }], paymentMethod: 'cash',
      paid: 228, idempotencyKey: 's4-vat-sale',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(Number(sale.data.total)).toBe(228)
    const items = await db.query('SELECT * FROM sale_items WHERE sale_id=$1', [sale.data.id])
    // Return 1 piece: refund 114 (100 goods + 14 tax).
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 's4-vat-ret',
      items: [{ saleItemId: items[0].id, quantity: 1 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    expect(Number(ret.data.total)).toBe(114)
    await call('POST', '/api/store-settings', { settings: { vatEnabled: 'false' } })

    // Kept: 100 ex-tax revenue, 14 tax held, COGS 40, gross profit 60.
    const pnl = await call('GET', `/api/reports/pnl?from=${today}&to=${today}`)
    expect(pnl.data.revenue).toBe(100)
    expect(pnl.data.taxCollected).toBe(14)
    expect(pnl.data.cogs).toBe(40)
    expect(pnl.data.grossProfit).toBe(60)

    const report = await call('GET', `/api/reports?from=${today}&to=${today}`)
    expect(report.data.netSales).toBe(100)
    expect(report.data.taxTotal).toBe(14)
    expect(report.data.grossProfit).toBe(60)
    const best = report.data.bestSelling.find((x: any) => x.sku === 'S4-001')
    expect(best.qty).toBe(1)
    expect(best.revenue).toBe(100)
    expect(best.profit).toBe(60)
    const trend = report.data.dailyTrend.find((x: any) => x.date === today)
    expect(trend.profit).toBe(60)

    const dash = await call('GET', `/api/dashboard/stats?from=${today}&to=${today}`)
    expect(dash.data.periodGrossProfit).toBe(60)
    const top = dash.data.topProducts.find((x: any) => x.sku === 'S4-001')
    expect(top.revenue).toBe(100)
    expect(top.profit).toBe(60)
  })
})

describe('scenario4 budget vs actual across months', () => {
  it('a period spanning two months sums both budgets and counts only in-period actuals', async () => {
    for (const [periodMonth, plannedAmount] of [['2026-01', 1000], ['2026-02', 2000]] as const) {
      const b = await call('POST', '/api/budgets', {
        periodMonth, category: 'ميزانية س4', plannedAmount })
      expect(b.status, JSON.stringify(b.data)).toBe(200)
    }
    // In-period actuals: Jan 20 (100) + Feb 10 (200). Out of period but in
    // a budgeted month: Jan 5 (50, before from) + Feb 20 (70, after to).
    for (const [date, amount] of [['2026-01-05', 50], ['2026-01-20', 100],
      ['2026-02-10', 200], ['2026-02-20', 70]] as const) {
      const e = await call('POST', '/api/expenses', {
        category: 'ميزانية س4', amount, date, expenseType: 'operating',
        paymentMethod: 'card' })
      expect(e.status, JSON.stringify(e.data)).toBe(201)
    }
    const pnl = await call('GET', '/api/reports/pnl?from=2026-01-15&to=2026-02-15')
    const row = pnl.data.budgetVsActual.find((x: any) => x.category === 'ميزانية س4')
    expect(row).toBeTruthy()
    expect(row.planned).toBe(3000)
    expect(row.actual).toBe(300)
    expect(row.variance).toBe(2700)
  })
  it('an impossible budget month or amount is refused, not stored dead', async () => {
    for (const body of [
      { periodMonth: '2026-13', category: 'ميزانية س4', plannedAmount: 100 },
      { periodMonth: '2026-00', category: 'ميزانية س4', plannedAmount: 100 },
      { periodMonth: '2026-03', category: 'ميزانية س4', plannedAmount: -5 },
      { periodMonth: '2026-03', category: 'ميزانية س4', plannedAmount: 'abc' },
    ]) {
      const b = await call('POST', '/api/budgets', body)
      expect(b.status, JSON.stringify(body)).toBe(400)
    }
  })
})

describe('scenario4 product export/import round-trip', () => {
  it('online visibility and image survive export -> import as a new SKU', async () => {
    const exp = await call('GET', '/api/products/export')
    expect(exp.status).toBe(200)
    const row = exp.data.items.find((x: any) => x.SKU === 'S4-001')
    expect(row).toBeTruthy()
    // Re-import the exported row under a new SKU/barcode (a copied sheet):
    // what the export carried must come back, not silently go offline.
    const imp = await call('POST', '/api/products/import', {
      mode: 'update', updateQuantities: false,
      rows: [{
        productName: 'بيجامة س4 نسخة', categoryName: row['التصنيف'], sku: 'S4-002',
        barcode: 'S4-BC-002', size: 'XL', costPrice: row['سعر التكلفة'],
        sellPrice: row['سعر البيع'], quantity: 0,
        onlineVisible: row['ظاهر في المتجر'], image: row['رابط الصورة'],
      }],
    })
    expect(imp.status, JSON.stringify(imp.data)).toBe(200)
    expect(imp.data.created).toBe(1)
    const saved = (await db.query(
      `SELECT pr.online_visible, pr.image FROM products pr
       JOIN product_variants v ON v.product_id = pr.id WHERE v.sku = 'S4-002'`))[0]
    expect(saved.online_visible).toBe(true)
    expect(saved.image).toBe('https://example.com/s4.jpg')
  })
  it('an unknown unit in an import row is reported, not stored', async () => {
    const imp = await call('POST', '/api/products/import', {
      mode: 'update', updateQuantities: false,
      rows: [{
        productName: 'صنف وحدة غلط', categoryName: 'بيجامات', sku: 'S4-BADUNIT',
        costPrice: 10, sellPrice: 20, quantity: 1, baseUnit: 'banana',
        saleUnit: 'dozen', saleUnitFactor: 12,
      }],
    })
    expect(imp.status, JSON.stringify(imp.data)).toBe(200)
    expect(imp.data.created).toBe(0)
    expect(imp.data.errors).toHaveLength(1)
    const saved = await db.query(
      `SELECT 1 FROM product_variants WHERE sku = 'S4-BADUNIT'`)
    expect(saved).toHaveLength(0)
  })
})

describe('scenario4 recurring toggle typing', () => {
  it('active:"false" (string) never switches a paused expense back on', async () => {
    const rec = await call('POST', '/api/recurring-expenses', {
      name: 'اشتراك س4', category: 'اتصالات وإنترنت', amount: 10,
      dayOfMonth: 28, paymentMethod: 'card', startDate: '2999-01-01',
    })
    expect(rec.status, JSON.stringify(rec.data)).toBe(201)
    const off = await call('POST', `/api/recurring-expenses/${rec.data.id}/toggle`,
      { active: false })
    expect(off.status).toBe(200)
    expect(off.data.active).toBe(0)
    const bad = await call('POST', `/api/recurring-expenses/${rec.data.id}/toggle`,
      { active: 'false' })
    expect(bad.status).toBe(400)
    const rows = await db.query(
      'SELECT active FROM recurring_expenses WHERE id=$1', [rec.data.id])
    expect(rows[0].active).toBe(false)
  })
})

describe('scenario4 backup restore + expense idempotency', () => {
  it('retrying the same expense key after a restore answers duplicate, treasury moves once', async () => {
    const ownerIn = await call('POST', '/api/owner-transactions', {
      type: 'contribution', amount: 1000, date: today, paymentMethod: 'cash' })
    expect(ownerIn.status, JSON.stringify(ownerIn.data)).toBe(201)
    const expense = await call('POST', '/api/expenses', {
      category: 'نقل وشحن', amount: 100, date: today, expenseType: 'operating',
      paymentMethod: 'cash', idempotencyKey: 's4-exp-key-1' })
    expect(expense.status, JSON.stringify(expense.data)).toBe(201)
    const treasuryBefore = await call('GET', '/api/treasury')

    const exp = await call('GET', '/api/backups/export')
    expect(exp.status, JSON.stringify(exp.data)).toBe(200)
    const backed = exp.data.tables.expenses.find(
      (x: any) => x.id === expense.data.id)
    expect(backed?.idempotency_key).toBe('s4-exp-key-1')

    const restore = await call('POST', '/api/backups/restore',
      { confirm: 'RESTORE', backup: exp.data })
    expect(restore.status, JSON.stringify(restore.data)).toBe(200)

    const retry = await call('POST', '/api/expenses', {
      category: 'نقل وشحن', amount: 100, date: today, expenseType: 'operating',
      paymentMethod: 'cash', idempotencyKey: 's4-exp-key-1' })
    expect(retry.status, JSON.stringify(retry.data)).toBe(200)
    expect(retry.data.duplicate).toBe(true)
    const treasuryAfter = await call('GET', '/api/treasury')
    expect(treasuryAfter.data.balance).toBe(treasuryBefore.data.balance)
    const rows = await db.query(
      `SELECT COUNT(*)::int AS n FROM expenses WHERE idempotency_key = 's4-exp-key-1'`)
    expect(rows[0].n).toBe(1)
  })
})
