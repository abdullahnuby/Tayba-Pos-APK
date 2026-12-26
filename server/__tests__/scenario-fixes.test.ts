// Scenario fixes (2026-12-23, items 1-31): money/returns/VAT/draft,
// shared factory barcode + canonical codes, import conflicts, online
// cancelled-order retry + pickup branch + dozen per-piece price,
// customer-request normalization/privacy, settings aliases/prefix,
// recurring current-month only, expense future/edit/delete, reports period.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import {
  handleRequest, canonicalBarcode, normalizeArabicText,
  addMonthsClamped, assertValidPeriod,
} from '../app'
import type { Db } from '../db'
import { markCredentialUpgraded } from './activate-user'

let db: Db
let cookie = ''
let shopCode = ''
let slug = ''
let branchId = ''
let variantId = ''
let productId = ''
let categoryId = ''
let customerId = ''
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })
const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })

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

async function call(method: string, p: string, body?: any, useCookie = true, cookieOverride?: string) {
  const ck = cookieOverride ?? cookie
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(useCookie && ck ? { cookie: ck } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie && !cookieOverride) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data, text, setCookie: setCookie?.split(';')[0] || '' }
}
const stock = async (vid = variantId, bid = branchId) => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2', [bid, vid]))[0]?.quantity ?? 0)
const balance = async () => Number((await db.query(
  'SELECT balance FROM customers WHERE id=$1', [customerId]))[0].balance)

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو', slug: 'scenario-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  shopCode = setup.data.organization.shopCode
  slug = setup.data.organization.slug || 'scenario-shop'
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  categoryId = cat.data.id
  const product = await call('POST', '/api/products', {
    name: 'بيجامة سيناريو', categoryId, onlineVisible: true,
    variants: [{ sku: 'SC-001', size: 'L', barcode: '6221111111111', costPrice: 40, sellPrice: 100, quantity: 100 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  productId = product.data.id
  variantId = product.data.variants[0].id
  const customer = await call('POST', '/api/customers', { name: 'عميلة سيناريو', phone: '01001234567' })
  customerId = customer.data.id
}, 60000)

describe('pure helpers', () => {
  it('canonical barcode: Arabic digits, spaces, UPC-A = EAN-13', () => {
    expect(canonicalBarcode('٦٢٢ 1111-111111')).toBe('6221111111111')
    expect(canonicalBarcode('012345678905')).toBe('0012345678905')
    expect(canonicalBarcode(' abc 123 ')).toBe('ABC123')
  })
  it('arabic normalization unifies ة/ه, إ/ا, digits, spacing', () => {
    expect(normalizeArabicText(' بيجامة  إكس ٨ ')).toBe(normalizeArabicText('بيجامه اكس 8'))
  })
  it('subscription month addition clamps at month end', () => {
    expect(addMonthsClamped(new Date(2027, 0, 31), 1).getMonth()).toBe(1)
    expect(addMonthsClamped(new Date(2027, 0, 31), 1).getDate()).toBe(28)
  })
  it('reversed period is an error, not zeroed 200', () => {
    expect(() => assertValidPeriod('2026-12-10', '2026-12-01')).toThrow()
    expect(() => assertValidPeriod('2026-12-01', '2026-12-10')).not.toThrow()
  })
})

describe('sale money guards', () => {
  it('card overpay and fractional quantity are refused', async () => {
    const over = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'card', paid: 150,
      idempotencyKey: 'sc-card-over',
    })
    expect(over.status).toBeGreaterThanOrEqual(400)
    const frac = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1.5 }], paymentMethod: 'cash', paid: 150,
      idempotencyKey: 'sc-frac',
    })
    expect(frac.status).toBeGreaterThanOrEqual(400)
  })

  it('draft without a customer saves (not credit)', async () => {
    const draft = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 0,
      status: 'draft', idempotencyKey: 'sc-draft-1',
    })
    expect(draft.status, JSON.stringify(draft.data)).toBe(201)
    expect(draft.data.status).toBe('draft')
    expect(draft.data.payment_method).not.toBe('credit')
  })

  it('customer payment allocation subtracts returns', async () => {
    const a = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 2 }], paymentMethod: 'credit', paid: 0,
      customerId, idempotencyKey: 'sc-alloc-a',
    })
    expect(a.status).toBe(201)
    const detailA = await call('GET', `/api/sales/${a.data.id}`)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: a.data.id, refundMethod: 'credit', idempotencyKey: 'sc-alloc-ret',
      items: [{ saleItemId: detailA.data.items[0].id, quantity: 1 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    const b = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'credit', paid: 0,
      customerId, idempotencyKey: 'sc-alloc-b',
    })
    expect(b.status).toBe(201)
    expect(await balance()).toBe(200)
    const pay = await call('POST', '/api/customer-payments', {
      customerId, amount: 150, method: 'cash', idempotencyKey: 'sc-alloc-pay',
    })
    expect(pay.status, JSON.stringify(pay.data)).toBe(201)
    const allocs = await db.query(
      `SELECT sale_id, amount FROM customer_payment_allocations
       WHERE customer_payment_id=$1 ORDER BY amount DESC`, [pay.data.id])
    // Invoice A can only take 100 (200 - 100 returned), B takes 50.
    expect(allocs.map((r: any) => Number(r.amount))).toEqual([100, 50])
    expect(await balance()).toBe(50)
    // Delete customer with a balance is refused.
    const del = await call('DELETE', `/api/customers/${customerId}`)
    expect(del.status).toBe(409)
  })

  it('100% discount return restocks at value zero', async () => {
    const before = await stock()
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 0,
      discount: 100, idempotencyKey: 'sc-free-1',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(await stock()).toBe(before - 1)
    const detail = await call('GET', `/api/sales/${sale.data.id}`)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'sc-free-ret',
      items: [{ saleItemId: detail.data.items[0].id, quantity: 1 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    expect(Number(ret.data.total)).toBe(0)
    expect(await stock()).toBe(before)
  })

  it('return over 200 needs a valid manager PIN (wrong PIN refused)', async () => {
    const cashier = await call('POST', '/api/users', {
      username: 'sc-cashier2', pin: '246810', name: 'كاشير مرتجع', role: 'cashier', branchId,
    })
    expect(cashier.status).toBe(201)
    await markCredentialUpgraded(db, cashier.data.id)
    const login = await call('POST', '/api/auth/login',
      { username: 'sc-cashier2', pin: '246810', shopCode }, false, 'none')
    const ck = login.setCookie
    await call('POST', '/api/register-sessions', { openingFloat: 0, pin: '246810' }, true, ck)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 3 }], paymentMethod: 'cash', paid: 300,
      idempotencyKey: 'sc-big-ret-sale',
    }, true, ck)
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    const detail = await call('GET', `/api/sales/${sale.data.id}`, undefined, true, ck)
    const wrong = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'sc-big-ret-1',
      managerUsername: 'owner', managerPin: '000000',
      items: [{ saleItemId: detail.data.items[0].id, quantity: 3 }],
    }, true, ck)
    expect(wrong.status).toBe(403)
    const ok = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'sc-big-ret-2',
      managerUsername: 'owner', managerPin: '135790',
      items: [{ saleItemId: detail.data.items[0].id, quantity: 3 }],
    }, true, ck)
    expect(ok.status, JSON.stringify(ok.data)).toBe(201)
  })

  it('editing a VAT invoice recomputes tax and total', async () => {
    await call('POST', '/api/store-settings', { settings: { vatEnabled: 'true', vatRate: '14', vatInclusive: 'false' } })
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 114, customerId,
      idempotencyKey: 'sc-vat-1',
    })
    expect(Number(sale.data.total)).toBe(114)
    const edit = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', items: [{ variantId, quantity: 2, price: 100 }], discount: 0,
    })
    expect(edit.status, JSON.stringify(edit.data)).toBe(200)
    expect(Number(edit.data.total)).toBe(228)
    expect(Number(edit.data.tax_amount)).toBe(28)
    await call('POST', '/api/store-settings', { settings: { vatEnabled: 'false' } })
  })

  it('offline sync VAT comes from shop settings, never the device payload', async () => {
    await call('POST', '/api/store-settings', { settings: { vatEnabled: 'true', vatRate: '14', vatInclusive: 'false' } })
    const batch = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'sc-device',
      sales: [{
        idempotencyKey: 'sc-sync-vat', paymentMethod: 'cash', paid: 114,
        items: [{ variantId, quantity: 1, unitPrice: 100 }],
        // Tampered/stale device terms must be ignored entirely.
        discount: 0, taxRate: 0, taxInclusive: true, total: 100,
      }],
    })
    expect(batch.data.results[0].status, JSON.stringify(batch.data)).toBe('applied')
    const row = (await db.query(
      'SELECT total, tax_amount, tax_rate FROM sales WHERE id=$1', [batch.data.results[0].serverSaleId]))[0]
    expect(Number(row.total)).toBe(114)
    expect(Number(row.tax_amount)).toBe(14)
    expect(Number(row.tax_rate)).toBe(14)
    await call('POST', '/api/store-settings', { settings: { vatEnabled: 'false' } })
  })
})

