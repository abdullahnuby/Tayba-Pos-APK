// Scenario round 4 — inventory/purchasing/suppliers/transfers/stocktake,
// new combinations: purchase-return addressed by BOTH purchaseItemId and
// variantId, variant-addressed return spanning duplicate purchase lines,
// null/boolean/array coercion in purchase + purchase-return + reorder
// draft, idempotency-key reuse with a different payload on purchases,
// supplier payments and reorder drafts.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let branchId = ''
let categoryId = ''
let supplierId = ''
let supplier2Id = ''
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
const stock = async (vid = variantId, bid = branchId) => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2', [bid, vid]))[0]?.quantity ?? 0)
const balance = async (sid = supplierId) => Number((await db.query(
  'SELECT balance FROM suppliers WHERE id=$1', [sid]))[0].balance)
async function makeVariant(sku: string, quantity = 0, costPrice = 40) {
  const product = await call('POST', '/api/products', {
    name: `صنف ${sku}`, categoryId,
    variants: [{ sku, size: 'M', color: 'أسود', costPrice, sellPrice: 100, quantity }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  return product.data.variants[0].id as string
}
async function buy(vid: string, quantity: number, unitCost: number, extra: any = {}) {
  const res = await call('POST', '/api/purchases', {
    supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0,
    items: [{ variantId: vid, quantity, unitCost }], ...extra,
  })
  expect(res.status, JSON.stringify(res.data)).toBe(201)
  return res.data
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو4', slug: 'scenario4-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branchId = setup.data.user.branch_id
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  categoryId = (await call('POST', '/api/categories', { name: 'بيجامات' })).data.id
  supplierId = (await call('POST', '/api/suppliers', { name: 'مورد أول' })).data.id
  supplier2Id = (await call('POST', '/api/suppliers', { name: 'مورد تاني' })).data.id
  variantId = await makeVariant('S4-001', 0)
}, 60000)

describe('purchase return addressed two ways at once', () => {
  it('same line via purchaseItemId + variantId cannot return double the bought qty', async () => {
    const vid = await makeVariant('S4-RET1', 0)
    const purchase = await buy(vid, 10, 50) // stock 10, owed 500
    await buy(vid, 10, 50) // extra stock so a double return could physically leave
    const [item] = await db.query(
      'SELECT id FROM purchase_items WHERE purchase_id=$1', [purchase.id])
    const balBefore = await balance()
    const ret = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.id, refundMethod: 'credit',
      items: [
        { purchaseItemId: item.id, quantity: 10 },
        { variantId: vid, quantity: 10 },
      ],
    })
    // 20 returned against a 10-piece line must be refused whole.
    expect(ret.status, JSON.stringify(ret.data)).toBe(409)
    expect(await stock(vid)).toBe(20)
    expect(await balance()).toBe(balBefore)
    const [pu] = await db.query('SELECT returned_amount FROM purchases WHERE id=$1', [purchase.id])
    expect(Number(pu.returned_amount || 0)).toBe(0)
  })

  it('variant-addressed return spans duplicate lines of the same variant', async () => {
    const vid = await makeVariant('S4-RET2', 0)
    // One invoice, same variant twice at different costs (5 @ 40 + 5 @ 60).
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0,
      items: [
        { variantId: vid, quantity: 5, unitCost: 40 },
        { variantId: vid, quantity: 5, unitCost: 60 },
      ],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    expect(await stock(vid)).toBe(10)
    const balBefore = await balance()
    const ret = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.data.id, refundMethod: 'credit',
      items: [{ variantId: vid, quantity: 8 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    // FIFO across lines: 5*40 + 3*60 = 380 credited, 2 pieces left.
    expect(Number(ret.data.total)).toBe(380)
    expect(await stock(vid)).toBe(2)
    expect(await balance()).toBe(balBefore - 380)
    // Remaining 2 are still returnable by variant.
    const ret2 = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.data.id, refundMethod: 'credit',
      items: [{ variantId: vid, quantity: 2 }],
    })
    expect(ret2.status, JSON.stringify(ret2.data)).toBe(201)
    expect(Number(ret2.data.total)).toBe(120)
    expect(await stock(vid)).toBe(0)
  })
})

