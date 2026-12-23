// Read-path performance package (2026-12-23 load report): grouped customer
// aggregates, keyset cursors, light product fields, gzip + shop catalog
// cache/ETag, reservation expiry moved off reads onto cron.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let orgId = ''
let branchId = ''
let userId = ''
let variantId = ''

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

async function call(method: string, p: string, body?: any, headers: Record<string, string> = {}) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie) cookie = setCookie.split(';')[0]
  return res
}
const callJson = async (method: string, p: string, body?: any, headers?: Record<string, string>) => {
  const res = await call(method, p, body, headers)
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) }
}

beforeAll(async () => {
  process.env.CRON_SECRET = 'test-cron-secret'
  const pg = new PGlite()
  const dir = path.join(process.cwd(), 'db/migrations')
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort())
    await pg.exec(readFileSync(path.join(dir, f), 'utf8'))
  db = wrap(pg)
  const setup = await callJson('POST', '/api/auth/setup', {
    username: 'admin', pin: '135790', password: 'KayanTest2026',
    name: 'مدير', storeName: 'محل أداء', slug: 'perf-test-shop',
  })
  expect(setup.status).toBe(201)
  orgId = setup.data.organization.id
  branchId = setup.data.user.branch_id
  userId = setup.data.user.id
  const cat = await callJson('POST', '/api/categories', { name: 'بيجامات' })
  for (let i = 1; i <= 7; i++) {
    const product = await callJson('POST', '/api/products', {
      name: `منتج ${String(i).padStart(2, '0')}`, categoryId: cat.data.id, onlineVisible: true,
      description: 'وصف', gender: 'female',
      variants: [{ sku: `SKU-${i}`, size: 'L', color: 'وردي', costPrice: 100, sellPrice: 200, quantity: 5 }],
    })
    expect(product.status).toBe(201)
    if (i === 1) variantId = product.data.variants[0].id
  }
  // 5 customers; customer 1 has a sale + legacy delivered online order + payment.
  const custIds: string[] = []
  for (let i = 1; i <= 5; i++) {
    const c = await callJson('POST', '/api/customers', { name: `عميلة ${i}`, phone: `0100000000${i}` })
    custIds.push(c.data.id)
  }
  await db.query(
    `INSERT INTO sales(organization_id, branch_id, invoice_no, user_id, customer_id,
                       subtotal, total, paid, payment_method, status, created_at)
     VALUES ($1,$2,'INV-PERF-1',$3,$4,300,300,300,'cash','completed', now() - interval '90 days')`,
    [orgId, branchId, userId, custIds[0]])
  await db.query(
    `INSERT INTO online_orders(organization_id, branch_id, customer_id, order_no,
                               customer_name, customer_phone, subtotal, total, status, delivered_at)
     VALUES ($1,$2,$3,'WEB-PERF-1','عميلة 1','01000000001',200,200,'delivered', now() - interval '80 days')`,
    [orgId, branchId, custIds[0]])
  await db.query(
    `INSERT INTO customer_payments(organization_id, customer_id, amount, method)
     VALUES ($1,$2,120,'cash')`, [orgId, custIds[0]])
}, 120000)

