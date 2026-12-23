// Accounts package regression tests (2026-12-23 full-test report items
// 11-16 + supplier/tax/export mediums) against real Postgres (PGlite).
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let variantId = ''
let supplierId = ''
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })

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
  try { data = JSON.parse(text) } catch { /* csv/xlsx */ }
  return { status: res.status, data, text, headers: res.headers }
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of ['0001_init.sql','0002_legacy_history.sql','0003_customers_intelligence.sql',
    '0004_multi_tenant.sql','0005_manual_instapay_subscriptions.sql','0006_online_store.sql',
    '0007_auth_hardening.sql','0008_drive_backup.sql','0009_online_order_delivered_at.sql',
    '0010_sale_payments.sql','0011_accounts_fixes.sql','0012_store_customers_fixes.sql', '0013_backup_safety_snapshots.sql','0014_read_perf_indexes.sql','0015_functional_fixes.sql']) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل حسابات', slug: 'accounts-test',
  }, false)
  expect(setup.status).toBe(201)
  const shift = await call('POST', '/api/register-sessions', { openingFloat: 1000, pin: '135790' })
  expect(shift.status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة', categoryId: cat.data.id, onlineVisible: true,
    variants: [{ sku: 'AC-001', size: 'L', costPrice: 100, sellPrice: 300, quantity: 0 }],
  })
  expect(product.status).toBe(201)
  variantId = product.data.variants[0].id
  const supplier = await call('POST', '/api/suppliers', { name: 'مورد الحسابات' })
  supplierId = supplier.data.id
}, 60000)