describe('purchase / purchase-return payload coercion', () => {
  it('null item, boolean and array quantities are 400, never 500 or coerced stock', async () => {
    const before = await stock()
    for (const items of [
      [null],
      [{ variantId, quantity: true, unitCost: 10 }],
      [{ variantId, quantity: [5], unitCost: 10 }],
      [{ variantId, quantity: 5, unitCost: true }],
      [{ variantId, quantity: 5, unitCost: [10] }],
    ]) {
      const res = await call('POST', '/api/purchases', {
        supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0, items,
      })
      expect(res.status, JSON.stringify({ items, data: res.data })).toBe(400)
    }
    expect(await stock()).toBe(before)

    const purchase = await buy(variantId, 4, 25)
    const stockAfterBuy = await stock()
    for (const items of [
      [null],
      [{ variantId, quantity: true }],
      [{ variantId, quantity: [2] }],
    ]) {
      const res = await call('POST', '/api/purchase-returns', {
        purchaseId: purchase.id, refundMethod: 'credit', items,
      })
      expect(res.status, JSON.stringify({ items, data: res.data })).toBe(400)
    }
    expect(await stock()).toBe(stockAfterBuy)
  })
})

describe('reorder draft payload guards', () => {
  it('negative/fractional/boolean qty and negative cost are refused, not clamped to 1', async () => {
    for (const items of [
      [null],
      [{ variantId, quantity: -3, unitCost: 40 }],
      [{ variantId, quantity: 2.5, unitCost: 40 }],
      [{ variantId, quantity: true, unitCost: 40 }],
      [{ variantId, quantity: 3, unitCost: -40 }],
      [{ variantId, quantity: 3, unitCost: true }],
    ]) {
      const res = await call('POST', '/api/intelligence/reorder-draft', { supplierId, items })
      expect(res.status, JSON.stringify({ items, data: res.data })).toBe(400)
    }
    const drafts = await db.query("SELECT 1 FROM purchases WHERE status='draft'")
    expect(drafts).toHaveLength(0)
  })

  it('same idempotency key + same payload duplicates safely; different payload is 409', async () => {
    const body = {
      supplierId, idempotencyKey: 's4-draft-1',
      items: [{ variantId, quantity: 3, unitCost: 40 }],
    }
    const first = await call('POST', '/api/intelligence/reorder-draft', body)
    expect(first.status, JSON.stringify(first.data)).toBe(201)
    const again = await call('POST', '/api/intelligence/reorder-draft', body)
    expect(again.status, JSON.stringify(again.data)).toBe(200)
    expect(again.data.id).toBe(first.data.id)
    expect(again.data.duplicate).toBe(true)
    const different = await call('POST', '/api/intelligence/reorder-draft', {
      ...body, items: [{ variantId, quantity: 9, unitCost: 40 }],
    })
    expect(different.status, JSON.stringify(different.data)).toBe(409)
    const drafts = await db.query(
      "SELECT 1 FROM purchases WHERE status='draft' AND idempotency_key='s4-draft-1'")
    expect(drafts).toHaveLength(1)
  })
})