describe('barcode / products', () => {
  it('shared factory barcode across sizes of same product; other product refused by name', async () => {
    const edit = await call('PATCH', `/api/products/${productId}`, {
      name: 'بيجامة سيناريو', categoryId,
      variants: [
        { id: variantId, sku: 'SC-001', size: 'L', barcode: '6221111111111', costPrice: 40, sellPrice: 100 },
        { sku: 'SC-002', size: 'XL', barcode: '٦٢٢١١١١١١١١١١', costPrice: 40, sellPrice: 100, quantity: 10 },
      ],
    })
    expect(edit.status, JSON.stringify(edit.data)).toBe(200)
    const variants = await db.query(
      'SELECT size, barcode FROM product_variants WHERE product_id=$1 ORDER BY size', [productId])
    expect(variants).toHaveLength(2)
    expect(variants[0].barcode).toBe('6221111111111')
    expect(variants[1].barcode).toBe('6221111111111')
    const other = await call('POST', '/api/products', {
      name: 'منتج آخر', categoryId,
      variants: [{ sku: 'SC-OTHER', size: 'M', barcode: '6221111111111', costPrice: 10, sellPrice: 50, quantity: 5 }],
    })
    expect(other.status).toBe(409)
    expect(JSON.stringify(other.data)).toContain('بيجامة سيناريو')
  })

  it('swapping two barcodes in one save works; blank keeps, regenerate replaces', async () => {
    const p = await call('POST', '/api/products', {
      name: 'منتج تبديل', categoryId,
      variants: [
        { sku: 'SW-1', size: 'M', barcode: '6222222222222', costPrice: 10, sellPrice: 50, quantity: 5 },
        { sku: 'SW-2', size: 'L', barcode: '6223333333333', costPrice: 10, sellPrice: 50, quantity: 5 },
      ],
    })
    expect(p.status, JSON.stringify(p.data)).toBe(201)
    const [v1, v2] = p.data.variants
    const swap = await call('PATCH', `/api/products/${p.data.id}`, {
      name: 'منتج تبديل', categoryId,
      variants: [
        { id: v1.id, sku: 'SW-1', size: 'M', barcode: '6223333333333', costPrice: 10, sellPrice: 50 },
        { id: v2.id, sku: 'SW-2', size: 'L', barcode: '6222222222222', costPrice: 10, sellPrice: 50 },
      ],
    })
    expect(swap.status, JSON.stringify(swap.data)).toBe(200)
    const blank = await call('PATCH', `/api/products/${p.data.id}`, {
      name: 'منتج تبديل', categoryId,
      variants: [
        { id: v1.id, sku: 'SW-1', size: 'M', barcode: '', costPrice: 10, sellPrice: 50 },
        { id: v2.id, sku: 'SW-2', size: 'L', barcode: '6222222222222', costPrice: 10, sellPrice: 50 },
      ],
    })
    expect(blank.status).toBe(200)
    let rows = await db.query('SELECT sku, barcode FROM product_variants WHERE product_id=$1 ORDER BY sku', [p.data.id])
    expect(rows[0].barcode).toBe('6223333333333') // blank kept the printed code
    const regen = await call('PATCH', `/api/products/${p.data.id}`, {
      name: 'منتج تبديل', categoryId,
      variants: [
        { id: v1.id, sku: 'SW-1', size: 'M', barcode: '', regenerateBarcode: true, costPrice: 10, sellPrice: 50 },
        { id: v2.id, sku: 'SW-2', size: 'L', barcode: '6222222222222', costPrice: 10, sellPrice: 50 },
      ],
    })
    expect(regen.status).toBe(200)
    rows = await db.query('SELECT sku, barcode FROM product_variants WHERE product_id=$1 ORDER BY sku', [p.data.id])
    expect(rows[0].barcode).not.toBe('6223333333333')
    expect(rows[0].barcode).toBeTruthy()
  })

  it('server search finds a barcode typed with Arabic digits/spaces', async () => {
    const found = await call('GET', `/api/products?q=${encodeURIComponent('٦٢٢ 1111111111')}`)
    expect(found.data.items.some((i: any) => i.id === productId)).toBe(true)
  })

  it('import refuses to overwrite a different size via barcode', async () => {
    const imp = await call('POST', '/api/products/import', {
      mode: 'update',
      rows: [{
        productName: 'بيجامة سيناريو', categoryName: 'بيجامات', sku: 'SC-NEW',
        size: 'XXL', barcode: '6221111111111', costPrice: 40, sellPrice: 100, quantity: 7,
      }],
    })
    // Same product + new size sharing the factory code is the allowed path:
    // it must create the XXL variant, never overwrite L/XL stock.
    const rows = await db.query(
      'SELECT size FROM product_variants WHERE product_id=$1 ORDER BY size', [productId])
    expect(rows.map((r: any) => r.size)).toContain('XXL')
    const conflict = await call('POST', '/api/products/import', {
      mode: 'update',
      rows: [{
        productName: 'منتج مختلف', categoryName: 'بيجامات', sku: 'XX-1',
        size: 'M', barcode: '6221111111111', costPrice: 10, sellPrice: 50, quantity: 3,
      }],
    })
    expect(conflict.data.created ?? 0).toBe(0)
    expect(JSON.stringify(conflict.data)).toMatch(/باركود|تعارض|مستخدم/)
    expect(imp.status).toBe(200)
  })
})

