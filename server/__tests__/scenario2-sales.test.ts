// Scenario-2 sales fixes: settled-credit return must not swallow another
// invoice's debt, online-order sale cannot be voided/edited/returned as a
// normal sale, held dozen keeps its pack price, re-holding a resumed
// draft leaves one draft, second-branch shift message names the branch,
// ISO invoice-date edit works, split-payment cash change is recorded,
// and cash return/payment serialize with shift close (row lock).
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest, parseInvoiceDate } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let slug = ''
let branchId = ''
let variantId = ''
let customerId = ''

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
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data, text }
}
const stock = async () => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
  [branchId, variantId]))[0]?.quantity ?? 0)
const balance = async () => Number((await db.query(
  'SELECT balance FROM customers WHERE id=$1', [customerId]))[0].balance)

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٢', slug: 'scenario2-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  slug = setup.data.organization.slug || 'scenario2-shop'
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة سيناريو ٢', categoryId: cat.data.id, onlineVisible: true,
    variants: [{
      sku: 'SC2-001', size: 'L', barcode: '6222222222222',
      costPrice: 40, sellPrice: 100, dozenPrice: 1000, quantity: 500,
    }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
  const customer = await call('POST', '/api/customers', { name: 'عميلة سيناريو ٢', phone: '01001234568' })
  customerId = customer.data.id
}, 60000)

