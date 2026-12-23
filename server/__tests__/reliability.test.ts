// Reliability package: server pagination (no silent caps), full backup
// export/restore round-trip, Drive resumable+gzip+retention, cron retry.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { handleRequest } from '../app'
import type { Db } from '../db'
import { encryptToken, runDriveBackup } from '../drive'

let db: Db
let cookie = ''
let orgId = ''
let branchId = ''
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
  return { status: res.status, data: await res.json().catch(() => null) }
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of ['0001_init.sql', '0002_legacy_history.sql', '0003_customers_intelligence.sql',
    '0004_multi_tenant.sql', '0005_manual_instapay_subscriptions.sql', '0006_online_store.sql',
    '0007_auth_hardening.sql', '0008_drive_backup.sql', '0009_online_order_delivered_at.sql', '0010_sale_payments.sql',
    '0011_accounts_fixes.sql', '0012_store_customers_fixes.sql', '0013_backup_safety_snapshots.sql','0014_read_perf_indexes.sql','0015_functional_fixes.sql']) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل الاعتمادية', slug: 'reliability-shop',
  }, false)
  expect(setup.status).toBe(201)
  branchId = setup.data.user.branch_id
  orgId = setup.data.organization.id
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  categoryId = cat.data.id
  for (let i = 1; i <= 5; i++) {
    const product = await call('POST', '/api/products', {
      name: `منتج ${i}`, categoryId, onlineVisible: true,
      variants: [{ sku: `SKU-${i}`, size: 'L', color: 'أزرق', costPrice: 50, sellPrice: 100, quantity: 10 }],
    })
    expect(product.status).toBe(201)
  }
  for (let i = 1; i <= 4; i++) {
    await db.query(
      `INSERT INTO customers(organization_id, name, phone, phone_normalized)
       VALUES ($1,$2,$3,$3)`, [orgId, `عميل ${i}`, `0100000000${i}`])
    await db.query(
      `INSERT INTO online_orders(organization_id, branch_id, order_no, customer_name, customer_phone, total)
       VALUES ($1,$2,$3,$4,'01000000000',100)`, [orgId, branchId, `ORD-${i}`, `عميل ${i}`])
  }
  const supplier = (await db.query(
    `INSERT INTO suppliers(organization_id, name) VALUES ($1,'مورد الاعتمادية') RETURNING id`, [orgId]))[0]
  await db.query(
    `INSERT INTO purchases(organization_id, branch_id, invoice_no, supplier_id, total, paid, status)
     VALUES ($1,$2,'PUR-1',$3,100,100,'completed'),($1,$2,'PUR-2',$3,50,0,'voided')`,
    [orgId, branchId, supplier.id])
  const sale = (await db.query(
    `INSERT INTO sales(organization_id, branch_id, invoice_no, total, paid)
     VALUES ($1,$2,'INV-1',100,100) RETURNING id`, [orgId, branchId]))[0]
  for (let i = 1; i <= 3; i++) {
    await db.query(
      `INSERT INTO sale_returns(organization_id, branch_id, return_no, sale_id, total)
       VALUES ($1,$2,$3,$4,10)`, [orgId, branchId, `RET-${i}`, sale.id])
  }
}, 60000)

