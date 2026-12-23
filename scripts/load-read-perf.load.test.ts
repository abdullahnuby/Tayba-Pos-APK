// Local read-path load measurement (PGlite, single connection — pessimistic,
// same setup as the 2026-12-23 security/load report). Skipped in `npm test`:
//   KAYAN_LOAD=1 npx vitest run scripts/load-read-perf.load.test.ts --testTimeout=600000
// Seeds 2k customers / 8k sales / 4k online orders / 1k products x2 variants
// and measures customers page, products page, POS cold load and public shop.
import { describe, it, beforeAll, expect } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { handleRequest } from '../server/app'
import type { Db } from '../server/db'

let db: Db
let cookie = ''
const results: Record<string, unknown> = {}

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

async function timed(p: string, headers: Record<string, string> = {}) {
  const t0 = performance.now()
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    headers: { ...(cookie ? { cookie } : {}), ...headers },
  }))
  const text = await res.text()
  return { ms: performance.now() - t0, status: res.status, bytes: Buffer.byteLength(text),
    gzipBytes: gzipSync(text).length, headers: res.headers, text }
}

async function concurrent(label: string, p: string, n: number, headers: Record<string, string> = {}) {
  const t0 = performance.now()
  const runs = await Promise.all(Array.from({ length: n }, () => timed(p, headers)))
  const wall = (performance.now() - t0) / 1000
  const lat = runs.map(r => r.ms).sort((a, b) => a - b)
  const p95 = lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))]
  const errors = runs.filter(r => r.status >= 400).length
  results[label] = { n, rps: +(n / wall).toFixed(1), p50ms: Math.round(lat[Math.floor(lat.length / 2)]),
    p95ms: Math.round(p95), errors, bytes: runs[0]?.bytes, gzipBytes: runs[0]?.gzipBytes }
}

beforeAll(async () => {
  const pg = new PGlite()
  const dir = path.join(process.cwd(), 'db/migrations')
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort())
    await pg.exec(readFileSync(path.join(dir, f), 'utf8'))
  db = wrap(pg)
  const setup = await handleRequest(db, new Request('http://test/api/auth/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', pin: '135790', password: 'KayanTest2026',
      name: 'مدير', storeName: 'محل قياس', slug: 'perf-shop' }),
  }))
  cookie = (setup.headers.get('set-cookie') || '').split(';')[0]
  const setupBody = await setup.json()
  const orgId = setupBody.organization.id
  const branchId = setupBody.user.branch_id
  const userId = setupBody.user.id
  await pg.exec(`
    INSERT INTO categories(organization_id, name) VALUES ('${orgId}', 'بيجامات');
    INSERT INTO customers(organization_id, name, phone, phone_normalized, address, balance, marketing_consent)
      SELECT '${orgId}', 'عميلة رقم ' || g, '010' || lpad(g::text, 8, '0'),
             '010' || lpad(g::text, 8, '0'), 'الأقصر شارع ' || g, (g % 500), g % 3 = 0
      FROM generate_series(1, 2000) g;
    CREATE TEMP TABLE cust_ids AS
      SELECT id, (row_number() OVER (ORDER BY name) - 1) AS rn
      FROM customers WHERE organization_id='${orgId}';
    INSERT INTO sales(organization_id, branch_id, invoice_no, user_id, customer_id,
                      subtotal, total, paid, payment_method, status, created_at)
      SELECT '${orgId}', '${branchId}', 'INV-' || g, '${userId}', ci.id,
             300 + (g % 700), 300 + (g % 700), 300 + (g % 700), 'cash', 'completed',
             now() - (g % 365 || ' days')::interval
      FROM generate_series(1, 8000) g JOIN cust_ids ci ON ci.rn = g % 2000;
    INSERT INTO online_orders(organization_id, branch_id, customer_id, order_no,
                              customer_name, customer_phone, subtotal, total, status, sale_id, delivered_at)
      SELECT '${orgId}', '${branchId}', ci.id,
             'WEB-' || g, 'عميلة', '01000000000', 250 + (g % 500), 250 + (g % 500),
             'delivered', NULL, now() - (g % 180 || ' days')::interval
      FROM generate_series(1, 4000) g JOIN cust_ids ci ON ci.rn = g % 2000;
    INSERT INTO customer_payments(organization_id, customer_id, amount, method)
      SELECT '${orgId}', ci.id, 100 + (g % 200), 'cash'
      FROM generate_series(1, 2000) g JOIN cust_ids ci ON ci.rn = g % 2000;
    INSERT INTO products(organization_id, name, description, category_id, gender, season, material, image, online_visible)
      SELECT '${orgId}', 'بيجامة قطيفة موديل ' || g,
             'وصف طويل للمنتج ' || repeat('خامة ناعمة ومريحة للبيت ', 6),
             (SELECT id FROM categories WHERE organization_id='${orgId}' LIMIT 1),
             'female', 'winter', 'قطيفة', 'https://example.com/img/' || g || '.jpg', true
      FROM generate_series(1, 1000) g;
    INSERT INTO product_variants(organization_id, product_id, sku, barcode, size, color,
                                 cost_price, sell_price, min_quantity, reorder_qty)
      SELECT '${orgId}', pr.id, 'SKU-' || pr.name || '-' || s, 'BC' || md5(pr.id::text || s),
             s, 'وردي', 200, 350, 5, 10
      FROM products pr, unnest(ARRAY['M','L']) s WHERE pr.organization_id='${orgId}';
    INSERT INTO branch_inventory(branch_id, variant_id, quantity)
      SELECT '${branchId}', id, 7 FROM product_variants WHERE organization_id='${orgId}';
    ANALYZE;
  `)
}, 600000)

