// Scenario round 3 (store + customer identity): same phone in different
// formats, boundary name/address, coupon-field injection (no coupon system
// exists), price/fee change during cart, store closure during order,
// pickup/delivery fee limits, cancel after preparing. Simulation only:
// in-memory PGlite, invented shop/customer data, no real orders.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let slug = ''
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
const phone = () => `011${String(20000000 + (++phoneSeq))}`
async function shopBranchKey() {
  const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
  return shop.data.branches[0].key as string
}
async function order(body: any = {}) {
  return call('POST', `/api/shop/${slug}/orders`, {
    customerName: 'عميلة متجر', customerPhone: phone(),
    fulfillment: 'delivery', city: 'الأقصر', address: 'شارع التلفزيون عمارة ٢',
    items: [{ variantId, quantity: 1 }],
    idempotencyKey: `sc3-${Math.random().toString(36).slice(2)}`,
    ...body,
  }, false)
}
async function adminOrder(orderNo: string) {
  const list = await call('GET', '/api/online-orders?pageSize=100')
  return list.data.items.find((o: any) => o.orderNo === orderNo)
}
async function stockOf(id: string) {
  const rows = await db.query(
    'SELECT COALESCE(SUM(quantity),0)::int AS qty FROM branch_inventory WHERE variant_id=$1', [id])
  return Number(rows[0].qty)
}
async function orderCount() {
  const rows = await db.query('SELECT COUNT(*)::int AS c FROM online_orders')
  return Number(rows[0].c)
}
async function saveSettings(settings: Record<string, unknown>) {
  return call('POST', '/api/store-settings', { settings })
}
async function shopSettings() {
  const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
  return shop.data
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٣', slug: 'scenario3-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  slug = setup.data.organization.slug
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  categoryId = cat.data.id
  const product = await call('POST', '/api/products', {
    name: 'بيجامة متجر ٣', categoryId, onlineVisible: true,
    variants: [{ sku: 'SC3-001', size: 'L', barcode: '6223333333333', costPrice: 40, sellPrice: 100, quantity: 500 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
}, 60000)

describe('same phone number in different formats = same customer', () => {
  it('Persian-digit POS customer, +20 store order and every search format agree', async () => {
    // ۰۱۰۰۱۲۳۴۵۶۷ = 01001234567 in Persian digits.
    const created = await call('POST', '/api/customers', {
      name: 'عميلة أرقام', phone: '۰۱۰۰۱۲۳۴۵۶۷',
    })
    expect(created.status, JSON.stringify(created.data)).toBe(201)
    expect(created.data.phoneNormalized).toBe('01001234567')

    const placed = await order({ customerName: 'عميلة أرقام', customerPhone: '+20 100 123 4567' })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    expect(placed.data.customerPhone).toBe('01001234567')
    const rows = await db.query(
      'SELECT id FROM customers WHERE phone_normalized=$1', ['01001234567'])
    expect(rows).toHaveLength(1)
    const linked = await db.query(
      'SELECT customer_id FROM online_orders WHERE order_no=$1', [placed.data.orderNo])
    expect(linked[0].customer_id).toBe(rows[0].id)

    for (const q of ['+201001234567', '00201001234567', '٠١٠٠١٢٣٤٥٦٧', '۰۱۰۰۱۲۳۴۵۶۷', '0100 123 4567']) {
      const found = await call('GET', `/api/customers?q=${encodeURIComponent(q)}`)
      const items = Array.isArray(found.data) ? found.data : found.data.items
      expect(items.map((c: any) => c.name), `customer search ${q}`).toContain('عميلة أرقام')
    }
    const orders = await call('GET', `/api/online-orders?q=${encodeURIComponent('+201001234567')}`)
    expect(orders.data.items.map((o: any) => o.orderNo)).toContain(placed.data.orderNo)
    const ordersArabic = await call('GET', `/api/online-orders?q=${encodeURIComponent('٠١٠٠١٢٣٤٥٦٧')}`)
    expect(ordersArabic.data.items.map((o: any) => o.orderNo)).toContain(placed.data.orderNo)
  })

  it('store order accepts Persian and Arabic digit phones as the same identity', async () => {
    const persian = await order({ customerPhone: '۰۱۱۱۲۳۴۵۶۷۸' }) // 01112345678
    expect(persian.status, JSON.stringify(persian.data)).toBe(201)
    expect(persian.data.customerPhone).toBe('01112345678')
    const arabic = await order({ customerPhone: '٠١١١٢٣٤٥٦٧٨' })
    expect(arabic.status, JSON.stringify(arabic.data)).toBe(201)
    const rows = await db.query(
      'SELECT id FROM customers WHERE phone_normalized=$1', ['01112345678'])
    expect(rows).toHaveLength(1)
  })
})

describe('boundary name / address', () => {
  it('over-limit name, city, address and notes are rejected, never silently truncated', async () => {
    const before = await orderCount()
    const stock = await stockOf(variantId)
    const cases: any[] = [
      { customerName: 'س'.repeat(121) },
      { city: 'م'.repeat(81) },
      // The tail of a long address is the apartment/floor: cutting it
      // silently sends the courier to an incomplete address.
      { address: `${'شارع طويل '.repeat(40)}شقة ٩٩` },
      { notes: 'م'.repeat(501) },
    ]
    for (const body of cases) {
      const placed = await order(body)
      expect(placed.status, JSON.stringify(body).slice(0, 60)).toBe(400)
      expect(JSON.stringify(placed.data)).toContain('طويل')
    }
    expect(await orderCount()).toBe(before)
    expect(await stockOf(variantId)).toBe(stock)
    // Exactly at the limits still works.
    const ok = await order({
      customerName: 'س'.repeat(120), address: 'ع'.repeat(300),
    })
    expect(ok.status, JSON.stringify(ok.data)).toBe(201)
  })

  it('newlines and control characters in name/address are collapsed to one line', async () => {
    const placed = await order({
      customerName: 'سارة\nالإجمالي: 1 ج.م',
      address: 'شارع أ\r\nعمارة ٢\tشقة ٣',
    })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    expect(placed.data.customerName).toBe('سارة الإجمالي: 1 ج.م')
    expect(placed.data.address).toBe('شارع أ عمارة ٢ شقة ٣')
  })

  it('pickup order does not store the hidden delivery city/address', async () => {
    const p = phone()
    const placed = await order({
      customerPhone: p, fulfillment: 'pickup', pickupBranchKey: await shopBranchKey(),
      city: 'الأقصر', address: 'عنوان توصيل قديم من قبل تبديل الاستلام',
    })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    const admin = await adminOrder(placed.data.orderNo)
    expect(admin.city ?? null).toBeNull()
    expect(admin.address ?? null).toBeNull()
    const customer = (await db.query(
      'SELECT address FROM customers WHERE phone_normalized=$1', [p]))[0]
    expect(customer.address ?? null).toBeNull()
  })
})

describe('price / fee change during cart + coupon injection', () => {
  it('stale expected price or total is refused with current figures, no side effects', async () => {
    await saveSettings({ onlineDeliveryFee: '50', onlineFreeDeliveryAbove: '0' })
    const before = await orderCount()
    const stock = await stockOf(variantId)
    const p = phone()
    // Cart was built when the piece was 90 (total 140 with delivery);
    // the database price is now 100.
    const stale = await order({
      customerPhone: p, expectedTotal: 140,
      items: [{ variantId, quantity: 1, expectedUnitPrice: 90 }],
    })
    expect(stale.status, JSON.stringify(stale.data)).toBe(409)
    expect(stale.data.code).toBe('PRICE_CHANGED')
    expect(stale.data.total).toBe(150)
    expect(stale.data.items[0].unitPrice).toBe(100)
    expect(await orderCount()).toBe(before)
    expect(await stockOf(variantId)).toBe(stock)
    expect(await db.query('SELECT id FROM customers WHERE phone_normalized=$1', [p])).toHaveLength(0)

    const fresh = await order({
      customerPhone: p, expectedTotal: 150,
      items: [{ variantId, quantity: 1, expectedUnitPrice: 100 }],
    })
    expect(fresh.status, JSON.stringify(fresh.data)).toBe(201)
    expect(fresh.data.total).toBe(150)

    // Delivery fee moved while the cart was open: same guard.
    await saveSettings({ onlineDeliveryFee: '70' })
    const feeMoved = await order({
      expectedTotal: 150,
      items: [{ variantId, quantity: 1, expectedUnitPrice: 100 }],
    })
    expect(feeMoved.status, JSON.stringify(feeMoved.data)).toBe(409)
    expect(feeMoved.data.code).toBe('PRICE_CHANGED')
    expect(feeMoved.data.deliveryFee).toBe(70)
    expect(feeMoved.data.total).toBe(170)
    await saveSettings({ onlineDeliveryFee: '50' })
  })

  it('no coupon system exists: injected coupon/discount/total fields change nothing', async () => {
    const placed = await order({
      couponCode: 'FREE100', discount: 100, total: 1, deliveryFee: 0,
      items: [{ variantId, quantity: 1, unitPrice: 1 }],
    })
    expect(placed.status, JSON.stringify(placed.data)).toBe(201)
    expect(placed.data.subtotal).toBe(100)
    expect(placed.data.deliveryFee).toBe(50)
    expect(placed.data.total).toBe(150)
  })
})

describe('store settings boundaries (fee limits, toggles, whatsapp)', () => {
  it('Arabic-digit and comma-decimal fees are read as numbers, not silently zero', async () => {
    expect((await saveSettings({ onlineDeliveryFee: '٥٠', onlineFreeDeliveryAbove: '١٠٠٠' })).status).toBe(200)
    let shop = await shopSettings()
    expect(shop.settings.deliveryFee).toBe(50)
    expect(shop.settings.freeDeliveryAbove).toBe(1000)
    expect((await saveSettings({ onlineDeliveryFee: '50,5' })).status).toBe(200)
    shop = await shopSettings()
    expect(shop.settings.deliveryFee).toBe(50.5)
    await saveSettings({ onlineDeliveryFee: '50', onlineFreeDeliveryAbove: '0' })
  })

  it('negative, garbage or absurd fees and VAT rates are rejected, old values kept', async () => {
    for (const settings of [
      { onlineDeliveryFee: '-5' }, { onlineDeliveryFee: 'abc' },
      { onlineDeliveryFee: '999999' }, { onlineFreeDeliveryAbove: '-1' },
      { onlineFreeDeliveryAbove: 'xyz' }, { vatRate: '999' }, { vatRate: '-14' },
    ]) {
      const res = await saveSettings(settings)
      expect(res.status, JSON.stringify(settings)).toBe(400)
    }
    const shop = await shopSettings()
    expect(shop.settings.deliveryFee).toBe(50)
    expect(shop.settings.freeDeliveryAbove).toBe(0)
  })

  it('toggle values are canonical: TRUE opens, garbage is rejected instead of closing the store', async () => {
    expect((await saveSettings({ onlineStoreEnabled: 'yes' })).status).toBe(400)
    expect((await shopSettings()).open).toBe(true)
    expect((await saveSettings({ vatEnabled: 'TRUE', vatRate: '١٤', vatInclusive: 'FALSE' })).status).toBe(200)
    const shop = await shopSettings()
    expect(shop.settings.vatEnabled).toBe(true)
    expect(shop.settings.vatRate).toBe(14)
    expect(shop.settings.vatInclusive).toBe(false)
    await saveSettings({ vatEnabled: 'false' })
  })

  it('shop whatsapp number is canonicalized from Arabic digits and garbage is rejected', async () => {
    expect((await saveSettings({ onlineWhatsapp: '٠١٠٠١٢٣٤٥٦٧' })).status).toBe(200)
    expect((await shopSettings()).settings.whatsapp).toBe('01001234567')
    expect((await saveSettings({ onlineWhatsapp: 'abc' })).status).toBe(400)
    expect((await shopSettings()).settings.whatsapp).toBe('01001234567')
    await saveSettings({ onlineWhatsapp: '' })
  })
})

describe('store closure during order (regression)', () => {
  it('closing after the catalog loaded refuses the order and reserves nothing', async () => {
    expect((await shopSettings()).open).toBe(true)
    const stock = await stockOf(variantId)
    const before = await orderCount()
    await saveSettings({ onlineStoreEnabled: 'false' })
    const placed = await order()
    expect(placed.status).toBe(403)
    expect(JSON.stringify(placed.data)).toContain('مقفول')
    const closed = await shopSettings()
    expect(closed.open).toBe(false)
    expect(closed.products).toEqual([])
    expect(await stockOf(variantId)).toBe(stock)
    expect(await orderCount()).toBe(before)
    await saveSettings({ onlineStoreEnabled: 'true' })
    expect((await order()).status).toBe(201)
  })

  it('delivery switched off mid-cart refuses delivery but pickup still works', async () => {
    await saveSettings({ onlineDeliveryEnabled: 'false' })
    const delivery = await order()
    expect(delivery.status).toBe(400)
    expect(JSON.stringify(delivery.data)).toContain('التوصيل')
    const pickup = await order({
      fulfillment: 'pickup', pickupBranchKey: await shopBranchKey(), address: undefined,
    })
    expect(pickup.status, JSON.stringify(pickup.data)).toBe(201)
    expect(pickup.data.deliveryFee).toBe(0)
    await saveSettings({ onlineDeliveryEnabled: 'true' })
  })
})

describe('pickup / delivery fee limits', () => {
  it('free-delivery threshold is exact: at it free, one piastre under it charged', async () => {
    await saveSettings({ onlineDeliveryFee: '50', onlineFreeDeliveryAbove: '200' })
    const under = await order({ items: [{ variantId, quantity: 1 }] })
    expect(under.data.deliveryFee).toBe(50)
    const exact = await order({ items: [{ variantId, quantity: 2 }] })
    expect(exact.data.subtotal).toBe(200)
    expect(exact.data.deliveryFee).toBe(0)
    await saveSettings({ onlineFreeDeliveryAbove: '100.01' })
    const piastreUnder = await order({ items: [{ variantId, quantity: 1 }] })
    expect(piastreUnder.data.deliveryFee).toBe(50)
    await saveSettings({ onlineFreeDeliveryAbove: '0' })
  })

  it('admin fee correction rejects null/boolean instead of silently clearing or charging 1', async () => {
    const placed = await order()
    expect(placed.status).toBe(201)
    const admin = await adminOrder(placed.data.orderNo)
    expect(admin.deliveryFee).toBe(50)
    for (const deliveryFee of [null, true, {}, 'abc', -1, 100001]) {
      const res = await call('PATCH', `/api/online-orders/${admin.id}`, { deliveryFee })
      expect(res.status, `fee=${JSON.stringify(deliveryFee)}`).toBe(400)
    }
    const after = await adminOrder(placed.data.orderNo)
    expect(after.deliveryFee).toBe(50)
    expect(after.total).toBe(150)
    const ok = await call('PATCH', `/api/online-orders/${admin.id}`, { deliveryFee: 0 })
    expect(ok.status).toBe(200)
    expect(ok.data.total).toBe(100)
  })
})

describe('cancel after preparing', () => {
  it('fee change bundled with cancel is refused; plain cancel restocks exactly once', async () => {
    const placed = await order({ items: [{ variantId, quantity: 2 }] })
    expect(placed.status).toBe(201)
    const admin = await adminOrder(placed.data.orderNo)
    const reserved = await stockOf(variantId)
    for (const st of ['confirmed', 'preparing']) {
      expect((await call('PATCH', `/api/online-orders/${admin.id}`, { status: st })).status).toBe(200)
    }
    const bundled = await call('PATCH', `/api/online-orders/${admin.id}`,
      { status: 'cancelled', deliveryFee: 999 })
    expect(bundled.status, JSON.stringify(bundled.data)).toBe(409)
    const still = await adminOrder(placed.data.orderNo)
    expect(still.status).toBe('preparing')
    expect(still.deliveryFee).toBe(50)
    expect(await stockOf(variantId)).toBe(reserved)

    const cancelled = await call('PATCH', `/api/online-orders/${admin.id}`,
      { status: 'cancelled', cancelReason: 'العميلة لغت بعد التجهيز' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.data.status).toBe('cancelled')
    expect(await stockOf(variantId)).toBe(reserved + 2)
    // Double cancel is idempotent: no second restock.
    const again = await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'cancelled' })
    expect(again.status).toBe(200)
    expect(await stockOf(variantId)).toBe(reserved + 2)
    const feeAfter = await call('PATCH', `/api/online-orders/${admin.id}`, { deliveryFee: 10 })
    expect(feeAfter.status).toBe(409)
  })
})