describe('server pagination replaces silent caps', () => {
  it('products: real total, distinct pages, search reaches beyond page 1', async () => {
    const p1 = await call('GET', '/api/products?page=1&pageSize=2')
    expect(p1.data.total).toBe(5)
    expect(p1.data.hasMore).toBe(true)
    expect(p1.data.items).toHaveLength(2)
    const p3 = await call('GET', '/api/products?page=3&pageSize=2')
    expect(p3.data.items).toHaveLength(1)
    expect(p3.data.hasMore).toBe(false)
    const ids = new Set([...p1.data.items, ...p3.data.items].map((x: any) => x.id))
    expect(ids.size).toBe(3)
    const search = await call('GET', '/api/products?q=SKU-5')
    expect(search.data.total).toBe(1)
    expect(search.data.items[0].name).toBe('منتج 5')
  })

  it('customers/orders/returns/sales paginate with totals', async () => {
    const customers = await call('GET', '/api/customers?page=2&pageSize=3')
    expect(customers.data.total).toBe(4)
    expect(customers.data.items).toHaveLength(1)
    const legacy = await call('GET', '/api/customers')
    expect(Array.isArray(legacy.data)).toBe(true)
    const orders = await call('GET', '/api/online-orders?page=1&pageSize=2')
    expect(orders.data.total).toBe(4)
    expect(orders.data.hasMore).toBe(true)
    const returns = await call('GET', '/api/sale-returns?q=RET-3')
    expect(returns.data.total).toBe(1)
    expect(returns.data.items[0].returnNo).toBe('RET-3')
    const sales = await call('GET', '/api/sales?q=INV-1')
    expect(sales.data.total, JSON.stringify(sales)).toBe(1)
    const purchases = await call('GET', '/api/purchases?status=voided&supplier=' + encodeURIComponent('مورد الاعتمادية'))
    expect(purchases.data.total, JSON.stringify(purchases)).toBe(1)
    expect(purchases.data.items[0].invoiceNo).toBe('PUR-2')
  })

  it('storefront catalog paginates and lists all categories', async () => {
    const shop = await call('GET', '/api/shop/reliability-shop?page=2&pageSize=2', undefined, false)
    expect(shop.data.total).toBe(5)
    expect(shop.data.products).toHaveLength(2)
    expect(shop.data.hasMore).toBe(true)
    expect(shop.data.categories).toContain('بيجامات')
    const search = await call('GET', '/api/shop/reliability-shop?q=منتج%205', undefined, false)
    expect(search.data.total).toBe(1)
  })
})

describe('full backup export + restore', () => {
  it('round-trips: export, mutate, restore brings data back', async () => {
    const exported = await call('GET', '/api/backups/export')
    expect(exported.status).toBe(200)
    expect(exported.data.format).toBe('kayan-shop-backup')
    expect(exported.data.version).toBe(2)
    expect(exported.data.signature?.alg).toBe('HMAC-SHA256')
    expect(exported.data.tables.subscriptions).toBeUndefined()
    expect(exported.data.tables.users).toBeUndefined()
    expect(exported.data.counts.products).toBe(5)
    expect(JSON.stringify(exported.data)).not.toContain('pin_hash')

    await db.query(`UPDATE products SET name = 'اتغير' WHERE organization_id = $1`, [orgId])
    await db.query(`DELETE FROM customers WHERE organization_id = $1 AND name = 'عميل 1'`, [orgId])

    const noConfirm = await call('POST', '/api/backups/restore', { backup: exported.data })
    expect(noConfirm.status).toBe(400)

    const restored = await call('POST', '/api/backups/restore',
      { backup: exported.data, confirm: 'RESTORE' })
    expect(restored.status, JSON.stringify(restored.data)).toBe(200)
    expect(restored.data.restored.products).toBe(5)
    expect(restored.data.signed).toBe(true)
    expect(restored.data.safetySnapshotId).toBeTruthy()
    const snapshots = await call('GET', '/api/backups/safety-snapshots')
    expect(snapshots.data.items[0].id).toBe(restored.data.safetySnapshotId)
    const names = await db.query(
      'SELECT name FROM products WHERE organization_id = $1 ORDER BY name', [orgId])
    expect(names.map((r: any) => r.name)).toContain('منتج 1')
    const customers = await db.query(
      'SELECT COUNT(*)::int AS n FROM customers WHERE organization_id = $1', [orgId])
    expect(customers[0].n).toBe(4)
    // Admin session/user survived the restore (credentials preserved).
    const me = await call('GET', '/api/auth/me')
    expect(me.status).toBe(200)
  })

  it('rejects another shop backup and tampered checksum', async () => {
    const exported = await call('GET', '/api/backups/export')
    const foreign = JSON.parse(JSON.stringify(exported.data))
    foreign.organization.id = '00000000-0000-4000-8000-000000000001'
    const r1 = await call('POST', '/api/backups/restore', { backup: foreign, confirm: 'RESTORE' })
    expect(r1.status).toBe(400)
    const tampered = JSON.parse(JSON.stringify(exported.data))
    tampered.tables.products[0].name = 'مزور'
    const r2 = await call('POST', '/api/backups/restore', { backup: tampered, confirm: 'RESTORE' })
    expect(r2.status).toBe(400)
    expect(r2.data.error).toMatch(/توقيع|checksum/)
  })
})

