// Functional package (2026-12-23 report, package 4): offline dedupe per
// shop+key, void settlement after partial payment, customer-asked PATCH,
// treasury cash-out guard, strict stock/product numbers, and the low
// functional items (CSV injection, https image, online-by-default,
// net purchases, drawer-job approval/branch, cashier wildcards, public
// store availability + guest order whitelist).
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'
import { markCredentialUpgraded } from './activate-user'

let db: Db
let cookie = ''
let adminCookie = ''
let shopCode = ''
let branchId = ''
let variantId = ''
let productId = ''
let customerId = ''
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
  try { data = JSON.parse(text) } catch { /* csv */ }
  return { status: res.status, data, text }
}
const stock = async () => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
  [branchId, variantId]))[0].quantity)
const custBalance = async () => Number((await db.query(
  'SELECT balance FROM customers WHERE id=$1', [customerId]))[0].balance)

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل وظيفي', slug: 'functional-shop',
  }, false)
  expect(setup.status).toBe(201)
  shopCode = setup.data.organization.shopCode
  branchId = setup.data.user.branch_id
  adminCookie = cookie
  const shift = await call('POST', '/api/register-sessions', { openingFloat: 1000, pin: '135790' })
  expect(shift.status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة وظيفية', categoryId: cat.data.id, onlineVisible: true,
    variants: [{ sku: 'FN-001', size: 'L', costPrice: 40, sellPrice: 100, quantity: 20 }],
  })
  expect(product.status).toBe(201)
  productId = product.data.id
  variantId = product.data.variants[0].id
  const customer = await call('POST', '/api/customers', { name: '=عميلة صيغة', phone: '01001230000' })
  customerId = customer.data.id
  const supplier = await call('POST', '/api/suppliers', { name: 'مورد وظيفي' })
  supplierId = supplier.data.id
}, 60000)