describe.skipIf(!process.env.KAYAN_LOAD)('read perf', () => {
  it('measures customers/products/shop', async () => {
    const cust = await timed('/api/customers?page=1&pageSize=500')
    results['customers_page500_single'] = { ms: Math.round(cust.ms), bytes: cust.bytes, gzipBytes: cust.gzipBytes, status: cust.status }
    await concurrent('customers_page500_conc10', '/api/customers?page=1&pageSize=500', 10)
    const custSearch = await timed('/api/customers?q=' + encodeURIComponent('رقم 199') + '&page=1&pageSize=60')
    results['customers_search'] = { ms: Math.round(custSearch.ms), bytes: custSearch.bytes, status: custSearch.status }

    const prod = await timed('/api/products?page=1&pageSize=500')
    results['products_page500_single'] = { ms: Math.round(prod.ms), bytes: prod.bytes, gzipBytes: prod.gzipBytes, status: prod.status }
    const prodLight = await timed('/api/products?page=1&pageSize=500&fields=light')
    results['products_page500_light'] = { ms: Math.round(prodLight.ms), bytes: prodLight.bytes, gzipBytes: prodLight.gzipBytes, status: prodLight.status }
    await concurrent('products_page500_conc10', '/api/products?page=1&pageSize=500&fields=light', 10)
    const prodSearch = await timed('/api/products?q=' + encodeURIComponent('موديل 99') + '&pageSize=60')
    results['products_search'] = { ms: Math.round(prodSearch.ms), bytes: prodSearch.bytes, status: prodSearch.status }

    // POS cold load: every product page (light when supported) + customers.
    const t0 = performance.now()
    let posBytes = 0
    for (let page = 1; page <= 2; page++) {
      const r = await timed(`/api/products?page=${page}&pageSize=500&fields=light`)
      posBytes += r.bytes
    }
    results['pos_cold_products_only'] = { ms: Math.round(performance.now() - t0), bytes: posBytes }
    const t1 = performance.now()
    let custBytes = 0
    for (let page = 1; page <= 4; page++) {
      const r = await timed(`/api/customers?page=${page}&pageSize=500`)
      custBytes += r.bytes
    }
    results['pos_cold_customers_all'] = { ms: Math.round(performance.now() - t1), bytes: custBytes }

    cookie = ''
    const shop = await timed('/api/shop/perf-shop?page=1&pageSize=60')
    results['shop_single'] = { ms: Math.round(shop.ms), bytes: shop.bytes, gzipBytes: shop.gzipBytes, status: shop.status,
      cacheControl: shop.headers.get('cache-control'), contentEncoding: shop.headers.get('content-encoding') }
    // Guard against measuring an empty shop (online_visible defaults false
    // since 0015): a 60-product page must be a real catalog payload.
    expect(shop.status).toBe(200)
    expect(shop.bytes).toBeGreaterThan(10_000)
    await concurrent('shop_conc25', '/api/shop/perf-shop?page=1&pageSize=60', 25)
    await concurrent('shop_conc100', '/api/shop/perf-shop?page=1&pageSize=60', 100)
    const shopSearch = await timed('/api/shop/perf-shop?q=' + encodeURIComponent('موديل 99') + '&pageSize=60')
    results['shop_search'] = { ms: Math.round(shopSearch.ms), bytes: shopSearch.bytes, status: shopSearch.status }
    console.log('PERF_RESULTS ' + JSON.stringify(results, null, 1))
  }, 600000)
})
