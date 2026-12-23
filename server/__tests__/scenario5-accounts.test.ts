// Scenario-5 accounts: NEW combinations only — mixed purchase/sale
// returns in profit + supplier statement, a return whose sale sits in an
// earlier period, backdated expense/owner cash vs treasury "today",
// supplier cash leaving the drawer, per-branch treasury isolation with a
// stock transfer, expense-type edits, party export->recreate round-trip,
// leap/empty report periods, and restoring a backup while the current
// subscription is expired. Simulation only: in-memory PGlite.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

process.env.BACKUP_SIGNING_KEY = 'scenario5-test-signing-key-0123456789abcdef'

let db: Db
let cookie = ''
let variantA = ''
let variantB = ''
let branch1 = ''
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
  try { data = JSON.parse(text) } catch { /* csv */ }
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
    name: 'المالك', storeName: 'محل سيناريو5', slug: 'scenario5-shop',
  })
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branch1 = setup.data.user.branch_id
  const shift = await call('POST', '/api/register-sessions', { openingFloat: 1000, pin: '135790' })
  expect(shift.status, JSON.stringify(shift.data)).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة س5', categoryId: cat.data.id,
    variants: [
      { sku: 'S5-A', size: 'L', costPrice: 40, sellPrice: 100, quantity: 50 },
      { sku: 'S5-B', size: 'XL', costPrice: 0, sellPrice: 100, quantity: 0 },
    ],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantA = product.data.variants[0].id
  variantB = product.data.variants[1].id
}, 60000)

describe('scenario5 mixed purchase return + sale return in profit/statement', () => {
  it('profit counts only the sale side; statement ends at the live balance', async () => {
    const sup = await call('POST', '/api/suppliers', { name: 'مورد س5', phone: '01009998877' })
    expect(sup.status, JSON.stringify(sup.data)).toBe(201)
    // 10 x 40 = 400, discount 40, tax 10% on 360 = 36, total 396, paid 196 card.
    const purchase = await call('POST', '/api/purchases', {
      supplierId: sup.data.id, discount: 40, taxRate: 10, paid: 196,
      paymentMethod: 'card', dueDate: '2027-01-15',
      items: [{ variantId: variantB, quantity: 10, unitCost: 40 }],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    expect(Number(purchase.data.total)).toBe(396)
    // Effective unit cost is net of discount: 36. Sell 3, return 1.
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: variantB, quantity: 3 }], paymentMethod: 'cash',
      paid: 300, idempotencyKey: 's5-mixed-sale',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    const saleItems = await db.query('SELECT * FROM sale_items WHERE sale_id=$1', [sale.data.id])
    const saleRet = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 's5-mixed-sret',
      items: [{ saleItemId: saleItems[0].id, quantity: 1 }],
    })
    expect(saleRet.status, JSON.stringify(saleRet.data)).toBe(201)
    // Purchase return 2 on credit: 2 x 40 x (396/400) = 79.20 off the debt.
    const purchaseItems = await db.query(
      'SELECT * FROM purchase_items WHERE purchase_id=$1', [purchase.data.id])
    const purRet = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.data.id, refundMethod: 'credit',
      idempotencyKey: 's5-mixed-pret',
      items: [{ purchaseItemId: purchaseItems[0].id, quantity: 2 }],
    })
    expect(purRet.status, JSON.stringify(purRet.data)).toBe(201)
    expect(Number(purRet.data.total)).toBe(79.2)

    const pnl = await call('GET', `/api/reports/pnl?from=${today}&to=${today}`)
    expect(pnl.data.revenue).toBe(200)
    expect(pnl.data.cogs).toBe(72)
    expect(pnl.data.grossProfit).toBe(128)

    const report = await call('GET', `/api/reports?from=${today}&to=${today}`)
    expect(report.data.totalPurchasesGross).toBe(396)
    expect(report.data.totalPurchaseReturns).toBe(79.2)
    expect(report.data.totalPurchases).toBe(316.8)
    expect(report.data.grossProfit).toBe(128)
    expect(report.data.supplierBalance).toBe(120.8)

    // Partial payment, then the statement must still land on the balance.
    const pay = await call('POST', '/api/supplier-payments', {
      supplierId: sup.data.id, amount: 20.8, method: 'card',
      idempotencyKey: 's5-mixed-pay',
    })
    expect(pay.status, JSON.stringify(pay.data)).toBe(201)
    expect(pay.data.balanceAfter).toBe(100)
    const stmt = await call('GET', `/api/suppliers/${sup.data.id}/statement`)
    expect(stmt.status, JSON.stringify(stmt.data)).toBe(200)
    expect(stmt.data.totalPurchases).toBe(396)
    expect(stmt.data.totalReturns).toBe(79.2)
    expect(stmt.data.totalPaid).toBe(216.8)
    expect(stmt.data.balance).toBe(100)
    expect(stmt.data.entries[stmt.data.entries.length - 1].balance).toBe(100)
    expect(stmt.data.openInvoices).toHaveLength(1)
    expect(stmt.data.openInvoices[0].remaining).toBe(100)
    expect(stmt.data.openInvoices[0].dueDate).toBe('2027-01-15')
    const suppliers = await call('GET', '/api/suppliers')
    const listed = (suppliers.data.items || suppliers.data)
      .find((x: any) => x.id === sup.data.id)
    expect(listed.nextDueDate).toBe('2027-01-15')
  })
})

