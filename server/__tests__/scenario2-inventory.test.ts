// Scenario round 2 — inventory: reorder-draft cancel, purchase cost after
// negative stock, duplicate size/color import, shared-barcode import,
// barcode ownership lock, disabled branch writes, fractional transfer.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let shopCode = ''
let branchId = ''
let categoryId = ''
let supplierId = ''
let variantId = ''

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

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل مخزون', slug: 'inventory-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  shopCode = setup.data.organization.shopCode
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  categoryId = (await call('POST', '/api/categories', { name: 'بيجامات' })).data.id
  supplierId = (await call('POST', '/api/suppliers', { name: 'مورد مخزون' })).data.id
  const product = await call('POST', '/api/products', {
    name: 'بيجامة مخزون', categoryId,
    variants: [{ sku: 'INV-001', size: 'L', color: 'أحمر', barcode: '6222222222222', costPrice: 40, sellPrice: 100, quantity: 20 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
}, 60000)

describe('reorder draft cancel', () => {
  it('cancelling a draft pulls no stock and no supplier balance', async () => {
    const draft = await call('POST', '/api/intelligence/reorder-draft', {
      supplierId, items: [{ variantId, quantity: 5, unitCost: 40 }],
    })
    expect(draft.status, JSON.stringify(draft.data)).toBe(201)
    expect(await stock()).toBe(20)
    const cancelled = await call('PATCH', `/api/purchases/${draft.data.id}`, { action: 'void' })
    expect(cancelled.status, JSON.stringify(cancelled.data)).toBe(200)
    expect(cancelled.data.status).toBe('voided')
    expect(await stock()).toBe(20)
    const [supplier] = await db.query('SELECT balance FROM suppliers WHERE id=$1', [supplierId])
    expect(Number(supplier.balance)).toBe(0)
    const movements = await db.query(
      "SELECT 1 FROM stock_movements WHERE reference_id=$1", [draft.data.id])
    expect(movements).toHaveLength(0)
  })
})

describe('purchase after negative stock', () => {
  it('cost is the purchase cost, not inflated over the remainder', async () => {
    const product = await call('POST', '/api/products', {
      name: 'صنف سالب', categoryId,
      variants: [{ sku: 'NEG-001', size: 'M', color: 'أسود', costPrice: 40, sellPrice: 100, quantity: 0 }],
    })
    const vid = product.data.variants[0].id
    await db.query('UPDATE branch_inventory SET quantity=-5 WHERE branch_id=$1 AND variant_id=$2', [branchId, vid])
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'transfer',
      items: [{ variantId: vid, quantity: 10, unitCost: 100 }],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    expect(await stock(vid)).toBe(5)
    const [v] = await db.query('SELECT cost_price FROM product_variants WHERE id=$1', [vid])
    expect(Number(v.cost_price)).toBe(100)
  })
})

describe('import duplicate size/color + shared barcode', () => {
  it('duplicate size/color row is skipped, the rest of the file lands', async () => {
    const imp = await call('POST', '/api/products/import', {
      mode: 'update',
      rows: [
        { productName: 'عباية استيراد', categoryName: 'عبايات', sku: 'IMP-1', size: 'L', color: 'أحمر', barcode: '6223333333333', costPrice: 50, sellPrice: 120, quantity: 3 },
        { productName: 'عباية استيراد', categoryName: 'عبايات', sku: 'IMP-2', size: 'L', color: 'احمر', barcode: '6224444444444', costPrice: 55, sellPrice: 130, quantity: 9 },
        { productName: 'عباية استيراد', categoryName: 'عبايات', sku: 'IMP-3', size: 'XL', color: 'أحمر', barcode: '6223333333333', costPrice: 50, sellPrice: 120, quantity: 4 },
        { productName: 'منتج تاني', categoryName: 'عبايات', sku: 'IMP-4', size: 'M', color: 'أزرق', costPrice: 10, sellPrice: 30, quantity: 2 },
      ],
    })
    expect(imp.status, JSON.stringify(imp.data)).toBe(200)
    // IMP-1 + IMP-3 (shared factory barcode, new size) + IMP-4 created;
    // IMP-2 duplicate size/color skipped with a row error.
    expect(imp.data.created).toBe(3)
    expect(imp.data.skipped).toBe(1)
    expect(JSON.stringify(imp.data.errors)).toMatch(/مقاس\/اللون/)
    const rows = await db.query(
      "SELECT sku, size, barcode FROM product_variants WHERE sku LIKE 'IMP-%' ORDER BY sku")
    expect(rows.map((r: any) => r.sku)).toEqual(['IMP-1', 'IMP-3', 'IMP-4'])
    expect(rows[0].barcode).toBe(rows[1].barcode)
  })

  it('same size/color without a conflicting SKU updates instead of duplicating', async () => {
    const imp = await call('POST', '/api/products/import', {
      mode: 'update', updateQuantities: true,
      rows: [
        { productName: 'عباية استيراد', categoryName: 'عبايات', size: 'L', color: 'أحمر', costPrice: 60, sellPrice: 140, quantity: 7 },
      ],
    })
    expect(imp.status, JSON.stringify(imp.data)).toBe(200)
    expect(imp.data.updated).toBe(1)
    expect(imp.data.created).toBe(0)
    const [v] = await db.query("SELECT id, barcode, cost_price FROM product_variants WHERE sku='IMP-1'")
    expect(v.barcode).toBe('6223333333333') // printed label kept
    expect(Number(v.cost_price)).toBe(60)
    expect(await stock(v.id)).toBe(7)
  })
})

describe('barcode ownership race guard', () => {
  it('same barcode on a different product is refused and the check is advisory-locked', async () => {
    const clash = await call('POST', '/api/products', {
      name: 'منتج متعارض', categoryId,
      variants: [{ sku: 'CLASH-1', size: 'M', barcode: '6222222222222', costPrice: 10, sellPrice: 30, quantity: 1 }],
    })
    expect(clash.status).toBe(409)
    // PGlite is a single connection, so a true two-transaction race cannot
    // run here; assert the serialization mechanism exists in the source.
    const src = readFileSync(path.join(process.cwd(), 'server/app.ts'), 'utf8')
    expect(src).toContain("pg_advisory_xact_lock(hashtext($1))")
    expect(src).toContain("orgId + ':barcode:' + barcode")
    expect(src).toMatch(/async function assertBarcodeShareable[\s\S]{0,300}await lockBarcode/)
  })
})

describe('transfer + disabled branch', () => {
  it('fractional transfer quantity is refused, not truncated', async () => {
    const branch2 = await call('POST', '/api/branches', { code: 'INV2', name: 'فرع مخزون الثاني' })
    expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
    const branch2Id = branch2.data.id
    const before = await stock()
    const frac = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId, quantity: 1.5 }],
    })
    expect(frac.status).toBeGreaterThanOrEqual(400)
    expect(await stock()).toBe(before)
    expect(await stock(variantId, branch2Id)).toBe(0)

    // Disabled branch: explicit selection and home-branch fallback both
    // refuse writes.
    const mgr = await call('POST', '/api/users', {
      username: 'inv-mgr', pin: '246810', password: 'KayanTest2026',
      name: 'مدير فرع معطل', role: 'manager', branchId: branch2Id,
    })
    expect(mgr.status, JSON.stringify(mgr.data)).toBe(201)
    expect((await call('PATCH', `/api/branches/${branch2Id}`, { active: false })).status).toBe(200)

    const explicit = await call('POST', '/api/purchases', {
      branchId: branch2Id, supplierId, paid: 0, paymentMethod: 'transfer',
      items: [{ variantId, quantity: 1, unitCost: 40 }],
    })
    expect(explicit.status).toBeGreaterThanOrEqual(400)

    const login = await call('POST', '/api/auth/login',
      { username: 'inv-mgr', password: 'KayanTest2026', shopCode }, false, 'none')
    expect(login.status, JSON.stringify(login.data)).toBe(200)
    const homeWrite = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'transfer',
      items: [{ variantId, quantity: 1, unitCost: 40 }],
    }, true, login.setCookie)
    expect(homeWrite.status).toBeGreaterThanOrEqual(400)
  })
})