describe('idempotency key reuse with a different payload', () => {
  it('purchase: same key, different items/supplier is 409 and moves nothing', async () => {
    const vid = await makeVariant('S4-IDEM1', 0)
    const first = await buy(vid, 5, 20, { idempotencyKey: 's4-pur-1' })
    const same = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0,
      idempotencyKey: 's4-pur-1',
      items: [{ variantId: vid, quantity: 5, unitCost: 20 }],
    })
    expect(same.status, JSON.stringify(same.data)).toBe(200)
    expect(same.data.id).toBe(first.id)
    expect(same.data.duplicate).toBe(true)
    const balBefore = await balance()
    const bal2Before = await balance(supplier2Id)
    const different = await call('POST', '/api/purchases', {
      supplierId: supplier2Id, paid: 0, paymentMethod: 'transfer', taxRate: 0,
      idempotencyKey: 's4-pur-1',
      items: [{ variantId: vid, quantity: 7, unitCost: 20 }],
    })
    expect(different.status, JSON.stringify(different.data)).toBe(409)
    expect(await stock(vid)).toBe(5)
    expect(await balance()).toBe(balBefore)
    expect(await balance(supplier2Id)).toBe(bal2Before)
  })

  it('supplier payment: same key, different amount is 409 and pays nothing twice', async () => {
    const vid = await makeVariant('S4-IDEM2', 0)
    await buy(vid, 10, 30) // owed +300
    const balBefore = await balance()
    const pay = await call('POST', '/api/supplier-payments', {
      supplierId, amount: 100, method: 'transfer', idempotencyKey: 's4-pay-1',
    })
    expect(pay.status, JSON.stringify(pay.data)).toBe(201)
    const same = await call('POST', '/api/supplier-payments', {
      supplierId, amount: 100, method: 'transfer', idempotencyKey: 's4-pay-1',
    })
    expect(same.status, JSON.stringify(same.data)).toBe(200)
    expect(same.data.duplicate).toBe(true)
    const different = await call('POST', '/api/supplier-payments', {
      supplierId, amount: 150, method: 'transfer', idempotencyKey: 's4-pay-1',
    })
    expect(different.status, JSON.stringify(different.data)).toBe(409)
    expect(await balance()).toBe(balBefore - 100)
  })

  it('purchase return: same key, different quantity is 409', async () => {
    const vid = await makeVariant('S4-IDEM3', 0)
    const purchase = await buy(vid, 10, 10)
    const ret = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.id, refundMethod: 'credit', idempotencyKey: 's4-pret-1',
      items: [{ variantId: vid, quantity: 2 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    const same = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.id, refundMethod: 'credit', idempotencyKey: 's4-pret-1',
      items: [{ variantId: vid, quantity: 2 }],
    })
    expect(same.status, JSON.stringify(same.data)).toBe(200)
    expect(same.data.duplicate).toBe(true)
    const different = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.id, refundMethod: 'credit', idempotencyKey: 's4-pret-1',
      items: [{ variantId: vid, quantity: 5 }],
    })
    expect(different.status, JSON.stringify(different.data)).toBe(409)
    expect(await stock(vid)).toBe(8)
  })
})

describe('stocktake + transfer + purchase-return chain', () => {
  it('count after transfer-out settles, then purchase return respects counted stock', async () => {
    const branch2 = await call('POST', '/api/branches', { code: 'S4B2', name: 'فرع رابع' })
    expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
    const vid = await makeVariant('S4-CHAIN', 0)
    const purchase = await buy(vid, 20, 10)
    const transfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2.data.id,
      items: [{ variantId: vid, quantity: 6 }],
    })
    expect(transfer.status, JSON.stringify(transfer.data)).toBe(201)
    // Shelf count finds 12 (2 missing): expected snapshot must match 14.
    const stale = await call('POST', '/api/stock-adjustments', {
      items: [{ variantId: vid, actualQuantity: 12, expectedQuantity: 20, quantityChange: -8 }],
    })
    expect(stale.status).toBe(409)
    const count = await call('POST', '/api/stock-adjustments', {
      items: [{ variantId: vid, actualQuantity: 12, expectedQuantity: 14, quantityChange: -2 }],
    })
    expect(count.status, JSON.stringify(count.data)).toBe(200)
    // Return 13 to supplier: only 12 counted in invoice branch -> refused.
    const tooMany = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.id, refundMethod: 'credit',
      items: [{ variantId: vid, quantity: 13 }],
    })
    expect(tooMany.status).toBe(409)
    const ok = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.id, refundMethod: 'credit',
      items: [{ variantId: vid, quantity: 12 }],
    })
    expect(ok.status, JSON.stringify(ok.data)).toBe(201)
    expect(await stock(vid)).toBe(0)
    expect(await stock(vid, branch2.data.id)).toBe(6)
  })
})
