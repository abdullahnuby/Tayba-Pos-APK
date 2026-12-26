// Claude review fixes (2026-12-25): split-return approval bypass,
// warehouse permissions enforcement, native-shell CORS/cookie.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'
import { markCredentialUpgraded } from './activate-user'

let db: Db
let cookie = ''
let shopCode = ''
let branchId = ''
let variantId = ''
let whA = ''
let whB = ''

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

async function call(method: string, p: string, body?: any, ck?: string,
    headers: Record<string, string> = {}) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(ck === undefined && cookie ? { cookie } : ck ? { cookie: ck } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie && (ck === undefined || (ck === '' && !cookie))) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data, headers: res.headers, setCookie: setCookie || '' }
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل مراجعة', slug: 'review-shop',
  }, '')
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  shopCode = setup.data.organization.shopCode
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions',
    { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'ملابس' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة', categoryId: cat.data.id,
    variants: [{ sku: 'RV-001', size: 'L', costPrice: 40, sellPrice: 100, quantity: 0 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
  const whs = await call('GET', '/api/warehouses')
  whA = whs.data.items[0].id
  const second = await call('POST', '/api/warehouses', { name: 'مخزن أطفال', branchId })
  expect(second.status, JSON.stringify(second.data)).toBe(201)
  whB = second.data.id
  // Stock both warehouses: 10 in A (default), 10 in B via purchase.
  const supplier = await call('POST', '/api/suppliers', { name: 'مورد' })
  for (const [wh, key] of [[whA, 'rv-buy-a'], [whB, 'rv-buy-b']] as const) {
    const buy = await call('POST', '/api/purchases', {
      supplierId: supplier.data.id, paid: 0, taxRate: 0, idempotencyKey: key,
      items: [{ variantId, quantity: 10, unitCost: 40, warehouseId: wh }],
    })
    expect(buy.status, JSON.stringify(buy.data)).toBe(201)
  }
}, 60000)

async function makeCashier(username: string, pin: string) {
  const created = await call('POST', '/api/users', {
    username, pin, name: username, role: 'cashier', branchId,
  })
  expect(created.status, JSON.stringify(created.data)).toBe(201)
  await markCredentialUpgraded(db, created.data.id)
  const login = await call('POST', '/api/auth/login',
    { username, pin, shopCode }, '')
  expect(login.status, JSON.stringify(login.data)).toBe(200)
  const ck = login.setCookie.split(';')[0]
  expect((await call('POST', '/api/register-sessions',
    { openingFloat: 0, pin }, ck)).status).toBe(201)
  return { id: created.data.id, ck }
}

describe('split return cannot bypass manager approval', () => {
  it('second <=200 slice of the same invoice needs the manager PIN', async () => {
    const { ck } = await makeCashier('rv-cashier', '246810')
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 4, warehouseId: whA }],
      paymentMethod: 'cash', paid: 400, idempotencyKey: 'rv-split-sale',
    }, ck)
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    const detail = await call('GET', `/api/sales/${sale.data.id}`, undefined, ck)
    const itemId = detail.data.items[0].id
    const first = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'rv-split-1',
      items: [{ saleItemId: itemId, quantity: 2 }],
    }, ck)
    expect(first.status, JSON.stringify(first.data)).toBe(201)
    expect(Number(first.data.total)).toBe(200)
    // Cumulative is now 300 > 200: the slice trick must fail without PIN.
    const second = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'rv-split-2',
      items: [{ saleItemId: itemId, quantity: 1 }],
    }, ck)
    expect(second.status).toBe(403)
    const approved = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, refundMethod: 'cash', idempotencyKey: 'rv-split-3',
      managerUsername: 'owner', managerPin: '135790',
      items: [{ saleItemId: itemId, quantity: 1 }],
    }, ck)
    expect(approved.status, JSON.stringify(approved.data)).toBe(201)
  })
})