describe('functional package', () => {
  it('offline sale dedupes per shop+key even when device id changes', async () => {
    const sale = {
      idempotencyKey: 'off-key-1', paymentMethod: 'cash',
      items: [{ variantId, quantity: 1, unitPrice: 100 }], discount: 0, total: 100,
    }
    const first = await call('POST', '/api/sync/sales-batch', { deviceId: 'device-A', sales: [sale] })
    expect(first.data.results[0].status).toBe('applied')
    expect(await stock()).toBe(19)
    const otherDevice = await call('POST', '/api/sync/sales-batch', { deviceId: 'device-B', sales: [sale] })
    expect(otherDevice.data.results[0].status).toBe('duplicate')
    expect(otherDevice.data.results[0].serverSaleId).toBe(first.data.results[0].serverSaleId)
    expect(await stock()).toBe(19)
  })

  it('void after partial + later payment refunds collected and never traps negative balance', async () => {
    // Sale 200, paid 50 cash now, 100 later, 50 still owed.
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 2 }], paymentMethod: 'cash', paid: 50,
      customerId, idempotencyKey: 'fn-void-1',
    })
    expect(sale.status).toBe(201)
    expect(await custBalance()).toBe(150)
    const pay = await call('POST', '/api/customer-payments', {
      customerId, amount: 100, method: 'cash', idempotencyKey: 'fn-pay-1',
    })
    expect(pay.status).toBe(201)
    expect(pay.data.allocations).toEqual([
      { saleId: sale.data.id, invoiceNo: sale.data.invoiceNo, amount: 100 }])
    expect(await custBalance()).toBe(50)
    const stockBefore = await stock()
    const voided = await call('PATCH', `/api/sales/${sale.data.id}`, { action: 'void' })
    expect(voided.status).toBe(200)
    expect(voided.data.settlement).toMatchObject({
      collected: 150, stillOwed: 50, refundTotal: 150, reversedPayments: 1,
    })
    expect(voided.data.settlement.refundByMethod).toEqual({ cash: 150 })
    expect(await custBalance()).toBe(0) // not -100 trapped
    expect(await stock()).toBe(stockBefore + 2)
    const [payRow] = await db.query(
      'SELECT status FROM customer_payments WHERE id=$1', [pay.data.id])
    expect(payRow.status).toBe('reversed')
    const ledger = await db.query(
      `SELECT amount_out FROM cash_ledger WHERE reference_type='sale' AND reference_id=$1 AND entry_type='SALE_VOID'`,
      [sale.data.id])
    expect(ledger).toHaveLength(1)
    expect(Number(ledger[0].amount_out)).toBe(150)
  })

  it('customer-asked single PATCH works (uuid/text)', async () => {
    const asked = await call('POST', '/api/customer-requests', { query: 'دفاية', customerId })
    expect(asked.status).toBe(201)
    const patched = await call('PATCH', `/api/customer-requests/${asked.data.id}`, { status: 'fulfilled' })
    expect(patched.status).toBe(200)
    expect(patched.data.status).toBe('fulfilled')
    const reopened = await call('PATCH', `/api/customer-requests/${asked.data.id}`, { status: 'open' })
    expect(reopened.status).toBe(200)
    expect(reopened.data.status).toBe('open')
  })

  it('treasury/drawer cash-out guard: warn + explicit manager confirm', async () => {
    const big = await call('POST', '/api/expenses', {
      category: 'إيجار', amount: 999999, date: today, expenseType: 'operating', paymentMethod: 'cash',
    })
    expect(big.status).toBe(409)
    expect(big.data.code).toBe('CASH_OVERDRAFT_CONFIRM')
    expect(big.data.overdraft).toBeGreaterThan(0)
    const confirmed = await call('POST', '/api/expenses', {
      category: 'إيجار', amount: 999999, date: today, expenseType: 'operating',
      paymentMethod: 'cash', confirmOverdraft: true,
    })
    expect(confirmed.status).toBe(201)
    expect(confirmed.data.overdraft).toBeGreaterThan(0)
    // Drawer manual cash-out beyond the drawer balance also warns.
    const out = await call('POST', '/api/cash-movements', {
      direction: 'out', amount: 999999, category: 'سحب',
    })
    expect(out.status).toBe(409)
    expect(out.data.code).toBe('CASH_OVERDRAFT_CONFIRM')
    // Owner cash withdrawal is guarded too.
    const owner = await call('POST', '/api/owner-transactions', {
      type: 'withdrawal', amount: 999999, date: today, paymentMethod: 'cash',
    })
    expect(owner.status).toBe(409)
    expect(owner.data.code).toBe('CASH_OVERDRAFT_CONFIRM')
    // Card expense never touches cash: no guard.
    const card = await call('POST', '/api/expenses', {
      category: 'اتصالات', amount: 999999, date: today, expenseType: 'operating', paymentMethod: 'card',
    })
    expect(card.status).toBe(201)
  })

  it('negative/fractional stocktake and product values are rejected, not clamped', async () => {
    const before = await stock()
    for (const items of [
      [{ variantId, actualQuantity: -5 }],
      [{ variantId, actualQuantity: 2.5 }],
      [{ variantId, quantityChange: -9999 }],
      [{ variantId, quantityChange: 1.5 }],
    ]) {
      const res = await call('POST', '/api/stock-adjustments', { items })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(await stock()).toBe(before)
    }
    const cats = await call('GET', '/api/categories')
    for (const variant of [
      { sku: 'FN-BAD1', sellPrice: 10, quantity: -1 },
      { sku: 'FN-BAD2', sellPrice: 10, quantity: 1.5 },
      { sku: 'FN-BAD3', sellPrice: -10, quantity: 1 },
      { sku: 'FN-BAD4', sellPrice: 10, quantity: 1, minQuantity: -2 },
    ]) {
      const res = await call('POST', '/api/products', {
        name: 'منتج غلط', categoryId: cats.data[0].id, variants: [variant],
      })
      expect(res.status).toBeGreaterThanOrEqual(400)
    }
    // Import row with bad quantity is skipped with a visible error.
    const imp = await call('POST', '/api/products/import', {
      rows: [{ productName: 'مستورد غلط', categoryName: 'بيجامات', sku: 'FN-IMP1',
        sellPrice: 50, quantity: -3 }],
    })
    expect(imp.status).toBe(200)
    expect(imp.data.created).toBe(0)
    expect(imp.data.skipped).toBe(1)
    expect(imp.data.errors[0].error).toContain('الكمية')
  })

  it('new product is offline by default; image must be https everywhere', async () => {
    const cats = await call('GET', '/api/categories')
    const created = await call('POST', '/api/products', {
      name: 'منتج جديد للمراجعة', categoryId: cats.data[0].id,
      variants: [{ sku: 'FN-NEW', sellPrice: 80, quantity: 3 }],
    })
    expect(created.status).toBe(201)
    expect(created.data.online_visible).toBe(false)
    const shop = await call('GET', '/api/shop/functional-shop', undefined, false)
    expect(shop.data.products.some((p: any) => p.name === 'منتج جديد للمراجعة')).toBe(false)
    for (const image of ['http://example.com/p.jpg', 'javascript:alert(1)', '//example.com/p.jpg']) {
      const res = await call('POST', '/api/products', {
        name: 'صورة غلط', categoryId: cats.data[0].id, image,
        variants: [{ sku: 'FN-IMG', sellPrice: 10, quantity: 1 }],
      })
      expect(res.status).toBe(400)
      const patch = await call('PATCH', `/api/products/${productId}/image`, { image })
      expect(patch.status).toBe(400)
    }
    const ok = await call('PATCH', `/api/products/${productId}/image`,
      { image: 'https://example.com/p.jpg' })
    expect(ok.status).toBe(200)
  })

  it('reports purchases total is net of purchase returns', async () => {
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, idempotencyKey: 'fn-pur-1',
      items: [{ variantId, quantity: 10, unitCost: 40 }],
    })
    expect(purchase.status).toBe(201)
    const saved = (await call('GET', '/api/purchases')).data.items
      .find((x: any) => x.id === purchase.data.id)
    const ret = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.data.id, supplierId, refundMethod: 'credit',
      idempotencyKey: 'fn-pret-1',
      items: [{ purchaseItemId: saved.items[0].id, quantity: 4 }],
    })
    expect(ret.status).toBe(201)
    const report = await call('GET', `/api/reports?from=${today}&to=${today}`)
    expect(report.data.totalPurchasesGross).toBe(400)
    expect(report.data.totalPurchaseReturns).toBe(160)
    expect(report.data.totalPurchases).toBe(240)
  })

  it('cashier search wildcards match literally; drawer job needs manager approval', async () => {
    const cashier = await call('POST', '/api/users', {
      username: 'cashier-fn', pin: '246810', name: 'كاشير', role: 'cashier', branchId,
    })
    expect(cashier.status).toBe(201)
    await markCredentialUpgraded(db, cashier.data.id)
    await call('POST', '/api/auth/login',
      { username: 'cashier-fn', pin: '246810', shopCode }, false)
    const wild = await call('GET', '/api/customers?q=%25%25')
    expect(wild.data).toEqual([])
    const under = await call('GET', '/api/customers?q=__')
    expect(under.data).toEqual([])
    const products = await call('GET', '/api/products?q=%25')
    expect(products.data.total).toBe(0)
    const drawer = await call('POST', '/api/hardware/jobs',
      { deviceType: 'cash_drawer', jobType: 'open_drawer', payload: {} })
    expect(drawer.status).toBe(403)
    expect(drawer.data.needsManagerApproval).toBe(true)
    const approved = await call('POST', '/api/hardware/jobs', {
      deviceType: 'cash_drawer', jobType: 'open_drawer', payload: {},
      managerUsername: 'owner', managerPin: '135790',
    })
    expect(approved.status).toBe(201)
    // Print jobs stay allowed for the cashier's own branch.
    const print = await call('POST', '/api/hardware/jobs',
      { deviceType: 'printer_80', jobType: 'print_receipt', payload: {} })
    expect(print.status).toBe(201)
    cookie = adminCookie
  })

  it('public store: availability only, opaque branch, guest order whitelist', async () => {
    const shop = await call('GET', '/api/shop/functional-shop', undefined, false)
    expect(shop.status).toBe(200)
    const product = shop.data.products.find((p: any) => p.name === 'بيجامة وظيفية')
    expect(product.variants[0].quantity).toBeUndefined()
    expect(product.variants[0].inStock).toBe(true)
    expect(['in_stock', 'low']).toContain(product.variants[0].availability)
    expect(shop.data.branches[0].id).toBeUndefined()
    expect(shop.data.branches[0].key).toBeTruthy()
    const order = await call('POST', '/api/shop/functional-shop/orders', {
      customerName: 'زائرة', customerPhone: '01007776655', fulfillment: 'pickup',
      pickupBranchKey: shop.data.branches[0].key,
      items: [{ variantId, quantity: 1 }], idempotencyKey: 'fn-web-1',
    }, false)
    expect(order.status).toBe(201)
    expect(order.data.orderNo).toBeTruthy()
    expect(order.data.id).toBeUndefined()
    expect(order.data.allocations).toBeUndefined()
    expect(order.data.organization_id).toBeUndefined()
    expect(order.data.customer_id).toBeUndefined()
    expect(JSON.stringify(order.data)).not.toContain('unit_cost')
    expect(JSON.stringify(order.data)).not.toContain('order_ip_hash')
    const retry = await call('POST', '/api/shop/functional-shop/orders', {
      customerName: 'زائرة', customerPhone: '01007776655', fulfillment: 'pickup',
      pickupBranchKey: shop.data.branches[0].key,
      items: [{ variantId, quantity: 1 }], idempotencyKey: 'fn-web-1',
    }, false)
    expect(retry.data.duplicate).toBe(true)
    expect(retry.data.orderNo).toBe(order.data.orderNo)
  })

  it('CSV export neutralizes formula injection incl. leading whitespace', async () => {
    await call('POST', '/api/customers', { name: '  =SUM(A1:A9)', phone: '01001230001' })
    const csv = await call('GET', '/api/customers/export.csv')
    expect(csv.status).toBe(200)
    expect(csv.text).toContain(`"'=عميلة صيغة"`)
    expect(csv.text).toContain(`"'=SUM(A1:A9)"`)
    expect(csv.text).not.toContain(`"=SUM`)
  })
})
