// Scenario-5 sales/shift/payment combinations not covered in rounds 1-4:
// 1) sale to a deleted customer, and a malformed customerId, are refused
//    (never silently unlinked from the invoice)
// 2) null/boolean/array coercion in sale items, pack factor, discount and
//    payment legs is refused, not turned into real stock/money; an unknown
//    legacy paymentMethod is not silently cash
// 3) exclusive VAT + discount + split partial payment, returned in halves:
//    refund portions (cash/card/credit) and tax-inclusive totals exact
// 4) zero-price gift lines mixed with a paid line (discount allocates to
//    the paid line only), gift return restocks at 0, all-gift sale change
// 5) manual discount edited in AFTER a partial payment; then the same
//    invoice raised and moved to a different customer with new tender
// 6) edit strictness: missing/boolean price, boolean qty, null item and a
//    malformed customerId are refused with the invoice untouched
// 7) return/customer-payment coercion: null item, boolean quantity/amount
//    and an unknown payment method are refused (not cash, not 500)
// 8) duplicate payment legs merge; change comes only from the cash leg
// 9) user switch mid-cart: another cashier cannot resume (or even read)
//    a held draft, the draft survives, a manager can complete it
// 10) closing a shift with a held draft: draft survives the close and
//     resumes into the next shift
// 11) customer payment preferring a settled invoice falls through to the
//     customer's other debt; preferring another customer's invoice 404s
// 12) reprint (sale detail) is read-only and owner-scoped for cashiers
// 13) selling from a branch with no stock of the variant is refused and
//     the stocked branch is untouched
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'
import { markCredentialUpgraded } from './activate-user'

let db: Db
let ownerCookie = ''
let shopCode = ''
let branchId = ''
let ownerId = ''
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
      try { const out = await fn(self); await pg.exec('COMMIT'); return out }
      catch (e) { await pg.exec('ROLLBACK'); throw e }
    },
  }
  return self
}

async function call(method: string, p: string, body?: any, cookie = ownerCookie) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')?.split(';')[0] || ''
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data, text, cookie: setCookie }
}
const login = (username: string, secret: string) =>
  call('POST', '/api/auth/login', { username, password: secret, shopCode }, '')

async function makeVariant(sellPrice: number, quantity = 100, extra: any = {}) {
  seq += 1
  const product = await call('POST', '/api/products', {
    name: `صنف سيناريو ٥-${seq}`, categoryId: catId,
    variants: [{
      sku: `SC5-${seq}`, size: 'L', barcode: `62255555555${String(seq).padStart(2, '0')}`,
      costPrice: 10, sellPrice, quantity, ...extra,
    }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  return product.data.variants[0].id as string
}
async function makeCustomer() {
  seq += 1
  const c = await call('POST', '/api/customers', {
    name: `عميلة سيناريو ٥-${seq}`, phone: `0100666${String(seq).padStart(4, '0')}`,
  })
  expect(c.status, JSON.stringify(c.data)).toBe(201)
  return c.data.id as string
}
const stockOf = async (variantId: string, branch = branchId) => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
  [branch, variantId]))[0]?.quantity ?? 0)
const balanceOf = async (customerId: string) => Number((await db.query(
  'SELECT balance FROM customers WHERE id=$1', [customerId]))[0].balance)
const saleRow = async (id: string) => (await db.query('SELECT * FROM sales WHERE id=$1', [id]))[0]
async function detailItems(saleId: string) {
  const d = await call('GET', `/api/sales/${saleId}`)
  expect(d.status).toBe(200)
  return d.data.items as any[]
}
async function ownerOpenShift() {
  const sessions = await call('GET', '/api/register-sessions')
  return sessions.data.items.find((x: any) => x.status === 'open' && x.user_id === ownerId)
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٥', slug: 'scenario5-shop',
  }, '')
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  ownerCookie = setup.cookie
  shopCode = setup.data.organization.shopCode
  branchId = setup.data.user.branch_id
  ownerId = setup.data.user.id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  catId = cat.data.id
}, 60000)