describe('Drive backup: gzip, resumable, retention, cron retry', () => {
  it('uploads gzipped via resumable session, prunes to retention, no shop code in name', async () => {
    const key = Buffer.alloc(32, 9)
    await db.query(
      `INSERT INTO drive_connections(organization_id, google_email, refresh_token_encrypted, folder_id)
       VALUES ($1,'owner@example.com',$2,'folder-1')
       ON CONFLICT (organization_id) DO UPDATE SET refresh_token_encrypted = EXCLUDED.refresh_token_encrypted, folder_id = 'folder-1'`,
      [orgId, encryptToken('refresh-secret', key)])
    const realFetch = globalThis.fetch
    let uploaded: Buffer | null = null
    let trashed = 0
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url)
      const jsonRes = (obj: any, status = 200, headers: any = {}) =>
        new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...headers } })
      if (u.includes('oauth2.googleapis.com/token')) return jsonRes({ access_token: 'access-1' })
      if (u.includes('drive/v3/files/folder-1')) return jsonRes({ id: 'folder-1', trashed: false })
      if (u.includes('uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { location: 'https://upload.example/session-1' } })
      }
      if (u === 'https://upload.example/session-1') {
        uploaded = Buffer.from(init.body)
        return jsonRes({ id: 'file-new', name: 'kayan-backup.json.gz' }, 201)
      }
      if (u.includes('drive/v3/files?q=')) {
        const files = Array.from({ length: 16 }, (_, i) => ({
          id: `file-${i}`, name: `kayan-backup-2026-12-${String(i + 1).padStart(2, '0')}.json.gz`,
          size: '100', createdTime: new Date(Date.now() - i * 86400000).toISOString(),
        }))
        return jsonRes({ files })
      }
      if (init.method === 'PATCH' && u.includes('drive/v3/files/')) { trashed++; return jsonRes({}) }
      throw new Error('unexpected fetch ' + u)
    }) as any
    try {
      const config = { clientId: 'c', clientSecret: 's', redirectUri: 'https://x/cb', encryptionKey: key }
      const result = await runDriveBackup(db, config, orgId, 'manual')
      expect(result.fileName).toMatch(/^kayan-backup-.*\.json\.gz$/)
      expect(result.fileName).not.toContain('reliability')
      expect(uploaded).not.toBeNull()
      const parsed = JSON.parse(gunzipSync(uploaded!).toString('utf8'))
      expect(parsed.format).toBe('kayan-shop-backup')
      expect(parsed.counts.products).toBe(5)
      expect(JSON.stringify(parsed)).not.toContain('pin_hash')
      expect(result.pruned).toBe(2) // 16 listed, keep 14
      expect(trashed).toBe(2)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('cron retries a backup that failed earlier today', async () => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client'
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-secret'
    process.env.GOOGLE_OAUTH_REDIRECT_URI = 'https://kayan-pos.vercel.app/api/drive/callback'
    process.env.DRIVE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
    process.env.CRON_SECRET = 'cron-secret'
    // Simulate: today's attempt failed 3 hours ago, no success today.
    await db.query(
      `DELETE FROM backup_records WHERE organization_id = $1 AND storage_provider = 'google_drive'`, [orgId])
    await db.query(
      `UPDATE drive_connections SET last_backup_at = now() - interval '3 hours',
         last_backup_status = 'failed', last_backup_error = 'boom'
       WHERE organization_id = $1`, [orgId])
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url)
      const jsonRes = (obj: any, status = 200, headers: any = {}) =>
        new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...headers } })
      if (u.includes('oauth2.googleapis.com/token')) return jsonRes({ access_token: 'access-1' })
      if (u.includes('drive/v3/files/folder-1')) return jsonRes({ id: 'folder-1', trashed: false })
      if (u.includes('uploadType=resumable'))
        return new Response(null, { status: 200, headers: { location: 'https://upload.example/session-2' } })
      if (u === 'https://upload.example/session-2') return jsonRes({ id: 'file-cron' }, 201)
      if (u.includes('drive/v3/files?q=')) return jsonRes({ files: [] })
      throw new Error('unexpected fetch ' + u)
    }) as any
    try {
      const cron = await handleRequest(db, new Request('http://test/api/cron/drive-backups', {
        headers: { authorization: 'Bearer cron-secret' },
      }))
      expect(cron.status).toBe(200)
      const data = await cron.json()
      expect(data.due).toBe(1)
      expect(data.results[0].ok).toBe(true)
      // Second run same day: success exists, nothing due.
      const again = await handleRequest(db, new Request('http://test/api/cron/drive-backups', {
        headers: { authorization: 'Bearer cron-secret' },
      }))
      expect((await again.json()).due).toBe(0)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