describe('scenario5 return in a period with no sale of that variant', () => {
  it('best-selling/category/top still show the negative return, like PnL', async () => {
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: variantA, quantity: 1 }], paymentMethod: 'cash',
      paid: 100, idempotencyKey: 's5-cross-sale',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    const items = await db.query('SELECT * FROM sale_items WHERE sale_id=$1', [sale.data.id])
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 's5-cross-ret',
      items: [{ saleItemId: items[0].id, quantity: 1 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    // Sale belonged to March 1, the return lands March 10 (legacy import
    // shape): the March-10 report must agree with itself everywhere.
    await db.query(`UPDATE sales SET legacy_date='2026-03-01' WHERE id=$1`, [sale.data.id])
    await db.query(`UPDATE sale_returns SET legacy_date='2026-03-10' WHERE id=$1`, [ret.data.id])

    const pnl = await call('GET', '/api/reports/pnl?from=2026-03-10&to=2026-03-10')
    expect(pnl.data.revenue).toBe(-100)
    expect(pnl.data.grossProfit).toBe(-60)

    const report = await call('GET', '/api/reports?from=2026-03-10&to=2026-03-10')
    expect(report.data.grossProfit).toBe(-60)
    const best = report.data.bestSelling.find((x: any) => x.sku === 'S5-A')
    expect(best, JSON.stringify(report.data.bestSelling)).toBeTruthy()
    expect(best.qty).toBe(-1)
    expect(best.revenue).toBe(-100)
    expect(best.profit).toBe(-60)
    const cat = report.data.salesByCategory.find((x: any) => x.name === 'بيجامات')
    expect(cat?.value).toBe(-100)

    const dash = await call('GET', '/api/dashboard/stats?from=2026-03-10&to=2026-03-10')
    expect(dash.data.periodGrossProfit).toBe(-60)
    const top = dash.data.topProducts.find((x: any) => x.sku === 'S5-A')
    expect(top, JSON.stringify(dash.data.topProducts)).toBeTruthy()
    expect(top.qty).toBe(-1)
    expect(top.profit).toBe(-60)
  })
})

describe('scenario5 backdated expense and owner cash', () => {
  it('treasury "today" ignores them; their own period and balance see them', async () => {
    const before = await call('GET', '/api/treasury')
    const ownerIn = await call('POST', '/api/owner-transactions', {
      type: 'contribution', amount: 500, date: '2026-01-10', paymentMethod: 'cash',
    })
    expect(ownerIn.status, JSON.stringify(ownerIn.data)).toBe(201)
    const expense = await call('POST', '/api/expenses', {
      category: 'مصروف مؤرخ س5', amount: 120, date: '2026-01-11',
      expenseType: 'operating', paymentMethod: 'cash',
      idempotencyKey: 's5-backdated-exp',
    })
    expect(expense.status, JSON.stringify(expense.data)).toBe(201)

    const after = await call('GET', '/api/treasury')
    expect(after.data.balance).toBe(before.data.balance + 380)
    expect(after.data.todayIn).toBe(before.data.todayIn)
    expect(after.data.todayOut).toBe(before.data.todayOut)

    const pnl = await call('GET', '/api/reports/pnl?from=2026-01-01&to=2026-01-31')
    const row = pnl.data.expensesByCategory.find((x: any) => x.category === 'مصروف مؤرخ س5')
    expect(row?.total).toBe(120)
    const owner = await call('GET', '/api/owner-transactions')
    const mine = owner.data.items.find((x: any) => x.id === ownerIn.data.id)
    expect(mine.date).toBe('2026-01-10')
    const expenses = await call('GET', '/api/expenses?from=2026-01-01&to=2026-01-31')
    const listedExpense = expenses.data.items.find((x: any) => x.id === expense.data.id)
    expect(listedExpense.date).toBe('2026-01-11')
  })
})

