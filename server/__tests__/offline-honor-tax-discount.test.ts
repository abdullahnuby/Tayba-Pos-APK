// Offline honorPaidTotal: inclusive VAT must be extracted from the amount
// actually taken (not booked as 0), and a cashier's discount + honored
// price difference share ONE 5% authority limit. A price difference is
// only booked for a proven rise over the original offline terms.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let ownerCookie = ''
let branchId = ''
let shopCode = ''
const variant: Record<string, string> = {}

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
  call('POST', '/api/sync/sales-batch', { deviceId: 'dev-honor', sales: [sale] })
    .then(r => {
      if (!r.data?.results) throw new Error(`sync HTTP ${r.status}: ${JSON.stringify(r.data)}`)
      return r.data.results[0]
    })

const saleRow = async (id: string) => {
  const s = (await db.query(
    'SELECT subtotal, discount, tax_rate, tax_amount, tax_inclusive, total, paid FROM sales WHERE id=$1',
    [id]))[0]
  return {
    subtotal: Number(s.subtotal), discount: Number(s.discount),
    taxRate: Number(s.tax_rate), taxAmount: Number(s.tax_amount),
    taxInclusive: Boolean(s.tax_inclusive),
    total: Number(s.total), paid: Number(s.paid),
  }
}

const stock = async (variantId: string) =>
  Number((await db.query(
    'SELECT COALESCE(SUM(quantity),0) AS q FROM warehouse_inventory WHERE variant_id=$1',
    [variantId]))[0].q)

beforeAll(async () => {
  const pg = new PGlite()
  const dir = path.join(process.cwd(), 'db/migrations')
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort())
    await pg.exec(readFileSync(path.join(dir, f), 'utf8'))
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل', slug: 'honor-test',
  }, false)
  expect(setup.status).toBe(201)
  branchId = setup.data.user.branch_id
  shopCode = setup.data.organization.shopCode
  const cat = await call('POST', '/api/categories', { name: 'ملابس' })
  for (const price of [100, 114, 120]) {
    const product = await call('POST', '/api/products', {
      name: `صنف ${price}`, categoryId: cat.data.id,
      variants: [{ sku: `HONOR-${price}`, costPrice: 50, sellPrice: price, quantity: 50 }],
    })
    expect(product.status).toBe(201)
    variant[String(price)] = product.data.variants[0].id
  }
  const shift = await call('POST', '/api/register-sessions', { openingFloat: 0, pin: '135790' })
  expect(shift.status).toBe(201)
  ownerCookie = cookie

  // Cashier with own shift for the authority-limit scenarios.
  const cashier = await call('POST', '/api/users', {
    username: 'cashier-honor', pin: '246810', name: 'كاشير', role: 'cashier', branchId,
  })
  expect(cashier.status).toBe(201)
  await call('POST', '/api/auth/login', { username: 'cashier-honor', pin: '246810', shopCode }, false)
  const upgraded = await call('POST', '/api/auth/change-credential', {
    currentSecret: '246810', newPin: '864209',
  })
  expect(upgraded.status).toBe(200)
  await call('POST', '/api/auth/login', { username: 'cashier-honor', pin: '864209', shopCode }, false)
  const cShift = await call('POST', '/api/register-sessions', { openingFloat: 0, pin: '864209' })
  expect(cShift.status).toBe(201)
}, 60000)