describe('online store', () => {
  it('dozen-priced variant shows/charges per piece; cancelled retry is 409', async () => {
    const dozen = await call('POST', '/api/products', {
      name: 'شراب دستة', categoryId, onlineVisible: true,
      variants: [{
        sku: 'DZ-1', size: 'واحد', costPrice: 120, sellPrice: 240,
        saleUnit: 'dozen', saleUnitFactor: 12, quantity: 100,
      }],
    })
    expect(dozen.status, JSON.stringify(dozen.data)).toBe(201)
    const dzVariant = dozen.data.variants[0].id
    const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    const prod = shop.data.products.find((x: any) => x.name === 'شراب دستة')
    expect(prod.variants[0].price).toBe(20)
    const orderBody = {
      customerName: 'عميلة متجر', customerPhone: '01009998877',
      fulfillment: 'delivery', city: 'الأقصر', address: 'شارع',
      items: [{ variantId: dzVariant, quantity: 3 }], idempotencyKey: 'sc-web-1',
    }
    const order = await call('POST', `/api/shop/${slug}/orders`, orderBody, false)
    expect(order.status, JSON.stringify(order.data)).toBe(201)
    expect(order.data.subtotal).toBe(60)
    const admin = (await call('GET', '/api/online-orders')).data.items
      .find((o: any) => o.orderNo === order.data.orderNo)
    expect((await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'cancelled' })).status).toBe(200)
    const retry = await call('POST', `/api/shop/${slug}/orders`, orderBody, false)
    expect(retry.status).toBe(409)
    expect(retry.data.code).toBe('ORDER_CANCELLED')
  })

  it('pickup order reserves only from the pickup branch', async () => {
    const branch2 = await call('POST', '/api/branches', { code: 'SC2', name: 'فرع سيناريو الثاني' })
    expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
    const branch2Id = branch2.data.id
    // Stock exists only in branch 1; pickup from branch 2 must refuse.
    const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    const key2 = shop.data.branches.find((b: any) => b.name === 'فرع سيناريو الثاني')?.key
    expect(key2).toBeTruthy()
    const order = await call('POST', `/api/shop/${slug}/orders`, {
      customerName: 'عميلة استلام', customerPhone: '01009998878',
      fulfillment: 'pickup', pickupBranchKey: key2,
      items: [{ variantId, quantity: 1 }], idempotencyKey: 'sc-pickup-1',
    }, false)
    expect(order.status).toBe(409)
    expect(JSON.stringify(order.data)).toContain('فرع الاستلام')
    // Manager can read branch 2 explicitly (branch switcher is real).
    const at2 = await call('GET', `/api/products?q=SC-001&branchId=${branch2Id}`)
    expect(at2.status).toBe(200)
    expect(at2.data.items[0].variants.find((v: any) => v.sku === 'SC-001').quantity).toBe(0)
  })
})

