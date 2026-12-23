// Scenario round 5 — inventory/purchasing/transfers/stocktake, new
// combinations: purchase returns in 1-piece slices against taxed /
// discounted invoices (rounding residue), weighted-average cost after
// duplicate-line returns and duplicate-line purchase voids, stocktake
// payloads whose fields disagree with each other, stocktake racing a
// sale (whole batch atomic), deleted-variant purchase/transfer/stocktake,
// shared-barcode variants transferred by the dozen, unitFactor smuggled
// into piece-only endpoints, reserved online-order stock vs stocktake
// to zero, dozen purchase with partial piece return, and purchase void
// while its stock sits in another branch. Simulation only: in-memory
// PGlite, invented data, no live API / Neon / shop data.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''
let branchId = ''
let branch2Id = ''
let categoryId = ''
let supplierId = ''
let slug = ''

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
const stock = async (vid: string, bid = branchId) => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2', [bid, vid]))[0]?.quantity ?? 0)
const cost = async (vid: string) => Number((await db.query(
  'SELECT cost_price FROM product_variants WHERE id=$1', [vid]))[0].cost_price)
const balance = async () => Number((await db.query(
  'SELECT balance FROM suppliers WHERE id=$1', [supplierId]))[0].balance)
async function makeProduct(sku: string, opts: any = {}) {
  const product = await call('POST', '/api/products', {
    name: `صنف ${sku}`, categoryId, onlineVisible: Boolean(opts.onlineVisible),
    variants: opts.variants || [{
      sku, size: 'M', color: 'أسود', barcode: opts.barcode,
      costPrice: opts.costPrice ?? 40, sellPrice: 100, quantity: opts.quantity ?? 0,
    }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  return product.data
}
const makeVariant = async (sku: string, opts: any = {}) =>
  (await makeProduct(sku, opts)).variants[0].id as string
async function buy(vid: string, quantity: number, unitCost: number, extra: any = {}) {
  const res = await call('POST', '/api/purchases', {
    supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0,
    items: [{ variantId: vid, quantity, unitCost }], ...extra,
  })
  expect(res.status, JSON.stringify(res.data)).toBe(201)
  return res.data
}
async function purchaseReturn(purchaseId: string, items: any[], extra: any = {}) {
  return call('POST', '/api/purchase-returns', {
    purchaseId, refundMethod: 'credit', items, ...extra,
  })
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو5', slug: 'scenario5-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branchId = setup.data.user.branch_id
  slug = setup.data.organization.slug
  expect((await call('POST', '/api/register-sessions', { openingFloat: 10000, pin: '135790' })).status).toBe(201)
  categoryId = (await call('POST', '/api/categories', { name: 'بيجامات' })).data.id
  supplierId = (await call('POST', '/api/suppliers', { name: 'مورد خامس' })).data.id
  const branch2 = await call('POST', '/api/branches', { code: 'S5B2', name: 'فرع خامس' })
  expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
  branch2Id = branch2.data.id
}, 60000)

describe('purchase return in slices: rounding residue', () => {
  it('taxed invoice returned piece by piece credits exactly the invoice total', async () => {
    const vid = await makeVariant('S5-TAXRET')
    const balBefore = await balance()
    // 3 @ 33.33 = 99.99 + 14% tax = 113.99 owed.
    const purchase = await buy(vid, 3, 33.33, { taxRate: 14 })
    expect(Number(purchase.total)).toBe(113.99)
    expect(await balance()).toBe(balBefore + 113.99)
    let credited = 0
    for (let i = 0; i < 3; i++) {
      const ret = await purchaseReturn(purchase.id, [{ variantId: vid, quantity: 1 }])
      expect(ret.status, JSON.stringify(ret.data)).toBe(201)
      credited += Number(ret.data.total)
    }
    // Per-slice rounding (38.00 x3) must not credit 114.00 for a 113.99
    // invoice, nor leave a phantom 0.01 supplier credit behind.
    expect(Math.round(credited * 100) / 100).toBe(113.99)
    expect(await balance()).toBe(balBefore)
    expect(await stock(vid)).toBe(0)
    const [pu] = await db.query('SELECT returned_amount FROM purchases WHERE id=$1', [purchase.id])
    expect(Number(pu.returned_amount)).toBe(113.99)
  })

  it('discounted invoice returned piece by piece credits exactly the net total', async () => {
    const vid = await makeVariant('S5-DISCRET')
    const balBefore = await balance()
    // 3 @ 10 - 0.01 discount = 29.99 owed; per piece 9.996.. rounds to 10.
    const purchase = await buy(vid, 3, 10, { discount: 0.01 })
    expect(Number(purchase.total)).toBe(29.99)
    let credited = 0
    for (let i = 0; i < 3; i++) {
      const ret = await purchaseReturn(purchase.id, [{ variantId: vid, quantity: 1 }])
      expect(ret.status, JSON.stringify(ret.data)).toBe(201)
      credited += Number(ret.data.total)
    }
    expect(Math.round(credited * 100) / 100).toBe(29.99)
    expect(await balance()).toBe(balBefore)
    const [pu] = await db.query('SELECT returned_amount FROM purchases WHERE id=$1', [purchase.id])
    expect(Number(pu.returned_amount)).toBe(29.99)
  })
})

describe('weighted-average cost after returns / voids at a different price', () => {
  it('returning the cheap invoice leaves the expensive cost, and vice versa', async () => {
    const vid = await makeVariant('S5-AVGCOST', { costPrice: 40 })
    const cheap = await buy(vid, 10, 40)
    const dear = await buy(vid, 10, 60)
    expect(await cost(vid)).toBe(50)
    const retCheap = await purchaseReturn(cheap.id, [{ variantId: vid, quantity: 10 }])
    expect(retCheap.status, JSON.stringify(retCheap.data)).toBe(201)
    expect(await stock(vid)).toBe(10)
    expect(await cost(vid)).toBe(60)
    // Buy cheap again (avg back to 50), return the dear invoice instead.
    await buy(vid, 10, 40)
    expect(await cost(vid)).toBe(50)
    const retDear = await purchaseReturn(dear.id, [{ variantId: vid, quantity: 10 }])
    expect(retDear.status, JSON.stringify(retDear.data)).toBe(201)
    expect(await cost(vid)).toBe(40)
  })

  it('duplicate-line return restores the exact prior cost (no per-line drift)', async () => {
    const vid = await makeVariant('S5-DUPRET', { quantity: 10, costPrice: 10 })
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0,
      items: [
        { variantId: vid, quantity: 5, unitCost: 40 },
        { variantId: vid, quantity: 5, unitCost: 60 },
      ],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    expect(await cost(vid)).toBe(30)
    const ret = await purchaseReturn(purchase.data.id, [{ variantId: vid, quantity: 10 }])
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    expect(await stock(vid)).toBe(10)
    // Sequential per-line reversal rounded 26.67 mid-way and landed on
    // 10.01; the 10 remaining pieces are the original @10 stock.
    expect(await cost(vid)).toBe(10)
  })

  it('duplicate-line purchase void restores the exact prior cost', async () => {
    const vid = await makeVariant('S5-DUPVOID', { quantity: 10, costPrice: 10 })
    const balBefore = await balance()
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0,
      items: [
        { variantId: vid, quantity: 5, unitCost: 40 },
        { variantId: vid, quantity: 5, unitCost: 60 },
      ],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    const voided = await call('PATCH', `/api/purchases/${purchase.data.id}`, { action: 'void' })
    expect(voided.status, JSON.stringify(voided.data)).toBe(200)
    expect(await stock(vid)).toBe(10)
    expect(await cost(vid)).toBe(10)
    expect(await balance()).toBe(balBefore)
  })
})

describe('stocktake payloads that disagree with themselves', () => {
  it('actual != expected + change is refused whole, nothing settles', async () => {
    const vid = await makeVariant('S5-COUNT1', { quantity: 10 })
    const other = await makeVariant('S5-COUNT2', { quantity: 7 })
    // UI always sends a consistent triple; a torn/stale payload where the
    // fields disagree must not silently settle on one of them.
    const res = await call('POST', '/api/stock-adjustments', {
      items: [
        { variantId: other, actualQuantity: 5, expectedQuantity: 7, quantityChange: -2 },
        { variantId: vid, actualQuantity: 12, expectedQuantity: 10, quantityChange: -2 },
      ],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(409)
    expect(await stock(vid)).toBe(10)
    expect(await stock(other)).toBe(7)
  })

  it('a line with no quantity field at all is refused, not "applied" as a no-op', async () => {
    const vid = await makeVariant('S5-COUNT3', { quantity: 4 })
    const res = await call('POST', '/api/stock-adjustments', { items: [{ variantId: vid }] })
    expect(res.status, JSON.stringify(res.data)).toBe(400)
    expect(await stock(vid)).toBe(4)
    const moves = await db.query(
      "SELECT 1 FROM stock_movements WHERE variant_id=$1 AND type='ADJUSTMENT'", [vid])
    expect(moves).toHaveLength(0)
  })

  it('sale between snapshot and approval rejects the whole batch atomically', async () => {
    const vid = await makeVariant('S5-RACE1', { quantity: 10 })
    const other = await makeVariant('S5-RACE2', { quantity: 7 })
    // Snapshot taken (10 / 7), then a cashier sells 1 of vid.
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: vid, quantity: 1 }], paymentMethod: 'cash', paid: 100,
      idempotencyKey: 's5-race-sale',
    })
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    expect(await stock(vid)).toBe(9)
    const res = await call('POST', '/api/stock-adjustments', {
      items: [
        { variantId: other, actualQuantity: 5, expectedQuantity: 7, quantityChange: -2 },
        { variantId: vid, actualQuantity: 10, expectedQuantity: 10, quantityChange: 0 },
      ],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(409)
    // The untouched line must not settle either: batch is all-or-nothing.
    expect(await stock(other)).toBe(7)
    expect(await stock(vid)).toBe(9)
  })
})

describe('deleted variant: purchase / transfer / stocktake', () => {
  it('all three refuse a deleted variant and move nothing', async () => {
    const product = await makeProduct('S5-GONE', { quantity: 0 })
    const vid = product.variants[0].id as string
    const alive = await makeVariant('S5-ALIVE', { quantity: 6 })
    const del = await call('DELETE', `/api/products/${product.id}`)
    expect(del.status, JSON.stringify(del.data)).toBe(200)
    const balBefore = await balance()
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0,
      items: [{ variantId: vid, quantity: 5, unitCost: 10 }],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(404)
    const transfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId: alive, quantity: 2 }, { variantId: vid, quantity: 1 }],
    })
    expect(transfer.status, JSON.stringify(transfer.data)).toBe(404)
    const count = await call('POST', '/api/stock-adjustments', {
      items: [{ variantId: vid, actualQuantity: 3, expectedQuantity: 0, quantityChange: 3 }],
    })
    expect(count.status, JSON.stringify(count.data)).toBe(404)
    expect(await balance()).toBe(balBefore)
    expect(await stock(alive)).toBe(6)
    expect(await stock(alive, branch2Id)).toBe(0)
  })
})

