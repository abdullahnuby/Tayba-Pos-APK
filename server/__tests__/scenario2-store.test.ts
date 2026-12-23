// Scenario round 2 (store): customer name search, store VAT, duplicate
// variant limit, priceless products vs LIMIT, pickup rules, stock error
// correction data.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let slug = ''
let branchId = ''
let variantId = ''
let categoryId = ''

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
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data, text }
}

let phoneSeq = 0
const phone = () => `010${String(10000000 + (++phoneSeq))}`
async function shopBranchKey() {
  const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
  return shop.data.branches[0].key as string
}
async function order(body: any) {
  return call('POST', `/api/shop/${slug}/orders`, {
    customerName: 'عميلة متجر', customerPhone: phone(),
    fulfillment: 'delivery', city: 'الأقصر', address: 'شارع التلفزيون',
    items: [{ variantId, quantity: 1 }],
    idempotencyKey: `sc2-${Math.random().toString(36).slice(2)}`,
    ...body,
  }, false)
}
async function adminOrder(orderNo: string) {
  const list = await call('GET', '/api/online-orders?pageSize=100')
  return list.data.items.find((o: any) => o.orderNo === orderNo)
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٢', slug: 'scenario2-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  slug = setup.data.organization.slug
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  categoryId = cat.data.id
  const product = await call('POST', '/api/products', {
    name: 'بيجامة متجر', categoryId, onlineVisible: true,
    variants: [{ sku: 'SC2-001', size: 'L', barcode: '6222222222222', costPrice: 40, sellPrice: 100, quantity: 100 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
}, 60000)

describe('customer search by name', () => {
  it('manager name search returns only matches, not everyone', async () => {
    await call('POST', '/api/customers', { name: 'سارة أحمد', phone: '01001110001' })
    await call('POST', '/api/customers', { name: 'منى خالد', phone: '01001110002' })
    await call('POST', '/api/customers', { name: 'هبة سامي', phone: '01001110003' })
    const byName = await call('GET', `/api/customers?q=${encodeURIComponent('سارة')}`)
    const items = Array.isArray(byName.data) ? byName.data : byName.data.items
    expect(items.map((c: any) => c.name)).toEqual(['سارة أحمد'])
    const byPhone = await call('GET', '/api/customers?q=01001110002')
    const phoneItems = Array.isArray(byPhone.data) ? byPhone.data : byPhone.data.items
    expect(phoneItems.map((c: any) => c.name)).toEqual(['منى خالد'])
    const wild = await call('GET', '/api/customers?q=%25%25')
    const wildItems = Array.isArray(wild.data) ? wild.data : wild.data.items
    expect(wildItems).toEqual([])
  })
})

describe('store order VAT', () => {
  it('exclusive VAT is added to the order and recorded on the delivered sale', async () => {
    await call('POST', '/api/store-settings', {
      settings: { vatEnabled: 'true', vatRate: '14', vatInclusive: 'false', onlineDeliveryFee: '50' },
    })
    const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shop.data.settings.vatEnabled).toBe(true)
    expect(shop.data.settings.vatRate).toBe(14)
    expect(shop.data.settings.vatInclusive).toBe(false)
    const placed = await order({ items: [{ variantId, quantity: 2 }] })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    expect(placed.data.subtotal).toBe(200)
    expect(placed.data.taxAmount).toBe(28)
    expect(placed.data.deliveryFee).toBe(50)
    expect(placed.data.total).toBe(278)
    const admin = await adminOrder(placed.data.orderNo)
    expect(admin.taxAmount).toBe(28)
    // Correcting the delivery fee keeps the tax in the total.
    const fee = await call('PATCH', `/api/online-orders/${admin.id}`, { deliveryFee: 30 })
    expect(fee.data.total).toBe(258)
    for (const st of ['confirmed', 'preparing', 'ready', 'shipped', 'delivered']) {
      const patch = await call('PATCH', `/api/online-orders/${admin.id}`, { status: st })
      expect(patch.status, `${st}: ${JSON.stringify(patch.data)}`).toBe(200)
    }
    const sale = (await db.query(
      'SELECT tax_rate, tax_amount, tax_inclusive, total FROM sales WHERE online_order_id=$1',
      [admin.id]))[0]
    expect(Number(sale.tax_rate)).toBe(14)
    expect(Number(sale.tax_amount)).toBe(28)
    expect(sale.tax_inclusive).toBe(false)
    expect(Number(sale.total)).toBe(258)
  })

  it('inclusive VAT is extracted, not added twice', async () => {
    await call('POST', '/api/store-settings', {
      settings: { vatEnabled: 'true', vatRate: '14', vatInclusive: 'true', onlineDeliveryFee: '0' },
    })
    const placed = await order({ items: [{ variantId, quantity: 1 }] })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    expect(placed.data.subtotal).toBe(100)
    expect(placed.data.taxAmount).toBe(12.28)
    expect(placed.data.total).toBe(100)
    await call('POST', '/api/store-settings', { settings: { vatEnabled: 'false' } })
  })
})

describe('duplicate variant lines', () => {
  it('repeating one variant cannot bypass the per-variant limit of 30', async () => {
    const placed = await order({
      items: [{ variantId, quantity: 20 }, { variantId, quantity: 20 }],
    })
    expect(placed.status).toBeGreaterThanOrEqual(400)
    expect(JSON.stringify(placed.data)).toContain('30')
    // The same total split under the limit still merges into one line.
    const ok = await order({
      items: [{ variantId, quantity: 2 }, { variantId, quantity: 3 }],
    })
    expect(ok.status, JSON.stringify(ok.data)).toBe(201)
    expect(ok.data.items).toHaveLength(1)
    expect(ok.data.items[0].quantity).toBe(5)
  })
})

describe('priceless products and catalog LIMIT', () => {
  it('products without a price do not hide priced ones from the first page', async () => {
    // Priceless products sort before the priced one alphabetically, so a
    // LIMIT-then-filter page would come back empty/short.
    for (let i = 0; i < 3; i++) {
      const p = await call('POST', '/api/products', {
        name: `أأأ بلا سعر ${i}`, categoryId, onlineVisible: true,
        variants: [{ sku: `SC2-NOPRICE-${i}`, size: 'M', costPrice: 10, sellPrice: 0, quantity: 5 }],
      })
      expect(p.status, JSON.stringify(p.data)).toBe(201)
    }
    const shop = await call('GET', `/api/shop/${slug}?pageSize=2`, undefined, false)
    expect(shop.status).toBe(200)
    expect(shop.data.products.length).toBeGreaterThan(0)
    expect(shop.data.products.every((p: any) => p.variants.length > 0)).toBe(true)
    expect(shop.data.products.map((p: any) => p.name)).toContain('بيجامة متجر')
  })
})

describe('pickup rules', () => {
  it('pickup without a branch is refused', async () => {
    const placed = await order({ fulfillment: 'pickup', address: undefined })
    expect(placed.status).toBeGreaterThanOrEqual(400)
    expect(JSON.stringify(placed.data)).toContain('فرع الاستلام')
  })

  it('pickup order takes no delivery fee and cannot be shipped', async () => {
    const placed = await order({
      fulfillment: 'pickup', pickupBranchKey: await shopBranchKey(), address: undefined,
    })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    expect(placed.data.deliveryFee).toBe(0)
    const admin = await adminOrder(placed.data.orderNo)
    const fee = await call('PATCH', `/api/online-orders/${admin.id}`, { deliveryFee: 40 })
    expect(fee.status).toBe(409)
    for (const st of ['confirmed', 'preparing', 'ready']) {
      expect((await call('PATCH', `/api/online-orders/${admin.id}`, { status: st })).status).toBe(200)
    }
    const shipped = await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'shipped' })
    expect(shipped.status).toBe(409)
    const delivered = await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'delivered' })
    expect(delivered.status).toBe(200)
  })
})

describe('stock failure correction data', () => {
  it('insufficient stock error names the variant and the available quantity', async () => {
    const scarce = await call('POST', '/api/products', {
      name: 'صنف نادر', categoryId, onlineVisible: true,
      variants: [{ sku: 'SC2-SCARCE', size: 'S', costPrice: 10, sellPrice: 80, quantity: 2 }],
    })
    const scarceVariant = scarce.data.variants[0].id
    const placed = await order({ items: [{ variantId: scarceVariant, quantity: 5 }] })
    expect(placed.status).toBe(409)
    expect(placed.data.code).toBe('INSUFFICIENT_STOCK')
    expect(placed.data.variantId).toBe(scarceVariant)
    expect(placed.data.available).toBe(2)
    expect(placed.data.requested).toBe(5)
  })
})