describe('scenario2 sales fixes', () => {
  it('1) return of a later-settled credit invoice refunds cash, other debt untouched', async () => {
    const a = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 10 }], customerId,
      paymentMethod: 'credit', paid: 0, payments: [], idempotencyKey: 's2-credit-a',
    })
    expect(a.status, JSON.stringify(a.data)).toBe(201)
    expect(a.data.total).toBe(1000)
    const b = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 5 }], customerId,
      paymentMethod: 'credit', paid: 0, payments: [], idempotencyKey: 's2-credit-b',
    })
    expect(b.status).toBe(201)
    expect(await balance()).toBe(1500)
    // Customer settles invoice A in full (oldest first); B stays owed.
    const pay = await call('POST', '/api/customer-payments', {
      customerId, amount: 1000, method: 'cash', idempotencyKey: 's2-pay-a',
    })
    expect(pay.status, JSON.stringify(pay.data)).toBe(201)
    expect(await balance()).toBe(500)

    const detail = await call('GET', `/api/sales/${a.data.id}`)
    expect(detail.data.laterPayments).toEqual([{ method: 'cash', amount: 1000 }])
    const ret = await call('POST', '/api/sale-returns', {
      saleId: a.data.id,
      items: [{ saleItemId: detail.data.items[0].id, quantity: 10 }],
      idempotencyKey: 's2-return-a',
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    expect(ret.data.total).toBe(1000)
    expect(ret.data.portions).toEqual([{ method: 'cash', amount: 1000 }])
    expect(ret.data.refundMethod).toBe('cash')
    // Invoice B's debt was NOT swallowed by the return.
    expect(await balance()).toBe(500)
  })

  it('2) online-order sale: normal void/edit/return refused, order return restocks/refunds once', async () => {
    const save = await call('POST', '/api/store-settings', {
      settings: { onlineStoreEnabled: 'true', onlineDeliveryFee: '0' },
    })
    expect(save.status).toBe(200)
    const before = await stock()
    const order = await call('POST', `/api/shop/${slug}/orders`, {
      customerName: 'عميلة متجر', customerPhone: '01009998879',
      fulfillment: 'delivery', city: 'الأقصر', address: 'شارع',
      items: [{ variantId, quantity: 2 }], idempotencyKey: 's2-web-1',
    }, false)
    expect(order.status, JSON.stringify(order.data)).toBe(201)
    const admin = (await call('GET', '/api/online-orders')).data.items
      .find((o: any) => o.orderNo === order.data.orderNo)
    for (const st of ['confirmed', 'preparing', 'ready', 'delivered']) {
      const patch = await call('PATCH', `/api/online-orders/${admin.id}`, { status: st })
      expect(patch.status, `${st}: ${JSON.stringify(patch.data)}`).toBe(200)
      if (st === 'delivered') admin.saleId = patch.data.saleId
    }
    expect(admin.saleId).toBeTruthy()
    expect(await stock()).toBe(before - 2)

    const voided = await call('PATCH', `/api/sales/${admin.saleId}`, { action: 'void' })
    expect(voided.status).toBe(409)
    expect(voided.data.error).toContain('طلب متجر')
    const edited = await call('PATCH', `/api/sales/${admin.saleId}`, {
      action: 'edit', discount: 0, items: [{ variantId, quantity: 1, price: 100 }],
    })
    expect(edited.status).toBe(409)
    const detail = await call('GET', `/api/sales/${admin.saleId}`)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: admin.saleId,
      items: [{ saleItemId: detail.data.items[0].id, quantity: 2 }],
      idempotencyKey: 's2-return-online-sale',
    })
    expect(ret.status).toBe(409)
    expect(await stock()).toBe(before - 2)

    const returned = await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'returned' })
    expect(returned.status, JSON.stringify(returned.data)).toBe(200)
    expect(await stock()).toBe(before)
    const cashOut = await db.query(
      `SELECT COALESCE(SUM(amount_out),0) AS t, COUNT(*)::int AS n FROM cash_ledger
       WHERE entry_type='SALE_RETURN' AND reference_type='online_order' AND reference_id=$1`,
      [admin.id])
    expect(Number(cashOut[0].t)).toBe(200)
    expect(cashOut[0].n).toBe(1)
  })

  it('3+4) held dozen resumes at 1000 (not 1200); re-holding leaves one draft', async () => {
    const draft = await call('POST', '/api/sales', {
      status: 'draft', paymentMethod: 'cash', paid: 0, payments: [],
      items: [{ variantId, quantity: 12, factor: 12, unit: 'dozen', unitPrice: 83.33 }],
      idempotencyKey: 's2-dozen-draft',
    })
    expect(draft.status, JSON.stringify(draft.data)).toBe(201)
    expect(draft.data.total).toBe(1000)
    const detail = await call('GET', `/api/sales/${draft.data.id}`)
    expect(detail.data.items[0].unit).toBe('dozen')
    expect(detail.data.items[0].factor).toBe(12)
    expect(detail.data.items[0].total).toBe(1000)

    // Resume then hold again: old draft consumed, exactly one draft left.
    const reheld = await call('POST', '/api/sales', {
      status: 'draft', paymentMethod: 'cash', paid: 0, payments: [],
      items: [{ variantId, quantity: 12, factor: 12, unit: 'dozen', unitPrice: 83.33 }],
      resumeDraftId: draft.data.id, idempotencyKey: 's2-dozen-rehold',
    })
    expect(reheld.status, JSON.stringify(reheld.data)).toBe(201)
    const drafts = await db.query(
      `SELECT id FROM sales WHERE branch_id=$1 AND status='draft'`, [branchId])
    expect(drafts.map((d: any) => d.id)).toEqual([reheld.data.id])

    const done = await call('POST', '/api/sales', {
      paymentMethod: 'cash', paid: 1000, payments: [{ method: 'cash', amount: 1000 }],
      items: [{ variantId, quantity: 12, factor: 12, unit: 'dozen', unitPrice: 83.33 }],
      resumeDraftId: reheld.data.id, idempotencyKey: 's2-dozen-done',
    })
    expect(done.status, JSON.stringify(done.data)).toBe(201)
    expect(done.data.total).toBe(1000)
    const left = await db.query(
      `SELECT COUNT(*)::int AS n FROM sales WHERE branch_id=$1 AND status='draft'`, [branchId])
    expect(left[0].n).toBe(0)
  })

  it('5) opening a shift in a second branch names the branch holding the open shift', async () => {
    const branch2 = await call('POST', '/api/branches', { code: 'S2B', name: 'فرع سيناريو الثاني' })
    expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
    const open2 = await call('POST', '/api/register-sessions', {
      openingFloat: 0, pin: '135790', branchId: branch2.data.id,
    })
    expect(open2.status).toBe(409)
    expect(open2.data.error).toContain('اقفلها أولًا')
    expect(open2.data.error).not.toContain('قيمة مكررة')
    const [b1] = await db.query('SELECT name FROM branches WHERE id=$1', [branchId])
    expect(open2.data.error).toContain(b1.name)
  })

  it('6) invoice edit accepts an ISO timestamp date', async () => {
    expect(parseInvoiceDate('2026-12-01')).toBe('2026-12-01')
    expect(parseInvoiceDate('2026-12-01T00:00:00.000Z')).toBe('2026-12-01')
    expect(parseInvoiceDate('2026-02-30')).toBeNull()
    expect(parseInvoiceDate('nonsense')).toBeNull()
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's2-date-sale',
    })
    expect(sale.status).toBe(201)
    const edited = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 0,
      date: new Date('2026-12-01').toISOString(),
      items: [{ variantId, quantity: 1, price: 100 }],
    })
    expect(edited.status, JSON.stringify(edited.data)).toBe(200)
    const [row] = await db.query('SELECT legacy_date FROM sales WHERE id=$1', [sale.data.id])
    expect(String(row.legacy_date).slice(0, 10)).toBe('2026-12-01')
    // The admin must SEE the new date: detail + list read the edited
    // invoice date, not the original created_at (reported 2026-12-24:
    // «بيقولي تم ومش بيتغير»).
    expect(String(edited.data.date).slice(0, 10)).toBe('2026-12-01')
    const detail = await call('GET', `/api/sales/${sale.data.id}`)
    expect(String(detail.data.date).slice(0, 10)).toBe('2026-12-01')
    const inPeriod = await call('GET', '/api/sales?status=completed&from=2026-12-01&to=2026-12-01')
    expect(inPeriod.data.items.map((i: any) => i.id)).toContain(sale.data.id)
    expect(String(inPeriod.data.items.find((i: any) => i.id === sale.data.id).date).slice(0, 10)).toBe('2026-12-01')
  })

  it('7) split payment records the customer change (cash overpay)', async () => {
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 9 }], paymentMethod: 'cash', paid: 1000,
      payments: [{ method: 'cash', amount: 700 }, { method: 'card', amount: 300 }],
      idempotencyKey: 's2-split-change',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(sale.data.total).toBe(900)
    expect(sale.data.paid).toBe(900)
    expect(sale.data.change).toBe(100)
    expect(sale.data.payments).toEqual(expect.arrayContaining([
      { method: 'cash', amount: 600 }, { method: 'card', amount: 300 },
    ]))
    const [row] = await db.query('SELECT change_amount FROM sales WHERE id=$1', [sale.data.id])
    expect(Number(row.change_amount)).toBe(100)
    // Card overpay is still refused (no change comes back from a card).
    const bad = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'card', paid: 150,
      payments: [{ method: 'card', amount: 150 }], idempotencyKey: 's2-card-over',
    })
    expect(bad.status).toBe(400)
  })

  it('8) cash return/payment lock the shift row; after close both are refused', async () => {
    const src = readFileSync(path.join(process.cwd(), 'server/app.ts'), 'utf8')
    // Return + customer/supplier payment select the open shift FOR UPDATE,
    // serializing with the close transaction's own row lock.
    expect(src).toContain(
      "SELECT * FROM register_sessions WHERE user_id = $1 AND branch_id = $2 AND status='open' FOR UPDATE")
    expect(src.match(/status\s*=\s*'open' FOR UPDATE/g)?.length).toBeGreaterThanOrEqual(3)

    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's2-close-sale',
    })
    expect(sale.status).toBe(201)
    const sessions = await call('GET', '/api/register-sessions')
    const open = sessions.data.items.find((x: any) => x.status === 'open')
    const closed = await call('PATCH', '/api/register-sessions', {
      sessionId: open.id, closingFloat: 10000, pin: '135790',
    })
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)

    const detail = await call('GET', `/api/sales/${sale.data.id}`)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id,
      items: [{ saleItemId: detail.data.items[0].id, quantity: 1 }],
      idempotencyKey: 's2-return-after-close',
    })
    expect(ret.status).toBe(409)
    const pay = await call('POST', '/api/customer-payments', {
      customerId, amount: 100, method: 'cash', idempotencyKey: 's2-pay-after-close',
    })
    expect(pay.status).toBe(409)
    expect(await balance()).toBe(500)
  })
})