describe('shared barcode + dozen transfer; unitFactor in piece-only endpoints', () => {
  it('transferring a dozen pieces moves only the addressed size', async () => {
    const product = await makeProduct('S5-SHARED', {
      variants: [
        { sku: 'S5-SHARED-M', size: 'M', color: 'أسود', barcode: '6225555555555', costPrice: 40, sellPrice: 100, quantity: 20 },
        { sku: 'S5-SHARED-L', size: 'L', color: 'أسود', barcode: '6225555555555', costPrice: 40, sellPrice: 100, quantity: 9 },
      ],
    })
    const [m, l] = product.variants.map((v: any) => v.id)
    const transfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId: m, quantity: 12 }],
    })
    expect(transfer.status, JSON.stringify(transfer.data)).toBe(201)
    expect(await stock(m)).toBe(8)
    expect(await stock(m, branch2Id)).toBe(12)
    expect(await stock(l)).toBe(9)
    expect(await stock(l, branch2Id)).toBe(0)
  })

  it('unitFactor > 1 in transfer / purchase-return / stocktake is refused, not read as pieces', async () => {
    const vid = await makeVariant('S5-FACTOR', { quantity: 30 })
    const purchase = await buy(vid, 12, 40)
    // "1 dozen" smuggled into piece-only endpoints used to move 1 piece
    // silently. Refuse so the caller re-enters pieces explicitly.
    const transfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId: vid, quantity: 1, unitFactor: 12, unit: 'dozen' }],
    })
    expect(transfer.status, JSON.stringify(transfer.data)).toBe(400)
    const ret = await purchaseReturn(purchase.id,
      [{ variantId: vid, quantity: 1, unitFactor: 12, unit: 'dozen' }])
    expect(ret.status, JSON.stringify(ret.data)).toBe(400)
    const count = await call('POST', '/api/stock-adjustments', {
      items: [{ variantId: vid, actualQuantity: 2, expectedQuantity: 42, quantityChange: -40, unitFactor: 12 }],
    })
    expect(count.status, JSON.stringify(count.data)).toBe(400)
    expect(await stock(vid)).toBe(42)
    expect(await stock(vid, branch2Id)).toBe(0)
  })
})

