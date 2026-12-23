// Scenario round 4 (store + orders + customers + whatsapp + «عميل سأل»,
// new combinations): idempotency-key reuse by a different customer/cart,
// Arabic-variant + LIKE-wildcard search in catalog/orders/customers,
// asked-item notify dedupe + field bounds + identity mismatch, whatsapp
// number validation, fulfillment/quantity type confusion, delivered ->
// returned exactly once, garbage numeric query params, reservation expiry
// vs admin confirm. Simulation only: in-memory PGlite, invented data.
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
const phone = () => `011${String(30000000 + (++phoneSeq))}`
async function shopBranchKey() {
  const shop = await call('GET', `/api/shop/${slug}`, undefined, false)
  return shop.data.branches[0].key as string
}
async function order(body: any = {}) {
  return call('POST', `/api/shop/${slug}/orders`, {
    customerName: 'عميلة متجر ٤', customerPhone: phone(),
    fulfillment: 'delivery', city: 'الأقصر', address: 'شارع التلفزيون عمارة ٢',
    items: [{ variantId, quantity: 1 }],
    idempotencyKey: `sc4-${Math.random().toString(36).slice(2)}`,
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
async function saveSettings(settings: Record<string, unknown>) {
  return call('POST', '/api/store-settings', { settings })
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٤', slug: 'scenario4-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  slug = setup.data.organization.slug
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات حريمي' })
  categoryId = cat.data.id
  const product = await call('POST', '/api/products', {
    name: 'بيجامة قطيفة', categoryId, onlineVisible: true,
    variants: [{ sku: 'SC4-001', size: 'L', barcode: '6224444444444', costPrice: 40, sellPrice: 100, quantity: 500 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
  const pct = await call('POST', '/api/products', {
    name: 'ترينج خصم 50% شتوي', categoryId, onlineVisible: true,
    variants: [{ sku: 'SC4-002', size: 'M', barcode: '6224444444451', costPrice: 60, sellPrice: 200, quantity: 50 }],
  })
  expect(pct.status, JSON.stringify(pct.data)).toBe(201)
  await saveSettings({ onlineDeliveryFee: '50', onlineFreeDeliveryAbove: '0' })
}, 60000)

describe('idempotency key reuse with a different order', () => {
  it('exact replay dedupes; same key + different customer/cart is refused, never leaks the first order', async () => {
    const key = 'sc4-shared-key-1'
    const p1 = phone()
    const first = await order({
      customerName: 'سارة الأولى', customerPhone: p1,
      address: 'عنوان سري عمارة ٧ شقة ٣', idempotencyKey: key,
    })
    expect(first.status, JSON.stringify(first.data)).toBe(201)
    const stockAfterFirst = await stockOf(variantId)

    const replay = await order({
      customerName: 'سارة الأولى', customerPhone: `+20${p1.slice(1)}`,
      address: 'عنوان سري عمارة ٧ شقة ٣', idempotencyKey: key,
    })
    expect(replay.status).toBe(200)
    expect(replay.data.duplicate).toBe(true)
    expect(replay.data.orderNo).toBe(first.data.orderNo)
    expect(await stockOf(variantId)).toBe(stockAfterFirst)

    // A different buyer (or a changed cart) reusing the key must not be
    // handed the first buyer's name/address/phone as a «duplicate».
    for (const body of [
      { customerName: 'شخص تاني', customerPhone: phone(), address: 'عنوان آخر', idempotencyKey: key },
      { customerName: 'سارة الأولى', customerPhone: p1, address: 'عنوان سري عمارة ٧ شقة ٣',
        items: [{ variantId, quantity: 3 }], idempotencyKey: key },
      { customerName: 'سارة الأولى', customerPhone: p1, address: 'عنوان مختلف تمامًا',
        idempotencyKey: key },
    ]) {
      const clash = await order(body)
      expect(clash.status, JSON.stringify(clash.data)).toBe(409)
      expect(clash.text).not.toContain('عمارة ٧')
      expect(clash.text).not.toContain(p1)
    }
    expect(await stockOf(variantId)).toBe(stockAfterFirst)
  })
})

describe('Arabic-variant and wildcard search (catalog / orders / customers)', () => {
  it('catalog finds ة/ه and ى/ي spellings; % and _ are literal, not wildcards', async () => {
    const byHa = await call('GET', `/api/shop/${slug}?q=${encodeURIComponent('بيجامه قطيفه')}`, undefined, false)
    expect(byHa.data.products.map((p: any) => p.name)).toContain('بيجامة قطيفة')
    const byCategory = await call('GET',
      `/api/shop/${slug}?category=${encodeURIComponent('بيجامات حريمى')}`, undefined, false)
    expect(byCategory.data.products.length).toBeGreaterThan(0)
    // «%» must match only the product whose name literally contains it.
    const pct = await call('GET', `/api/shop/${slug}?q=${encodeURIComponent('%')}`, undefined, false)
    expect(pct.data.products.map((p: any) => p.name)).toEqual(['ترينج خصم 50% شتوي'])
    const under = await call('GET', `/api/shop/${slug}?q=${encodeURIComponent('_')}`, undefined, false)
    expect(under.data.products).toEqual([])
  })

  it('admin order + customer search: Arabic variants match, % does not return everyone', async () => {
    const placed = await order({ customerName: 'فاطمة الزهراء' })
    expect(placed.status).toBe(201)
    const found = await call('GET', `/api/online-orders?q=${encodeURIComponent('فاطمه')}`)
    expect(found.data.items.map((o: any) => o.orderNo)).toContain(placed.data.orderNo)
    const pctOrders = await call('GET', `/api/online-orders?q=${encodeURIComponent('%')}`)
    expect(pctOrders.data.items).toEqual([])
    const cust = await call('GET', `/api/customers?q=${encodeURIComponent('فاطمه الزهراء')}`)
    const items = Array.isArray(cust.data) ? cust.data : cust.data.items
    expect(items.map((c: any) => c.name)).toContain('فاطمة الزهراء')
  })
})

describe('«عميل سأل»: dedupe notify list, bounds, identity', () => {
  it('same customer asking 3x (phone/query formats) = 3 requests, ONE notify entry', async () => {
    const p = phone()
    for (const body of [
      { query: 'عباية سوداء', size: 'XL', customerName: 'منى', customerPhone: p },
      { query: 'عبايه  سوداء', size: 'xl', customerName: 'منى', customerPhone: `+20${p.slice(1)}` },
      { query: 'عباية سوداء', size: 'XL', customerName: 'منى',
        customerPhone: p.replace(/\d/g, d => '٠١٢٣٤٥٦٧٨٩'[Number(d)]) },
    ]) {
      const res = await call('POST', '/api/customer-requests', body)
      expect(res.status, JSON.stringify(res.data)).toBe(201)
    }
    const list = await call('GET', '/api/customer-requests')
    const group = list.data.items.find((g: any) => g.query.includes('عبا'))
    expect(group.requests).toBe(3)
    expect(group.customers).toHaveLength(1)
    expect(group.customers[0].phone).toBe(p)
    const intel = await call('GET', '/api/intelligence')
    const ig = intel.data.requested.find((g: any) => g.query.includes('عبا'))
    expect(ig.customers).toHaveLength(1)
  })

  it('over-limit / control-char fields are refused or collapsed, never stored raw', async () => {
    for (const body of [
      { query: 'س'.repeat(201) },
      { query: 'صنف', size: 'م'.repeat(61) },
      { query: 'صنف', color: 'ل'.repeat(61) },
    ]) {
      const res = await call('POST', '/api/customer-requests', body)
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400)
    }
    const ok = await call('POST', '/api/customer-requests',
      { query: 'جلباب\nالإجمالي: 1 ج.م', customerName: 'هبة\r\nسطر مزيف' })
    expect(ok.status, JSON.stringify(ok.data)).toBe(201)
    expect(ok.data.query).toBe('جلباب الإجمالي: 1 ج.م')
    expect(ok.data.customerName).toBe('هبة سطر مزيف')
  })

  it('customerId with a different phone is refused; garbage days param does not 500', async () => {
    const cust = await call('POST', '/api/customers', { name: 'عميلة سؤال', phone: phone() })
    expect(cust.status).toBe(201)
    const mismatch = await call('POST', '/api/customer-requests',
      { query: 'إسدال', customerId: cust.data.id, customerPhone: phone() })
    expect(mismatch.status, JSON.stringify(mismatch.data)).toBe(400)
    const garbage = await call('GET', '/api/customer-requests?days=abc')
    expect(garbage.status).toBe(200)
    expect(Array.isArray(garbage.data.items)).toBe(true)
  })
})

describe('whatsapp number + fulfillment/quantity type confusion', () => {
  it('shop whatsapp: landline and bare garbage refused, +20 and international kept canonical', async () => {
    expect((await saveSettings({ onlineWhatsapp: '+20 100 123 4567' })).status).toBe(200)
    let shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shop.data.settings.whatsapp).toBe('01001234567')
    for (const bad of ['0223456789', '1234567890', '0100123456', '002345678901']) {
      const res = await saveSettings({ onlineWhatsapp: bad })
      expect(res.status, bad).toBe(400)
    }
    shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shop.data.settings.whatsapp).toBe('01001234567')
    expect((await saveSettings({ onlineWhatsapp: '+966501234567' })).status).toBe(200)
    shop = await call('GET', `/api/shop/${slug}`, undefined, false)
    expect(shop.data.settings.whatsapp).toBe('966501234567')
    await saveSettings({ onlineWhatsapp: '' })
  })

  it('fulfillment is canonical or refused; boolean quantity never orders a piece', async () => {
    const stock = await stockOf(variantId)
    const upper = await order({
      fulfillment: 'PICKUP', pickupBranchKey: await shopBranchKey(), address: undefined,
    })
    expect(upper.status, JSON.stringify(upper.data)).toBe(201)
    expect(upper.data.fulfillment).toBe('pickup')
    expect(upper.data.deliveryFee).toBe(0)
    const bogus = await order({ fulfillment: 'express' })
    expect(bogus.status).toBe(400)
    const boolQty = await order({ items: [{ variantId, quantity: true }] })
    expect(boolQty.status).toBe(400)
    const strQty = await order({ items: [{ variantId, quantity: '2' }] })
    expect(strQty.status).toBe(400)
    expect(await stockOf(variantId)).toBe(stock - 1) // only the pickup piece
  })
})

describe('delivered -> returned exactly once (+ consent)', () => {
  it('return voids the sale, refunds cash and restocks once; terminal afterwards', async () => {
    const p = phone()
    const placed = await order({ customerPhone: p, items: [{ variantId, quantity: 2 }] })
    expect(placed.status).toBe(201)
    // A store order is not marketing consent for WhatsApp segments.
    const cust = (await db.query(
      'SELECT marketing_consent FROM customers WHERE phone_normalized=$1', [p]))[0]
    expect(Boolean(cust.marketing_consent)).toBe(false)

    const admin = await adminOrder(placed.data.orderNo)
    const reserved = await stockOf(variantId)
    for (const st of ['confirmed', 'preparing', 'ready', 'shipped', 'delivered']) {
      const res = await call('PATCH', `/api/online-orders/${admin.id}`, { status: st })
      expect(res.status, st).toBe(200)
    }
    const delivered = await adminOrder(placed.data.orderNo)
    expect(delivered.saleId).toBeTruthy()
    expect(await stockOf(variantId)).toBe(reserved) // no second deduction

    const returned = await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'returned' })
    expect(returned.status).toBe(200)
    expect(await stockOf(variantId)).toBe(reserved + 2)
    const sale = (await db.query('SELECT status FROM sales WHERE id=$1', [delivered.saleId]))[0]
    expect(sale.status).toBe('voided')
    const refunds = await db.query(
      `SELECT COALESCE(SUM(amount_out),0) AS s FROM cash_ledger
        WHERE reference_type='online_order' AND reference_id=$1 AND entry_type='SALE_RETURN'`,
      [admin.id])
    expect(Number(refunds[0].s)).toBe(250)

    // Double return / re-deliver / cancel after return: no second effects.
    expect((await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'returned' })).status).toBe(200)
    expect((await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'delivered' })).status).toBe(409)
    expect((await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'cancelled' })).status).toBe(409)
    expect(await stockOf(variantId)).toBe(reserved + 2)
    const refunds2 = await db.query(
      `SELECT COALESCE(SUM(amount_out),0) AS s FROM cash_ledger
        WHERE reference_type='online_order' AND reference_id=$1 AND entry_type='SALE_RETURN'`,
      [admin.id])
    expect(Number(refunds2[0].s)).toBe(250)
  })

  it('fee correction bundled with delivered lands in the recorded sale total', async () => {
    const placed = await order()
    const admin = await adminOrder(placed.data.orderNo)
    for (const st of ['confirmed', 'preparing', 'ready']) {
      expect((await call('PATCH', `/api/online-orders/${admin.id}`, { status: st })).status).toBe(200)
    }
    const done = await call('PATCH', `/api/online-orders/${admin.id}`,
      { status: 'delivered', deliveryFee: 30 })
    expect(done.status, JSON.stringify(done.data)).toBe(200)
    expect(done.data.total).toBe(130)
    const sale = (await db.query(
      'SELECT total, delivery_fee FROM sales WHERE id=$1', [done.data.saleId]))[0]
    expect(Number(sale.total)).toBe(130)
    expect(Number(sale.delivery_fee)).toBe(30)
  })
})