describe('scenario5 supplier cash leaving the drawer', () => {
  it('purchase cash and supplier payment ask before overdrawing the drawer', async () => {
    const sup = await call('POST', '/api/suppliers', { name: 'مورد درج س5' })
    expect(sup.status).toBe(201)
    // Drawer holds float 1000 + 300 sale - 100 return - 100 cross return
    // = 1100. A 5000 cash purchase must not silently empty it past zero.
    const purchase = await call('POST', '/api/purchases', {
      supplierId: sup.data.id, paid: 5000, paymentMethod: 'cash',
      items: [{ variantId: variantB, quantity: 125, unitCost: 40 }],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(409)
    expect(purchase.data.code).toBe('CASH_OVERDRAFT_CONFIRM')
    const purchases = await db.query(
      'SELECT COUNT(*)::int AS n FROM purchases WHERE supplier_id=$1', [sup.data.id])
    expect(purchases[0].n).toBe(0)

    const credit = await call('POST', '/api/purchases', {
      supplierId: sup.data.id, paid: 0, paymentMethod: 'cash',
      items: [{ variantId: variantB, quantity: 50, unitCost: 40 }],
    })
    expect(credit.status, JSON.stringify(credit.data)).toBe(201)
    const pay = await call('POST', '/api/supplier-payments', {
      supplierId: sup.data.id, amount: 1500, method: 'cash',
      idempotencyKey: 's5-drawer-pay',
    })
    expect(pay.status, JSON.stringify(pay.data)).toBe(409)
    expect(pay.data.code).toBe('CASH_OVERDRAFT_CONFIRM')
    const bal = await db.query('SELECT balance FROM suppliers WHERE id=$1', [sup.data.id])
    expect(Number(bal[0].balance)).toBe(2000)

    const confirmed = await call('POST', '/api/supplier-payments', {
      supplierId: sup.data.id, amount: 1500, method: 'cash',
      idempotencyKey: 's5-drawer-pay', confirmOverdraft: true,
    })
    expect(confirmed.status, JSON.stringify(confirmed.data)).toBe(201)
    expect(confirmed.data.overdraft).toBeGreaterThan(0)
    expect(confirmed.data.balanceAfter).toBe(500)
  })
})

describe('scenario5 per-branch treasury isolation', () => {
  it('branch 2 spends only its own safe; stock transfer moves no cash', async () => {
    const branch2 = await call('POST', '/api/branches', { code: 'S5B2', name: 'فرع س5 الثاني' })
    expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
    const b2 = branch2.data.id
    const ownerIn = await call('POST', '/api/owner-transactions', {
      type: 'contribution', amount: 700, date: today, paymentMethod: 'cash', branchId: b2,
    })
    expect(ownerIn.status, JSON.stringify(ownerIn.data)).toBe(201)
    const expense = await call('POST', '/api/expenses', {
      category: 'فرع تاني س5', amount: 200, date: today, expenseType: 'operating',
      paymentMethod: 'cash', branchId: b2, idempotencyKey: 's5-b2-exp',
    })
    expect(expense.status, JSON.stringify(expense.data)).toBe(201)
    // Branch 1's safe is separate money: 600 more than branch 2's 500 asks.
    const tooMuch = await call('POST', '/api/expenses', {
      category: 'فرع تاني س5', amount: 600, date: today, expenseType: 'operating',
      paymentMethod: 'cash', branchId: b2, idempotencyKey: 's5-b2-exp2',
    })
    expect(tooMuch.status, JSON.stringify(tooMuch.data)).toBe(409)
    expect(tooMuch.data.code).toBe('CASH_OVERDRAFT_CONFIRM')
    expect(tooMuch.data.available).toBe(500)

    const t1Before = await call('GET', '/api/treasury')
    const transfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: branch1, toBranchId: b2,
      items: [{ variantId: variantB, quantity: 1 }],
      idempotencyKey: 's5-stock-transfer',
    })
    expect(transfer.status, JSON.stringify(transfer.data)).toBe(201)
    const t2 = await call('GET', `/api/treasury?branchId=${b2}`)
    expect(t2.data.treasuryNet).toBe(500)
    expect(t2.data.balance).toBe(500)
    const t1After = await call('GET', '/api/treasury')
    expect(t1After.data.balance).toBe(t1Before.data.balance)

    const summary = await call('GET', `/api/reports/branches-summary?from=${today}&to=${today}`)
    expect(summary.status, JSON.stringify(summary.data)).toBe(200)
    const row2 = summary.data.branches.find((x: any) => x.id === b2)
    expect(row2.expensesTotal).toBe(200)
    expect(summary.data.totals.expensesTotal)
      .toBe(summary.data.branches.reduce((s: number, x: any) => s + x.expensesTotal, 0))
    expect(summary.data.totals.netSales)
      .toBe(summary.data.branches.reduce((s: number, x: any) => s + x.netSales, 0))
  })
})