describe('reserved online-order stock vs stocktake to zero', () => {
  it('zeroing available stock keeps the reservation; cancelling restores only it', async () => {
    const vid = await makeVariant('S5-RESERVED', { quantity: 10, onlineVisible: true })
    const order = await call('POST', `/api/shop/${slug}/orders`, {
      customerName: 'عميلة حجز', customerPhone: '01130000099',
      fulfillment: 'delivery', city: 'الأقصر', address: 'شارع التلفزيون عمارة ٢',
      items: [{ variantId: vid, quantity: 3 }],
      idempotencyKey: 's5-reserve-1',
    }, false)
    expect(order.status, JSON.stringify(order.data)).toBe(201)
    // Reservation deducts immediately: 7 available, 3 held for the order.
    expect(await stock(vid)).toBe(7)
    const count = await call('POST', '/api/stock-adjustments', {
      items: [{ variantId: vid, actualQuantity: 0, expectedQuantity: 7, quantityChange: -7 }],
    })
    expect(count.status, JSON.stringify(count.data)).toBe(200)
    expect(await stock(vid)).toBe(0)
    // The held pieces cannot be transferred away either.
    const transfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId: vid, quantity: 1 }],
    })
    expect(transfer.status).toBe(409)
    const list = await call('GET', '/api/online-orders?pageSize=100')
    const admin = list.data.items.find((o: any) => o.orderNo === order.data.orderNo)
    expect(admin).toBeTruthy()
    const cancelled = await call('PATCH', `/api/online-orders/${admin.id}`, { status: 'cancelled' })
    expect(cancelled.status, JSON.stringify(cancelled.data)).toBe(200)
    // Exactly the 3 reserved pieces come back — no phantom stock.
    expect(await stock(vid)).toBe(3)
  })
})

