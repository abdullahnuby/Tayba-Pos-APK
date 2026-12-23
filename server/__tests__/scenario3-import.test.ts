// Scenario-3 server side: export-filter validation, Excel import with
// Arabic numbers as text + duplicate SKU inside one file, legacy (older)
// backup rows missing organization_id, and verifyShopBackup rejecting a
// newer-version / future-dated / impossible-date / absurd-numeric backup.
// Simulation only: in-memory PGlite, no real shop data.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { handleRequest } from '../app'
import { verifyShopBackup } from '../drive'
import type { Db } from '../db'

let db: Db
let cookie = ''
let orgId = ''
let branchId = ''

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
async function call(method: string, p: string, body?: any) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* csv */ }
  return { status: res.status, data, text }
}
function legacyFrom(exported: any, mutate: (b: any) => void) {
  const b = JSON.parse(JSON.stringify(exported))
  b.version = 1
  delete b.signature
  mutate(b)
  b.counts = Object.fromEntries(
    Object.entries<any>(b.tables).map(([t, rows]) => [t, rows.length]))
  b.checksum = createHash('sha256').update(JSON.stringify(b.tables)).digest('hex')
  return b
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو3', slug: 'scenario3-shop',
  })
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  orgId = setup.data.organization.id
  branchId = setup.data.user.branch_id
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة أساسية', categoryId: cat.data.id,
    variants: [{ sku: 'S3-BASE', size: 'L', costPrice: 40, sellPrice: 100, quantity: 20 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
}, 60000)

describe('scenario3 export filters', () => {
  it('invalid consent / NaN / negative filters are 400, not a silent wrong export', async () => {
    for (const q of ['consent=banana', 'minSpend=abc', 'inactiveDays=xyz', 'minSpend=-5', 'inactiveDays=-1']) {
      const res = await call('GET', `/api/customers/export.csv?${q}`)
      expect(res.status, q).toBe(400)
    }
    const ok = await call('GET', '/api/customers/export.csv?consent=yes&inactiveDays=30&minSpend=100')
    expect(ok.status).toBe(200)
  })
})

describe('scenario3 excel import', () => {
  it('Arabic numbers as text import at face value', async () => {
    const res = await call('POST', '/api/products/import', {
      mode: 'update', updateQuantities: true,
      rows: [{
        productName: 'صنف عربي', categoryName: 'بيجامات', sku: 'S3-AR', size: 'L',
        costPrice: '١٢٫٥', sellPrice: '1,200.50', quantity: '٣',
      }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(res.data.created).toBe(1)
    expect(res.data.errors).toEqual([])
    const v = (await db.query(
      `SELECT cost_price, sell_price FROM product_variants WHERE sku='S3-AR'`))[0]
    expect(Number(v.cost_price)).toBe(12.5)
    expect(Number(v.sell_price)).toBe(1200.5)
    const inv = (await db.query(
      `SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=
       (SELECT id FROM product_variants WHERE sku='S3-AR')`, [branchId]))[0]
    expect(Number(inv.quantity)).toBe(3)
  })
  it('duplicate SKU inside one file: second row is reported, first is not overwritten', async () => {
    const row = {
      productName: 'صنف مكرر', categoryName: 'بيجامات', sku: 'S3-DUP',
      costPrice: 10, sellPrice: 20, quantity: 5,
    }
    const res = await call('POST', '/api/products/import', {
      mode: 'update', updateQuantities: true,
      rows: [{ ...row, size: 'L' }, { ...row, size: 'XL', quantity: 99 }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(res.data.created).toBe(1)
    expect(res.data.skipped).toBe(1)
    expect(res.data.errors).toHaveLength(1)
    const rows = await db.query(
      `SELECT size FROM product_variants WHERE sku='S3-DUP'`)
    expect(rows.map((r: any) => r.size)).toEqual(['L'])
  })
})

describe('scenario3 backup versions', () => {
  it('legacy backup rows missing organization_id restore into the target shop', async () => {
    const exported = (await call('GET', '/api/backups/export')).data
    const legacy = legacyFrom(exported, (b) => {
      for (const t of ['categories', 'products', 'product_variants']) {
        for (const row of b.tables[t]) delete row.organization_id
      }
    })
    const res = await call('POST', '/api/backups/restore', { backup: legacy, confirm: 'RESTORE' })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    const products = await db.query(
      'SELECT organization_id FROM products WHERE organization_id=$1', [orgId])
    expect(products.length).toBeGreaterThan(0)
  })
  it('newer version, future date, impossible calendar date and absurd numeric are refused clearly', async () => {
    const exported = (await call('GET', '/api/backups/export')).data

    const newer = legacyFrom(exported, () => {})
    newer.version = 3
    expect(() => verifyShopBackup(newer, orgId, { platformAdmin: true })).toThrow(/أحدث|حدّث/)

    const future = legacyFrom(exported, (b) => {
      b.exportedAt = new Date(Date.now() + 7 * 86400000).toISOString()
    })
    expect(() => verifyShopBackup(future, orgId, { platformAdmin: true })).toThrow(/مستقبل|تاريخ/)

    const impossible = legacyFrom(exported, (b) => {
      b.tables.branches[0].created_at = '2026-02-31T00:00:00.000Z'
    })
    expect(() => verifyShopBackup(impossible, orgId, { platformAdmin: true })).toThrow(/قيمة غير صالحة/)

    const absurd = legacyFrom(exported, (b) => {
      b.tables.customers.push({
        id: '11111111-1111-4111-8111-111111111111', name: 'عميل', phone: null,
        address: null, notes: null, balance: '9'.repeat(100), loyalty_points: 0,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        phone_normalized: null, marketing_consent: false, consent_at: null,
        consent_source: null, source: null, organization_id: orgId,
      })
    })
    expect(() => verifyShopBackup(absurd, orgId, { platformAdmin: true })).toThrow(/قيمة غير صالحة/)
  })
})
