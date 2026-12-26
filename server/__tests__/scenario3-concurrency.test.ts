// Scenario-3 concurrency / race / idempotency fixes.
//
// PGlite is a single connection, so true parallel transactions cannot
// block on each other's row locks here. Instead each race is replayed
// deterministically with a query gate: request A is paused at the exact
// point where it has already passed its idempotency / session check,
// request B then runs to completion, and A resumes. That is precisely
// the check-then-act interleaving two real connections can produce;
// on Postgres the row locks taken after the check serialize B behind
// A (or A behind B), and the re-check after the lock must then see
// the winner's committed row and answer "duplicate", not a raw
// unique-violation 409 or a second cash movement.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let branchId = ''
let variantId = ''
let customerId = ''
let supplierId = ''

// One-shot gate on the next query whose SQL contains `match`.
let gate: { match: string; mode: 'before' | 'after'; hit: () => void; wait: Promise<void> } | null = null
function armGate(match: string, mode: 'before' | 'after' = 'before') {
  let hit!: () => void
  let release!: () => void
  const hitP = new Promise<void>(r => { hit = r })
  const wait = new Promise<void>(r => { release = r })
  gate = { match, mode, hit, wait }
  return { hitP, release }
}

function wrap(pg: PGlite): Db {
  const self: Db = {
    async query(sql, params = []) {
      const g = gate && sql.includes(gate.match) ? gate : null
      if (g) gate = null
      if (g && g.mode === 'before') { g.hit(); await g.wait }
      const res = await pg.query(sql, params as any[])
      if (g && g.mode === 'after') { g.hit(); await g.wait }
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

// Fire A, wait until it is parked at the gate, run B to completion,
// then release A and collect both responses.
async function race(match: string, mode: 'before' | 'after',
  a: () => Promise<any>, b: () => Promise<any>) {
  const { hitP, release } = armGate(match, mode)
  const aP = a()
  await hitP
  const bRes = await b()
  release()
  const aRes = await aP
  return { aRes, bRes }
}

const stock = async () => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
  [branchId, variantId]))[0]?.quantity ?? 0)
const count = async (sql: string, params: any[] = []) =>
  Number((await db.query(sql, params))[0].n)

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو ٣', slug: 'scenario3-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 100000, pin: '135790' })).status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة سيناريو ٣', categoryId: cat.data.id, onlineVisible: true,
    variants: [{ sku: 'SC3-001', size: 'L', barcode: '6223333333333', costPrice: 40, sellPrice: 100, quantity: 500 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
  customerId = (await call('POST', '/api/customers', { name: 'عميلة سيناريو ٣', phone: '01001234569' })).data.id
  supplierId = (await call('POST', '/api/suppliers', { name: 'مورد سيناريو ٣', phone: '01001234560' })).data.id
}, 60000)