describe('dozen purchase, partial piece return', () => {
  it('half-dozen entry prices per piece; returning 2 pieces credits 2 pieces', async () => {
    const vid = await makeVariant('S5-DOZEN', { costPrice: 40 })
    const balBefore = await balance()
    // 0.5 dozen = 6 pieces @ 480/dozen = 240, i.e. 40/piece.
    const purchase = await call('POST', '/api/purchases', {
      supplierId, paid: 0, paymentMethod: 'transfer', taxRate: 0,
      items: [{ variantId: vid, quantity: 6, enteredQuantity: 0.5, unit: 'dozen', unitFactor: 12, unitCost: 480 }],
    })
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    expect(Number(purchase.data.total)).toBe(240)
    expect(await stock(vid)).toBe(6)
    expect(await cost(vid)).toBe(40)
    const ret = await purchaseReturn(purchase.data.id, [{ variantId: vid, quantity: 2 }])
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    expect(Number(ret.data.total)).toBe(80)
    expect(await stock(vid)).toBe(4)
    expect(await balance()).toBe(balBefore + 160)
  })
})

describe('purchase void while its stock sits in another branch', () => {
  it('void refuses until the stock is transferred back, then voids clean', async () => {
    const vid = await makeVariant('S5-VOIDBR')
    const balBefore = await balance()
    const purchase = await buy(vid, 10, 25)
    const out = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId: vid, quantity: 10 }],
    })
    expect(out.status, JSON.stringify(out.data)).toBe(201)
    const blocked = await call('PATCH', `/api/purchases/${purchase.id}`, { action: 'void' })
    expect(blocked.status, JSON.stringify(blocked.data)).toBe(409)
    expect(await stock(vid, branch2Id)).toBe(10)
    expect(await balance()).toBe(balBefore + 250)
    const back = await call('POST', '/api/stock-transfers', {
      fromBranchId: branch2Id, toBranchId: branchId,
      items: [{ variantId: vid, quantity: 10 }],
    })
    expect(back.status, JSON.stringify(back.data)).toBe(201)
    const voided = await call('PATCH', `/api/purchases/${purchase.id}`, { action: 'void' })
    expect(voided.status, JSON.stringify(voided.data)).toBe(200)
    expect(await stock(vid)).toBe(0)
    expect(await balance()).toBe(balBefore)
  })
})
