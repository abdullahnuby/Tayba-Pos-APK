// Scenario-3 money/rounding/dates track (server): half-piastre rounding,
// dozen edit preservation, purchase discount allocation, impossible
// due dates, sub-piastre tendered payments. PGlite simulation only.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest, money } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let branchId = ''
let variantId = ''
let supplierId = ''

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

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٣ فلوس', slug: 'scenario3-money-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة محاكاة', categoryId: cat.data.id, onlineVisible: true,
    variants: [{
      sku: 'S3M-001', size: 'L', barcode: '6223333333333',
      costPrice: 40, sellPrice: 10, dozenPrice: 100, quantity: 500,
    }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
  const supplier = await call('POST', '/api/suppliers', { name: 'مورد محاكاة' })
  expect(supplier.status, JSON.stringify(supplier.data)).toBeLessThan(300)
  supplierId = supplier.data.id
}, 60000)

describe('scenario3 money/dates (server)', () => {
  it('money() rounds half a piastre up, symmetrically', () => {
    expect(money(1.005)).toBe(1.01)
    expect(money(4.015)).toBe(4.02)
    expect(money(0.285)).toBe(0.29)
    expect(money(-1.005)).toBe(-1.01)
    expect(money(0.004)).toBe(0)
  })

  it('no-change edit of a dozen invoice keeps the exact pack total and unit', async () => {
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 12, factor: 12, unit: 'dozen' }],
      discount: 0, paid: 100, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's3m-dozen',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(sale.data.total).toBe(100)
    const detail = await call('GET', `/api/sales/${sale.data.id}`)
    const item = detail.data.items[0]
    const edited = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 0,
      items: [{ variantId, quantity: 12, price: Number(item.unitPrice) }],
    })
    expect(edited.status, JSON.stringify(edited.data)).toBe(200)
    expect(Number(edited.data.subtotal)).toBe(100)
    expect(Number(edited.data.total)).toBe(100)
    const after = await call('GET', `/api/sales/${sale.data.id}`)
    expect(Number(after.data.items[0].total)).toBe(100)
    expect(after.data.items[0].unit).toBe('dozen')
    expect(Number(after.data.items[0].factor ?? after.data.items[0].unit_factor)).toBe(12)
  })

  it('sub-piastre tendered payment is refused, not rounded into change', async () => {
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }],
      discount: 9.99, paid: 0.01, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 0.005 }, { method: 'card', amount: 0.005 }],
      idempotencyKey: 's3m-subpiastre',
    })
    expect(sale.status).toBeGreaterThanOrEqual(400)
  })

  it('purchase: impossible due date is a 400, not a 500; leap due date works', async () => {
    const bad = await call('POST', '/api/purchases', {
      supplierId, items: [{ variantId, quantity: 1, unitCost: 10 }],
      discount: 0, paid: 0, paymentMethod: 'credit', dueDate: '2026-02-31',
      idempotencyKey: 's3m-due-bad',
    })
    expect(bad.status).toBe(400)
    const leap = await call('POST', '/api/purchases', {
      supplierId, items: [{ variantId, quantity: 1, unitCost: 10 }],
      discount: 0, paid: 0, paymentMethod: 'credit', dueDate: '2028-02-29',
      idempotencyKey: 's3m-due-leap',
    })
    expect(leap.status, JSON.stringify(leap.data)).toBe(201)
  })

  it('purchase discount shares sum exactly to the invoice discount', async () => {
    const purchase = await call('POST', '/api/purchases', {
      supplierId,
      items: [0, 1, 2].map(() => ({ variantId, quantity: 1, unitCost: 0.01 })),
      discount: 0.02, paid: 0.01, paymentMethod: 'card',
      idempotencyKey: 's3m-alloc',
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    const items = purchase.data.items as any[]
    const sum = items.reduce((a, i) => a + Math.round(Number(i.discountAmount) * 100), 0)
    expect(sum).toBe(2)
  })
})