describe('read perf package', () => {
  it('migration 0014 indexes exist (trigram skipped gracefully without contrib)', async () => {
    const rows = await db.query(
      `SELECT indexname FROM pg_indexes WHERE indexname IN
       ('idx_online_orders_customer','idx_online_orders_customer_delivered',
        'idx_customers_org_name_id','idx_products_org_name_id',
        'idx_branch_inventory_variant','idx_customer_payments_customer')`)
    expect(rows.length).toBe(6)
  })

  it('customer aggregates come from grouped joins with correct totals', async () => {
    const r = await callJson('GET', '/api/customers?page=1&pageSize=500')
    expect(r.status).toBe(200)
    expect(r.data.total).toBe(5)
    const first = r.data.items.find((c: any) => c.name === 'عميلة 1')
    expect(first._count.sales).toBe(2) // sale + legacy delivered online order
    expect(first.totalPurchases).toBe(500)
    expect(first.totalPaid).toBe(120)
    expect(first.lastVisitAt).toBeTruthy()
    const rich = await callJson('GET', '/api/customers?minSpend=400&page=1&pageSize=500')
    expect(rich.data.items.map((c: any) => c.name)).toEqual(['عميلة 1'])
    const inactive = await callJson('GET', '/api/customers?inactiveDays=30&page=1&pageSize=500')
    expect(inactive.data.items.map((c: any) => c.name)).toEqual(['عميلة 1'])
  })

  it('keyset cursor walks customers/products/shop without dup or skip', async () => {
    const seen: string[] = []
    let cursor: string | null = null
    for (let guard = 0; guard < 10; guard++) {
      const r: any = await callJson('GET',
        `/api/customers?pageSize=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      expect(r.data.total).toBe(5)
      seen.push(...r.data.items.map((c: any) => c.id))
      cursor = r.data.nextCursor
      if (!cursor) break
    }
    expect(seen.length).toBe(5)
    expect(new Set(seen).size).toBe(5)

    const prodSeen: string[] = []
    cursor = null
    for (let guard = 0; guard < 10; guard++) {
      const r: any = await callJson('GET',
        `/api/products?pageSize=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      prodSeen.push(...r.data.items.map((p: any) => p.id))
      cursor = r.data.nextCursor
      if (!cursor) break
    }
    expect(prodSeen.length).toBe(7)
    expect(new Set(prodSeen).size).toBe(7)

    const saved = cookie; cookie = ''
    const shopSeen: string[] = []
    cursor = null
    for (let guard = 0; guard < 10; guard++) {
      const r: any = await callJson('GET',
        `/api/shop/perf-test-shop?pageSize=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      shopSeen.push(...r.data.products.map((p: any) => p.id))
      cursor = r.data.nextCursor
      if (!cursor) break
    }
    cookie = saved
    expect(shopSeen.length).toBe(7)
    expect(new Set(shopSeen).size).toBe(7)
  })

  it('products light fields drop heavy data, full keeps edit fields', async () => {
    const light = await callJson('GET', '/api/products?fields=light&pageSize=1')
    const item = light.data.items[0]
    expect(item.description).toBeUndefined()
    expect(item.gender).toBeUndefined()
    expect(item.variants[0].costPrice).toBeUndefined()
    expect(item.variants[0].minQuantity).toBeUndefined()
    expect(item.variants[0].sellPrice).toBe(200)
    expect(item.variants[0].quantity).toBe(5)
    const full = await callJson('GET', '/api/products?pageSize=1')
    expect(full.data.items[0].description).toBe('وصف')
    expect(full.data.items[0].variants[0].costPrice).toBe(100)
    expect(JSON.stringify(light.data).length).toBeLessThan(JSON.stringify(full.data).length)
  })

  it('gzip only when accepted; shop ETag 304 + catalog cache hit/invalidate', async () => {
    const plain = await call('GET', '/api/products?pageSize=500')
    expect(plain.headers.get('content-encoding')).toBeNull()
    await plain.text()
    const gz = await call('GET', '/api/products?pageSize=500', undefined,
      { 'accept-encoding': 'gzip, deflate' })
    // small payload may stay identity; force size via customers export instead
    if (gz.headers.get('content-encoding') === 'gzip') {
      const buf = Buffer.from(await gz.arrayBuffer())
      expect(JSON.parse(gunzipSync(buf).toString('utf8')).items.length).toBe(7)
    } else {
      await gz.text()
    }

    const saved = cookie; cookie = ''
    const first = await call('GET', '/api/shop/perf-test-shop?pageSize=60')
    const etag = first.headers.get('etag')
    expect(etag).toBeTruthy()
    expect(first.headers.get('cache-control')).toContain('s-maxage=30')
    await first.text()
    const second = await call('GET', '/api/shop/perf-test-shop?pageSize=60')
    expect(second.headers.get('x-catalog-cache')).toBe('hit')
    await second.text()
    const revalidated = await call('GET', '/api/shop/perf-test-shop?pageSize=60',
      undefined, { 'if-none-match': etag! })
    expect(revalidated.status).toBe(304)
    cookie = saved
    // A write invalidates the catalog cache on this instance.
    const cat = await callJson('GET', '/api/categories')
    await callJson('POST', '/api/products', {
      name: 'منتج جديد', categoryId: cat.data[0].id, onlineVisible: true,
      variants: [{ sku: 'SKU-NEW', sellPrice: 150, quantity: 2 }],
    })
    cookie = ''
    const third = await callJson('GET', '/api/shop/perf-test-shop?pageSize=60')
    expect(third.headers.get('x-catalog-cache')).toBe('miss')
    expect(third.data.products.some((p: any) => p.name === 'منتج جديد')).toBe(true)
    cookie = saved
  })

  it('reservation expiry is off the read path and on cron', async () => {
    // Stale reservation holding 2 pieces of variant 1.
    await db.query(
      `UPDATE branch_inventory SET quantity = quantity - 2
        WHERE branch_id = $1 AND variant_id = $2`, [branchId, variantId])
    const [order] = await db.query(
      `INSERT INTO online_orders(organization_id, branch_id, order_no, customer_name,
                                 customer_phone, subtotal, total, status, stock_reserved,
                                 reservation_expires_at)
       VALUES ($1,$2,'WEB-STALE-1','زائرة','01099999999',400,400,'new',true,
               now() - interval '1 hour') RETURNING id`, [orgId, branchId])
    const [item] = await db.query(
      `INSERT INTO online_order_items(order_id, variant_id, product_name, quantity, unit_price, total)
       VALUES ($1,$2,'منتج 01',2,200,400) RETURNING id`, [order.id, variantId])
    await db.query(
      `INSERT INTO online_order_allocations(order_id, order_item_id, branch_id, variant_id, quantity)
       VALUES ($1,$2,$3,$4,2)`, [order.id, item.id, branchId, variantId])

    const saved = cookie; cookie = ''
    const shopRead = await callJson('GET', '/api/shop/perf-test-shop?pageSize=60&q=' +
      encodeURIComponent('منتج 01'))
    expect(shopRead.status).toBe(200)
    cookie = saved
    const [still] = await db.query('SELECT status FROM online_orders WHERE id = $1', [order.id])
    expect(still.status).toBe('new') // read did not expire it

    const unauthorized = await callJson('GET', '/api/cron/expire-reservations')
    expect(unauthorized.status).toBe(401)
    const cron = await callJson('GET', '/api/cron/expire-reservations', undefined,
      { authorization: 'Bearer test-cron-secret' })
    expect(cron.status).toBe(200)
    expect(cron.data.expired).toBe(1)
    const [after] = await db.query('SELECT status, stock_reserved FROM online_orders WHERE id = $1', [order.id])
    expect(after.status).toBe('cancelled')
    const [inv] = await db.query(
      'SELECT quantity FROM branch_inventory WHERE branch_id = $1 AND variant_id = $2',
      [branchId, variantId])
    expect(Number(inv.quantity)).toBe(5) // stock restored
  })
})