describe('scenario5 expense type edit', () => {
  it('operating<->fixed really moves in PnL; shift relabel is refused openly', async () => {
    const expense = await call('POST', '/api/expenses', {
      category: 'نوع مصروف س5', amount: 50, date: today, expenseType: 'operating',
      paymentMethod: 'card', idempotencyKey: 's5-type-exp',
    })
    expect(expense.status, JSON.stringify(expense.data)).toBe(201)
    const pnlBefore = await call('GET', `/api/reports/pnl?from=${today}&to=${today}`)
    const patch = await call('PATCH', `/api/expenses/${expense.data.id}`, {
      expenseType: 'fixed',
    })
    expect(patch.status, JSON.stringify(patch.data)).toBe(200)
    const pnlAfter = await call('GET', `/api/reports/pnl?from=${today}&to=${today}`)
    expect(pnlAfter.data.fixedExpenses).toBe(pnlBefore.data.fixedExpenses + 50)
    expect(pnlAfter.data.operatingExpenses).toBe(pnlBefore.data.operatingExpenses - 50)
    expect(pnlAfter.data.totalExpenses).toBe(pnlBefore.data.totalExpenses)

    const toShift = await call('PATCH', `/api/expenses/${expense.data.id}`, {
      expenseType: 'shift',
    })
    expect(toShift.status, JSON.stringify(toShift.data)).toBe(409)
    const rows = await db.query('SELECT expense_type FROM expenses WHERE id=$1', [expense.data.id])
    expect(rows[0].expense_type).toBe('fixed')
  })
})

describe('scenario5 party export -> recreate round-trip', () => {
  it('same phone never splits a customer or supplier into two balances', async () => {
    const customer = await call('POST', '/api/customers', {
      name: 'عميل س5', phone: '01001234567', marketingConsent: true,
    })
    expect(customer.status, JSON.stringify(customer.data)).toBe(201)
    const exported = await call('GET', '/api/customers/export.csv')
    expect(exported.status).toBe(200)
    expect(exported.text).toContain('01001234567')
    const recreated = await call('POST', '/api/customers', {
      name: 'عميل س5 نسخة', phone: '+201001234567',
    })
    expect(recreated.status, JSON.stringify(recreated.data)).toBe(200)
    expect(recreated.data.duplicate).toBe(true)
    expect(recreated.data.id).toBe(customer.data.id)

    const supplier = await call('POST', '/api/suppliers', {
      name: 'مورد دائري س5', phone: '+201001234568',
    })
    expect(supplier.status, JSON.stringify(supplier.data)).toBe(201)
    const supplierAgain = await call('POST', '/api/suppliers', {
      name: 'مورد دائري س5 نسخة', phone: '01001234568',
    })
    expect(supplierAgain.status, JSON.stringify(supplierAgain.data)).toBe(200)
    expect(supplierAgain.data.duplicate).toBe(true)
    expect(supplierAgain.data.id).toBe(supplier.data.id)
    const count = await db.query(
      `SELECT COUNT(*)::int AS n FROM suppliers WHERE name LIKE 'مورد دائري س5%'`)
    expect(count[0].n).toBe(1)

    const other = await call('POST', '/api/suppliers', { name: 'مورد آخر س5', phone: '01007776655' })
    expect(other.status).toBe(201)
    const steal = await call('PATCH', `/api/suppliers/${other.data.id}`, {
      phone: '01001234568',
    })
    expect(steal.status, JSON.stringify(steal.data)).toBe(409)
  })
})

