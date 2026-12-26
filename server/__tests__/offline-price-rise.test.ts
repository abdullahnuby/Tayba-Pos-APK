// P1-5 (Claude review #2): offline sale paid in full, no customer, server
// price/tax rose before sync. accept-server-price (honorPaidTotal) and
// retry-as-is (honorOfflineTerms) must both be real exits — applied once,
// stock deducted, revenue equals the money actually taken.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let branchId = ''
let shopCode = ''
let variantId = '' // sell price 120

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

const sync = (sale: any) =>
  call('POST', '/api/sync/sales-batch', { deviceId: 'dev-rise', sales: [sale] })
    .then(r => {
      if (!r.data?.results) throw new Error(`sync HTTP ${r.status}: ${JSON.stringify(r.data)}`)
      return r.data.results[0]
    })

const stock = async () =>
  Number((await db.query('SELECT COALESCE(SUM(quantity),0) AS q FROM warehouse_inventory WHERE variant_id=$1', [variantId]))[0].q)

beforeAll(async () => {
  const pg = new PGlite()
  const dir = path.join(process.cwd(), 'db/migrations')
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort())
    await pg.exec(readFileSync(path.join(dir, f), 'utf8'))
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل', slug: 'rise-test',
  }, false)
  expect(setup.status).toBe(201)
  branchId = setup.data.user.branch_id
  shopCode = setup.data.organization.shopCode
  const cat = await call('POST', '/api/categories', { name: 'ملابس' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة', categoryId: cat.data.id,
    variants: [{ sku: 'RISE-1', costPrice: 60, sellPrice: 120, quantity: 20 }],
  })
  expect(product.status).toBe(201)
  variantId = product.data.variants[0].id
  const shift = await call('POST', '/api/register-sessions', { openingFloat: 0, pin: '135790' })
  expect(shift.status).toBe(201)
}, 60000)

