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

async function callRaw(p: string, host = 'kayan-pos.vercel.app') {
  const res = await handleRequest(db, new Request(`https://${host}${p}`))
  return { status: res.status, text: await res.text(), headers: res.headers }
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of ['0001_init.sql','0002_legacy_history.sql','0003_customers_intelligence.sql','0004_multi_tenant.sql','0005_manual_instapay_subscriptions.sql','0006_online_store.sql']) {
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
    const cust = await call('POST', '/api/customers', { name: 'أم محمد', phone: '01001234567' })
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
    const purchaseList = await call('GET', '/api/purchases')
    const savedPurchase = purchaseList.data.items.find((x: any) => x.id === purchase.data.id)
    expect(savedPurchase.items[0].quantity).toBe(12) // one dozen = 12 barcode labels
    expect(savedPurchase.items[0].variant.barcode).toMatch(/^200\d{10}$/)
    expect(savedPurchase.items[0].variant.sellPrice).toBe(350)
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

  it('barcode stocktake approval touches only counted variants and rejects duplicates', async () => {
    const cats = await call('GET', '/api/categories')
    const created = await call('POST', '/api/products', {
      name:'جرد باركود', categoryId:cats.data[0].id,
      variants:[
        { sku:'BC-COUNT-1', barcode:'2010000001001', size:'L', costPrice:10, sellPrice:20, quantity:10 },
        { sku:'BC-COUNT-2', barcode:'2010000001002', size:'M', costPrice:10, sellPrice:20, quantity:7 },
      ],
    })
    expect(created.status).toBe(201)
    const [counted, uncounted] = created.data.variants
    // Counted 8 of 10 on the shelf; the second variant was never scanned.
    const approved = await call('POST', '/api/stock-adjustments', {
      bulk:true, mode:'stocktake',
      items:[{ variantId:counted.id, actualQuantity:8, expectedQuantity:10, quantityChange:-2, reason:'جرد بالباركود', type:'stocktake' }],
    })
    expect(approved.status).toBe(200)
    const after = await call('GET', '/api/products?q=BC-COUNT')
    const bySku = Object.fromEntries(after.data.items[0].variants.map((v:any) => [v.sku, v.quantity]))
    expect(bySku['BC-COUNT-1']).toBe(8)
    expect(bySku['BC-COUNT-2']).toBe(7)
    // A duplicated line must stop the batch, not half-apply it.
    const dup = await call('POST', '/api/stock-adjustments', {
      items:[
        { variantId:uncounted.id, actualQuantity:5, expectedQuantity:7 },
        { variantId:uncounted.id, actualQuantity:5, expectedQuantity:7 },
      ],
    })
    expect(dup.status).toBe(409)
    const afterDup = await call('GET', '/api/products?q=BC-COUNT-2')
    expect(afterDup.data.items[0].variants[0].quantity).toBe(7)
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


  it('customer retention dedupes phone, consent, history, export and intelligence', async () => {
    const first = await call('POST','/api/customers',{name:'سارة',phone:'+20 101 234 5678',marketingConsent:true})
    expect(first.status).toBe(201); expect(first.data.phone).toBe('01012345678'); expect(first.data.marketingConsent).toBe(true)
    const dup = await call('POST','/api/customers',{name:'سارة تانية',phone:'01012345678'})
    expect(dup.status).toBe(200); expect(dup.data.id).toBe(first.data.id); expect(dup.data.duplicate).toBe(true)
    const sale=await call('POST','/api/sales',{items:[{variantId,quantity:1}],paymentMethod:'cash',paid:350,customerId:first.data.id,idempotencyKey:'sale-customer-retention'})
    expect(sale.status).toBe(201)
    const found=await call('GET','/api/customers?q=0101234&consent=yes&sort=lastVisit')
    expect(found.data).toHaveLength(1); expect(found.data[0].totalPurchases).toBe(350); expect(found.data[0].lastVisitAt).toBeTruthy()
    const history=await call('GET',`/api/customers/${first.data.id}/history`)
    expect(history.data.summary.salesCount).toBe(1); expect(history.data.sales[0].items[0].name).toBeTruthy()
    const asked=await call('POST','/api/customer-requests',{query:'دفاية أطفال',size:'8',customerId:first.data.id})
    expect(asked.status).toBe(201)
    const intel=await call('GET','/api/intelligence?stagnantDays=60')
    expect(intel.status).toBe(200); expect(intel.data.requested[0].query).toBe('دفاية أطفال'); expect(Array.isArray(intel.data.lowCoverage)).toBe(true)
    const supplier=(await call('GET','/api/suppliers')).data[0]
    const draft=await call('POST','/api/intelligence/reorder-draft',{supplierId:supplier.id,items:[{variantId,quantity:12,unitCost:200}],idempotencyKey:'reorder-draft-1'})
    expect(draft.status).toBe(201); expect(draft.data.status).toBe('draft')
    const exported=await handleRequest(db,new Request('http://test/api/customers/export.csv?consent=yes',{headers:{cookie}}))
    expect(exported.status).toBe(200); expect(await exported.text()).toContain('01012345678')
  })

  it('cashier cannot create products or big discounts', async () => {
    const cashier = await call('POST', '/api/users', {
      username: 'cashier1', pin: '5555', name: 'كاشير', role: 'cashier', branchId,
    })
    expect(cashier.status).toBe(201)
    const adminCookie = cookie
    await call('POST', '/api/auth/login', { username: 'cashier1', pin: '5555' }, false)
    expect((await call('GET','/api/customers/export.csv')).status).toBe(403)
    expect((await call('GET','/api/intelligence')).status).toBe(403)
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
    expect(list.data.items[0].variants[0].quantity).toBe(7) // retention sale deducted one
  })
})

describe('multi-tenant, branches, offline sync', () => {
  let cookieA = ''
  let cookieB = ''
  let branch2Id = ''
  let saleAId = ''
  const qtyMain = async () => {
    const list = await call('GET', '/api/products?q=PJ-001')
    return list.data.items[0].variants[0].quantity
  }

  it('legacy shop is grandfathered: organization, onboarding, monitoring', async () => {
    cookieA = cookie
    const org = await call('GET', '/api/organization')
    expect(org.status).toBe(200)
    expect(org.data.subscription.planCode).toBe('legacy')
    expect(org.data.subscription.writable).toBe(true)
    expect(org.data.usage.branches).toBe(1)
    const onboarding = await call('GET', '/api/onboarding')
    expect(onboarding.data.percent).toBeGreaterThan(0)
    expect(onboarding.data.steps.find((s: any) => s.key === 'firstSale').done).toBe(true)
    const monitoring = await call('GET', '/api/monitoring')
    expect(monitoring.data.ok).toBe(true)
    expect(monitoring.data.schemaVersion).toBe('0005_manual_instapay_subscriptions')
    const sales = await call('GET', '/api/sales')
    saleAId = sales.data.items[0].id
    expect(await qtyMain()).toBe(7)
  })

  it('branch transfer is atomic, idempotent, and summarized', async () => {
    const branch2 = await call('POST', '/api/branches', { code: 'LUX2', name: 'فرع الأقصر الثاني' })
    expect(branch2.status).toBe(201)
    branch2Id = branch2.data.id
    const transfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId, quantity: 3 }], idempotencyKey: 'transfer-1',
    })
    expect(transfer.status).toBe(201)
    expect(await qtyMain()).toBe(4)
    const atBranch2 = await call('GET', `/api/products?q=PJ-001&branchId=${branch2Id}`)
    expect(atBranch2.data.items[0].variants[0].quantity).toBe(3)
    const dup = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId, quantity: 3 }], idempotencyKey: 'transfer-1',
    })
    expect(dup.data.duplicate).toBe(true)
    expect(await qtyMain()).toBe(4)
    const tooMuch = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId, quantity: 99 }], idempotencyKey: 'transfer-2',
    })
    expect(tooMuch.status).toBe(409)
    expect(tooMuch.data.available).toBe(4)
    expect(await qtyMain()).toBe(4) // no partial deduction
    const summary = await call('GET', '/api/reports/branches-summary')
    expect(summary.data.branches).toHaveLength(2)
    expect(summary.data.totals.salesCount).toBeGreaterThan(0)
    expect(summary.data.totals.inventoryValue).toBeGreaterThan(0)
  })

  it('offline sync: applied recomputes total, duplicate dedupes', async () => {
    const batch = {
      deviceId: 'dev-1',
      sales: [{
        idempotencyKey: 'sync-1', payloadHash: 'h1', paymentMethod: 'cash',
        items: [{ variantId, quantity: 1, unitPrice: 350 }], discount: 0, total: 9999,
      }],
    }
    const first = await call('POST', '/api/sync/sales-batch', batch)
    expect(first.status).toBe(200)
    expect(first.data.results[0].status).toBe('applied')
    expect(first.data.results[0].total).toBe(350) // server total, not client 9999
    expect(await qtyMain()).toBe(3)
    const again = await call('POST', '/api/sync/sales-batch', batch)
    expect(again.data.results[0].status).toBe('duplicate')
    expect(again.data.results[0].serverSaleId).toBe(first.data.results[0].serverSaleId)
    expect(await qtyMain()).toBe(3)
  })

  it('offline sync: stock/price conflicts do not dedupe or deduct partially', async () => {
    const conflict = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-1',
      sales: [{
        idempotencyKey: 'sync-2', paymentMethod: 'cash',
        items: [{ variantId, quantity: 99, unitPrice: 350 }], discount: 0, total: 34650,
      }],
    })
    expect(conflict.data.results[0].status).toBe('conflict')
    expect(conflict.data.results[0].conflicts[0]).toMatchObject({
      reason: 'insufficient_stock', requested: 99, available: 3, serverPrice: 350,
    })
    expect(await qtyMain()).toBe(3)
    // Same key, fixed payload: processed fresh, not duplicate.
    const fixed = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-1',
      sales: [{
        idempotencyKey: 'sync-2', paymentMethod: 'cash',
        items: [{ variantId, quantity: 1, unitPrice: 350 }], discount: 0, total: 350,
      }],
    })
    expect(fixed.data.results[0].status).toBe('applied')
    expect(await qtyMain()).toBe(2)

    const price = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-1',
      sales: [{
        idempotencyKey: 'sync-3', paymentMethod: 'cash',
        items: [{ variantId, quantity: 1, unitPrice: 300 }], discount: 0, total: 300,
      }],
    })
    expect(price.data.results[0].status).toBe('conflict')
    expect(price.data.results[0].conflicts[0]).toMatchObject({
      reason: 'price_changed', clientPrice: 300, serverPrice: 350,
    })
    expect(await qtyMain()).toBe(2)
    const accepted = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-1',
      sales: [{
        idempotencyKey: 'sync-3', paymentMethod: 'cash',
        items: [{ variantId, quantity: 1, unitPrice: 350 }], discount: 0, total: 350,
      }],
    })
    expect(accepted.data.results[0].status).toBe('applied')
    expect(await qtyMain()).toBe(1)

    const unknown = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-1',
      sales: [{
        idempotencyKey: 'sync-4', paymentMethod: 'cash',
        items: [{ variantId: '00000000-0000-4000-8000-000000000001', quantity: 1, unitPrice: 10 }],
        discount: 0, total: 10,
      }],
    })
    expect(unknown.data.results[0].status).toBe('conflict')
    expect(unknown.data.results[0].conflicts[0].reason).toBe('unknown_variant')
  })

  it('offline sync: partial batch, rejected rules, manager-only negative stock', async () => {
    const partial = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-1',
      sales: [
        { idempotencyKey: 'sync-5', paymentMethod: 'cash',
          items: [{ variantId, quantity: 1, unitPrice: 350 }], discount: 0, total: 350 },
        { idempotencyKey: 'sync-6', paymentMethod: 'credit',
          items: [{ variantId, quantity: 1, unitPrice: 350 }], discount: 0, total: 350 },
      ],
    })
    expect(partial.data.results.map((r: any) => r.status)).toEqual(['applied', 'rejected'])
    expect(await qtyMain()).toBe(0)

    await call('POST', '/api/auth/login', { username: 'cashier1', pin: '5555' }, false)
    const cashierOverride = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-1',
      sales: [{ idempotencyKey: 'sync-7', paymentMethod: 'cash', allowNegativeStock: true,
        items: [{ variantId, quantity: 3, unitPrice: 350 }], discount: 0, total: 1050 }],
    })
    expect(cashierOverride.data.results[0].status).toBe('rejected')
    cookie = cookieA
    const adminOverride = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-1',
      sales: [{ idempotencyKey: 'sync-7', paymentMethod: 'cash', allowNegativeStock: true,
        items: [{ variantId, quantity: 3, unitPrice: 350 }], discount: 0, total: 1050 }],
    })
    expect(adminOverride.data.results[0].status).toBe('applied')
    expect(await qtyMain()).toBe(-3)
    const fix = await call('POST', '/api/stock-adjustments', {
      items: [{ variantId, actualQuantity: 2, expectedQuantity: -3 }],
    })
    expect(fix.status).toBe(200)
    expect(await qtyMain()).toBe(2)
  })

  it('checkout lost-response: same key dedupes across online sale and offline sync', async () => {
    // Fresh variant so stock assertions are independent of earlier tests.
    const cat = await call('POST', '/api/categories', { name: 'أوفلاين' })
    const product = await call('POST', '/api/products', {
      name: 'طقم أوفلاين', categoryId: cat.data.id,
      variants: [{ sku: 'OFF-001', costPrice: 200, sellPrice: 350, quantity: 30, dozenPrice: 3400 }],
    })
    expect(product.status).toBe(201)
    const offVariant = product.data.variants[0].id
    const qtyOff = async () =>
      (await call('GET', '/api/products?q=OFF-001')).data.items[0].variants[0].quantity
    expect(await qtyOff()).toBe(30)

    // Online checkout applied, response lost -> cashier queues the same
    // sale with the same key -> sync must return duplicate, not re-sell.
    const online = await call('POST', '/api/sales', {
      items: [{ variantId: offVariant, quantity: 2 }], paymentMethod: 'cash', paid: 700,
      idempotencyKey: 'checkout-lost-1',
    })
    expect(online.status).toBe(201)
    expect(await qtyOff()).toBe(28)
    const syncCopy = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-pos-1',
      sales: [{ idempotencyKey: 'checkout-lost-1', paymentMethod: 'cash',
        items: [{ variantId: offVariant, quantity: 2, unitPrice: 350 }], discount: 0, total: 700 }],
    })
    expect(syncCopy.data.results[0].status).toBe('duplicate')
    expect(syncCopy.data.results[0].serverSaleId).toBe(online.data.id)
    expect(await qtyOff()).toBe(28)

    // Reverse order: queued sale syncs first, then the same key retried
    // through online checkout dedupes instead of double-selling.
    const synced = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-pos-1',
      sales: [{ idempotencyKey: 'checkout-lost-2', paymentMethod: 'cash',
        items: [{ variantId: offVariant, quantity: 1, unitPrice: 350 }], discount: 0, total: 350 }],
    })
    expect(synced.data.results[0].status).toBe('applied')
    expect(await qtyOff()).toBe(27)
    const onlineRetry = await call('POST', '/api/sales', {
      items: [{ variantId: offVariant, quantity: 1 }], paymentMethod: 'cash', paid: 350,
      idempotencyKey: 'checkout-lost-2',
    })
    expect(onlineRetry.data.duplicate).toBe(true)
    expect(onlineRetry.data.id).toBe(synced.data.results[0].serverSaleId)
    expect(await qtyOff()).toBe(27)

    // Pack (dozen) line queued from checkout syncs at the pack price,
    // not piece price and not a false price_changed conflict.
    const dozen = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-pos-1',
      sales: [{ idempotencyKey: 'checkout-dozen-1', paymentMethod: 'cash',
        items: [{ variantId: offVariant, quantity: 12, unitPrice: 283.33, factor: 12 }],
        discount: 0, total: 3400 }],
    })
    expect(dozen.data.results[0].status).toBe('applied')
    expect(dozen.data.results[0].total).toBe(3400)
    expect(await qtyOff()).toBe(15)
  })

  it('ETA/payment/hardware/backup interfaces report honest states', async () => {
    const eta = await call('GET', '/api/integrations/eta/status')
    expect(eta.data.certified).toBe(false)
    expect(eta.data.mode).toBe('not_configured')
    const doc = await call('POST', '/api/integrations/eta/documents', { saleId: saleAId })
    expect(doc.status).toBe(201)
    expect(doc.data.status).toBe('blocked_not_configured')
    const retry = await call('POST', `/api/integrations/eta/documents/${doc.data.id}/retry`, {})
    expect(retry.status).toBe(409)
    const checkout = await call('POST', '/api/billing/checkout', { planCode: 'growth' })
    expect(checkout.status).toBe(200)
    expect(checkout.data.providerConfigured).toBe(false)
    expect(checkout.data.integrationStatus).toBe('manual_instapay')
    expect(checkout.data.checkoutUrl).toBeNull()
    const sub = await call('GET', '/api/subscription')
    expect(sub.data.subscription.planCode).toBe('legacy') // unchanged until real payment
    const job = await call('POST', '/api/hardware/jobs', {
      deviceType: 'printer_80', jobType: 'print_receipt', payload: { saleId: saleAId },
    })
    expect(job.status).toBe(201)
    expect(job.data.status).toBe('queued')
    const done = await call('PATCH', `/api/hardware/jobs/${job.data.id}`, { status: 'completed' })
    expect(done.data.status).toBe('completed')
    const backup = await call('POST', '/api/backups', {})
    expect(backup.data.status).toBe('queued')
    expect(backup.data.warning).toContain('لم تُنشأ نسخة فعلية')
    const tested = await call('PATCH', `/api/backups/${backup.data.id}`, {
      status: 'restore_tested', storageProvider: 'test', storageKey: 'k1', checksum: 'abc',
    })
    expect(tested.data.status).toBe('restore_tested')
    const backups = await call('GET', '/api/backups')
    expect(backups.data.restoreTested).toBe(true)
  })

  it('client errors are re-sanitized and capped server-side', async () => {
    const r = await call('POST', '/api/client-errors', {
      reports: [{
        id: 'err-1', fingerprint: 'fp1', at: new Date().toISOString(), name: 'Error',
        message: 'failed pin=1234 token=abc123 phone 01001234567 mail a@b.com https://x.test/y?token=zzz',
        stack: 'at foo (app.js:1) password=hunter2',
        route: '/pos?token=zzz', appVersion: '1.0', online: false, count: 3,
        context: { pin: '1234', customerName: 'سارة', screen: 'pos' },
      }],
    })
    expect(r.status).toBe(201)
    expect(r.data.accepted).toBe(1)
    const logs = await call('GET', '/api/error-logs')
    const entry = logs.data.items.find((x: any) => x.source === 'client')
    expect(entry.message).not.toContain('1234')
    expect(entry.message).not.toContain('01001234567')
    expect(entry.message).not.toContain('a@b.com')
    expect(entry.context.pin).toBeUndefined()
    expect(entry.context.customerName).toBeUndefined()
    expect(entry.context.screen).toBe('pos')
    expect(entry.context.stack).not.toContain('hunter2')
    const tooMany = await call('POST', '/api/client-errors', {
      reports: Array.from({ length: 51 }, (_, i) => ({ message: `e${i}` })),
    })
    expect(tooMany.status).toBe(413)
  })

  it('second tenant is fully isolated (same username/SKU/phone allowed)', async () => {
    const signup = await call('POST', '/api/auth/signup', {
      organizationName: 'متجر تاني', slug: 'tenant-b',
      username: 'abdullah', pin: '1234', name: 'مالك تاني',
    }, false)
    expect(signup.status).toBe(201)
    expect(signup.data.subscription.status).toBe('trial')
    expect(signup.data.subscription.daysLeft).toBe(14)
    cookieB = cookie
    const branchB = signup.data.user.branch_id

    expect((await call('GET', '/api/products')).data.items).toHaveLength(0)
    expect((await call('GET', '/api/customers')).data).toHaveLength(0)
    const branchesB = await call('GET', '/api/branches')
    expect(branchesB.data).toHaveLength(1)
    expect(branchesB.data[0].id).toBe(branchB)
    expect((await call('GET', `/api/sales/${saleAId}`)).status).toBe(404)
    expect((await call('GET', '/api/users')).data).toHaveLength(1)

    // Same phone + same category name + same SKU as tenant A: separate rows.
    const custB = await call('POST', '/api/customers', { name: 'عميلة ب', phone: '01001234567' })
    expect(custB.status).toBe(201)
    expect(custB.data.id).not.toBe(customerId)
    const catB = await call('POST', '/api/categories', { name: 'بيجامات' })
    expect(catB.status).toBe(201)
    const productB = await call('POST', '/api/products', {
      name: 'بيجامة ب', categoryId: catB.data.id,
      variants: [{ sku: 'PJ-001', size: 'L', color: 'وردي', costPrice: 100, sellPrice: 200, quantity: 4 }],
    })
    expect(productB.status).toBe(201)
    expect(productB.data.variants[0].id).not.toBe(variantId)

    // Cross-tenant references are refused everywhere that matters.
    const crossTransfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchB, toBranchId: branchId,
      items: [{ variantId: productB.data.variants[0].id, quantity: 1 }],
    })
    expect(crossTransfer.status).toBe(404)
    const crossSync = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-b',
      sales: [{ idempotencyKey: 'b-1', paymentMethod: 'cash',
        items: [{ variantId, quantity: 1, unitPrice: 350 }], discount: 0, total: 350 }],
    })
    expect(crossSync.data.results[0].status).toBe('conflict')
    expect(crossSync.data.results[0].conflicts[0].reason).toBe('unknown_variant')
    const crossEta = await call('POST', '/api/integrations/eta/documents', { saleId: saleAId })
    expect(crossEta.status).toBe(404)

    // Trial plan limits: 2 branches max.
    expect((await call('POST', '/api/branches', { code: 'B2', name: 'فرع ب الثاني' })).status).toBe(201)
    const third = await call('POST', '/api/branches', { code: 'B3', name: 'فرع ب الثالث' })
    expect(third.status).toBe(403)
    expect(third.data.code).toBe('PLAN_LIMIT')

    // Same username + same PIN in two tenants: slug disambiguates login.
    const ambiguous = await call('POST', '/api/auth/login', { username: 'abdullah', pin: '1234' }, false)
    expect(ambiguous.status).toBe(409)
    expect(ambiguous.data.code).toBe('ORGANIZATION_SLUG_REQUIRED')
    const withSlug = await call('POST', '/api/auth/login',
      { username: 'abdullah', pin: '1234', organizationSlug: 'tenant-b' }, false)
    expect(withSlug.status).toBe(200)
    expect(withSlug.data.user.organizationSlug).toBe('tenant-b')
    cookieB = cookie
  })

  it('expired trial blocks writes (402) but keeps reads and error reports', async () => {
    cookie = cookieB
    await db.query(
      `UPDATE subscriptions SET trial_ends_at = now() - interval '1 day'
       WHERE organization_id = (SELECT id FROM organizations WHERE slug = 'tenant-b')`)
    const sub = await call('GET', '/api/subscription')
    expect(sub.data.subscription.status).toBe('expired')
    expect(sub.data.subscription.writable).toBe(false)
    expect((await call('GET', '/api/products')).status).toBe(200)
    const write = await call('POST', '/api/customers', { name: 'بعد الانتهاء' })
    expect(write.status).toBe(402)
    expect(write.data.code).toBe('SUBSCRIPTION_INACTIVE')
    const sync = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'dev-b',
      sales: [{ idempotencyKey: 'b-2', paymentMethod: 'cash',
        items: [{ variantId: '00000000-0000-4000-8000-000000000001', quantity: 1, unitPrice: 1 }],
        discount: 0, total: 1 }],
    })
    expect(sync.status).toBe(402)
    const errors = await call('POST', '/api/client-errors', { reports: [{ message: 'still reporting' }] })
    expect(errors.status).toBe(201)
    const checkout = await call('POST', '/api/billing/checkout', { planCode: 'basic' })
    expect(checkout.status).toBe(200) // can still start paying manually

    cookie = cookieA
    const orgA = await call('GET', '/api/organization')
    expect(orgA.data.subscription.writable).toBe(true) // tenant A unaffected
  })

  it('manual InstaPay proof is reviewed and activated by platform admin only', async () => {
    // Tenant B (expired trial) submits transfer proof.
    await call('POST', '/api/auth/login', { username: 'abdullah', pin: '1234', organizationSlug: 'tenant-b' }, false)
    const instructions = await call('GET', '/api/billing/instapay')
    expect(instructions.data.instructions.method).toBe('manual_instapay')
    expect(instructions.data.isPlatformAdmin).toBe(false)
    const submit = await call('POST', '/api/billing/instapay', {
      planCode: 'basic', months: 3, proofReference: 'IP-20261222-001',
      senderName: 'مالك تاني', senderPhone: '01001234567',
    })
    expect(submit.status).toBe(201)
    expect(submit.data.request.status).toBe('pending_review')
    expect(submit.data.request.amount).toBe(1197)
    const duplicate = await call('POST', '/api/billing/instapay', {
      planCode: 'basic', months: 1, proofReference: 'IP-20261222-001',
    })
    expect(duplicate.status).toBe(409)
    expect(duplicate.data.code).toBe('PROOF_ALREADY_USED')
    // Tenant admin cannot review/activate own payment.
    expect((await call('GET', '/api/admin/subscription-payments')).status).toBe(403)
    expect((await call('PATCH', `/api/admin/subscription-payments/${submit.data.request.id}`,
      { action: 'approve' })).status).toBe(403)
    expect((await call('GET', '/api/subscription')).data.subscription.status).toBe('expired')

    // Platform admin (original legacy shop owner) approves -> active basic.
    await call('POST', '/api/auth/login', { username: 'abdullah', pin: '1234', organizationSlug: 'store-1' }, false)
      .catch(() => null)
    let org = await call('GET', '/api/organization')
    if (!org.data.isPlatformAdmin) {
      // Setup org slug is derived from the Arabic name; log in by trying
      // the only other tenant through a fresh ambiguous-login-free path:
      // username exists in both, so use the slug recorded in DB via org list
      // is unavailable; fall back to direct session switch below.
      const rows = await db.query(
        `SELECT o.slug FROM organizations o JOIN subscriptions s ON s.organization_id = o.id
         WHERE s.plan_code = 'legacy' LIMIT 1`)
      await call('POST', '/api/auth/login',
        { username: 'abdullah', pin: '1234', organizationSlug: rows[0].slug }, false)
      org = await call('GET', '/api/organization')
    }
    expect(org.data.isPlatformAdmin).toBe(true)
    const queue = await call('GET', '/api/admin/subscription-payments')
    expect(queue.data.items.some((x: any) => x.id === submit.data.request.id)).toBe(true)
    const approve = await call('PATCH', `/api/admin/subscription-payments/${submit.data.request.id}`,
      { action: 'approve', reviewNote: 'وصل التحويل' })
    expect(approve.status).toBe(200)
    expect(approve.data.request.status).toBe('paid')
    const again = await call('PATCH', `/api/admin/subscription-payments/${submit.data.request.id}`,
      { action: 'approve' })
    expect(again.status).toBe(409)

    await call('POST', '/api/auth/login', { username: 'abdullah', pin: '1234', organizationSlug: 'tenant-b' }, false)
    const sub = await call('GET', '/api/subscription')
    expect(sub.data.subscription.planCode).toBe('basic')
    expect(sub.data.subscription.status).toBe('active')
    expect(sub.data.subscription.writable).toBe(true)
    expect(sub.data.subscription.daysLeft).toBeGreaterThan(80)
  })

  it('online storefront: public catalog, order reserves stock, cancel restocks', async () => {
    const [{ slug }] = await db.query(
      `SELECT o.slug FROM organizations o JOIN subscriptions s ON s.organization_id = o.id
       WHERE s.plan_code = 'legacy' LIMIT 1`)
    await call('POST', '/api/auth/login', { username: 'abdullah', pin: '1234', organizationSlug: slug }, false)
    const save = await call('POST', '/api/store-settings', { settings: {
      onlineStoreEnabled: 'true', onlineDeliveryFee: '50', onlineFreeDeliveryAbove: '1000',
      onlineStoreTagline: 'ملابس بيتي ومفروشات',
    } })
    expect(save.status).toBe(200)
    const admin = await call('GET', '/api/online-store')
    expect(admin.data.path).toBe(`/shop/${slug}`)
    expect(admin.data.settings.deliveryFee).toBe(50)

    // Public catalog needs no login and never exposes cost.
    const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shop.status).toBe(200)
    expect(shop.data.open).toBe(true)
    const product = shop.data.products.find((x: any) => x.name === 'بيجامة قطيفة')
    expect(product.variants[0].price).toBe(350)
    const stockBefore = product.variants[0].quantity
    expect(stockBefore).toBeGreaterThan(2)
    expect(JSON.stringify(shop.data)).not.toContain('cost')

    const orderBody = {
      customerName: 'عميلة أونلاين', customerPhone: '01009998877',
      fulfillment: 'delivery', city: 'الأقصر', address: 'شارع الطيب',
      items: [{ variantId, quantity: 2 }], idempotencyKey: 'web-order-1',
    }
    const order = await call('POST', `/api/shop/${slug}/orders`, orderBody, false)
    expect(order.status).toBe(201)
    expect(order.data.orderNo).toMatch(/^WEB-\d{8}-0001$/)
    expect(order.data.subtotal).toBe(700)
    expect(order.data.deliveryFee).toBe(50)
    expect(order.data.total).toBe(750)
    expect(order.data.status).toBe('new')
    // Stock reserved immediately across branches.
    let list = await call('GET', '/api/products?q=PJ-001')
    const shopAfter = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shopAfter.data.products.find((x: any) => x.name === 'بيجامة قطيفة').variants[0].quantity).toBe(stockBefore - 2)
    // Idempotent retry: same order, no second deduction.
    const retry = await call('POST', `/api/shop/${slug}/orders`, orderBody, false)
    expect(retry.data.duplicate).toBe(true)
    expect(retry.data.id).toBe(order.data.id)
    const shopRetry = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shopRetry.data.products.find((x: any) => x.name === 'بيجامة قطيفة').variants[0].quantity).toBe(stockBefore - 2)
    // Oversell refused.
    const big = await call('POST', `/api/shop/${slug}/orders`, {
      ...orderBody, idempotencyKey: 'web-order-big', items: [{ variantId, quantity: 99 }],
    }, false)
    expect(big.status).toBe(409)

    // Order is inside the program; status flow enforced; cancel restocks.
    const orders = await call('GET', '/api/online-orders')
    expect(orders.data.items[0].orderNo).toBe(order.data.orderNo)
    expect(orders.data.items[0].items[0].quantity).toBe(2)
    const jump = await call('PATCH', `/api/online-orders/${order.data.id}`, { status: 'delivered' })
    expect(jump.status).toBe(409)
    expect((await call('PATCH', `/api/online-orders/${order.data.id}`, { status: 'confirmed' })).data.status).toBe('confirmed')
    const cancelled = await call('PATCH', `/api/online-orders/${order.data.id}`, { status: 'cancelled' })
    expect(cancelled.data.status).toBe('cancelled')
    expect(cancelled.data.stockReserved).toBe(false)
    list = await call('GET', '/api/products?q=PJ-001')
    const shopRestocked = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shopRestocked.data.products.find((x: any) => x.name === 'بيجامة قطيفة').variants[0].quantity).toBe(stockBefore)

    // Customer joined the shop customer base once.
    const customers = await call('GET', '/api/customers?q=01009998877')
    expect(customers.data).toHaveLength(1)
    expect(customers.data[0].name).toBe('عميلة أونلاين')

    // Hidden products leave the storefront but stay in the POS catalog.
    const productId = list.data.items[0].id
    expect((await call('PATCH', `/api/products/${productId}/online-visibility`, { onlineVisible: false })).status).toBe(200)
    const hiddenShop = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(hiddenShop.data.products.find((x: any) => x.name === 'بيجامة قطيفة')).toBeUndefined()
    await call('PATCH', `/api/products/${productId}/online-visibility`, { onlineVisible: true })

    // Generic category image until a real photo replaces it (and back).
    expect(product.image ?? null).toBeNull()
    expect((await call('PATCH', `/api/products/${productId}/image`, { image: 'javascript:alert(1)' })).status).toBe(400)
    const withImage = await call('PATCH', `/api/products/${productId}/image`, { image: 'https://example.com/pajama.jpg' })
    expect(withImage.status).toBe(200)
    expect(withImage.data.image).toBe('https://example.com/pajama.jpg')
    const shopWithImage = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shopWithImage.data.products.find((x: any) => x.name === 'بيجامة قطيفة').image)
      .toBe('https://example.com/pajama.jpg')
    const cleared = await call('PATCH', `/api/products/${productId}/image`, { image: null })
    expect(cleared.data.image).toBeNull()

    // Share preview carries the shop's own name/image, not KAYAN.
    const badDomain = await call('POST', '/api/store-settings', { settings: { onlineStoreDomain: 'not a domain' } })
    expect(badDomain.status).toBe(400)
    const badImage = await call('POST', '/api/store-settings', { settings: { onlineStoreImage: 'javascript:alert(1)' } })
    expect(badImage.status).toBe(400)
    const shareSave = await call('POST', '/api/store-settings', { settings: {
      onlineStoreImage: 'https://example.com/tayba-logo.png',
      onlineStoreDomain: 'https://tayba-store.vercel.app/',
    } })
    expect(shareSave.status).toBe(200)
    const page = await callRaw(`/api/shop-page/${slug}`)
    expect(page.status).toBe(200)
    expect(page.text).toContain('<title>طيبه ستور — متجر إلكتروني</title>')
    expect(page.text).toContain('property="og:site_name" content="طيبه ستور"')
    expect(page.text).toContain('property="og:image" content="https://example.com/tayba-logo.png"')
    expect(page.text).toContain('property="og:url" content="https://tayba-store.vercel.app/"')
    expect(page.text).toContain(`window.__KAYAN_SHOP_SLUG__="${slug}"`)
    expect(page.text).not.toContain('KAYAN — كيان | Retail System</title>')
    // The shop's own domain root serves the storefront preview...
    const home = await callRaw('/api/shop-home', 'tayba-store.vercel.app')
    expect(home.status).toBe(200)
    expect(home.text).toContain('property="og:title" content="طيبه ستور — متجر إلكتروني"')
    // ...while an unknown/KAYAN host gets the POS shell back.
    const pos = await callRaw('/api/shop-home', 'unknown.example.invalid')
    expect(pos.status).toBe(200)
    expect(pos.text).toContain('KAYAN')
    expect(pos.text).not.toContain('__KAYAN_SHOP_SLUG__')
    const missing = await callRaw('/api/shop-page/no-such-shop')
    expect(missing.status).toBe(404)
    expect(missing.text).toContain('المتجر غير موجود')

    // Another tenant never sees this shop's orders.
    await call('POST', '/api/auth/login', { username: 'abdullah', pin: '1234', organizationSlug: 'tenant-b' }, false)
    const otherOrders = await call('GET', '/api/online-orders')
    expect(otherOrders.data.items.find((x: any) => x.id === order.data.id)).toBeUndefined()
    const otherShop = await call('GET', '/api/shop/tenant-b', undefined, false)
    expect(otherShop.data.products.find((x: any) => x.name === 'بيجامة قطيفة')).toBeUndefined()
    // A custom domain can belong to one shop only.
    const dupDomain = await call('POST', '/api/store-settings', { settings: { onlineStoreDomain: 'tayba-store.vercel.app' } })
    expect(dupDomain.status).toBe(409)
  })
})