describe('warehouse permissions are enforced', () => {
  it('assigned cashier only sees/sells from the assigned warehouse', async () => {
    const { id, ck } = await makeCashier('rv-wh-cashier', '135791')
    const assign = await call('PUT', `/api/warehouses/${whA}/users`, { userIds: [id] })
    expect(assign.status, JSON.stringify(assign.data)).toBe(200)

    const list = await call('GET', '/api/warehouses', undefined, ck)
    expect(list.data.items.map((w: any) => w.id)).toEqual([whA])

    // Product aggregates/breakdown must not leak whB stock (10 pcs there;
    // whA holds 9 after the split-return test above).
    const light = await call('GET', '/api/products?fields=light', undefined, ck)
    const lightVariant = light.data.items[0].variants.find((v: any) => v.id === variantId)
    expect(lightVariant.quantity).toBe(9)
    const full = await call('GET', '/api/products', undefined, ck)
    const fullVariant = full.data.items[0].variants.find((v: any) => v.id === variantId)
    expect(fullVariant.quantity).toBe(9)
    expect(fullVariant.branchQuantity).toBe(9)
    expect(fullVariant.warehouseStock.map((s: any) => s.warehouseId)).toEqual([whA])

    const forbidden = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1, warehouseId: whB }],
      paymentMethod: 'cash', paid: 100, idempotencyKey: 'rv-wh-forbidden',
    }, ck)
    expect(forbidden.status).toBe(403)

    const allowed = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1, warehouseId: whA }],
      paymentMethod: 'cash', paid: 100, idempotencyKey: 'rv-wh-allowed',
    }, ck)
    expect(allowed.status, JSON.stringify(allowed.data)).toBe(201)
    expect(allowed.data.items[0].warehouseId).toBe(whA)

    // Unspecified warehouse: allocation must not dip into whB either.
    const auto = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }],
      paymentMethod: 'cash', paid: 100, idempotencyKey: 'rv-wh-auto',
    }, ck)
    expect(auto.status, JSON.stringify(auto.data)).toBe(201)
    expect(auto.data.items.every((i: any) => i.warehouseId === whA)).toBe(true)

    const detailB = await call('GET', `/api/warehouses/${whB}/inventory`, undefined, ck)
    expect(detailB.status).toBe(403)
  })

  it('user with no assignments keeps branch-wide access (back-compat)', async () => {
    const { ck } = await makeCashier('rv-free-cashier', '135792')
    const list = await call('GET', '/api/warehouses', undefined, ck)
    expect(list.data.items.length).toBe(2)
  })
})

describe('native Capacitor shell CORS + cookie', () => {
  it('preflight and login from https://localhost get credentialed CORS', async () => {
    const pre = await call('OPTIONS', '/api/auth/login', undefined, '',
      { Origin: 'https://localhost', 'Access-Control-Request-Method': 'POST' })
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-origin')).toBe('https://localhost')
    expect(pre.headers.get('access-control-allow-credentials')).toBe('true')

    const login = await call('POST', '/api/auth/login',
      { username: 'owner', password: 'KayanTest2026', shopCode }, '',
      { Origin: 'https://localhost' })
    expect(login.status, JSON.stringify(login.data)).toBe(200)
    expect(login.headers.get('access-control-allow-origin')).toBe('https://localhost')
    expect(login.setCookie).toContain('SameSite=None')
    expect(login.setCookie).toContain('Secure')
  })

  it('random web origins stay blocked', async () => {
    const pre = await call('OPTIONS', '/api/auth/login', undefined, '',
      { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' })
    expect(pre.status).toBe(403)
    const post = await call('POST', '/api/auth/login',
      { username: 'owner', password: 'KayanTest2026', shopCode }, '',
      { Origin: 'https://evil.example' })
    expect(post.status).toBe(403)
    expect(post.headers.get('access-control-allow-origin')).toBeNull()
  })
})
