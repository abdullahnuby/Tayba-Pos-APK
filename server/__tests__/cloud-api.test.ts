// End-to-end cloud API tests against a real Postgres (PGlite WASM, same SQL
// as Neon). Covers auth, roles, atomic stock, idempotency, credit, returns.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let branchId = ''
let variantId = ''
let customerId = ''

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
    headers: {
      'Content-Type': 'application/json',
      ...(useCookie && cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie) cookie = setCookie.split(';')[0]
  return { status: res.status, data: await res.json().catch(() => null) }
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of ['0001_init.sql','0002_legacy_history.sql']) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
}, 60000)

describe('cloud API', () => {
  it('rejects unauthenticated access', async () => {
    const r = await call('GET', '/api/products', undefined, false)
    expect(r.status).toBe(401)
  })

  it('setup creates admin + branch and sets httpOnly cookie', async () => {
    const r = await call('POST', '/api/auth/setup', {
      username: 'abdullah', pin: '1234', name: 'عبدالله', storeName: 'طيبه ستور',
    }, false)
    expect(r.status).toBe(201)
    expect(r.data.user.role).toBe('admin')
    branchId = r.data.user.branch_id
    expect(cookie).toContain('tayba_session=')
    const again = await call('POST', '/api/auth/setup', {
      username: 'x', pin: '1234', name: 'x', storeName: 'x',
    }, false)
    expect(again.status).toBe(409)
  })

  it('wrong PIN is rejected, right PIN logs in', async () => {
    const bad = await call('POST', '/api/auth/login', { username: 'abdullah', pin: '9999' }, false)
    expect(bad.status).toBe(401)
    const good = await call('POST', '/api/auth/login', { username: 'abdullah', pin: '1234' }, false)
    expect(good.status).toBe(200)
  })

  it('creates catalog with branch stock', async () => {
    const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
    expect(cat.status).toBe(201)
    const product = await call('POST', '/api/products', {
      name: 'بيجامة قطيفة', categoryId: cat.data.id,
      variants: [{ sku: 'PJ-001', size: 'L', color: 'وردي', costPrice: 200, sellPrice: 350, quantity: 10, halfDozenPrice: 1800, dozenPrice: 3400 }],
    })
    expect(product.status).toBe(201)
    variantId = product.data.variants[0].id
    const list = await call('GET', '/api/products?q=PJ-001')
    expect(list.data.items[0].variants[0].quantity).toBe(10)
    expect(Number(list.data.items[0].variants[0].dozenPrice)).toBe(3400)
  })

  it('sale needs an open shift, then deducts stock atomically', async () => {
    const noShift = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 2 }], paymentMethod: 'cash', paid: 700,
      idempotencyKey: 'sale-1',
    })
    expect(noShift.status).toBe(409)
    const shift = await call('POST', '/api/register-sessions', { openingFloat: 500, pin: '1234' })
    expect(shift.status).toBe(201)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 2 }], paymentMethod: 'cash', paid: 1000,
      idempotencyKey: 'sale-1',
    })
    expect(sale.status).toBe(201)
    expect(Number(sale.data.total)).toBe(700)
    expect(Number(sale.data.change_amount)).toBe(300)
    expect(sale.data.invoice_no).toContain('MAIN')
    expect(sale.data.invoiceNo).toContain('MAIN')
    expect(sale.data.date).toBeTruthy()
    expect(sale.data.items[0].quantity).toBe(2)
    expect(sale.data.items[0].variant.product.name).toBe('بيجامة قطيفة')
    const list = await call('GET', '/api/products?q=PJ-001')
    expect(list.data.items[0].variants[0].quantity).toBe(8)
  })

  it('idempotent retry does not double-sell', async () => {
    const retry = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 2 }], paymentMethod: 'cash', paid: 1000,
      idempotencyKey: 'sale-1',
    })
    expect(retry.data.duplicate).toBe(true)
    const list = await call('GET', '/api/products?q=PJ-001')
    expect(list.data.items[0].variants[0].quantity).toBe(8)
  })

  it('overselling is refused and stock never goes negative', async () => {
    const r = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 99 }], paymentMethod: 'cash', paid: 99999,
      idempotencyKey: 'sale-big',
    })
    expect(r.status).toBe(409)
    const list = await call('GET', '/api/products?q=PJ-001')
    expect(list.data.items[0].variants[0].quantity).toBe(8)
  })

  it('credit sale requires customer and raises balance; payment lowers it', async () => {
    const noCustomer = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'credit', idempotencyKey: 'sale-c0',
    })
    expect(noCustomer.status).toBe(400)
    const cust = await call('POST', '/api/customers', { name: 'أم محمد', phone: '0100' })
    customerId = cust.data.id
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'credit',
      customerId, idempotencyKey: 'sale-c1',
    })
    expect(sale.status).toBe(201)
    let list = await call('GET', '/api/customers')
    expect(Number(list.data[0].balance)).toBe(350)
    const pay = await call('POST', '/api/customer-payments', {
      customerId, amount: 200, method: 'cash', idempotencyKey: 'pay-1',
    })
    expect(pay.status).toBe(201)
    const over = await call('POST', '/api/customer-payments', {
      customerId, amount: 999, method: 'cash', idempotencyKey: 'pay-2',
    })
    expect(over.status).toBe(400)
    list = await call('GET', '/api/customers')
    expect(Number(list.data[0].balance)).toBe(150)
  })

  it('return restocks and cannot exceed sold quantity', async () => {
    const sales = await call('GET', '/api/sales')
    const cashSale = sales.data.items.find((s: any) => s.payment_method === 'cash')
    const items = await db.query('SELECT * FROM sale_items WHERE sale_id = $1', [cashSale.id])
    const ret = await call('POST', '/api/sale-returns', {
      saleId: cashSale.id,
      items: [{ saleItemId: items[0].id, quantity: 1 }],
      refundMethod: 'cash', idempotencyKey: 'ret-1',
    })
    expect(ret.status).toBe(201)
    expect(Number(ret.data.total)).toBe(350)
    const tooMany = await call('POST', '/api/sale-returns', {
      saleId: cashSale.id,
      items: [{ saleItemId: items[0].id, quantity: 5 }],
      refundMethod: 'cash', idempotencyKey: 'ret-2',
    })
    expect(tooMany.status).toBe(400)
    const list = await call('GET', '/api/products?q=PJ-001')
    expect(list.data.items[0].variants[0].quantity).toBe(8) // 10 -2 -1 +1
  })

  it('dashboard and pnl respond with numbers', async () => {
    const dash = await call('GET', '/api/dashboard/stats')
    expect(dash.status).toBe(200)
    expect(dash.data.todaySales).toBe(700) // net of 350 return
    expect(dash.data.inventoryValue).toBe(1600)
    expect(dash.data.retailValue).toBe(2800)
    expect(dash.data.potentialProfit).toBe(1200)
    const pnl = await call('GET', '/api/reports/pnl')
    expect(pnl.status).toBe(200)
    expect(pnl.data.revenue).toBe(700) // 1050 - 350 return
  })

  it('settings round-trip, dozen purchase/sale pricing, reports', async () => {
    const save = await call('POST', '/api/store-settings', { settings: { storeName: 'طيبه ستور', storePhone: '0111' } })
    expect(save.status).toBe(200)
    const settings = await call('GET', '/api/store-settings')
    expect(settings.data.storeName).toBe('طيبه ستور')
    expect(settings.data.storePhone).toBe('0111')

    const supplier = await call('POST', '/api/suppliers', { name: 'مورد اختبار' })
    expect(supplier.status).toBe(201)
    const purchase = await call('POST', '/api/purchases', {
      supplierId: supplier.data.id, paid: 2400, idempotencyKey: 'pur-dozen',
      items: [{ variantId, quantity: 12, enteredQuantity: 1, unitFactor: 12, unitCost: 2400 }],
    })
    expect(purchase.status).toBe(201)
    expect(Number(purchase.data.total)).toBe(2400)
    let list = await call('GET', '/api/products?q=PJ-001')
    expect(list.data.items[0].variants[0].quantity).toBe(20)

    const dozenSale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 12, factor: 12 }], paymentMethod: 'cash',
      paid: 3400, idempotencyKey: 'sale-dozen',
    })
    expect(dozenSale.status).toBe(201)
    expect(Number(dozenSale.data.total)).toBe(3400)
    list = await call('GET', '/api/products?q=PJ-001')
    expect(list.data.items[0].variants[0].quantity).toBe(8)

    const report = await call('GET', '/api/reports')
    expect(report.status).toBe(200)
    expect(report.data.inventory.cost_value).toBeGreaterThan(0)
    expect(Array.isArray(report.data.dailyTrend)).toBe(true)
  })


  it('accounting, Excel, health and reconciliation endpoints work', async () => {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })
    const expense = await call('POST', '/api/expenses', { category: 'إيجار', amount: 100, date: today, expenseType: 'fixed', note: 'اختبار' })
    expect(expense.status).toBe(201)
    const expenses = await call('GET', `/api/expenses?from=${today}&to=${today}`)
    expect(expenses.data.items.some((e:any)=>e.category==='إيجار' && e.expense_type==='fixed')).toBe(true)
    const recurring = await call('POST', '/api/recurring-expenses', { name: 'إيجار المحل', category: 'إيجار', amount: 1000, dayOfMonth: 1 })
    expect(recurring.status).toBe(201)
    const generated = await call('POST', '/api/recurring-expenses/generate-due', {})
    expect(generated.data.created).toBe(1)
    const generatedAgain = await call('POST', '/api/recurring-expenses/generate-due', {})
    expect(generatedAgain.data.created).toBe(0)
    const owner = await call('POST', '/api/owner-transactions', { type: 'contribution', amount: 5000, date: today })
    expect(owner.status).toBe(201)
    const ownerList = await call('GET', '/api/owner-transactions')
    expect(ownerList.data.netBalance).toBe(5000)
    const budget = await call('POST', '/api/budgets', { periodMonth: today.slice(0,7), category: 'إيجار', plannedAmount: 1200 })
    expect(budget.status).toBe(200)
    const pnl = await call('GET', `/api/reports/pnl?from=${today.slice(0,7)}-01&to=${today}`)
    expect(pnl.data.budgetVsActual[0].planned).toBe(1200)
    expect(pnl.data.fixedExpenses).toBe(1100)
    const exported = await call('GET', '/api/products/export')
    expect(exported.data.items[0]['اسم المنتج']).toBeTruthy()
    const imported = await call('POST', '/api/products/import', { mode:'update', rows:[{ productName:'شراب أطفال', categoryName:'شرابات', sku:'SK-001', barcode:'622000000001', costPrice:5, sellPrice:10, quantity:25, dozenPrice:100 }] })
    expect(imported.data.created).toBe(1)
    const importedAgain = await call('POST', '/api/products/import', { mode:'skip', rows:[{ productName:'شراب أطفال', categoryName:'شرابات', sku:'SK-001', quantity:99 }] })
    expect(importedAgain.data.skipped).toBe(1)
    const health = await call('GET', '/api/infrastructure/health')
    expect(health.data.mode).toBe('server')
    const rec = await call('GET', '/api/reconciliation')
    expect(rec.status).toBe(200)
    expect(rec.data.summary.salesCount).toBeGreaterThan(0)
  })

  it('barcode generation, import stock guard and stale stocktake guard', async () => {
    const cats = await call('GET', '/api/categories')
    const created = await call('POST', '/api/products', { name:'منتج باركود', categoryId:cats.data[0].id, variants:[{ size:'M', costPrice:10, sellPrice:20, quantity:3, material:'قطن', reorderQty:7 }] })
    expect(created.status).toBe(201)
    expect(created.data.variants[0].barcode).toMatch(/^200\d{10}$/)
    expect(created.data.variants[0].material).toBe('قطن')
    const reimport = await call('POST', '/api/products/import', { mode:'update', rows:[{ productName:'شراب أطفال', categoryName:'شرابات', sku:'SK-001', quantity:99 }] })
    expect(reimport.data.updated).toBe(1)
    const socks = await call('GET', '/api/products?q=SK-001')
    expect(socks.data.items[0].variants[0].quantity).toBe(25)
    const stale = await call('POST', '/api/stock-adjustments', { items:[{ variantId, actualQuantity:8, expectedQuantity:999 }] })
    expect(stale.status).toBe(409)
  })

  it('invoice edit works, void after return and duplicate return lines are blocked', async () => {
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 350,
      idempotencyKey: 'sale-edit-1',
    })
    expect(sale.status).toBe(201)
    const edited = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 50,
      items: [{ variantId, quantity: 1, price: 350 }],
    })
    expect(edited.status).toBe(200)
    expect(Number(edited.data.total)).toBe(300)
    const detail = await call('GET', `/api/sales/${sale.data.id}`)
    const itemId = detail.data.items[0].id
    const dup = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'ret-dup-1',
      items: [{ saleItemId: itemId, quantity: 1 }, { saleItemId: itemId, quantity: 1 }],
    })
    expect(dup.status).toBe(400)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'ret-ok-1',
      items: [{ saleItemId: itemId, quantity: 1 }],
    })
    expect(ret.status).toBe(201)
    expect(Number(ret.data.total)).toBe(300)
    const voided = await call('PATCH', `/api/sales/${sale.data.id}`, { action: 'void' })
    expect(voided.status).toBe(409)
    const returns = await call('GET', '/api/sale-returns')
    expect(returns.data.items[0].sale.invoiceNo).toBeTruthy()
    expect(returns.data.items[0].items.length).toBeGreaterThan(0)
  })

  it('cashier cannot create products or big discounts', async () => {
    const cashier = await call('POST', '/api/users', {
      username: 'cashier1', pin: '5555', name: 'كاشير', role: 'cashier', branchId,
    })
    expect(cashier.status).toBe(201)
    const adminCookie = cookie
    await call('POST', '/api/auth/login', { username: 'cashier1', pin: '5555' }, false)
    const cat = await call('POST', '/api/categories', { name: 'ممنوع' })
    expect(cat.status).toBe(403)
    await call('POST', '/api/register-sessions', { openingFloat: 0, pin: '5555' })
    const bigDiscount = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      discount: 100, paid: 250, idempotencyKey: 'sale-disc',
    })
    expect(bigDiscount.status).toBe(403)
    cookie = adminCookie
    // the refused discount sale must not have deducted stock (tx rollback)
    const list = await call('GET', '/api/products?q=PJ-001')
    expect(list.data.items[0].variants[0].quantity).toBe(8)
  })
})