describe('cashier authority: discount + price difference share one 5% limit (no tax)', () => {
  it('exactly 5% combined (2.5 discount + 2.5 difference) applies', async () => {
    const applied = await sync({
      idempotencyKey: 'honor-exact5', paymentMethod: 'cash', paid: 95,
      payments: [{ method: 'cash', amount: 95 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 95,
      offlineOriginalTaxRate: 0, offlineOriginalTaxInclusive: false,
      items: [{ variantId: variant['100'], quantity: 1, unitPrice: 100, offlineOriginalUnitPrice: 97.5 }],
      discount: 2.5, total: 97.5,
    })
    expect(applied.status).toBe('applied')
    expect(applied.total).toBe(95)
    const sale = await saleRow(applied.serverSaleId)
    expect(sale.discount).toBe(5) // 2.5 rung discount + 2.5 price difference
    expect(sale.total).toBe(95)
  })

  it('a hair over 5% combined (2.5 + 2.51) needs a manager', async () => {
    const before = await stock(variant['100'])
    const rejected = await sync({
      idempotencyKey: 'honor-over5', paymentMethod: 'cash', paid: 94.99,
      payments: [{ method: 'cash', amount: 94.99 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 94.99,
      offlineOriginalTaxRate: 0, offlineOriginalTaxInclusive: false,
      items: [{ variantId: variant['100'], quantity: 1, unitPrice: 100, offlineOriginalUnitPrice: 97.49 }],
      discount: 2.5, total: 97.5,
    })
    expect(rejected.status).toBe('rejected')
    expect(rejected.error).toContain('مدير')
    expect(await stock(variant['100'])).toBe(before)
  })

  it('5% discount + 5% invented difference with NO price change is refused', async () => {
    const before = await stock(variant['100'])
    // Price never changed (original = server = 100); the queue claims the
    // customer paid 90 after a 5 discount. That is underpayment, not a
    // price rise: no price difference may be generated for it.
    const rejected = await sync({
      idempotencyKey: 'honor-fake', paymentMethod: 'cash', paid: 90,
      payments: [{ method: 'cash', amount: 90 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 90,
      offlineOriginalTaxRate: 0, offlineOriginalTaxInclusive: false,
      items: [{ variantId: variant['100'], quantity: 1, unitPrice: 100, offlineOriginalUnitPrice: 100 }],
      discount: 5, total: 95,
    })
    expect(rejected.status).toBe('rejected')
    expect(await stock(variant['100'])).toBe(before)

    // A manager syncing the same proven-no-rise payload is refused too:
    // the exit is an explicit bigger discount / customer receivable,
    // not a fabricated price difference.
    cookie = ownerCookie
    const byManager = await sync({
      idempotencyKey: 'honor-fake', paymentMethod: 'cash', paid: 90,
      payments: [{ method: 'cash', amount: 90 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 90,
      offlineOriginalTaxRate: 0, offlineOriginalTaxInclusive: false,
      items: [{ variantId: variant['100'], quantity: 1, unitPrice: 100, offlineOriginalUnitPrice: 100 }],
      discount: 5, total: 95,
    })
    expect(byManager.status).toBe('rejected')
    expect(await stock(variant['100'])).toBe(before)
  })

  it('legacy honor payload without original-terms proof: cashier refused, manager exit kept', async () => {
    await call('POST', '/api/auth/login',
      { username: 'cashier-honor', pin: '864209', shopCode }, false)
    const payload = {
      idempotencyKey: 'honor-legacy', paymentMethod: 'cash', paid: 96,
      payments: [{ method: 'cash', amount: 96 }], taxRate: 0, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 96,
      items: [{ variantId: variant['100'], quantity: 1, unitPrice: 100 }],
      discount: 0, total: 100,
    }
    const rejected = await sync(payload)
    expect(rejected.status).toBe('rejected')
    expect(rejected.error).toContain('مدير')

    cookie = ownerCookie
    const applied = await sync(payload)
    expect(applied.status).toBe('applied')
    expect(applied.total).toBe(96)
  })
})

describe('honored sale tax booking', () => {
  it('exclusive VAT: tax is extracted from the amount taken (regression pin)', async () => {
    cookie = ownerCookie
    const save = await call('POST', '/api/store-settings', {
      settings: { vatEnabled: 'true', vatRate: '14', vatInclusive: 'false' },
    })
    expect(save.status).toBe(200)
    // Rung up at 100 + 14% = 114 paid; server price rose to 120 (+14% = 136.8).
    const applied = await sync({
      idempotencyKey: 'honor-excl', paymentMethod: 'cash', paid: 114,
      payments: [{ method: 'cash', amount: 114 }], taxRate: 14, taxInclusive: false,
      honorPaidTotal: true, offlineOriginalTotal: 114,
      offlineOriginalTaxRate: 14, offlineOriginalTaxInclusive: false,
      items: [{ variantId: variant['120'], quantity: 1, unitPrice: 120, offlineOriginalUnitPrice: 100 }],
      discount: 0, total: 136.8,
    })
    expect(applied.status).toBe('applied')
    expect(applied.total).toBe(114)
    const sale = await saleRow(applied.serverSaleId)
    expect(sale.subtotal).toBe(120)
    expect(sale.discount).toBe(20)
    expect(sale.taxAmount).toBe(14) // 114 - 114/1.14
    expect(sale.subtotal - sale.discount + sale.taxAmount).toBeCloseTo(sale.total, 2)
  })

  it('inclusive VAT: the 96 invoice books its extracted tax, total stays 96', async () => {
    cookie = ownerCookie
    const save = await call('POST', '/api/store-settings', {
      settings: { vatEnabled: 'true', vatRate: '14', vatInclusive: 'true' },
    })
    expect(save.status).toBe(200)
    // Rung up at 96 tax-inclusive and paid 96; server price is now 114
    // tax-inclusive. Honoring books the 18 rise as price difference and
    // the VAT inside the 96 actually taken: 96 - 96/1.14 = 11.79.
    const applied = await sync({
      idempotencyKey: 'honor-incl-96', paymentMethod: 'cash', paid: 96,
      payments: [{ method: 'cash', amount: 96 }], taxRate: 14, taxInclusive: true,
      honorPaidTotal: true, offlineOriginalTotal: 96,
      offlineOriginalTaxRate: 14, offlineOriginalTaxInclusive: true,
      items: [{ variantId: variant['114'], quantity: 1, unitPrice: 114, offlineOriginalUnitPrice: 96 }],
      discount: 0, total: 114,
    })
    expect(applied.status).toBe('applied')
    expect(applied.total).toBe(96)
    const sale = await saleRow(applied.serverSaleId)
    expect(sale.subtotal).toBe(114)
    expect(sale.discount).toBe(18)
    expect(sale.taxInclusive).toBe(true)
    expect(sale.taxAmount).toBe(11.79)
    expect(sale.total).toBe(96)
    expect(sale.paid).toBe(96)
    // Inclusive books: total = subtotal - discount, tax lives inside it.
    expect(sale.subtotal - sale.discount).toBeCloseTo(sale.total, 2)
  })

  it('inclusive VAT without honor still extracts tax normally (pin)', async () => {
    cookie = ownerCookie
    const applied = await sync({
      idempotencyKey: 'honor-incl-normal', paymentMethod: 'cash', paid: 114,
      payments: [{ method: 'cash', amount: 114 }], taxRate: 14, taxInclusive: true,
      items: [{ variantId: variant['114'], quantity: 1, unitPrice: 114 }],
      discount: 0, total: 114,
    })
    expect(applied.status).toBe('applied')
    const sale = await saleRow(applied.serverSaleId)
    expect(sale.taxAmount).toBe(14) // 114 - 114/1.14
    expect(sale.total).toBe(114)
  })
})