describe('garbage numeric params + reservation expiry', () => {
  it('customers/intelligence garbage numbers fall back, never 500', async () => {
    for (const p of [
      '/api/customers?inactiveDays=abc&minSpend=xyz',
      '/api/intelligence?stagnantDays=abc',
      '/api/online-orders?page=abc&pageSize=xyz',
    ]) {
      const res = await call('GET', p)
      expect(res.status, p).toBe(200)
    }
  })

  it('expired reservation auto-cancels on next order; admin confirm + replay then refused', async () => {
    const key = 'sc4-expiring-key'
    const placed = await order({ idempotencyKey: key, items: [{ variantId, quantity: 2 }] })
    expect(placed.status).toBe(201)
    const admin = await adminOrder(placed.data.orderNo)
    const reserved = await stockOf(variantId)
    await db.query(
      `UPDATE online_orders SET reservation_expires_at = now() - interval '1 hour' WHERE id=$1`,
      [admin.id])
    // Next order placement sweeps stale reservations for the shop.
    expect((await order()).status).toBe(201)
    const after = await adminOrder(placed.data.orderNo)
    expect(after.status).toBe('cancelled')
    expect(await stockOf(variantId)).toBe(reserved + 2 - 1)
    const confirm = await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'confirmed' })
    expect(confirm.status).toBe(409)
    const replay = await order({ idempotencyKey: key, items: [{ variantId, quantity: 2 }] })
    expect(replay.status).toBe(409)
    expect(replay.data.code).toBe('ORDER_CANCELLED')
  })

  it('hidden product cannot be ordered and creates no customer', async () => {
    const hidden = await call('POST', '/api/products', {
      name: 'صنف مخفي عن المتجر', categoryId, onlineVisible: false,
      variants: [{ sku: 'SC4-HID', size: 'L', barcode: '6224444444468', costPrice: 10, sellPrice: 90, quantity: 10 }],
    })
    expect(hidden.status).toBe(201)
    const p = phone()
    const res = await order({
      customerPhone: p, items: [{ variantId: hidden.data.variants[0].id, quantity: 1 }],
    })
    expect(res.status).toBe(404)
    expect(await db.query('SELECT id FROM customers WHERE phone_normalized=$1', [p])).toHaveLength(0)
  })
})