describe('accounts package', () => {
  it('11/12/13: discount enters cost, independent payment allocates FIFO, statement + remaining update', async () => {
    // 10 × 200 gross, discount 200 => effective cost 180; tax 14% on 1800.
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, discount: 200, taxRate: 14,
      supplierInvoiceNo: 'SUP-77', dueDate: '2020-01-01',
      idempotencyKey: 'acc-pur-1',
      items: [{ variantId, quantity: 10, unitCost: 200 }],
    })
    expect(purchase.status).toBe(201)
    expect(Number(purchase.data.taxAmount)).toBe(252)
    expect(Number(purchase.data.total)).toBe(2052)
    expect(purchase.data.items[0].unitCost).toBe(180)
    expect(purchase.data.items[0].grossUnitCost).toBe(200)
    expect(purchase.data.supplierInvoiceNo).toBe('SUP-77')
    const products = await call('GET', '/api/products?q=AC-001')
    expect(Number(products.data.items[0].variants[0].costPrice)).toBe(180)

    let statement = await call('GET', `/api/suppliers/${supplierId}/statement`)
    expect(statement.status).toBe(200)
    expect(statement.data.balance).toBe(2052)
    expect(statement.data.openInvoices[0].remaining).toBe(2052)
    expect(statement.data.openInvoices[0].overdue).toBe(true)
    expect(statement.data.entries[0].label).toContain(purchase.data.invoiceNo)

    const pay = await call('POST', '/api/supplier-payments', {
      supplierId, amount: 2052, method: 'transfer', idempotencyKey: 'acc-pay-1',
    })
    expect(pay.status).toBe(201)
    expect(pay.data.allocations).toEqual([
      { purchaseId: purchase.data.id, invoiceNo: purchase.data.invoiceNo, amount: 2052 }])
    expect(pay.data.balanceAfter).toBe(0)

    const purchases = await call('GET', '/api/purchases')
    const saved = purchases.data.items.find((x: any) => x.id === purchase.data.id)
    expect(saved.remaining).toBe(0)
    expect(Number(saved.paid)).toBe(2052)
    statement = await call('GET', `/api/suppliers/${supplierId}/statement`)
    expect(statement.data.openInvoices).toHaveLength(0)
    expect(statement.data.entries.at(-1).balance).toBe(0)
    expect(statement.data.entries.at(-1).label).toContain(purchase.data.invoiceNo)
    const suppliers = await call('GET', '/api/suppliers')
    expect(suppliers.data[0].openRemaining).toBe(0)
    expect(suppliers.data[0].overdueCount).toBe(0)

    // Voiding the fully-paid credit invoice reverses the payment and
    // lands the supplier balance on exactly zero, never negative.
    const voided = await call('PATCH', `/api/purchases/${purchase.data.id}`,
      { action: 'void', voidReason: 'اختبار إلغاء' })
    expect(voided.status).toBe(200)
    expect(voided.data.reversedPayments).toBe(1)
    statement = await call('GET', `/api/suppliers/${supplierId}/statement`)
    expect(statement.data.balance).toBe(0)
    expect(statement.data.entries.some((e: any) => e.type === 'payment_reversal')).toBe(true)
    const after = await call('GET', '/api/products?q=AC-001')
    expect(after.data.items[0].variants[0].quantity).toBe(0)
  })

  it('partial purchase return credits payable share and reverses average cost', async () => {
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, discount: 0, taxRate: 0, idempotencyKey: 'acc-pur-2',
      items: [{ variantId, quantity: 10, unitCost: 100 }],
    })
    expect(purchase.status).toBe(201)
    const list = await call('GET', '/api/purchases')
    const saved = list.data.items.find((x: any) => x.id === purchase.data.id)
    const ret = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.data.id, supplierId, refundMethod: 'credit',
      idempotencyKey: 'acc-pret-1',
      items: [{ purchaseItemId: saved.items[0].id, quantity: 4 }],
    })
    expect(ret.status).toBe(201)
    expect(ret.data.total).toBe(400)
    const statement = await call('GET', `/api/suppliers/${supplierId}/statement`)
    expect(statement.data.balance).toBe(600)
    expect(statement.data.openInvoices[0].remaining).toBe(600)
    const tooMany = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.data.id, supplierId, refundMethod: 'credit',
      idempotencyKey: 'acc-pret-2',
      items: [{ purchaseItemId: saved.items[0].id, quantity: 7 }],
    })
    expect(tooMany.status).toBe(409)
    const voidBlocked = await call('PATCH', `/api/purchases/${purchase.data.id}`,
      { action: 'void' })
    expect(voidBlocked.status).toBe(409)
  })

  it('14: delivered online order becomes a sale + treasury cash without double stock deduction', async () => {
    const before = await call('GET', '/api/products?q=AC-001')
    const qtyBefore = before.data.items[0].variants[0].quantity
    const shop = await call('GET', '/api/shop/accounts-test', undefined, false)
    const order = await call('POST', '/api/shop/accounts-test/orders', {
      customerName: 'عميلة', customerPhone: '01001234567', fulfillment: 'pickup',
      pickupBranchKey: shop.data.branches[0].key,
      items: [{ variantId, quantity: 2 }], idempotencyKey: 'acc-order-1',
    }, false)
    expect(order.status).toBe(201)
    expect(order.data.id).toBeUndefined() // guest whitelist
    order.data.id = (await call('GET', '/api/online-orders')).data.items
      .find((o: any) => o.orderNo === order.data.orderNo).id
    const reserved = await call('GET', '/api/products?q=AC-001')
    expect(reserved.data.items[0].variants[0].quantity).toBe(qtyBefore - 2)

    let patch = await call('PATCH', `/api/online-orders/${order.data.id}`, { status: 'confirmed' })
    expect(patch.status).toBe(200)
    patch = await call('PATCH', `/api/online-orders/${order.data.id}`, { status: 'preparing' })
    expect(patch.status).toBe(200)
    patch = await call('PATCH', `/api/online-orders/${order.data.id}`, { status: 'ready' })
    expect(patch.status).toBe(200)
    const treasuryBefore = await call('GET', '/api/treasury')
    patch = await call('PATCH', `/api/online-orders/${order.data.id}`, { status: 'delivered' })
    expect(patch.status).toBe(200)
    expect(patch.data.saleInvoiceNo).toBeTruthy()
    const after = await call('GET', '/api/products?q=AC-001')
    expect(after.data.items[0].variants[0].quantity).toBe(qtyBefore - 2) // no second deduction
    const sales = await call('GET', '/api/sales')
    const onlineSale = sales.data.items.find((s: any) => s.source === 'online')
    expect(onlineSale).toBeTruthy()
    expect(Number(onlineSale.total)).toBe(600)
    const treasuryAfter = await call('GET', '/api/treasury')
    expect(treasuryAfter.data.balance).toBe(treasuryBefore.data.balance + 600)
    const report = await call('GET', `/api/reports?from=${today}&to=${today}`)
    expect(report.data.totalSales).toBeGreaterThanOrEqual(600)
  })

  it('15/16: recurring auto-posts before profit, expenses/owner move treasury, report details net of discount+return', async () => {
    const recurring = await call('POST', '/api/recurring-expenses', {
      name: 'إيجار', category: 'إيجار', amount: 300, dayOfMonth: 1, paymentMethod: 'cash', confirmOverdraft: true,
    })
    expect(recurring.status).toBe(201)
    expect(recurring.data.generated).toBeGreaterThanOrEqual(1)
    const pnl = await call('GET', `/api/reports/pnl?from=${today.slice(0, 7)}-01&to=${today}`)
    expect(pnl.data.fixedExpenses).toBeGreaterThanOrEqual(300)

    const treasuryBefore = await call('GET', '/api/treasury')
    const expense = await call('POST', '/api/expenses', {
      category: 'نقل وشحن', amount: 50, date: today, expenseType: 'operating', paymentMethod: 'cash', confirmOverdraft: true,
    })
    expect(expense.status).toBe(201)
    const cardExpense = await call('POST', '/api/expenses', {
      category: 'اتصالات وإنترنت', amount: 70, date: today, expenseType: 'operating', paymentMethod: 'card',
    })
    expect(cardExpense.status).toBe(201)
    const ownerOut = await call('POST', '/api/owner-transactions', {
      type: 'withdrawal', amount: 200, date: today, paymentMethod: 'cash', confirmOverdraft: true,
    })
    expect(ownerOut.status).toBe(201)
    const ownerIn = await call('POST', '/api/owner-transactions', {
      type: 'contribution', amount: 500, date: today, paymentMethod: 'transfer',
    })
    expect(ownerIn.status).toBe(201)
    const treasuryAfter = await call('GET', '/api/treasury')
    // -50 cash expense, -200 owner cash withdrawal; card/transfer untouched.
    expect(treasuryAfter.data.balance).toBe(treasuryBefore.data.balance - 250)

    // Sale with 10% discount then a return: details must not inflate.
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 2 }], discount: 60,
      paymentMethod: 'cash', paid: 540, idempotencyKey: 'acc-sale-1',
    })
    expect(sale.status).toBe(201)
    const saleItems = await db.query('SELECT * FROM sale_items WHERE sale_id=$1', [sale.data.id])
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'acc-ret-1',
      items: [{ saleItemId: saleItems[0].id, quantity: 1 }],
    })
    expect(ret.status).toBe(201)
    const report = await call('GET', `/api/reports?from=${today}&to=${today}`)
    const best = report.data.bestSelling.find((x: any) => x.sku === 'AC-001')
    // Online 2×300 + POS net 540 - return 270 = 870 revenue, qty 3.
    expect(best.revenue).toBe(870)
    expect(best.qty).toBe(3)
    const cashMethod = report.data.salesByMethod.find((x: any) => x.name === 'cash')
    expect(cashMethod.value).toBe(600 + 540 - 270)
    const trend = report.data.dailyTrend.find((x: any) => x.date === today)
    expect(trend.sales).toBe(870)
  })

  it('tax: exclusive VAT added in cloud sale, inclusive extracted, profit ex-tax', async () => {
    await call('POST', '/api/store-settings', { settings: {
      vatEnabled: 'true', vatRate: '14', vatInclusive: 'false' } })
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      paid: 342, idempotencyKey: 'acc-sale-tax-1',
    })
    expect(sale.status).toBe(201)
    expect(Number(sale.data.tax_amount)).toBe(42)
    expect(Number(sale.data.total)).toBe(342)

    await call('POST', '/api/store-settings', { settings: { vatInclusive: 'true' } })
    const sale2 = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      paid: 300, idempotencyKey: 'acc-sale-tax-2',
    })
    expect(sale2.status).toBe(201)
    expect(Number(sale2.data.total)).toBe(300)
    expect(Number(sale2.data.tax_amount)).toBeCloseTo(36.84, 2)
    await call('POST', '/api/store-settings', { settings: { vatEnabled: 'false' } })
  })

  it('export: completed only, full date, real xlsx', async () => {
    const csv = await call('GET', `/api/sync/report-export?from=${today}&to=${today}&format=csv`)
    expect(csv.status).toBe(200)
    expect(csv.text).toContain('رقم الفاتورة')
    expect(csv.text).toContain(today)
    expect(csv.text).not.toContain('voided')
    const xlsx = await call('GET', `/api/sync/report-export?from=${today}&to=${today}&format=xlsx`)
    expect(xlsx.status).toBe(200)
    expect(xlsx.headers.get('content-type')).toContain('spreadsheetml')
    expect(xlsx.text.startsWith('PK')).toBe(true)
  })
})