describe('scenario3 concurrency: same idempotency key racing itself', () => {
  it('1) sale return double-submit: loser gets duplicate, stock/refund move once', async () => {
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 10 }], paymentMethod: 'cash', paid: 1000,
      payments: [{ method: 'cash', amount: 1000 }], idempotencyKey: 's3-ret-sale',
    })
    expect(sale.status).toBe(201)
    const detail = await call('GET', `/api/sales/${sale.data.id}`)
    const before = await stock()
    const body = {
      saleId: sale.data.id,
      items: [{ saleItemId: detail.data.items[0].id, quantity: 1 }],
      idempotencyKey: 's3-return-race',
    }
    // A passes the idempotency check, parks before locking the sale;
    // B (same key) completes; A resumes.
    const { aRes, bRes } = await race(
      'FROM sales WHERE id = $1 AND organization_id = $2 FOR UPDATE', 'before',
      () => call('POST', '/api/sale-returns', body),
      () => call('POST', '/api/sale-returns', body))
    expect(bRes.status, JSON.stringify(bRes.data)).toBe(201)
    expect(aRes.status, JSON.stringify(aRes.data)).toBe(200)
    expect(aRes.data.duplicate).toBe(true)
    expect(aRes.data.id).toBe(bRes.data.id)
    expect(await stock()).toBe(before + 1)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM sale_returns WHERE idempotency_key='s3-return-race'`)).toBe(1)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM cash_ledger WHERE entry_type='SALE_RETURN' AND reference_id=$1`,
      [bRes.data.id])).toBe(1)
  })

  it('2) customer payment double-submit: loser gets duplicate, balance/cash move once', async () => {
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 10 }], customerId,
      paymentMethod: 'credit', paid: 0, payments: [], idempotencyKey: 's3-pay-sale',
    })
    expect(sale.status).toBe(201)
    const body = { customerId, amount: 400, method: 'cash', idempotencyKey: 's3-pay-race' }
    const { aRes, bRes } = await race(
      'FROM customers WHERE id = $1 AND organization_id = $2 FOR UPDATE', 'before',
      () => call('POST', '/api/customer-payments', body),
      () => call('POST', '/api/customer-payments', body))
    expect(bRes.status, JSON.stringify(bRes.data)).toBe(201)
    expect(aRes.status, JSON.stringify(aRes.data)).toBe(200)
    expect(aRes.data.duplicate).toBe(true)
    expect(aRes.data.id).toBe(bRes.data.id)
    const [cust] = await db.query('SELECT balance FROM customers WHERE id=$1', [customerId])
    expect(Number(cust.balance)).toBe(600)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM customer_payments WHERE idempotency_key='s3-pay-race'`)).toBe(1)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM cash_ledger WHERE entry_type='CUSTOMER_PAYMENT' AND reference_id=$1`,
      [bRes.data.id])).toBe(1)
  })

  it('3) purchase double-submit: loser gets duplicate, stock/supplier balance move once', async () => {
    const before = await stock()
    const body = {
      supplierId, paid: 0, paymentMethod: 'cash', idempotencyKey: 's3-purchase-race',
      items: [{ variantId, quantity: 5, unitCost: 40 }],
    }
    const { aRes, bRes } = await race(
      'FROM purchases WHERE branch_id = $1 AND idempotency_key = $2', 'after',
      () => call('POST', '/api/purchases', body),
      () => call('POST', '/api/purchases', body))
    expect(bRes.status, JSON.stringify(bRes.data)).toBe(201)
    expect(aRes.status, JSON.stringify(aRes.data)).toBe(200)
    expect(aRes.data.duplicate).toBe(true)
    expect(aRes.data.id).toBe(bRes.data.id)
    expect(await stock()).toBe(before + 5)
    const [sup] = await db.query('SELECT balance FROM suppliers WHERE id=$1', [supplierId])
    expect(Number(sup.balance)).toBe(200)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM purchases WHERE idempotency_key='s3-purchase-race'`)).toBe(1)
  })

  it('4) purchase return double-submit: loser gets duplicate, stock moves once', async () => {
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'cash', idempotencyKey: 's3-pret-purchase',
      items: [{ variantId, quantity: 10, unitCost: 40 }],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    const [item] = await db.query('SELECT id FROM purchase_items WHERE purchase_id=$1', [purchase.data.id])
    const before = await stock()
    const body = {
      purchaseId: purchase.data.id, supplierId, refundMethod: 'credit',
      items: [{ purchaseItemId: item.id, quantity: 2 }],
      idempotencyKey: 's3-pret-race',
    }
    const { aRes, bRes } = await race(
      'FROM purchases WHERE id=$1 AND organization_id=$2 FOR UPDATE', 'before',
      () => call('POST', '/api/purchase-returns', body),
      () => call('POST', '/api/purchase-returns', body))
    expect(bRes.status, JSON.stringify(bRes.data)).toBe(201)
    expect(aRes.status, JSON.stringify(aRes.data)).toBe(200)
    expect(aRes.data.duplicate).toBe(true)
    expect(aRes.data.id).toBe(bRes.data.id)
    expect(await stock()).toBe(before - 2)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM purchase_returns WHERE idempotency_key='s3-pret-race'`)).toBe(1)
  })

  it('5) expense double-submit: same key lands once, cash moves once', async () => {
    const body = {
      category: 'مصروف سباق', amount: 50, expenseType: 'operating',
      paymentMethod: 'cash', idempotencyKey: 's3-expense-race',
      // Cash sales now land in the drawer, not the treasury (Claude
      // review #2 P1-2), so a treasury expense needs the overdraft
      // confirm here; the race under test is idempotency, not funding.
      confirmOverdraft: true,
    }
    // A parks right before inserting; B inserts; A resumes.
    const { aRes, bRes } = await race('INSERT INTO expenses', 'before',
      () => call('POST', '/api/expenses', body),
      () => call('POST', '/api/expenses', body))
    expect(bRes.status, JSON.stringify(bRes.data)).toBe(201)
    expect(aRes.status, JSON.stringify(aRes.data)).toBe(200)
    expect(aRes.data.duplicate).toBe(true)
    expect(aRes.data.id).toBe(bRes.data.id)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM expenses WHERE category='مصروف سباق'`)).toBe(1)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM cash_ledger WHERE entry_type='EXPENSE' AND reference_id=$1`,
      [bRes.data.id])).toBe(1)
    // Sequential retry with the same key is a duplicate too, not a 2nd expense.
    const again = await call('POST', '/api/expenses', body)
    expect(again.status).toBe(200)
    expect(again.data.duplicate).toBe(true)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM expenses WHERE category='مصروف سباق'`)).toBe(1)
  })
})

describe('scenario3 concurrency: shift close racing cash-out paths', () => {
  it('6) every open-shift cash lookup locks the shift row (purchase, purchase return/void, sale void/edit)', () => {
    const src = readFileSync(path.join(process.cwd(), 'server/app.ts'), 'utf8')
    // Open-session lookups on cash paths must be FOR UPDATE (serializes
    // with close); a plain SELECT let cash land in a drawer whose
    // expected_cash was already frozen by a racing close.
    expect(src).not.toContain(
      "`SELECT id FROM register_sessions WHERE user_id=$1 AND branch_id=$2 AND status='open'`")
  })

  it('7) shift expense racing shift close is refused, never posted into the closed drawer', async () => {
    const sessions = await call('GET', '/api/register-sessions')
    const open = sessions.data.items.find((x: any) => x.status === 'open')
    expect(open).toBeTruthy()
    const body = {
      category: 'مصروف وردية سباق', amount: 30, expenseType: 'shift',
      paymentMethod: 'cash', idempotencyKey: 's3-shift-expense-race',
    }
    // A parks at its first register_sessions ... FOR UPDATE query
    // (cash guard / session resolution); the close then completes.
    const { aRes, bRes } = await race('FROM register_sessions rs', 'before',
      () => call('POST', '/api/expenses', body),
      () => call('PATCH', '/api/register-sessions', {
        sessionId: open.id, closingFloat: 100000, pin: '135790',
      }))
    // The gate may park A on an earlier register_sessions read (auth /
    // branch resolution); either way the close must win cleanly and the
    // expense must not post into the closed session.
    expect(bRes.status, JSON.stringify(bRes.data)).toBe(200)
    expect(aRes.status, JSON.stringify(aRes.data)).toBe(409)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM expenses WHERE category='مصروف وردية سباق'`)).toBe(0)
    expect(await count(
      `SELECT COUNT(*)::int AS n FROM cash_ledger cl JOIN expenses e ON e.id=cl.reference_id
       WHERE e.category='مصروف وردية سباق'`)).toBe(0)
    // Reopen for any later tests / cleanliness.
    expect((await call('POST', '/api/register-sessions', { openingFloat: 100000, pin: '135790' })).status).toBe(201)
  })
})