describe('scenario5 sales combinations', () => {
  it('1) deleted customer and malformed customerId are refused, stock untouched', async () => {
    const v = await makeVariant(100)
    const cust = await makeCustomer()
    expect((await call('DELETE', `/api/customers/${cust}`)).status).toBe(200)
    for (const [key, body] of [
      ['s5-del-cash', { customerId: cust, paymentMethod: 'cash', paid: 100, payments: [{ method: 'cash', amount: 100 }] }],
      ['s5-del-credit', { customerId: cust, paymentMethod: 'credit', paid: 0, payments: [] }],
      // A stale non-uuid id from an old client must not silently unlink
      // the customer from a fully-paid invoice either.
      ['s5-bad-cust', { customerId: 'deleted-customer-1', paymentMethod: 'cash', paid: 100, payments: [{ method: 'cash', amount: 100 }] }],
    ] as const) {
      const sale = await call('POST', '/api/sales', {
        items: [{ variantId: v, quantity: 1 }], idempotencyKey: key, ...body,
      })
      expect(sale.status, `${key}: ${JSON.stringify(sale.data)}`).toBeGreaterThanOrEqual(400)
      expect(sale.status).toBeLessThan(500)
    }
    expect(await stockOf(v)).toBe(100)
  })

  it('2) null/boolean/array coercion and unknown paymentMethod are refused', async () => {
    const v = await makeVariant(100, 100, { dozenPrice: 1000 })
    const attempts: Array<[string, any]> = [
      ['s5-null-item', { items: [null], paymentMethod: 'cash', paid: 100 }],
      ['s5-bool-qty', { items: [{ variantId: v, quantity: true }], paymentMethod: 'cash', paid: 100 }],
      ['s5-array-qty', { items: [{ variantId: v, quantity: [2] }], paymentMethod: 'cash', paid: 200 }],
      // [12] must not unlock dozen pricing for 12 pieces.
      ['s5-array-factor', { items: [{ variantId: v, quantity: 12, factor: [12] }], paymentMethod: 'cash', paid: 1000 }],
      ['s5-bool-discount', { items: [{ variantId: v, quantity: 1 }], discount: true, paymentMethod: 'cash', paid: 99 }],
      ['s5-bool-pay', { items: [{ variantId: v, quantity: 1 }], payments: [{ method: 'cash', amount: true }] }],
      ['s5-array-pay', { items: [{ variantId: v, quantity: 1 }], payments: [{ method: 'cash', amount: [100] }] }],
      ['s5-bool-paid', { items: [{ variantId: v, quantity: 1 }], paymentMethod: 'cash', paid: true }],
      // Unknown legacy method used to become cash in the drawer.
      ['s5-bad-method', { items: [{ variantId: v, quantity: 1 }], paymentMethod: 'visa', paid: 100 }],
    ]
    for (const [key, body] of attempts) {
      const sale = await call('POST', '/api/sales', { idempotencyKey: key, ...body })
      expect(sale.status, `${key}: ${JSON.stringify(sale.data)}`).toBe(400)
    }
    expect(await stockOf(v)).toBe(100)
  })

  it('3) exclusive VAT + discount + split partial, returned in halves', async () => {
    const v = await makeVariant(100)
    const cust = await makeCustomer()
    expect((await call('POST', '/api/store-settings', {
      settings: { vatEnabled: 'true', vatRate: '14', vatInclusive: 'false' },
    })).status).toBe(200)
    try {
      const sale = await call('POST', '/api/sales', {
        items: [{ variantId: v, quantity: 2 }], customerId: cust, discount: 20,
        payments: [{ method: 'cash', amount: 100 }, { method: 'card', amount: 50 }],
        idempotencyKey: 's5-vat',
      })
      expect(sale.status, JSON.stringify(sale.data)).toBe(201)
      // (200 - 20) * 1.14 = 205.20, tax 25.20 recorded on the invoice.
      expect(Number(sale.data.total)).toBe(205.2)
      expect(Number((await saleRow(sale.data.id)).tax_amount)).toBe(25.2)
      expect(await balanceOf(cust)).toBe(55.2)
      const [item] = await detailItems(sale.data.id)
      for (const [i, expectedBalance] of [[0, 27.6], [1, 0]] as const) {
        const ret = await call('POST', '/api/sale-returns', {
          saleId: sale.data.id, items: [{ saleItemId: item.id, quantity: 1 }],
          idempotencyKey: `s5-vat-ret-${i}`,
        })
        expect(ret.status, JSON.stringify(ret.data)).toBe(201)
        expect(ret.data.total).toBe(102.6)
        expect(ret.data.portions).toEqual(expect.arrayContaining([
          { method: 'cash', amount: 50 },
          { method: 'card', amount: 25 },
          { method: 'credit', amount: 27.6 },
        ]))
        expect(await balanceOf(cust)).toBe(expectedBalance)
      }
      expect(await stockOf(v)).toBe(100)
    } finally {
      await call('POST', '/api/store-settings', { settings: { vatEnabled: 'false' } })
    }
  })

  it('4) zero-price gift lines: discount hits the paid line, gift return is 0', async () => {
    const gift = await makeVariant(0, 10)
    const paid = await makeVariant(100)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: gift, quantity: 2 }, { variantId: paid, quantity: 1 }],
      discount: 10, payments: [{ method: 'cash', amount: 90 }],
      idempotencyKey: 's5-gift-mixed',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(Number(sale.data.total)).toBe(90)
    const items = await detailItems(sale.data.id)
    const giftItem = items.find((i: any) => i.variantId === gift)
    const paidItem = items.find((i: any) => i.variantId === paid)
    const retGift = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, items: [{ saleItemId: giftItem.id, quantity: 2 }],
      idempotencyKey: 's5-gift-ret',
    })
    expect(retGift.status, JSON.stringify(retGift.data)).toBe(201)
    expect(retGift.data.total).toBe(0)
    expect(retGift.data.portions).toEqual([])
    expect(await stockOf(gift)).toBe(10)
    const retPaid = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id, items: [{ saleItemId: paidItem.id, quantity: 1 }],
      idempotencyKey: 's5-gift-paid-ret',
    })
    expect(retPaid.status).toBe(201)
    expect(retPaid.data.total).toBe(90)
    expect(retPaid.data.portions).toEqual([{ method: 'cash', amount: 90 }])

    const allGift = await call('POST', '/api/sales', {
      items: [{ variantId: gift, quantity: 1 }],
      payments: [{ method: 'cash', amount: 50 }], idempotencyKey: 's5-all-gift',
    })
    expect(allGift.status, JSON.stringify(allGift.data)).toBe(201)
    expect(Number(allGift.data.total)).toBe(0)
    expect(Number(allGift.data.paid)).toBe(0)
    expect(Number(allGift.data.change)).toBe(50)
    expect(await stockOf(gift)).toBe(9)
  })

  it('5) discount edited after partial payment, then raised + moved customer', async () => {
    const v = await makeVariant(100)
    const [c1, c2] = [await makeCustomer(), await makeCustomer()]
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], customerId: c1,
      payments: [{ method: 'cash', amount: 40 }], idempotencyKey: 's5-edit-disc',
    })
    expect(sale.status).toBe(201)
    expect(await balanceOf(c1)).toBe(60)
    // Manager grants a 20 discount after the fact: total 80, the 40 cash
    // already taken stays, only the receivable shrinks.
    const discounted = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 20,
    })
    expect(discounted.status, JSON.stringify(discounted.data)).toBe(200)
    expect(Number(discounted.data.total)).toBe(80)
    expect(Number(discounted.data.paid)).toBe(40)
    expect(await balanceOf(c1)).toBe(40)
    // Now the invoice is corrected to 2 pieces, re-assigned to c2, with
    // 150 cash tendered in total: c1 cleared, c2 owes 50, drawer +110.
    const [ledgerBefore] = await db.query(
      `SELECT COALESCE(SUM(amount_in-amount_out),0) AS net FROM cash_ledger
       WHERE entry_type='SALE' AND reference_type='sale_edit' AND reference_id=$1`, [sale.data.id])
    const moved = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit', discount: 0, customerId: c2,
      items: [{ variantId: v, quantity: 2, price: 100 }],
      payments: [{ method: 'cash', amount: 150 }],
    })
    expect(moved.status, JSON.stringify(moved.data)).toBe(200)
    expect(Number(moved.data.total)).toBe(200)
    expect(Number(moved.data.paid)).toBe(150)
    expect(await balanceOf(c1)).toBe(0)
    expect(await balanceOf(c2)).toBe(50)
    const [ledgerAfter] = await db.query(
      `SELECT COALESCE(SUM(amount_in-amount_out),0) AS net FROM cash_ledger
       WHERE entry_type='SALE' AND reference_type='sale_edit' AND reference_id=$1`, [sale.data.id])
    expect(Number(ledgerAfter.net) - Number(ledgerBefore.net)).toBe(110)
    expect(await stockOf(v)).toBe(98)
  })

  it('6) edit strictness: missing/boolean price, boolean qty, null item, bad customer', async () => {
    const v = await makeVariant(100)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }],
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's5-edit-strict',
    })
    expect(sale.status).toBe(201)
    const attempts: any[] = [
      { action: 'edit', discount: 0, items: [{ variantId: v, quantity: 1 }] }, // no price = free?
      { action: 'edit', discount: 0, items: [{ variantId: v, quantity: 1, price: true }] },
      { action: 'edit', discount: 0, items: [{ variantId: v, quantity: true, price: 100 }] },
      { action: 'edit', discount: 0, items: [null] },
      { action: 'edit', discount: true, items: [{ variantId: v, quantity: 1, price: 100 }] },
      { action: 'edit', discount: 0, customerId: 'gone-customer', items: [{ variantId: v, quantity: 1, price: 100 }] },
    ]
    for (const body of attempts) {
      const edited = await call('PATCH', `/api/sales/${sale.data.id}`, body)
      expect(edited.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400)
      expect(edited.status, JSON.stringify(body)).toBeLessThan(500)
    }
    const row = await saleRow(sale.data.id)
    expect(Number(row.total)).toBe(100)
    expect(Number(row.paid)).toBe(100)
    expect(await stockOf(v)).toBe(99)
  })

  it('7) return and customer-payment coercion refused, balances untouched', async () => {
    const v = await makeVariant(100)
    const cust = await makeCustomer()
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 2 }], customerId: cust,
      paymentMethod: 'credit', paid: 0, payments: [], idempotencyKey: 's5-coerce-credit',
    })
    expect(sale.status).toBe(201)
    expect(await balanceOf(cust)).toBe(200)
    const [item] = await detailItems(sale.data.id)
    for (const [key, items] of [
      ['s5-ret-null', [null]],
      ['s5-ret-bool', [{ saleItemId: item.id, quantity: true }]],
      ['s5-ret-array', [{ saleItemId: item.id, quantity: [1] }]],
    ] as const) {
      const ret = await call('POST', '/api/sale-returns', {
        saleId: sale.data.id, items, idempotencyKey: key,
      })
      expect(ret.status, `${key}: ${JSON.stringify(ret.data)}`).toBe(400)
    }
    for (const [key, body] of [
      ['s5-pay-bool', { amount: true, method: 'cash' }],
      ['s5-pay-array', { amount: [50], method: 'cash' }],
      // Unknown method used to land as cash in the drawer.
      ['s5-pay-method', { amount: 50, method: 'visa' }],
    ] as const) {
      const pay = await call('POST', '/api/customer-payments', {
        customerId: cust, idempotencyKey: key, ...body,
      })
      expect(pay.status, `${key}: ${JSON.stringify(pay.data)}`).toBe(400)
    }
    expect(await balanceOf(cust)).toBe(200)
    expect(await stockOf(v)).toBe(98)
  })

  it('8) duplicate payment legs merge, change only from the cash leg', async () => {
    const v = await makeVariant(100)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }],
      payments: [
        { method: 'cash', amount: 30 },
        { method: 'cash', amount: 30 },
        { method: 'transfer', amount: 60 },
        { method: 'card', amount: 0 },
      ],
      idempotencyKey: 's5-dup-legs',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(Number(sale.data.paid)).toBe(100)
    expect(Number(sale.data.change)).toBe(20)
    expect(sale.data.payments).toEqual(expect.arrayContaining([
      { method: 'cash', amount: 40 }, { method: 'transfer', amount: 60 },
    ]))
    expect(sale.data.payments).toHaveLength(2)
  })

  it('9) user switch mid-cart: other cashier cannot resume/read the draft', async () => {
    const v = await makeVariant(50)
    const mkCashier = async (username: string, pin: string) => {
      const r = await call('POST', '/api/users', {
        username, pin, role: 'cashier', name: username, branchId,
      })
      expect(r.status, JSON.stringify(r.data)).toBe(201)
      await markCredentialUpgraded(db, r.data.id)
      const session = await login(username, pin)
      expect(session.status, JSON.stringify(session.data)).toBe(200)
      expect((await call('POST', '/api/register-sessions',
        { openingFloat: 100, pin }, session.cookie)).status).toBe(201)
      return session.cookie
    }
    const cookieA = await mkCashier('s5cashA', '246810')
    const cookieB = await mkCashier('s5cashB', '135791')
    const draft = await call('POST', '/api/sales', {
      status: 'draft', paymentMethod: 'cash', paid: 0, payments: [],
      items: [{ variantId: v, quantity: 2 }], idempotencyKey: 's5-draft-a',
    }, cookieA)
    expect(draft.status, JSON.stringify(draft.data)).toBe(201)

    const stolen = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 2 }],
      payments: [{ method: 'cash', amount: 100 }],
      resumeDraftId: draft.data.id, idempotencyKey: 's5-draft-b',
    }, cookieB)
    expect(stolen.status).toBe(409)
    expect((await call('GET', `/api/sales/${draft.data.id}`, undefined, cookieB)).status).toBe(403)
    // Draft and stock survive B's attempt; the manager completes it.
    expect((await saleRow(draft.data.id)).status).toBe('draft')
    expect(await stockOf(v)).toBe(100)
    const resumed = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 2 }],
      payments: [{ method: 'cash', amount: 100 }],
      resumeDraftId: draft.data.id, idempotencyKey: 's5-draft-mgr',
    })
    expect(resumed.status, JSON.stringify(resumed.data)).toBe(201)
    expect((await saleRow(draft.data.id)).status).toBe('voided')
    expect(await stockOf(v)).toBe(98)
  })

  it('10) closing a shift with a held draft keeps it for the next shift', async () => {
    const v = await makeVariant(50)
    const draft = await call('POST', '/api/sales', {
      status: 'draft', paymentMethod: 'cash', paid: 0, payments: [],
      items: [{ variantId: v, quantity: 3 }], idempotencyKey: 's5-draft-close',
    })
    expect(draft.status).toBe(201)
    const open = await ownerOpenShift()
    // Boolean floats must not coerce to 1 in the drawer.
    expect((await call('POST', '/api/register-sessions',
      { openingFloat: true, pin: '135790' })).status).toBe(400)
    expect((await call('PATCH', '/api/register-sessions', {
      sessionId: open.id, closingFloat: true, pin: '135790',
    })).status).toBe(400)
    expect((await ownerOpenShift()).id).toBe(open.id)
    const closed = await call('PATCH', '/api/register-sessions', {
      sessionId: open.id, closingFloat: 0, pin: '135790',
    })
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)
    expect((await saleRow(draft.data.id)).status).toBe('draft')
    expect((await call('POST', '/api/register-sessions',
      { openingFloat: 500, pin: '135790' })).status).toBe(201)
    const resumed = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 3 }],
      payments: [{ method: 'cash', amount: 150 }],
      resumeDraftId: draft.data.id, idempotencyKey: 's5-draft-resume',
    })
    expect(resumed.status, JSON.stringify(resumed.data)).toBe(201)
    const newShift = await ownerOpenShift()
    expect((await saleRow(resumed.data.id)).register_session_id).toBe(newShift.id)
    expect(await stockOf(v)).toBe(97)
  })

  it('11) payment preferring a settled invoice falls through to other debt', async () => {
    const v = await makeVariant(100)
    const cust = await makeCustomer()
    const other = await makeCustomer()
    const settled = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], customerId: cust,
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's5-pref-settled',
    })
    const owed = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 3 }], customerId: cust,
      paymentMethod: 'credit', paid: 0, payments: [], idempotencyKey: 's5-pref-owed',
    })
    const foreign = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 1 }], customerId: other,
      paymentMethod: 'credit', paid: 0, payments: [], idempotencyKey: 's5-pref-foreign',
    })
    expect(settled.status).toBe(201); expect(owed.status).toBe(201); expect(foreign.status).toBe(201)
    expect(await balanceOf(cust)).toBe(300)
    const wrong = await call('POST', '/api/customer-payments', {
      customerId: cust, saleId: foreign.data.id, amount: 50, method: 'cash',
      idempotencyKey: 's5-pref-wrong',
    })
    expect(wrong.status).toBe(404)
    expect(await balanceOf(cust)).toBe(300)
    const pay = await call('POST', '/api/customer-payments', {
      customerId: cust, saleId: settled.data.id, amount: 120, method: 'cash',
      idempotencyKey: 's5-pref-pay',
    })
    expect(pay.status, JSON.stringify(pay.data)).toBe(201)
    expect(pay.data.allocations).toEqual([
      expect.objectContaining({ saleId: owed.data.id, amount: 120 }),
    ])
    expect(await balanceOf(cust)).toBe(180)
  })

  it('12) reprint detail is read-only', async () => {
    const v = await makeVariant(75)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: v, quantity: 2 }],
      payments: [{ method: 'cash', amount: 200 }], idempotencyKey: 's5-reprint',
    })
    expect(sale.status).toBe(201)
    const [ledgerBefore] = await db.query(
      'SELECT COUNT(*)::int AS n FROM cash_ledger WHERE reference_id=$1', [sale.data.id])
    const first = await call('GET', `/api/sales/${sale.data.id}`)
    const second = await call('GET', `/api/sales/${sale.data.id}`)
    expect(first.status).toBe(200); expect(second.status).toBe(200)
    expect(second.data.invoiceNo).toBe(first.data.invoiceNo)
    expect(Number(second.data.total)).toBe(150)
    expect(Number(second.data.changeAmount ?? second.data.change_amount)).toBe(50)
    expect(second.data.items).toHaveLength(1)
    const [ledgerAfter] = await db.query(
      'SELECT COUNT(*)::int AS n FROM cash_ledger WHERE reference_id=$1', [sale.data.id])
    expect(ledgerAfter.n).toBe(ledgerBefore.n)
    expect(await stockOf(v)).toBe(98)
  })

  it('13) branch with no stock cannot sell the stocked branch\'s units', async () => {
    const v = await makeVariant(100, 7)
    const branch2 = await call('POST', '/api/branches', { code: 'S5B', name: 'فرع سيناريو ٥ الثاني' })
    expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
    const open = await ownerOpenShift()
    expect((await call('PATCH', '/api/register-sessions', {
      sessionId: open.id, closingFloat: 0, pin: '135790',
    })).status).toBe(200)
    expect((await call('POST', '/api/register-sessions', {
      openingFloat: 100, pin: '135790', branchId: branch2.data.id,
    })).status).toBe(201)
    const sale = await call('POST', '/api/sales', {
      branchId: branch2.data.id,
      items: [{ variantId: v, quantity: 1 }],
      payments: [{ method: 'cash', amount: 100 }], idempotencyKey: 's5-branch-stock',
    })
    expect(sale.status).toBe(409)
    expect(await stockOf(v)).toBe(7)
    expect(await stockOf(v, branch2.data.id)).toBe(0)
    // Restore the owner's main-branch shift.
    const sessions = await call('GET', `/api/register-sessions?branchId=${branch2.data.id}`)
    const open2 = sessions.data.items.find((x: any) => x.status === 'open' && x.user_id === ownerId)
    expect((await call('PATCH', '/api/register-sessions', {
      sessionId: open2.id, closingFloat: 100, pin: '135790',
    })).status).toBe(200)
    expect((await call('POST', '/api/register-sessions',
      { openingFloat: 500, pin: '135790' })).status).toBe(201)
  })
})