describe('customer requests', () => {
  it('groups normalized variants; cashier gets no phone numbers', async () => {
    await call('POST', '/api/customer-requests', { query: 'بيجامة قطيفة', size: 'XL', customerId })
    await call('POST', '/api/customer-requests', { query: 'بيجامه قطيفه', size: 'xl', customerPhone: '01001234567' })
    const mgr = await call('GET', '/api/customer-requests')
    const group = mgr.data.items.find((i: any) => i.requests >= 2)
    expect(group).toBeTruthy()
    expect(group.customers.length).toBeGreaterThan(0)
    const cashier = await call('POST', '/api/users', {
      username: 'sc-cashier', pin: '246810', name: 'كاشير سيناريو', role: 'cashier', branchId,
    })
    expect(cashier.status).toBe(201)
    await markCredentialUpgraded(db, cashier.data.id)
    const login = await call('POST', '/api/auth/login',
      { username: 'sc-cashier', pin: '246810', shopCode }, false, 'none')
    const cashierView = await call('GET', '/api/customer-requests', undefined, true, login.setCookie)
    expect(cashierView.status).toBe(200)
    for (const item of cashierView.data.items) expect(item.customers).toEqual([])
    // Cashier cannot resume/void someone else's draft via a new sale.
    const drafts = await db.query("SELECT id FROM sales WHERE status='draft' LIMIT 1")
    if (drafts.length) {
      const resume = await call('POST', '/api/sales', {
        items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 100,
        resumeDraftId: drafts[0].id, idempotencyKey: 'sc-resume-other',
      }, true, login.setCookie)
      // Either refused outright or the draft stays untouched (not consumed).
      const still = await db.query('SELECT status FROM sales WHERE id=$1', [drafts[0].id])
      expect(still[0].status).toBe('draft')
      expect(resume.status).toBeGreaterThanOrEqual(200)
    }
  })
})