describe('offline price rise, paid in full, no customer', () => {
  it('conflicts first, then honorPaidTotal applies at the amount taken', async () => {
    const before = await stock()
    const conflict = await sync({
      idempotencyKey: 'rise-a', paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], taxRate: 0, taxInclusive: false,
      items: [{ variantId, quantity: 1, unitPrice: 100 }], discount: 0, total: 100,
    })
    expect(conflict.status).toBe('conflict')
    expect(conflict.conflicts[0].reason).toBe('price_changed')
    expect(await stock()).toBe(before)

    // accept-server-price resolution payload
    const applied = await sync({
      idempotencyKey: 'rise-a', paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 100,
      items: [{ variantId, quantity: 1, unitPrice: 120 }], discount: 0, total: 120,
    })
    expect(applied.status).toBe('applied')
    expect(applied.total).toBe(100) // money in the drawer, not invented
    expect(await stock()).toBe(before - 1)
    const sale = (await db.query(
      'SELECT subtotal, discount, total, paid FROM sales WHERE id=$1', [applied.serverSaleId]))[0]
    expect(Number(sale.subtotal)).toBe(120)
    expect(Number(sale.discount)).toBe(20) // audited price difference
    expect(Number(sale.total)).toBe(100)
    expect(Number(sale.paid)).toBe(100)
  })

  it('retry-as-is (honorOfflineTerms) applies at the original price', async () => {
    const before = await stock()
    const applied = await sync({
      idempotencyKey: 'rise-b', paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], taxRate: 0, taxInclusive: false,
      allowNegativeStock: true, honorOfflineTerms: true,
      items: [{ variantId, quantity: 1, unitPrice: 100 }], discount: 0, total: 100,
    })
    expect(applied.status).toBe('applied')
    expect(applied.total).toBe(100)
    expect(await stock()).toBe(before - 1)
  })

  it('honorPaidTotal refuses a partial payment (not paid in full originally)', async () => {
    const before = await stock()
    const rejected = await sync({
      idempotencyKey: 'rise-c', paymentMethod: 'cash', paid: 50,
      payments: [{ method: 'cash', amount: 50 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 100,
      items: [{ variantId, quantity: 1, unitPrice: 120 }], discount: 0, total: 120,
    })
    expect(rejected.status).toBe('rejected')
    expect(await stock()).toBe(before)
  })

  it('cashier may honor a small rise (<=5%) but a big one needs a manager', async () => {
    const cashier = await call('POST', '/api/users', {
      username: 'cashier-rise', pin: '246810', name: 'كاشير', role: 'cashier', branchId,
    })
    expect(cashier.status).toBe(201)
    const adminCookie = cookie
    await call('POST', '/api/auth/login',
      { username: 'cashier-rise', pin: '246810', shopCode }, false)
    const upgraded = await call('POST', '/api/auth/change-credential', {
      currentSecret: '246810', newPin: '864209',
    })
    expect(upgraded.status).toBe(200)
    await call('POST', '/api/auth/login',
      { username: 'cashier-rise', pin: '864209', shopCode }, false)
    await call('POST', '/api/register-sessions', { openingFloat: 0, pin: '864209' })

    // 115 -> 120 is a 4.2% difference: within cashier authority, applies.
    const small = await sync({
      idempotencyKey: 'rise-small', paymentMethod: 'cash', paid: 115,
      payments: [{ method: 'cash', amount: 115 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 115,
      offlineOriginalTaxRate: 0, offlineOriginalTaxInclusive: false,
      items: [{ variantId, quantity: 1, unitPrice: 120, offlineOriginalUnitPrice: 115 }],
      discount: 0, total: 120,
    })
    expect(small.status).toBe('applied')
    expect(small.total).toBe(115)

    // 100 -> 120 is a 16.7% difference: manager territory, clear message.
    const big = await sync({
      idempotencyKey: 'rise-d', paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 100,
      items: [{ variantId, quantity: 1, unitPrice: 120 }], discount: 0, total: 120,
    })
    expect(big.status).toBe('rejected')
    expect(big.error).toContain('مدير')

    // retry-as-is stays manager-only for a cashier too.
    const forced = await sync({
      idempotencyKey: 'rise-d', paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], taxRate: 0, taxInclusive: false,
      allowNegativeStock: true, honorOfflineTerms: true,
      items: [{ variantId, quantity: 1, unitPrice: 100 }], discount: 0, total: 100,
    })
    expect(forced.status).toBe('rejected')
    expect(forced.error).toContain('مدير')

    // The manager requeueing the same key is the exit: it applies.
    cookie = adminCookie
    const byManager = await sync({
      idempotencyKey: 'rise-d', paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 100,
      items: [{ variantId, quantity: 1, unitPrice: 120 }], discount: 0, total: 120,
    })
    expect(byManager.status).toBe('applied')
    expect(byManager.total).toBe(100)
  })

  it('honor never exceeds the original total (tendered change is not revenue)', async () => {
    await call('POST', '/api/auth/login',
      { username: 'owner', password: 'KayanTest2026', shopCode }, false)
    const applied = await sync({
      idempotencyKey: 'rise-change', paymentMethod: 'cash', paid: 150,
      payments: [{ method: 'cash', amount: 150 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 100,
      items: [{ variantId, quantity: 2, unitPrice: 120 }], discount: 0, total: 240,
    })
    expect(applied.status).toBe('applied')
    expect(applied.total).toBe(100)
  })

  it('tax rise returns a tax_changed conflict, then honor applies at paid', async () => {
    await call('POST', '/api/auth/login',
      { username: 'owner', password: 'KayanTest2026', shopCode }, false)
    const save = await call('POST', '/api/store-settings', {
      settings: { vatEnabled: 'true', vatRate: '14', vatInclusive: 'false' },
    })
    expect(save.status).toBe(200)
    const before = await stock()
    // Sold offline at 120 with explicit 0% terms, paid 120, no customer.
    const conflict = await sync({
      idempotencyKey: 'rise-tax', paymentMethod: 'cash', paid: 120,
      payments: [{ method: 'cash', amount: 120 }], taxRate: 0, taxInclusive: false,
      items: [{ variantId, quantity: 1, unitPrice: 120 }], discount: 0, total: 120,
    })
    expect(conflict.status).toBe('conflict')
    expect(conflict.conflicts[0].reason).toBe('tax_changed')
    expect(conflict.conflicts[0].serverTaxRate).toBe(14)
    expect(await stock()).toBe(before)

    const applied = await sync({
      idempotencyKey: 'rise-tax', paymentMethod: 'cash', paid: 120,
      payments: [{ method: 'cash', amount: 120 }], taxRate: 14, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 120,
      items: [{ variantId, quantity: 1, unitPrice: 120 }], discount: 0, total: 136.8,
    })
    expect(applied.status).toBe('applied')
    expect(applied.total).toBe(120)
    expect(await stock()).toBe(before - 1)
    const sale = (await db.query(
      'SELECT subtotal, discount, tax_rate, tax_amount, total, paid FROM sales WHERE id=$1',
      [applied.serverSaleId]))[0]
    expect(Number(sale.total)).toBe(120)
    expect(Number(sale.paid)).toBe(120)
    // Books reconcile: subtotal - discount + tax = total.
    expect(Number(sale.subtotal) - Number(sale.discount) + Number(sale.tax_amount))
      .toBeCloseTo(120, 2)
  })
})
