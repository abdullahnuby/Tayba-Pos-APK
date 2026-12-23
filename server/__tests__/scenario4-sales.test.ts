// Scenario-4 sales: new combinations only (round 1-3 covered 100%-
// discount return, cash overpay, drafts, dozen, split payment).
// 1) partial cash+credit sale -> partial return -> settle -> return rest
// 2) odd-piastre discount across 3 lines, returned line by line, sums exact
// 3) edit raising the total with cash overpay records the real change
// 4) edit lowering a card sale does not invent cash change
// 5) shift-close report: card shift-expense is not phantom drawer cash
// 6) void one credit invoice after one payment allocated across two
// 7) resuming a held draft into a stock-out keeps the draft alive
// 8) piece+dozen lines of one variant cannot oversell in aggregate;
//    duplicate return entries cannot over-return in aggregate
// 9) zero-total (100% discount) sale: cash tendered is all change,
//    card tendered is refused
// 10) edit moving receivable between customers; removing the customer
//     while money is still owed rolls back stock too
// 11) opening float / discount with sub-piastre fractions are refused
//     (payments already are)
// 12) after shift close: mixed cash+card return refused atomically,
//     card-only return still works; reopening starts a clean drawer
// 13) edit lowering cash / split sales refunds cash first, change = that
// 14) sub-piastre opening/closing float refused, shift state untouched
// 15) idempotent replay with a different payload returns the original
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let branchId = ''
let catId = ''
let seq = 0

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

async function makeVariant(sellPrice: number, quantity = 100, extra: any = {}) {
  seq += 1
  const product = await call('POST', '/api/products', {
    name: `صنف سيناريو ٤-${seq}`, categoryId: catId,
    variants: [{
      sku: `SC4-${seq}`, size: 'L', barcode: `62244444444${String(seq).padStart(2, '0')}`,
      costPrice: 10, sellPrice, quantity, ...extra,
    }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  return product.data.variants[0].id as string
}
async function makeCustomer() {
  seq += 1
  const c = await call('POST', '/api/customers', {
    name: `عميلة سيناريو ٤-${seq}`, phone: `0100555${String(seq).padStart(4, '0')}`,
  })
  expect(c.status, JSON.stringify(c.data)).toBe(201)
  return c.data.id as string
}
const stockOf = async (variantId: string) => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
  [branchId, variantId]))[0]?.quantity ?? 0)
const balanceOf = async (customerId: string) => Number((await db.query(
  'SELECT balance FROM customers WHERE id=$1', [customerId]))[0].balance)
const saleRow = async (id: string) => (await db.query('SELECT * FROM sales WHERE id=$1', [id]))[0]
async function detailItems(saleId: string) {
  const d = await call('GET', `/api/sales/${saleId}`)
  expect(d.status).toBe(200)
  return d.data.items as any[]
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٤', slug: 'scenario4-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  catId = cat.data.id
}, 60000)