describe('settings / accounting / reports', () => {
  it('aliases save, unknown keys are reported, prefix applies', async () => {
    const save = await call('POST', '/api/store-settings', {
      settings: {
        storeTaxNumber: '999888', saleInvoicePrefix: 'INV', loyaltyEnabled: 'true',
        barcodeLabelCalibration: '{"active":"x","profiles":{}}', nonsenseKey: '1',
      },
    })
    expect(save.status).toBe(200)
    expect(save.data.ignored).toContain('nonsenseKey')
    const settings = await call('GET', '/api/store-settings')
    const flat = settings.data.settings || settings.data
    expect(flat.taxNumber).toBe('999888')
    expect(flat.invoicePrefix).toBe('INV')
    expect(flat.loyaltyEnabled).toBe('true')
    expect(flat.barcodeLabelCalibration).toBeTruthy()
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 100,
      idempotencyKey: 'sc-prefix-1',
    })
    expect(String(sale.data.invoiceNo || sale.data.invoice_no)).toContain('INV')
  })

  it('recurring generates current month only; future expense/owner refused; expense edit/delete', async () => {
    const rec = await call('POST', '/api/recurring-expenses', {
      name: 'إيجار قديم', category: 'إيجار', amount: 10, dayOfMonth: 1,
      startDate: '2025-01-01', paymentMethod: 'cash', confirmOverdraft: true,
    })
    expect(rec.status, JSON.stringify(rec.data)).toBe(201)
    const rows = await db.query(
      'SELECT period_month FROM expenses WHERE recurring_expense_id=$1', [rec.data.id])
    expect(rows.length).toBeLessThanOrEqual(1)
    if (rows.length) expect(String(rows[0].period_month)).toContain(today.slice(0, 7))

    const future = await call('POST', '/api/expenses', {
      category: 'مستقبل', amount: 10, date: tomorrow, confirmOverdraft: true,
    })
    expect(future.status).toBeGreaterThanOrEqual(400)
    const futureOwner = await call('POST', '/api/owner-transactions', {
      type: 'contribution', amount: 10, date: tomorrow,
    })
    expect(futureOwner.status).toBeGreaterThanOrEqual(400)

    const exp = await call('POST', '/api/expenses', {
      category: 'غلطة', amount: 30, date: today, paymentMethod: 'cash', confirmOverdraft: true,
    })
    expect(exp.status, JSON.stringify(exp.data)).toBe(201)
    const edit = await call('PATCH', `/api/expenses/${exp.data.id}`, { amount: 25 })
    expect(edit.status, JSON.stringify(edit.data)).toBe(200)
    const del = await call('DELETE', `/api/expenses/${exp.data.id}`)
    expect(del.status, JSON.stringify(del.data)).toBe(200)
    const gone = await db.query('SELECT id FROM expenses WHERE id=$1', [exp.data.id])
    expect(gone).toHaveLength(0)
  })

  it('reversed report period is refused', async () => {
    const r = await call('GET', '/api/reports?from=2026-12-10&to=2026-12-01')
    expect(r.status).toBeGreaterThanOrEqual(400)
    const pnl = await call('GET', '/api/reports/pnl?from=2026-12-10&to=2026-12-01')
    expect(pnl.status).toBeGreaterThanOrEqual(400)
  })
})