describe('scenario5 leap and empty report periods', () => {
  it('Feb 29 is one real empty day; Feb 29 in a non-leap year is refused', async () => {
    const report = await call('GET', '/api/reports?from=2024-02-29&to=2024-02-29')
    expect(report.status, JSON.stringify(report.data)).toBe(200)
    expect(report.data.salesCount).toBe(0)
    expect(report.data.netSales).toBe(0)
    expect(report.data.grossProfit).toBe(0)
    expect(report.data.dailyTrend).toHaveLength(1)
    expect(report.data.dailyTrend[0].date).toBe('2024-02-29')

    const span = await call('GET', '/api/reports?from=2024-02-28&to=2024-03-01')
    expect(span.data.dailyTrend.map((x: any) => x.date))
      .toEqual(['2024-02-28', '2024-02-29', '2024-03-01'])

    const pnl = await call('GET', '/api/reports/pnl?from=2024-02-29&to=2024-02-29')
    expect(pnl.status).toBe(200)
    expect(pnl.data.revenue).toBe(0)
    expect(pnl.data.grossMargin).toBe(0)
    expect(pnl.data.netMargin).toBe(0)

    for (const p of ['/api/reports?from=2023-02-29&to=2023-02-29',
      '/api/reports/pnl?from=2023-02-29&to=2023-03-01',
      '/api/dashboard/stats?from=2024-02-30&to=2024-03-01']) {
      const bad = await call('GET', p)
      expect(bad.status, p).toBe(400)
    }
  })
})

describe('scenario5 backup restore vs expired subscription', () => {
  it('expired subscription blocks restore and is never resurrected by it', async () => {
    const exported = await call('GET', '/api/backups/export')
    expect(exported.status, JSON.stringify(exported.data)).toBe(200)
    expect(exported.data.tables.subscriptions).toBeUndefined()
    const marker = await call('POST', '/api/expenses', {
      category: 'علامة استعادة س5', amount: 10, date: today,
      expenseType: 'operating', paymentMethod: 'card',
      idempotencyKey: 's5-restore-marker',
    })
    expect(marker.status, JSON.stringify(marker.data)).toBe(201)

    await db.query(
      `UPDATE subscriptions SET status='expired',
         trial_ends_at = now() - interval '1 day',
         current_period_end = now() - interval '1 day'`)
    const blocked = await call('POST', '/api/backups/restore',
      { confirm: 'RESTORE', backup: exported.data })
    expect(blocked.status, JSON.stringify(blocked.data)).toBe(402)
    const stillThere = await db.query(
      'SELECT COUNT(*)::int AS n FROM expenses WHERE id=$1', [marker.data.id])
    expect(stillThere[0].n).toBe(1)
    const subAfterBlock = await db.query('SELECT status FROM subscriptions')
    expect(subAfterBlock[0].status).toBe('expired')

    // Reactivated by billing (outside the backup): restore now works and
    // leaves the live subscription exactly as billing set it.
    await db.query(
      `UPDATE subscriptions SET status='active',
         current_period_end = now() + interval '30 days'`)
    const restored = await call('POST', '/api/backups/restore',
      { confirm: 'RESTORE', backup: exported.data })
    expect(restored.status, JSON.stringify(restored.data)).toBe(200)
    const markerGone = await db.query(
      'SELECT COUNT(*)::int AS n FROM expenses WHERE id=$1', [marker.data.id])
    expect(markerGone[0].n).toBe(0)
    const subAfterRestore = await db.query(
      `SELECT status, current_period_end > now() + interval '29 days' AS fresh
       FROM subscriptions`)
    expect(subAfterRestore[0].status).toBe('active')
    expect(subAfterRestore[0].fresh).toBe(true)
  })
})