describe('scenario4 sales combinations', () => {
  it('1) partial cash+credit: partial return, settle remainder, return rest', async () => {
    const v = await makeVariant(100)
    const cust = await makeCustomer()
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 10 }], customerId: cust,
      paymentMethod: 'cash', paid: 400,
      payments: [{ method: 'cash', amount: 400 }], idempotencyKey: 's4-partial',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(sale.data.total).toBe(1000)
    expect(await balanceOf(cust)).toBe(600)
    const [item] = await detailItems(sale.data.id)

    // Return 4 of 10 while 600 still owed: 40% cash / 60% off balance.
    const ret1 = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, items: [{ saleItemId: item.id, quantity: 4 }],
      idempotencyKey: 's4-partial-ret1',
    })
    expect(ret1.status, JSON.stringify(ret1.data)).toBe(201)
    expect(ret1.data.total).toBe(400)
    expect(ret1.data.portions).toEqual(expect.arrayContaining([
      { method: 'cash', amount: 160 }, { method: 'credit', amount: 240 },
    ]))
    expect(await balanceOf(cust)).toBe(360)

    // Settle what is still owed on this invoice, then return the rest:
    // everything collected (400 - 160 refunded + 360 settled = 600)
    // comes back in cash, balance untouched at zero.
    const pay = await call('POST', '/api/customer-payments', {
      customerId: cust, amount: 360, method: 'cash', idempotencyKey: 's4-partial-pay',
    })
    expect(pay.status, JSON.stringify(pay.data)).toBe(201)
    expect(await balanceOf(cust)).toBe(0)
    const ret2 = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, items: [{ saleItemId: item.id, quantity: 6 }],
      idempotencyKey: 's4-partial-ret2',
    })
    expect(ret2.status, JSON.stringify(ret2.data)).toBe(201)
    expect(ret2.data.total).toBe(600)
    expect(ret2.data.portions).toEqual([{ method: 'cash', amount: 600 }])
    expect(await balanceOf(cust)).toBe(0)
    expect(await stockOf(v)).toBe(100)
  })

  it('2) odd discount over 3 lines returned one by one sums to the total', async () => {
    const [a, b, c] = [await makeVariant(33.33), await makeVariant(33.33), await makeVariant(33.34)]
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: a, quantity: 1 }, { variantId: b, quantity: 1 }, { variantId: c, quantity: 1 }],
      discount: 10, paymentMethod: 'cash', paid: 90,
      payments: [{ method: 'cash', amount: 90 }], idempotencyKey: 's4-odd-discount',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(sale.data.subtotal).toBe(100)
    expect(sale.data.total).toBe(90)
    const items = await detailItems(sale.data.id)
    let refunded = 0
    for (const [i, item] of items.entries()) {
      const ret = await call('POST', '/api/sale-returns', {
        saleId: sale.data.id, items: [{ saleItemId: item.id, quantity: 1 }],
        idempotencyKey: `s4-odd-ret-${i}`,
      })
      expect(ret.status, JSON.stringify(ret.data)).toBe(201)
      refunded = Math.round((refunded + ret.data.total) * 100) / 100
    }
    expect(refunded).toBe(90)
  })

  it('3) edit raising total with cash overpay records the real change', async () => {
    const v = await makeVariant(100)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's4-edit-up',
    })
    expect(sale.status).toBe(201)
    const edited = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 0,
      items: [{ variantId: v, quantity: 2, price: 100 }],
      payments: [{ method: 'cash', amount: 250 }],
    })
    expect(edited.status, JSON.stringify(edited.data)).toBe(200)
    expect(Number(edited.data.total)).toBe(200)
    expect(Number(edited.data.paid)).toBe(200)
    expect(Number((await saleRow(sale.data.id)).change_amount)).toBe(50)
  })

  it('4) edit lowering a card sale does not invent cash change', async () => {
    const v = await makeVariant(100)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 2 }], paymentMethod: 'card', paid: 200,
      payments: [{ method: 'card', amount: 200 }], idempotencyKey: 's4-edit-card-down',
    })
    expect(sale.status).toBe(201)
    const edited = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 0,
      items: [{ variantId: v, quantity: 1, price: 100 }],
    })
    expect(edited.status, JSON.stringify(edited.data)).toBe(200)
    expect(Number(edited.data.total)).toBe(100)
    expect(Number(edited.data.paid)).toBe(100)
    // The 100 difference goes back to the card, it is not cash change.
    expect(Number((await saleRow(sale.data.id)).change_amount)).toBe(0)
  })

  it('5) shift-close report: card shift-expense is not phantom drawer cash', async () => {
    const exp = await call('POST', '/api/expenses', {
      category: 'أدوات', amount: 70, expenseType: 'shift', paymentMethod: 'card',
      idempotencyKey: 's4-card-shift-exp',
    })
    expect(exp.status, JSON.stringify(exp.data)).toBe(201)
    const sessions = await call('GET', '/api/register-sessions')
    const open = sessions.data.items.find((x: any) => x.status === 'open')
    const closed = await call('PATCH', '/api/register-sessions', {
      sessionId: open.id, closingFloat: 0, pin: '135790',
    })
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)
    const report = closed.data.report
    // Reopen for the remaining scenarios before asserting, so a failure
    // here does not cascade into every later sale.
    expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
    // otherCashNet is the unexplained drawer remainder: a card expense
    // never touched the drawer, so it must not show up there.
    expect(report.otherCashNet).toBe(0)
  })

  it('6) void one credit invoice after one payment allocated across two', async () => {
    const v = await makeVariant(100)
    const cust = await makeCustomer()
    const a = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 5 }], customerId: cust,
      paymentMethod: 'credit', paid: 0, payments: [], idempotencyKey: 's4-void-a',
    })
    const b = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 3 }], customerId: cust,
      paymentMethod: 'credit', paid: 0, payments: [], idempotencyKey: 's4-void-b',
    })
    expect(a.status).toBe(201); expect(b.status).toBe(201)
    expect(await balanceOf(cust)).toBe(800)
    // One 600 payment: 500 settles A, 100 goes toward B.
    const pay = await call('POST', '/api/customer-payments', {
      customerId: cust, amount: 600, method: 'cash', idempotencyKey: 's4-void-pay',
    })
    expect(pay.status, JSON.stringify(pay.data)).toBe(201)
    expect(await balanceOf(cust)).toBe(200)
    const stockBefore = await stockOf(v)

    const voided = await call('PATCH', `/api/sales/${a.data.id}`, { action: 'void' })
    expect(voided.status, JSON.stringify(voided.data)).toBe(200)
    // A was fully collected: 500 cash back, B's 200 debt untouched,
    // the shared payment survives at the 100 that belongs to B.
    expect(voided.data.settlement.refundByMethod).toEqual({ cash: 500 })
    expect(await balanceOf(cust)).toBe(200)
    expect(await stockOf(v)).toBe(stockBefore + 5)
    const [payRow] = await db.query(
      'SELECT amount, status FROM customer_payments WHERE id=$1', [pay.data.id])
    expect(Number(payRow.amount)).toBe(100)
    expect(payRow.status).toBe('completed')
  })

  it('7) resuming a held draft into a stock-out keeps the draft alive', async () => {
    const v = await makeVariant(50, 5)
    const draft = await call('POST', '/api/sales', {
      status: 'draft', paymentMethod: 'cash', paid: 0, payments: [],
      items: [{ variantId: v, quantity: 5 }], idempotencyKey: 's4-draft-stock',
    })
    expect(draft.status, JSON.stringify(draft.data)).toBe(201)
    // Someone else buys the stock out from under the held draft.
    const walkIn = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 5 }], paymentMethod: 'cash', paid: 250,
      payments: [{ method: 'cash', amount: 250 }], idempotencyKey: 's4-draft-walkin',
    })
    expect(walkIn.status).toBe(201)
    const resumed = await call('POST', '/api/sales', {
      paymentMethod: 'cash', paid: 250, payments: [{ method: 'cash', amount: 250 }],
      items: [{ variantId: v, quantity: 5 }],
      resumeDraftId: draft.data.id, idempotencyKey: 's4-draft-resume',
    })
    expect(resumed.status).toBe(409)
    // The failed completion must not eat the draft.
    expect((await saleRow(draft.data.id)).status).toBe('draft')
    expect(await stockOf(v)).toBe(0)
  })

  it('8) piece+dozen aggregate oversell and duplicate return entries refused', async () => {
    const v = await makeVariant(100, 13, { dozenPrice: 1000 })
    const over = await call('POST', '/api/sales', {
      items: [
        { variantId: v, quantity: 12, factor: 12, unit: 'dozen' },
        { variantId: v, quantity: 2, factor: 1, unit: 'piece' },
      ],
      paymentMethod: 'cash', paid: 1200,
      payments: [{ method: 'cash', amount: 1200 }], idempotencyKey: 's4-agg-over',
    })
    expect(over.status).toBe(409)
    expect(await stockOf(v)).toBe(13)

    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 3 }], paymentMethod: 'cash', paid: 300,
      payments: [{ method: 'cash', amount: 300 }], idempotencyKey: 's4-agg-sale',
    })
    expect(sale.status).toBe(201)
    const [item] = await detailItems(sale.data.id)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id,
      items: [{ saleItemId: item.id, quantity: 2 }, { saleItemId: item.id, quantity: 2 }],
      idempotencyKey: 's4-agg-ret',
    })
    expect(ret.status).toBe(400)
    expect(await stockOf(v)).toBe(10)
  })

  it('9) zero-total sale: cash tendered is all change, card refused', async () => {
    const v = await makeVariant(100)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], discount: 100,
      paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's4-zero-cash',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(sale.data.total).toBe(0)
    expect(sale.data.paid).toBe(0)
    expect(sale.data.change).toBe(100)
    const card = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], discount: 100,
      paymentMethod: 'card', paid: 100,
      payments: [{ method: 'card', amount: 100 }], idempotencyKey: 's4-zero-card',
    })
    expect(card.status).toBe(400)
  })

  it('10) edit moves receivable between customers; dropping customer rolls back', async () => {
    const v = await makeVariant(100)
    const [c1, c2] = [await makeCustomer(), await makeCustomer()]
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 4 }], customerId: c1,
      paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's4-edit-cust',
    })
    expect(sale.status).toBe(201)
    expect(await balanceOf(c1)).toBe(300)
    const moved = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 0, customerId: c2,
      items: [{ variantId: v, quantity: 4, price: 100 }],
    })
    expect(moved.status, JSON.stringify(moved.data)).toBe(200)
    expect(await balanceOf(c1)).toBe(0)
    expect(await balanceOf(c2)).toBe(300)

    const stockBefore = await stockOf(v)
    const dropped = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 0, customerId: null,
      items: [{ variantId: v, quantity: 2, price: 100 }],
    })
    expect(dropped.status).toBe(400)
    expect(await stockOf(v)).toBe(stockBefore)
    expect(await balanceOf(c2)).toBe(300)
    expect(Number((await saleRow(sale.data.id)).total)).toBe(400)
  })

  it('11) sub-piastre discount is refused, not rounded', async () => {
    const v = await makeVariant(100)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], discount: 10.005,
      paymentMethod: 'cash', paid: 90,
      payments: [{ method: 'cash', amount: 90 }], idempotencyKey: 's4-frac-discount',
    })
    expect(sale.status).toBe(400)
    expect(await stockOf(v)).toBe(100)
  })

  it('12) after close: mixed return refused atomically, card return works', async () => {
    const v = await makeVariant(100)
    const mixed = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 2 }], paymentMethod: 'cash', paid: 200,
      payments: [{ method: 'cash', amount: 100 }, { method: 'card', amount: 100 }],
      idempotencyKey: 's4-mixed',
    })
    const cardOnly = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], paymentMethod: 'card', paid: 100,
      payments: [{ method: 'card', amount: 100 }], idempotencyKey: 's4-cardonly',
    })
    expect(mixed.status).toBe(201); expect(cardOnly.status).toBe(201)
    const stockBefore = await stockOf(v)

    const sessions = await call('GET', '/api/register-sessions')
    const open = sessions.data.items.find((x: any) => x.status === 'open')
    expect((await call('PATCH', '/api/register-sessions', {
      sessionId: open.id, closingFloat: 0, pin: '135790',
    })).status).toBe(200)

    const [mixedItem] = await detailItems(mixed.data.id)
    const retMixed = await call('POST', '/api/sale-returns', {
      saleId: mixed.data.id, items: [{ saleItemId: mixedItem.id, quantity: 2 }],
      idempotencyKey: 's4-mixed-ret',
    })
    expect(retMixed.status).toBe(409)
    expect(await stockOf(v)).toBe(stockBefore)

    const [cardItem] = await detailItems(cardOnly.data.id)
    const retCard = await call('POST', '/api/sale-returns', {
      saleId: cardOnly.data.id, items: [{ saleItemId: cardItem.id, quantity: 1 }],
      idempotencyKey: 's4-card-ret',
    })
    expect(retCard.status, JSON.stringify(retCard.data)).toBe(201)
    expect(retCard.data.portions).toEqual([{ method: 'card', amount: 100 }])
    expect(await stockOf(v)).toBe(stockBefore + 1)
  })

  it('13) edit lowering cash and split sales refunds cash first', async () => {
    expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
    const v = await makeVariant(100)
    const cashSale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 2 }], paymentMethod: 'cash', paid: 200,
      payments: [{ method: 'cash', amount: 200 }], idempotencyKey: 's4-edit-cash-down',
    })
    const splitSale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 2 }], paymentMethod: 'cash', paid: 200,
      payments: [{ method: 'cash', amount: 100 }, { method: 'card', amount: 100 }],
      idempotencyKey: 's4-edit-split-down',
    })
    expect(cashSale.status).toBe(201); expect(splitSale.status).toBe(201)
    for (const s of [cashSale, splitSale]) {
      const edited = await call('PATCH', `/api/sales/${s.data.id}`, {
        action: 'edit', discount: 0,
        items: [{ variantId: v, quantity: 1, price: 100 }],
      })
      expect(edited.status, JSON.stringify(edited.data)).toBe(200)
      expect(Number((await saleRow(s.data.id)).change_amount)).toBe(100)
    }
    const [ledger] = await db.query(
      `SELECT COALESCE(SUM(amount_out),0) AS out FROM cash_ledger
       WHERE entry_type='SALE' AND reference_type='sale_edit'`)
    expect(Number(ledger.out)).toBe(200)
  })

  it('14) sub-piastre opening/closing float refused, shift untouched', async () => {
    const sessions = await call('GET', '/api/register-sessions')
    const open = sessions.data.items.find((x: any) => x.status === 'open')
    const badClose = await call('PATCH', '/api/register-sessions', {
      sessionId: open.id, closingFloat: 100.005, pin: '135790',
    })
    expect(badClose.status).toBe(400)
    const still = await call('GET', '/api/register-sessions')
    expect(still.data.items.find((x: any) => x.id === open.id).status).toBe('open')
    expect((await call('PATCH', '/api/register-sessions', {
      sessionId: open.id, closingFloat: 100, pin: '135790',
    })).status).toBe(200)
    const badOpen = await call('POST', '/api/register-sessions', { openingFloat: 50.005, pin: '135790' })
    expect(badOpen.status).toBe(400)
    expect((await call('POST', '/api/register-sessions', { openingFloat: 50, pin: '135790' })).status).toBe(201)
  })

  it('15) idempotent replay with different payload returns the original', async () => {
    await call('POST', '/api/register-sessions', { openingFloat: 50, pin: '135790' })
    const v = await makeVariant(100)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's4-replay',
    })
    expect(sale.status).toBe(201)
    const replay = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 9 }], paymentMethod: 'cash', paid: 900,
      payments: [{ method: 'cash', amount: 900 }], idempotencyKey: 's4-replay',
    })
    expect(replay.status).toBe(200)
    expect(replay.data.id).toBe(sale.data.id)
    expect(Number(replay.data.total)).toBe(100)
    expect(await stockOf(v)).toBe(99)
    const [item] = await detailItems(sale.data.id)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, items: [{ saleItemId: item.id, quantity: 1 }],
      idempotencyKey: 's4-replay-ret',
    })
    expect(ret.status).toBe(201)
    const retReplay = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, items: [{ saleItemId: item.id, quantity: 1 }],
      idempotencyKey: 's4-replay-ret',
    })
    expect(retReplay.data.id).toBe(ret.data.id)
    expect(await stockOf(v)).toBe(100)
  })
})
