// Scenario round 3 — branch transfers, stock movements, stocktake
// settlements: same-branch via UUID case, idempotency-key reuse with a
// different payload, coerced quantities, disabled-branch stock trap,
// delete product/variant with transfer history, stocktake duplicate via
// UUID case, stocktake with no branch, lock ordering, first_stocked_at.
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
let branch2Id = ''
let branch3Id = ''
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
const transfer = (from: string, to: string, items: any[], extra: any = {}) =>
  call('POST', '/api/stock-transfers', { fromBranchId: from, toBranchId: to, items, ...extra })

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل تحويلات', slug: 'transfer-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  shopCode = setup.data.organization.shopCode
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  categoryId = (await call('POST', '/api/categories', { name: 'بيجامات' })).data.id
  supplierId = (await call('POST', '/api/suppliers', { name: 'مورد تحويلات' })).data.id
  const product = await call('POST', '/api/products', {
    name: 'بيجامة تحويل', categoryId,
    variants: [{ sku: 'TR-001', size: 'L', color: 'أحمر', barcode: '6225555555555', costPrice: 40, sellPrice: 100, quantity: 30 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
  branch2Id = (await call('POST', '/api/branches', { code: 'TR2', name: 'فرع التحويل الثاني' })).data.id
  branch3Id = (await call('POST', '/api/branches', { code: 'TR3', name: 'فرع التحويل الثالث' })).data.id
  expect(branch2Id).toBeTruthy()
  expect(branch3Id).toBeTruthy()
}, 60000)

describe('transfer to the same branch', () => {
  it('same branch with different UUID case is refused, no movements written', async () => {
    const before = await stock()
    const res = await transfer(branchId, branchId.toUpperCase(), [{ variantId, quantity: 3 }])
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
    expect(JSON.stringify(res.data)).toMatch(/فرعين مختلفين/)
    expect(await stock()).toBe(before)
    const rows = await db.query('SELECT 1 FROM stock_transfers')
    expect(rows).toHaveLength(0)
  })
})

describe('transfer idempotency key reuse', () => {
  it('same key + same payload duplicates safely; same key + different payload is 409', async () => {
    const first = await transfer(branchId, branch2Id, [{ variantId, quantity: 4 }], { idempotencyKey: 'tr-key-1' })
    expect(first.status, JSON.stringify(first.data)).toBe(201)
    expect(await stock()).toBe(26)
    expect(await stock(variantId, branch2Id)).toBe(4)

    const dup = await transfer(branchId, branch2Id, [{ variantId, quantity: 4 }], { idempotencyKey: 'tr-key-1' })
    expect(dup.status).toBe(200)
    expect(dup.data.duplicate).toBe(true)
    expect(await stock()).toBe(26)

    // A different transfer reusing the key must not silently "succeed"
    // as the old one — the pieces would never move.
    const clash = await transfer(branchId, branch3Id, [{ variantId, quantity: 7 }], { idempotencyKey: 'tr-key-1' })
    expect(clash.status).toBe(409)
    expect(await stock()).toBe(26)
    expect(await stock(variantId, branch3Id)).toBe(0)
  })
})

describe('transfer payload coercion', () => {
  it('boolean/array quantities and null items are refused, not coerced or 500', async () => {
    for (const quantity of [true, [2], { value: 2 }]) {
      const res = await transfer(branchId, branch2Id, [{ variantId, quantity }])
      expect(res.status, JSON.stringify(quantity)).toBeGreaterThanOrEqual(400)
      expect(res.status, JSON.stringify(quantity)).toBeLessThan(500)
    }
    const nullItem = await transfer(branchId, branch2Id, [null])
    expect(nullItem.status).toBeGreaterThanOrEqual(400)
    expect(nullItem.status).toBeLessThan(500)
    const badNotes = await transfer(branchId, branch2Id, [{ variantId, quantity: 1 }], { notes: { x: 1 } })
    expect(badNotes.status).toBeGreaterThanOrEqual(400)
    expect(badNotes.status).toBeLessThan(500)
    expect(await stock()).toBe(26)
    expect(await stock(variantId, branch2Id)).toBe(4)
  })

  it('partial multi-item transfer moves nothing when one line is short', async () => {
    const product = await call('POST', '/api/products', {
      name: 'صنف جزئي', categoryId,
      variants: [{ sku: 'TR-PART', size: 'M', costPrice: 10, sellPrice: 30, quantity: 2 }],
    })
    const vid2 = product.data.variants[0].id
    const res = await transfer(branchId, branch2Id, [
      { variantId, quantity: 5 }, { variantId: vid2, quantity: 9 },
    ])
    expect(res.status).toBe(409)
    expect(await stock()).toBe(26)
    expect(await stock(vid2)).toBe(2)
    expect(await stock(variantId, branch2Id)).toBe(4)
  })
})

describe('disabled branch stock trap', () => {
  it('stock can be transferred OUT of a disabled branch, never into one', async () => {
    expect((await call('PATCH', `/api/branches/${branch2Id}`, { active: false })).status).toBe(200)
    const into = await transfer(branchId, branch2Id, [{ variantId, quantity: 1 }])
    expect(into.status).toBeGreaterThanOrEqual(400)
    expect(into.status).toBeLessThan(500)
    // The 4 pieces sitting in the disabled branch must have an escape
    // hatch; otherwise deactivation strands inventory forever.
    const out = await transfer(branch2Id, branchId, [{ variantId, quantity: 4 }])
    const outStock = await stock(variantId, branch2Id)
    const homeStock = await stock()
    expect((await call('PATCH', `/api/branches/${branch2Id}`, { active: true })).status).toBe(200)
    expect(out.status, JSON.stringify(out.data)).toBe(201)
    expect(outStock).toBe(0)
    expect(homeStock).toBe(30)
  })
})

describe('transfer-in first stocked stamp', () => {
  it('a variant first arriving at a branch via transfer gets first_stocked_at', async () => {
    const res = await transfer(branchId, branch3Id, [{ variantId, quantity: 2 }])
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    const [row] = await db.query(
      'SELECT quantity, first_stocked_at FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
      [branch3Id, variantId])
    expect(Number(row.quantity)).toBe(2)
    expect(row.first_stocked_at).toBeTruthy()
    // Move them back for later tests.
    expect((await transfer(branch3Id, branchId, [{ variantId, quantity: 2 }])).status).toBe(201)
    expect(await stock()).toBe(30)
  })
})

describe('delete product/variant with transfer history', () => {
  it('product with only transfer history deletes as 409, not a FK 500', async () => {
    const product = await call('POST', '/api/products', {
      name: 'صنف حذف تحويل', categoryId,
      variants: [{ sku: 'TR-DEL', size: 'M', costPrice: 10, sellPrice: 30, quantity: 4 }],
    })
    const pid = product.data.id
    const vid = product.data.variants[0].id
    expect((await transfer(branchId, branch2Id, [{ variantId: vid, quantity: 4 }])).status).toBe(201)
    // Zero both branches by stocktake so stock no longer blocks deletion.
    expect((await call('POST', '/api/stock-adjustments', {
      branchId: branch2Id, items: [{ variantId: vid, actualQuantity: 0, expectedQuantity: 4 }],
    })).status).toBe(200)
    const del = await call('DELETE', `/api/products/${pid}`)
    expect(del.status, JSON.stringify(del.data)).toBe(409)
    const [still] = await db.query('SELECT id FROM products WHERE id=$1', [pid])
    expect(still).toBeTruthy()
    const items = await db.query('SELECT 1 FROM stock_transfer_items WHERE variant_id=$1', [vid])
    expect(items.length).toBeGreaterThan(0)
  })

  it('removing a variant with transfer history via PATCH is 409, not 500', async () => {
    const product = await call('POST', '/api/products', {
      name: 'صنف مقاسين', categoryId,
      variants: [
        { sku: 'TR-V1', size: 'M', costPrice: 10, sellPrice: 30, quantity: 3 },
        { sku: 'TR-V2', size: 'L', costPrice: 10, sellPrice: 30, quantity: 3 },
      ],
    })
    expect(product.status, JSON.stringify(product.data)).toBe(201)
    const pid = product.data.id
    const [v1, v2] = product.data.variants
    expect((await transfer(branchId, branch2Id, [{ variantId: v2.id, quantity: 3 }])).status).toBe(201)
    expect((await call('POST', '/api/stock-adjustments', {
      branchId: branch2Id, items: [{ variantId: v2.id, actualQuantity: 0, expectedQuantity: 3 }],
    })).status).toBe(200)
    const patch = await call('PATCH', `/api/products/${pid}`, {
      variants: [{ id: v1.id, sku: 'TR-V1', size: 'M', costPrice: 10, sellPrice: 30 }],
    })
    expect(patch.status, JSON.stringify(patch.data)).toBe(409)
    const rows = await db.query('SELECT id FROM product_variants WHERE product_id=$1', [pid])
    expect(rows).toHaveLength(2)
  })

  it('positive stock in one branch cannot hide behind negative stock in another', async () => {
    const product = await call('POST', '/api/products', {
      name: 'صنف متوازن', categoryId,
      variants: [{ sku: 'TR-OFF', size: 'M', costPrice: 10, sellPrice: 30, quantity: 5 }],
    })
    const pid = product.data.id
    const vid = product.data.variants[0].id
    // Offline-override oversell can drive a branch below zero.
    await db.query(
      `INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,-5)
       ON CONFLICT (branch_id, variant_id) DO UPDATE SET quantity=-5`, [branch2Id, vid])
    const del = await call('DELETE', `/api/products/${pid}`)
    expect(del.status, JSON.stringify(del.data)).toBe(409)
    expect(await stock(vid)).toBe(5)
  })
})

describe('stocktake settlements', () => {
  it('duplicate variant under different UUID case is refused, count unchanged', async () => {
    const before = await stock()
    const res = await call('POST', '/api/stock-adjustments', {
      items: [
        { variantId, actualQuantity: before - 2, expectedQuantity: before },
        { variantId: variantId.toUpperCase(), actualQuantity: before - 5 },
      ],
    })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
    expect(await stock()).toBe(before)
  })

  it('null stocktake item is a 400, not a 500', async () => {
    const res = await call('POST', '/api/stock-adjustments', { items: [null] })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
  })

  it('stocktake after a transfer settles against the moved quantity', async () => {
    expect((await transfer(branchId, branch2Id, [{ variantId, quantity: 6 }])).status).toBe(201)
    expect(await stock()).toBe(24)
    expect(await stock(variantId, branch2Id)).toBe(6)
    // Stale expected (pre-transfer snapshot) must stop the settlement.
    const stale = await call('POST', '/api/stock-adjustments', {
      items: [{ variantId, actualQuantity: 30, expectedQuantity: 30 }],
    })
    expect(stale.status).toBe(409)
    const ok = await call('POST', '/api/stock-adjustments', {
      branchId: branch2Id, items: [{ variantId, actualQuantity: 5, expectedQuantity: 6 }],
    })
    expect(ok.status, JSON.stringify(ok.data)).toBe(200)
    expect(await stock(variantId, branch2Id)).toBe(5)
    const [mv] = await db.query(
      `SELECT COALESCE(SUM(quantity),0)::int AS net FROM stock_movements
       WHERE variant_id=$1 AND branch_id=$2`, [variantId, branch2Id])
    expect(Number(mv.net)).toBe(5)
  })

  it('stocktake with no resolvable branch is a 400, not a 500', async () => {
    const mgr = await call('POST', '/api/users', {
      username: 'tr-mgr', pin: '246810', password: 'KayanTest2026',
      name: 'مدير فرع معطل', role: 'manager', branchId: branch3Id,
    })
    expect(mgr.status, JSON.stringify(mgr.data)).toBe(201)
    expect((await call('PATCH', `/api/branches/${branch3Id}`, { active: false })).status).toBe(200)
    const login = await call('POST', '/api/auth/login',
      { username: 'tr-mgr', password: 'KayanTest2026', shopCode }, false, 'none')
    expect(login.status, JSON.stringify(login.data)).toBe(200)
    const res = await call('POST', '/api/stock-adjustments',
      { items: [{ variantId, actualQuantity: 24 }] }, true, login.setCookie)
    expect((await call('PATCH', `/api/branches/${branch3Id}`, { active: true })).status).toBe(200)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(res.status).toBeLessThan(500)
  })
})

describe('cost after transfer', () => {
  it('transfer keeps cost; purchase at destination blends over total stock', async () => {
    // 24 @40 in branch1, 5 @40 in branch2 (after stocktake above).
    const [before] = await db.query('SELECT cost_price FROM product_variants WHERE id=$1', [variantId])
    expect(Number(before.cost_price)).toBe(40)
    const purchase = await call('POST', '/api/purchases', {
      branchId: branch2Id, supplierId, paid: 0, paymentMethod: 'transfer',
      items: [{ variantId, quantity: 29, unitCost: 70 }],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    // Total 29 old @40 + 29 new @70 = 55 everywhere, not per-branch.
    const [after] = await db.query('SELECT cost_price FROM product_variants WHERE id=$1', [variantId])
    expect(Number(after.cost_price)).toBe(55)
  })
})

describe('lock ordering (opposite transfers / stocktake)', () => {
  it('transfer locks both branches in deterministic order; stocktake sorts lines', () => {
    // PGlite is a single connection, so a true two-transaction deadlock
    // cannot run here; assert the ordering mechanism exists in source.
    const src = readFileSync(path.join(process.cwd(), 'server/app.ts'), 'utf8')
    expect(src).toContain('ORDER BY warehouse_id, variant_id FOR UPDATE')
    expect(src).toMatch(/stock-adjustments[\s\S]{0,4000}sort\(\(a: any, b: any\) => a\.variantId\.localeCompare\(b\.variantId\)\)/)
  })
})
