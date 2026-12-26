// Warehouse system acceptance: 100 scenarios (Abdullah, 2026-12-24).
// Governing principle: one branch holds several warehouses (e.g. men's
// and kids' in the same shop); each warehouse is independent in stock,
// capital, accounts, stocktake, movements and daily sales. The branch
// invoice mixes warehouses, every line knows its source, and stock is
// deducted from the right warehouse only.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { handleRequest } from '../app'
import { exportShopData, restoreShopBackup } from '../drive'
import type { Db } from '../db'
import { markCredentialUpgraded } from './activate-user'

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

let db: Db
let cookie = ''
let cashierCookie = ''
let orgId = ''
let shopCode = ''
let branchId = ''
let branch2Id = ''
let menWh = ''      // رجالي
let kidsWh = ''     // أطفال
let storageWh = ''  // تخزين (لا يبيع، خارج المتجر)
let categoryId = ''
let supplierId = ''
let customerId = ''
let menVariant = ''
let kidsVariant = ''
let sharedVariant = ''
let seq = 0

async function call(method: string, p: string, body?: any, useCookie = true, cookieOverride?: string) {
  const ck = cookieOverride ?? cookie
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(useCookie && ck ? { cookie: ck } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie && !cookieOverride) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data, text, setCookie: setCookie?.split(';')[0] || '' }
}
const whStock = async (warehouseId: string, variantId: string) => Number((await db.query(
  'SELECT quantity FROM warehouse_inventory WHERE warehouse_id=$1 AND variant_id=$2',
  [warehouseId, variantId]))[0]?.quantity ?? 0)
const branchStock = async (variantId: string, bid = branchId) => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
  [bid, variantId]))[0]?.quantity ?? 0)
const reserved = async (warehouseId: string, variantId: string) => Number((await db.query(
  'SELECT reserved FROM warehouse_inventory WHERE warehouse_id=$1 AND variant_id=$2',
  [warehouseId, variantId]))[0]?.reserved ?? 0)

async function makeVariant(opts: {
  qty?: number; warehouseId?: string; cost?: number; sell?: number; online?: boolean
} = {}) {
  seq++
  const res = await call('POST', '/api/products', {
    name: `صنف مخازن ${seq}`, categoryId, onlineVisible: opts.online === true,
    variants: [{
      sku: `WH-${seq}`, size: 'L', color: 'أسود',
      costPrice: opts.cost ?? 50, sellPrice: opts.sell ?? 100,
      quantity: opts.qty ?? 0, warehouseId: opts.warehouseId,
    }],
  })
  expect(res.status, JSON.stringify(res.data)).toBe(201)
  return res.data.variants[0].id as string
}
const sell = (items: any[], extra: any = {}, ck?: string) =>
  call('POST', '/api/sales', {
    items, paymentMethod: 'cash', paid: 100000, ...extra,
  }, true, ck)
const buy = (items: any[], extra: any = {}) =>
  call('POST', '/api/purchases', {
    supplierId, items, paid: 0, paymentMethod: 'cash', ...extra,
  })

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort()) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل المخازن', slug: 'warehouse-shop',
  }, false)
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branchId = setup.data.user.branch_id
  orgId = setup.data.organization.id
  shopCode = setup.data.organization.shopCode || setup.data.organization.shop_code || 'warehouse-shop'
  expect((await call('POST', '/api/register-sessions', { openingFloat: 100000, pin: '135790' })).status).toBe(201)
  categoryId = (await call('POST', '/api/categories', { name: 'ملابس' })).data.id
  supplierId = (await call('POST', '/api/suppliers', { name: 'مورد المخازن' })).data.id
  customerId = (await call('POST', '/api/customers', { name: 'عميل مخازن', phone: '01001112223' })).data.id

  // The migrated single warehouse becomes «رجالي»; add kids + storage.
  const initial = (await call('GET', '/api/warehouses')).data.items
  expect(initial).toHaveLength(1)
  menWh = initial[0].id
  const renamed = await call('PATCH', `/api/warehouses/${menWh}`, { name: 'رجالي', priority: 10 })
  expect(renamed.status, JSON.stringify(renamed.data)).toBe(200)
  kidsWh = (await call('POST', '/api/warehouses', { name: 'أطفال', priority: 20 })).data.id
  storageWh = (await call('POST', '/api/warehouses', {
    name: 'تخزين', priority: 30, isSellable: false, includeInStore: false,
  })).data.id
  expect(kidsWh && storageWh).toBeTruthy()

  menVariant = await makeVariant({ qty: 20, warehouseId: menWh, cost: 50, sell: 100 })
  kidsVariant = await makeVariant({ qty: 15, warehouseId: kidsWh, cost: 30, sell: 70 })
  sharedVariant = await makeVariant({ qty: 5, warehouseId: menWh, cost: 40, sell: 90 })
  const sharedBuy = await buy([{ variantId: sharedVariant, quantity: 5, unitCost: 40, warehouseId: kidsWh }])
  expect(sharedBuy.status, JSON.stringify(sharedBuy.data)).toBe(201)
}, 90000)

// ---- 1-8: migration of existing branch stock -------------------------------
describe('migration: existing stock enters one warehouse untouched', () => {
  let mdb: Db
  let mBranch = ''
  let mVariant = ''
  beforeAll(async () => {
    const pg = new PGlite()
    const files = readdirSync(path.join(process.cwd(), 'db/migrations')).sort()
    for (const f of files.filter((x) => x < '0020')) {
      await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
    }
    mdb = wrap(pg)
    const [org] = await mdb.query(
      `INSERT INTO organizations(name, slug, shop_code) VALUES ('طيبه','tayba-mig','tayba-mig') RETURNING id`)
    const [branch] = await mdb.query(
      `INSERT INTO branches(organization_id, code, name) VALUES ($1,'MAIN','طيبه الرئيسي') RETURNING id`,
      [org.id])
    mBranch = branch.id
    const [cat] = await mdb.query(
      `INSERT INTO categories(organization_id, name) VALUES ($1,'بيجامات') RETURNING id`, [org.id])
    const [prod] = await mdb.query(
      `INSERT INTO products(organization_id, name, category_id) VALUES ($1,'بيجامة', $2) RETURNING id`,
      [org.id, cat.id])
    const [variant] = await mdb.query(
      `INSERT INTO product_variants(organization_id, product_id, sku, cost_price, sell_price)
       VALUES ($1,$2,'MIG-1',60,120) RETURNING id`, [org.id, prod.id])
    mVariant = variant.id
    await mdb.query('INSERT INTO branch_inventory(branch_id, variant_id, quantity) VALUES ($1,$2,37)',
      [mBranch, mVariant])
    const [supplier] = await mdb.query(
      `INSERT INTO suppliers(organization_id, name) VALUES ($1,'مورد') RETURNING id`, [org.id])
    const [purchase] = await mdb.query(
      `INSERT INTO purchases(organization_id, branch_id, invoice_no, supplier_id, subtotal, total)
       VALUES ($1,$2,'P-1',$3,2220,2220) RETURNING id`, [org.id, mBranch, supplier.id])
    await mdb.query(
      'INSERT INTO purchase_items(purchase_id, variant_id, quantity, unit_cost, total) VALUES ($1,$2,37,60,2220)',
      [purchase.id, mVariant])
    const [sale] = await mdb.query(
      `INSERT INTO sales(organization_id, branch_id, invoice_no, subtotal, total, paid)
       VALUES ($1,$2,'S-1',360,360,360) RETURNING id`, [org.id, mBranch])
    await mdb.query(
      'INSERT INTO sale_items(sale_id, variant_id, quantity, unit_price, unit_cost, total) VALUES ($1,$2,3,120,60,360)',
      [sale.id, mVariant])
    await mdb.query(
      `INSERT INTO stock_movements(organization_id, branch_id, variant_id, type, quantity)
       VALUES ($1,$2,$3,'PURCHASE',37)`, [org.id, mBranch, mVariant])
    // Now the warehouse migration lands on live-shaped data.
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', '0020_warehouses.sql'), 'utf8'))
  }, 90000)

  it('1) one warehouse per branch, named after the branch', async () => {
    const rows = await mdb.query('SELECT * FROM warehouses WHERE branch_id=$1', [mBranch])
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe('طيبه الرئيسي')
    expect(rows[0].is_sellable).toBe(true)
  })
  it('2) quantity preserved exactly', async () => {
    const [row] = await mdb.query(
      `SELECT wi.quantity FROM warehouse_inventory wi
       JOIN warehouses w ON w.id=wi.warehouse_id WHERE w.branch_id=$1 AND wi.variant_id=$2`,
      [mBranch, mVariant])
    expect(Number(row.quantity)).toBe(37)
  })
  it('3) capital value preserved (37 x 60)', async () => {
    const [row] = await mdb.query(
      `SELECT SUM(wi.quantity * v.cost_price) AS value FROM warehouse_inventory wi
       JOIN product_variants v ON v.id=wi.variant_id`)
    expect(Number(row.value)).toBe(2220)
  })
  it('4) historical sale line backfilled to the warehouse', async () => {
    const rows = await mdb.query('SELECT warehouse_id FROM sale_items')
    expect(rows[0].warehouse_id).toBeTruthy()
  })
  it('5) historical purchase line backfilled', async () => {
    const rows = await mdb.query('SELECT warehouse_id FROM purchase_items')
    expect(rows[0].warehouse_id).toBeTruthy()
  })
  it('6) historical movement backfilled', async () => {
    const rows = await mdb.query('SELECT warehouse_id FROM stock_movements')
    expect(rows[0].warehouse_id).toBeTruthy()
  })
  it('7) rerunning the migration changes nothing', async () => {
    const pgSql = readFileSync(path.join(process.cwd(), 'db/migrations', '0020_warehouses.sql'), 'utf8')
    await mdb.query('SELECT 1') // warm
    const before = await mdb.query('SELECT COUNT(*)::int AS n FROM warehouses')
    // exec the whole file again through a tx-free path
    for (const stmt of pgSql.split(/;\n/).map((x) => x.trim()).filter(Boolean)) {
      await mdb.query(stmt).catch(() => undefined)
    }
    const after = await mdb.query('SELECT COUNT(*)::int AS n FROM warehouses')
    expect(after[0].n).toBe(before[0].n)
    const [row] = await mdb.query('SELECT quantity FROM warehouse_inventory')
    expect(Number(row.quantity)).toBe(37)
  })
  it('8) branch aggregate untouched by migration', async () => {
    const [row] = await mdb.query(
      'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
      [mBranch, mVariant])
    expect(Number(row.quantity)).toBe(37)
  })
})

// ---- 9-24: warehouses, opening stock, purchases ---------------------------
describe('warehouses and purchases', () => {
  it('9) branch holds several warehouses side by side', async () => {
    const items = (await call('GET', '/api/warehouses')).data.items
    expect(items.map((w: any) => w.name)).toEqual(expect.arrayContaining(['رجالي', 'أطفال', 'تخزين']))
  })
  it('10) duplicate warehouse name in same branch rejected', async () => {
    const res = await call('POST', '/api/warehouses', { name: 'رجالي' })
    expect(res.status).toBe(409)
  })
  it('11) storage warehouse is not sellable and outside the store', async () => {
    const items = (await call('GET', '/api/warehouses')).data.items
    const storage = items.find((w: any) => w.id === storageWh)
    expect(storage.isSellable).toBe(false)
    expect(storage.includeInStore).toBe(false)
  })
  it('12) warehouse list shows pieces and capital per warehouse', async () => {
    const items = (await call('GET', '/api/warehouses')).data.items
    const men = items.find((w: any) => w.id === menWh)
    expect(men.pieces).toBeGreaterThanOrEqual(25)
    expect(men.costValue).toBeGreaterThanOrEqual(20 * 50 + 5 * 40)
  })
  it('13) opening stock lands in its warehouse only', async () => {
    expect(await whStock(menWh, menVariant)).toBe(20)
    expect(await whStock(kidsWh, menVariant)).toBe(0)
  })
  it('14) kids opening stock is independent', async () => {
    expect(await whStock(kidsWh, kidsVariant)).toBe(15)
    expect(await whStock(menWh, kidsVariant)).toBe(0)
  })
  it('15) branch aggregate is the sum of warehouses', async () => {
    expect(await branchStock(sharedVariant)).toBe(10)
    expect(await whStock(menWh, sharedVariant) + await whStock(kidsWh, sharedVariant)).toBe(10)
  })
  it('16) products warehouse filter scopes quantity', async () => {
    const res = await call('GET', `/api/products?warehouseId=${kidsWh}&q=WH-`)
    const shared = res.data.items.flatMap((p: any) => p.variants)
      .find((v: any) => v.id === sharedVariant)
    expect(shared.quantity).toBe(5)
    expect(shared.branchQuantity).toBe(10)
  })
  it('17) products show distribution across warehouses', async () => {
    const res = await call('GET', '/api/products?q=WH-')
    const shared = res.data.items.flatMap((p: any) => p.variants)
      .find((v: any) => v.id === sharedVariant)
    const names = shared.warehouseStock.map((w: any) => w.warehouseName)
    expect(names).toEqual(expect.arrayContaining(['رجالي', 'أطفال']))
  })
  it('18) purchase invoice splits lines across warehouses', async () => {
    const res = await buy([
      { variantId: menVariant, quantity: 10, unitCost: 50, warehouseId: menWh },
      { variantId: kidsVariant, quantity: 10, unitCost: 30, warehouseId: kidsWh },
    ])
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    expect(await whStock(menWh, menVariant)).toBe(30)
    expect(await whStock(kidsWh, kidsVariant)).toBe(25)
    expect(res.data.items.map((i: any) => i.warehouseName)).toEqual(['رجالي', 'أطفال'])
  })
  it('19) each warehouse carries its own purchase cost', async () => {
    const men = (await call('GET', `/api/warehouses/${menWh}`)).data
    const kids = (await call('GET', `/api/warehouses/${kidsWh}`)).data
    expect(men.accounts.purchases).toBeGreaterThanOrEqual(500)
    expect(kids.accounts.purchases).toBeGreaterThanOrEqual(300 + 200)
  })
  it('20) purchase without warehouse goes to first-priority warehouse', async () => {
    const v = await makeVariant({ qty: 0 })
    const res = await buy([{ variantId: v, quantity: 4, unitCost: 10 }])
    expect(res.status).toBe(201)
    expect(await whStock(menWh, v)).toBe(4)
    expect(await whStock(kidsWh, v)).toBe(0)
  })
  it('21) purchase into storage warehouse is allowed', async () => {
    const v = await makeVariant({ qty: 0 })
    const res = await buy([{ variantId: v, quantity: 6, unitCost: 10, warehouseId: storageWh }])
    expect(res.status).toBe(201)
    expect(await whStock(storageWh, v)).toBe(6)
  })
  it('22) purchase to unknown warehouse is 404, nothing written', async () => {
    const before = await whStock(menWh, menVariant)
    const res = await buy([{
      variantId: menVariant, quantity: 1, unitCost: 50,
      warehouseId: '00000000-0000-4000-8000-000000000099',
    }])
    expect(res.status).toBe(404)
    expect(await whStock(menWh, menVariant)).toBe(before)
  })
  it('23) second branch gets its own warehouse automatically', async () => {
    const branch = await call('POST', '/api/branches', { code: 'BR2', name: 'فرع تاني' })
    expect(branch.status, JSON.stringify(branch.data)).toBe(201)
    branch2Id = branch.data.id
    const items = (await call('GET', `/api/warehouses?branchId=${branch2Id}`)).data.items
    expect(items).toHaveLength(1)
    expect(items[0].name).toBe('فرع تاني')
  })
  it('24) purchase line warehouse from another branch rejected', async () => {
    const otherWh = (await call('GET', `/api/warehouses?branchId=${branch2Id}`)).data.items[0].id
    const res = await buy([{ variantId: menVariant, quantity: 1, unitCost: 50, warehouseId: otherWh }])
    expect(res.status).toBe(409)
  })
})

// ---- 25-44: sales ----------------------------------------------------------
describe('branch invoice mixes warehouses', () => {
  let mixedSaleId = ''
  it('25) one invoice, men + kids lines, each deducted from its warehouse', async () => {
    const res = await sell([
      { variantId: menVariant, quantity: 2 },
      { variantId: kidsVariant, quantity: 3 },
    ])
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    mixedSaleId = res.data.id
    expect(await whStock(menWh, menVariant)).toBe(28)
    expect(await whStock(kidsWh, kidsVariant)).toBe(22)
  })
  it('26) every invoice line records its source warehouse', async () => {
    const detail = await call('GET', `/api/sales/${mixedSaleId}`)
    const byVariant = new Map(detail.data.items.map((i: any) => [i.variantId, i]))
    expect(byVariant.get(menVariant).warehouseId).toBe(menWh)
    expect(byVariant.get(kidsVariant).warehouseId).toBe(kidsWh)
  })
  it('27) branch invoice total is the sum of both warehouses', async () => {
    const detail = await call('GET', `/api/sales/${mixedSaleId}`)
    expect(detail.data.total).toBe(2 * 100 + 3 * 70)
  })
  it('28) today sales for men warehouse alone', async () => {
    const men = (await call('GET', `/api/warehouses/${menWh}/sales`)).data
    expect(men.totals.netSales).toBeGreaterThanOrEqual(200)
  })
  it('29) today sales for kids warehouse alone', async () => {
    const kids = (await call('GET', `/api/warehouses/${kidsWh}/sales`)).data
    expect(kids.totals.netSales).toBeGreaterThanOrEqual(210)
  })
  it('30) warehouse sales sum to branch net sales', async () => {
    const report = (await call('GET', '/api/reports/warehouses')).data
    expect(report.totals.netSales).toBe(report.branchNetSales)
  })
  it('31) shared variant splits by priority (men first, then kids)', async () => {
    const res = await sell([{ variantId: sharedVariant, quantity: 7 }])
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    expect(await whStock(menWh, sharedVariant)).toBe(0)
    expect(await whStock(kidsWh, sharedVariant)).toBe(3)
    const lines = res.data.items.filter((i: any) => i.variantId === sharedVariant)
    expect(lines).toHaveLength(2)
    expect(lines.reduce((a: number, l: any) => a + l.total, 0)).toBe(7 * 90)
  })
  it('32) explicit warehouse sale deducts only there', async () => {
    const res = await sell([{ variantId: sharedVariant, quantity: 2, warehouseId: kidsWh }])
    expect(res.status).toBe(201)
    expect(await whStock(kidsWh, sharedVariant)).toBe(1)
    expect(await whStock(menWh, sharedVariant)).toBe(0)
  })
  it('33) explicit warehouse short stock rejected even if other warehouse has it', async () => {
    await buy([{ variantId: sharedVariant, quantity: 10, unitCost: 40, warehouseId: menWh }])
    const res = await sell([{ variantId: sharedVariant, quantity: 5, warehouseId: kidsWh }])
    expect(res.status).toBe(409)
    expect(await whStock(kidsWh, sharedVariant)).toBe(1)
    expect(await whStock(menWh, sharedVariant)).toBe(10)
  })
  it('34) selling directly from storage warehouse rejected', async () => {
    const v = await makeVariant({ qty: 5, warehouseId: storageWh })
    const res = await sell([{ variantId: v, quantity: 1, warehouseId: storageWh }])
    expect(res.status).toBe(409)
    expect(await whStock(storageWh, v)).toBe(5)
  })
  it('35) auto allocation ignores storage-only stock', async () => {
    const v = await makeVariant({ qty: 5, warehouseId: storageWh })
    const res = await sell([{ variantId: v, quantity: 1 }])
    expect(res.status).toBe(409)
    expect(await branchStock(v)).toBe(5)
  })
  it('36) insufficient total rejects whole invoice atomically', async () => {
    const beforeMen = await whStock(menWh, menVariant)
    const res = await sell([
      { variantId: menVariant, quantity: 1 },
      { variantId: kidsVariant, quantity: 9999 },
    ])
    expect(res.status).toBe(409)
    expect(await whStock(menWh, menVariant)).toBe(beforeMen)
  })
  it('37) draft sale records warehouse without deducting', async () => {
    const before = await whStock(menWh, menVariant)
    const res = await call('POST', '/api/sales', {
      items: [{ variantId: menVariant, quantity: 2, warehouseId: menWh }],
      status: 'draft', paymentMethod: 'cash', paid: 0,
    })
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    expect(await whStock(menWh, menVariant)).toBe(before)
    expect(res.data.items[0].warehouseId).toBe(menWh)
  })
  it('38) sale return goes back to the original warehouse', async () => {
    const sale = await sell([{ variantId: kidsVariant, quantity: 2, warehouseId: kidsWh }])
    expect(sale.status).toBe(201)
    const beforeKids = await whStock(kidsWh, kidsVariant)
    const beforeMen = await whStock(menWh, kidsVariant)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: sale.data.id,
      items: [{ saleItemId: sale.data.items[0].id, quantity: 2 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    expect(await whStock(kidsWh, kidsVariant)).toBe(beforeKids + 2)
    expect(await whStock(menWh, kidsVariant)).toBe(beforeMen)
  })
  it('39) purchase return deducts from its own warehouse', async () => {
    const v = await makeVariant({ qty: 0, cost: 20, sell: 50 })
    const purchase = await buy([{ variantId: v, quantity: 10, unitCost: 20, warehouseId: kidsWh }])
    expect(purchase.status).toBe(201)
    const detail = (await call('GET', '/api/purchases')).data.items
      .find((p: any) => p.id === purchase.data.id)
    const ret = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.data.id,
      items: [{ purchaseItemId: detail.items[0].id, quantity: 4 }],
    })
    expect(ret.status, JSON.stringify(ret.data)).toBe(201)
    expect(await whStock(kidsWh, v)).toBe(6)
    expect(await whStock(menWh, v)).toBe(0)
  })
  it('40) purchase return short in its warehouse rejected', async () => {
    const v = await makeVariant({ qty: 0, cost: 20, sell: 50 })
    const purchase = await buy([{ variantId: v, quantity: 5, unitCost: 20, warehouseId: kidsWh }])
    await sell([{ variantId: v, quantity: 5, warehouseId: kidsWh }])
    const detail = (await call('GET', '/api/purchases')).data.items
      .find((p: any) => p.id === purchase.data.id)
    const ret = await call('POST', '/api/purchase-returns', {
      purchaseId: purchase.data.id,
      items: [{ purchaseItemId: detail.items[0].id, quantity: 1 }],
    })
    expect(ret.status).toBe(409)
  })
  it('41) purchase void pulls stock from each line warehouse', async () => {
    const v = await makeVariant({ qty: 0, cost: 20, sell: 50 })
    const purchase = await buy([
      { variantId: v, quantity: 3, unitCost: 20, warehouseId: menWh },
      { variantId: v, quantity: 2, unitCost: 20, warehouseId: kidsWh },
    ])
    expect(purchase.status).toBe(201)
    // Voiding requires the explicit action (review #2): a bare PATCH used
    // to cancel the invoice.
    const voided = await call('PATCH', `/api/purchases/${purchase.data.id}`, { action: 'void' })
    expect(voided.status, JSON.stringify(voided.data)).toBe(200)
    expect(await whStock(menWh, v)).toBe(0)
    expect(await whStock(kidsWh, v)).toBe(0)
  })
  it('42) sale void restocks each warehouse', async () => {
    const sale = await sell([
      { variantId: menVariant, quantity: 1 },
      { variantId: kidsVariant, quantity: 1 },
    ])
    expect(sale.status).toBe(201)
    const beforeMen = await whStock(menWh, menVariant)
    const beforeKids = await whStock(kidsWh, kidsVariant)
    const voided = await call('PATCH', `/api/sales/${sale.data.id}`, { action: 'void' })
    expect(voided.status, JSON.stringify(voided.data)).toBe(200)
    expect(await whStock(menWh, menVariant)).toBe(beforeMen + 1)
    expect(await whStock(kidsWh, kidsVariant)).toBe(beforeKids + 1)
  })
  it('43) sale edit re-allocates from warehouses', async () => {
    const sale = await sell([{ variantId: sharedVariant, quantity: 2, warehouseId: menWh }], { customerId })
    expect(sale.status).toBe(201)
    const beforeMen = await whStock(menWh, sharedVariant)
    const edited = await call('PATCH', `/api/sales/${sale.data.id}`, {
      action: 'edit',
      items: [{ variantId: sharedVariant, quantity: 3, price: 90, warehouseId: menWh }],
    })
    expect(edited.status, JSON.stringify(edited.data)).toBe(200)
    expect(await whStock(menWh, sharedVariant)).toBe(beforeMen - 1)
  })
  it('44) dozen piece cost keeps 4 decimals', async () => {
    const v = await makeVariant({ qty: 0, cost: 0, sell: 20 })
    const purchase = await buy([{
      variantId: v, quantity: 12, unitCost: 100, unitFactor: 12,
      enteredQuantity: 1, unit: 'dozen', warehouseId: menWh,
    }])
    expect(purchase.status, JSON.stringify(purchase.data)).toBe(201)
    expect(purchase.data.items[0].unitCost).toBeCloseTo(8.3333, 4)
  })
})

// ---- 45-60: transfers ------------------------------------------------------
describe('transfers move capital without profit', () => {
  it('45) immediate transfer inside one branch (kids -> men)', async () => {
    const beforeKids = await whStock(kidsWh, kidsVariant)
    const beforeMen = await whStock(menWh, kidsVariant)
    const res = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: kidsWh, toWarehouseId: menWh,
      items: [{ variantId: kidsVariant, quantity: 4 }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    expect(res.data.status).toBe('completed')
    expect(await whStock(kidsWh, kidsVariant)).toBe(beforeKids - 4)
    expect(await whStock(menWh, kidsVariant)).toBe(beforeMen + 4)
    expect(await branchStock(kidsVariant)).toBe(beforeKids + beforeMen)
  })
  it('46) transfer shifts capital, creates no profit', async () => {
    const reportBefore = (await call('GET', '/api/reports/warehouses')).data
    const res = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: kidsWh,
      items: [{ variantId: menVariant, quantity: 2 }],
    })
    expect(res.status).toBe(201)
    const reportAfter = (await call('GET', '/api/reports/warehouses')).data
    expect(reportAfter.totals.costValue).toBe(reportBefore.totals.costValue)
    expect(reportAfter.totals.grossProfit).toBe(reportBefore.totals.grossProfit)
    expect(reportAfter.totals.netSales).toBe(reportBefore.totals.netSales)
  })
  it('47) transfer short in source rejected, nothing moves', async () => {
    const before = await whStock(storageWh, menVariant)
    const res = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: storageWh, toWarehouseId: menWh,
      items: [{ variantId: menVariant, quantity: 999 }],
    })
    expect(res.status).toBe(409)
    expect(await whStock(storageWh, menVariant)).toBe(before)
  })
  it('48) transfer to same warehouse rejected', async () => {
    const res = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: menWh,
      items: [{ variantId: menVariant, quantity: 1 }],
    })
    expect(res.status).toBe(400)
  })
  let draftTransfer = ''
  it('49) draft transfer moves no stock', async () => {
    const before = await whStock(menWh, menVariant)
    const res = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: kidsWh, status: 'draft',
      items: [{ variantId: menVariant, quantity: 3 }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    draftTransfer = res.data.id
    expect(await whStock(menWh, menVariant)).toBe(before)
  })
  it('50) approve keeps stock in place', async () => {
    const before = await whStock(menWh, menVariant)
    const res = await call('PATCH', `/api/stock-transfers/${draftTransfer}`, { action: 'approve' })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(res.data.status).toBe('approved')
    expect(await whStock(menWh, menVariant)).toBe(before)
  })
  it('51) ship deducts source only (goods in transit)', async () => {
    const beforeMen = await whStock(menWh, menVariant)
    const beforeKids = await whStock(kidsWh, menVariant)
    const res = await call('PATCH', `/api/stock-transfers/${draftTransfer}`, { action: 'ship' })
    expect(res.status).toBe(200)
    expect(await whStock(menWh, menVariant)).toBe(beforeMen - 3)
    expect(await whStock(kidsWh, menVariant)).toBe(beforeKids)
  })
  it('52) receive adds destination and completes', async () => {
    const beforeKids = await whStock(kidsWh, menVariant)
    const res = await call('PATCH', `/api/stock-transfers/${draftTransfer}`, { action: 'receive' })
    expect(res.status).toBe(200)
    expect(res.data.status).toBe('completed')
    expect(await whStock(kidsWh, menVariant)).toBe(beforeKids + 3)
  })
  it('53) partial receipt records the shortage', async () => {
    const created = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: kidsWh, status: 'draft',
      items: [{ variantId: menVariant, quantity: 5 }],
    })
    const beforeKids = await whStock(kidsWh, menVariant)
    const res = await call('PATCH', `/api/stock-transfers/${created.data.id}`, {
      action: 'receive',
      items: [{ variantId: menVariant, receivedQuantity: 3 }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(await whStock(kidsWh, menVariant)).toBe(beforeKids + 3)
    const detail = (await call('GET', `/api/stock-transfers/${created.data.id}`)).data
    expect(detail.items[0].receivedQuantity).toBe(3)
    expect(detail.items[0].quantity).toBe(5)
  })
  it('54) receiving more than transferred rejected', async () => {
    const created = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: kidsWh, status: 'draft',
      items: [{ variantId: menVariant, quantity: 1 }],
    })
    const res = await call('PATCH', `/api/stock-transfers/${created.data.id}`, {
      action: 'receive', items: [{ variantId: menVariant, receivedQuantity: 2 }],
    })
    expect(res.status).toBe(409)
    await call('PATCH', `/api/stock-transfers/${created.data.id}`, { action: 'cancel' })
  })
  it('55) cancel draft moves nothing', async () => {
    const created = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: kidsWh, status: 'draft',
      items: [{ variantId: menVariant, quantity: 1 }],
    })
    const before = await whStock(menWh, menVariant)
    const res = await call('PATCH', `/api/stock-transfers/${created.data.id}`, { action: 'cancel' })
    expect(res.status).toBe(200)
    expect(await whStock(menWh, menVariant)).toBe(before)
  })
  it('56) cancel shipped returns goods to source', async () => {
    const created = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: kidsWh, status: 'draft',
      items: [{ variantId: menVariant, quantity: 2 }],
    })
    await call('PATCH', `/api/stock-transfers/${created.data.id}`, { action: 'ship' })
    const shippedQty = await whStock(menWh, menVariant)
    const res = await call('PATCH', `/api/stock-transfers/${created.data.id}`, { action: 'cancel' })
    expect(res.status).toBe(200)
    expect(await whStock(menWh, menVariant)).toBe(shippedQty + 2)
  })
  it('57) transfer between branches warehouse to warehouse', async () => {
    const otherWh = (await call('GET', `/api/warehouses?branchId=${branch2Id}`)).data.items[0].id
    const before = await whStock(menWh, menVariant)
    const res = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: otherWh,
      items: [{ variantId: menVariant, quantity: 2 }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    expect(await whStock(menWh, menVariant)).toBe(before - 2)
    expect(await whStock(otherWh, menVariant)).toBe(2)
    expect(await branchStock(menVariant, branch2Id)).toBe(2)
  })
  it('58) transfer idempotency: same key same payload replays', async () => {
    const payload = {
      fromWarehouseId: menWh, toWarehouseId: kidsWh,
      items: [{ variantId: menVariant, quantity: 1 }],
      idempotencyKey: 'wh-transfer-58',
    }
    const a = await call('POST', '/api/stock-transfers', payload)
    const before = await whStock(menWh, menVariant)
    const b = await call('POST', '/api/stock-transfers', payload)
    expect(a.status).toBe(201)
    expect(b.status).toBe(200)
    expect(b.data.id).toBe(a.data.id)
    expect(await whStock(menWh, menVariant)).toBe(before)
  })
  it('59) transfer idempotency: same key different payload conflicts', async () => {
    const res = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: kidsWh,
      items: [{ variantId: menVariant, quantity: 2 }],
      idempotencyKey: 'wh-transfer-58',
    })
    expect(res.status).toBe(409)
  })
  it('60) legacy branch-to-branch transfer still works', async () => {
    const res = await call('POST', '/api/stock-transfers', {
      fromBranchId: branchId, toBranchId: branch2Id,
      items: [{ variantId: kidsVariant, quantity: 1 }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    expect(res.data.fromWarehouseId).toBe(menWh)
  })
})

// ---- 61-72: stocktake ------------------------------------------------------
describe('stocktake is per warehouse and never zeroes uncounted', () => {
  it('61) stocktake men warehouse leaves kids untouched', async () => {
    const kidsBefore = await whStock(kidsWh, kidsVariant)
    const menQty = await whStock(menWh, menVariant)
    const res = await call('POST', '/api/stock-adjustments', {
      warehouseId: menWh,
      items: [{ variantId: menVariant, actualQuantity: menQty - 2, expectedQuantity: menQty, reason: 'تالف' }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(await whStock(menWh, menVariant)).toBe(menQty - 2)
    expect(await whStock(kidsWh, kidsVariant)).toBe(kidsBefore)
  })
  it('62) uncounted variants are not zeroed', async () => {
    const sharedBefore = await whStock(menWh, sharedVariant)
    const menQty = await whStock(menWh, menVariant)
    const res = await call('POST', '/api/stock-adjustments', {
      warehouseId: menWh,
      items: [{ variantId: menVariant, actualQuantity: menQty, expectedQuantity: menQty }],
    })
    expect(res.status).toBe(200)
    expect(await whStock(menWh, sharedVariant)).toBe(sharedBefore)
  })
  let sessionId = ''
  it('63) draft stocktake session snapshots expected quantities', async () => {
    const res = await call('POST', `/api/warehouses/${kidsWh}/stocktakes`, {})
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    sessionId = res.data.id
    const detail = (await call('GET', `/api/warehouse-stocktakes/${sessionId}`)).data
    const kidsItem = detail.items.find((i: any) => i.variantId === kidsVariant)
    expect(kidsItem.expectedQuantity).toBe(await whStock(kidsWh, kidsVariant))
    expect(kidsItem.countedQuantity).toBeNull()
  })
  it('64) autosave counted quantities', async () => {
    const expected = await whStock(kidsWh, kidsVariant)
    const res = await call('PATCH', `/api/warehouse-stocktakes/${sessionId}/items`, {
      items: [{ variantId: kidsVariant, countedQuantity: expected - 1, reason: 'نقص' }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(await whStock(kidsWh, kidsVariant)).toBe(expected)
  })
  it('65) complete applies counted only, uncounted untouched', async () => {
    const expected = await whStock(kidsWh, kidsVariant)
    const sharedBefore = await whStock(kidsWh, sharedVariant)
    const res = await call('POST', `/api/warehouse-stocktakes/${sessionId}/complete`, {})
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(await whStock(kidsWh, kidsVariant)).toBe(expected - 1)
    expect(await whStock(kidsWh, sharedVariant)).toBe(sharedBefore)
  })
  it('66) completing a completed stocktake rejected', async () => {
    const res = await call('POST', `/api/warehouse-stocktakes/${sessionId}/complete`, {})
    expect(res.status).toBe(409)
  })
  it('67) cancel draft stocktake changes nothing', async () => {
    const created = await call('POST', `/api/warehouses/${menWh}/stocktakes`, {})
    const before = await whStock(menWh, menVariant)
    const res = await call('POST', `/api/warehouse-stocktakes/${created.data.id}/cancel`, {})
    expect(res.status).toBe(200)
    expect(await whStock(menWh, menVariant)).toBe(before)
  })
  it('68) stocktake without warehouse in multi-warehouse branch rejected', async () => {
    const menQty = await whStock(menWh, menVariant)
    const res = await call('POST', '/api/stock-adjustments', {
      items: [{ variantId: menVariant, actualQuantity: menQty, expectedQuantity: menQty }],
    })
    expect(res.status).toBe(409)
    expect(res.data.error).toContain('المخزن')
  })
  it('69) stale expected quantity conflicts', async () => {
    const res = await call('POST', '/api/stock-adjustments', {
      warehouseId: menWh,
      items: [{ variantId: menVariant, actualQuantity: 1, expectedQuantity: 9999 }],
    })
    expect(res.status).toBe(409)
  })
  it('70) stocktake history lists sessions with differences', async () => {
    const items = (await call('GET', `/api/warehouses/${kidsWh}/stocktakes`)).data.items
    expect(items.length).toBeGreaterThanOrEqual(1)
    expect(items[0].status).toBe('completed')
    expect(items[0].difference).toBe(-1)
  })
})

// ---- 71-80: online store ---------------------------------------------------
describe('online store reserves from store warehouses only', () => {
  let onlineVariant = ''
  beforeAll(async () => {
    await call('POST', '/api/store-settings', {
      settings: { onlineStoreEnabled: 'true', onlineDeliveryFee: '0' },
    })
    onlineVariant = await makeVariant({ qty: 3, warehouseId: kidsWh, cost: 30, sell: 80, online: true })
    await buy([{ variantId: onlineVariant, quantity: 10, unitCost: 30, warehouseId: storageWh }])
  })
  it('71) catalog availability ignores storage warehouse stock', async () => {
    const res = await call('GET', '/api/shop/warehouse-shop', undefined, false)
    expect(res.status, res.text.slice(0, 200)).toBe(200)
    const product = res.data.products.find((p: any) =>
      p.variants.some((v: any) => v.id === onlineVariant))
    expect(product.variants[0].inStock).toBe(true)
    // 4 in store warehouse = low, not the 14 branch total
    expect(product.variants[0].availability).toBe('low')
  })
  it('72) order reserves from the store warehouse', async () => {
    const res = await call('POST', '/api/shop/warehouse-shop/orders', {
      customerName: 'عميلة', customerPhone: '01009998877', fulfillment: 'delivery',
      city: 'الأقصر', address: 'شارع', items: [{ variantId: onlineVariant, quantity: 3 }],
      idempotencyKey: 'wh-online-72',
    }, false)
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    expect(await whStock(kidsWh, onlineVariant)).toBe(0)
    expect(await reserved(kidsWh, onlineVariant)).toBe(3)
    expect(await whStock(storageWh, onlineVariant)).toBe(10)
  })
  it('73) order beyond store-warehouse stock rejected despite storage', async () => {
    const res = await call('POST', '/api/shop/warehouse-shop/orders', {
      customerName: 'عميلة', customerPhone: '01009998878', fulfillment: 'delivery',
      city: 'الأقصر', address: 'شارع', items: [{ variantId: onlineVariant, quantity: 2 }],
      idempotencyKey: 'wh-online-73',
    }, false)
    expect(res.status).toBe(409)
  })
  it('74) cancel returns reservation to the exact warehouse', async () => {
    const orders = (await call('GET', '/api/online-orders')).data.items
    const order = orders.find((o: any) => o.allocations?.some((a: any) => a.variantId === onlineVariant))
    expect(order.allocations[0].warehouseId).toBe(kidsWh)
    const res = await call('PATCH', `/api/online-orders/${order.id}`, { status: 'cancelled' })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(await whStock(kidsWh, onlineVariant)).toBe(3)
    expect(await reserved(kidsWh, onlineVariant)).toBe(0)
    expect(await whStock(storageWh, onlineVariant)).toBe(10)
  })
  it('75) delivered order sale lines carry the warehouse, reserved cleared', async () => {
    const placed = await call('POST', '/api/shop/warehouse-shop/orders', {
      customerName: 'عميلة', customerPhone: '01009998879', fulfillment: 'delivery',
      city: 'الأقصر', address: 'شارع', items: [{ variantId: onlineVariant, quantity: 2 }],
      idempotencyKey: 'wh-online-75',
    }, false)
    expect(placed.status).toBe(201)
    const order = (await call('GET', '/api/online-orders')).data.items
      .find((o: any) => o.orderNo === placed.data.orderNo)
    let saleId = ''
    for (const st of ['confirmed', 'preparing', 'ready', 'delivered']) {
      const patch = await call('PATCH', `/api/online-orders/${order.id}`, { status: st })
      expect(patch.status, `${st}: ${JSON.stringify(patch.data)}`).toBe(200)
      if (st === 'delivered') saleId = patch.data.saleId
    }
    const detail = (await call('GET', `/api/sales/${saleId}`)).data
    expect(detail.items[0].warehouseId).toBe(kidsWh)
    expect(await reserved(kidsWh, onlineVariant)).toBe(0)
    expect(await whStock(kidsWh, onlineVariant)).toBe(1)
  })
})

// ---- 76-90: accounts, alerts, permissions, lifecycle -----------------------
describe('accounts, alerts and warehouse lifecycle', () => {
  it('76) warehouse expense hits that warehouse accounts only', async () => {
    const before = (await call('GET', `/api/warehouses/${kidsWh}`)).data.accounts
    // Cash sales now book to the drawer, not the treasury (review #2),
    // so a treasury-paid expense needs the explicit overdraft confirm
    // until a drawer->treasury sweep exists.
    const res = await call('POST', '/api/expenses', {
      title: 'نقل بضاعة أطفال', amount: 120, category: 'تشغيل', warehouseId: kidsWh,
      confirmOverdraft: true,
    })
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    const after = (await call('GET', `/api/warehouses/${kidsWh}`)).data.accounts
    expect(after.expenses).toBe(before.expenses + 120)
    expect(after.netProfit).toBe(before.netProfit - 120)
  })
  it('77) warehouse accounts: profit = revenue - COGS', async () => {
    const detail = (await call('GET', `/api/warehouses/${menWh}`)).data
    expect(detail.accounts.grossProfit)
      .toBeCloseTo(detail.accounts.salesRevenue - detail.accounts.salesCogs, 2)
    expect(detail.accounts.currentCapital).toBeGreaterThan(0)
  })
  it('78) movements endpoint shows only that warehouse', async () => {
    const items = (await call('GET', `/api/warehouses/${kidsWh}/movements`)).data.items
    expect(items.length).toBeGreaterThan(0)
    const rows = await db.query(
      'SELECT COUNT(*)::int AS n FROM stock_movements WHERE warehouse_id=$1', [kidsWh])
    expect(items.length).toBeLessThanOrEqual(rows[0].n)
  })
  it('79) inventory endpoint reports stock elsewhere in branch', async () => {
    const items = (await call('GET', `/api/warehouses/${menWh}/inventory`)).data.items
    const shared = items.find((i: any) => i.variantId === sharedVariant)
    expect(shared.otherWarehousesQty).toBeGreaterThanOrEqual(1)
  })
  it('80) low-stock alert suggests transfer from warehouse holding it', async () => {
    const v = await makeVariant({ qty: 1, warehouseId: menWh })
    await buy([{ variantId: v, quantity: 20, unitCost: 50, warehouseId: kidsWh }])
    await call('POST', `/api/warehouses/${menWh}/min-quantity`, { variantId: v, minQuantity: 5 })
    const alerts = (await call('GET', '/api/warehouses/alerts')).data
    const low = alerts.lowStock.find((a: any) => a.variantId === v && a.warehouseId === menWh)
    expect(low).toBeTruthy()
    expect(low.elsewhereName).toBe('أطفال')
    expect(low.elsewhereQty).toBe(20)
  })
  it('81) pending transfer alert', async () => {
    const created = await call('POST', '/api/stock-transfers', {
      fromWarehouseId: menWh, toWarehouseId: kidsWh, status: 'draft',
      items: [{ variantId: menVariant, quantity: 1 }],
    })
    const alerts = (await call('GET', '/api/warehouses/alerts')).data
    expect(alerts.pendingTransfers.some((t: any) => t.id === created.data.id)).toBe(true)
    await call('PATCH', `/api/stock-transfers/${created.data.id}`, { action: 'cancel' })
  })
  it('82) stale stocktake alert for never-counted warehouse', async () => {
    const alerts = (await call('GET', '/api/warehouses/alerts')).data
    expect(alerts.staleStocktakes.some((w: any) => w.warehouseId === storageWh)).toBe(true)
  })
  it('83) per-warehouse min quantity is independent', async () => {
    await call('POST', `/api/warehouses/${kidsWh}/min-quantity`,
      { variantId: sharedVariant, minQuantity: 2 })
    const kidsItems = (await call('GET', `/api/warehouses/${kidsWh}/inventory`)).data.items
    const menItems = (await call('GET', `/api/warehouses/${menWh}/inventory`)).data.items
    expect(kidsItems.find((i: any) => i.variantId === sharedVariant).minQuantity).toBe(2)
    expect(menItems.find((i: any) => i.variantId === sharedVariant).minQuantity).not.toBe(2)
  })
  it('84) deactivating a warehouse with stock rejected', async () => {
    const res = await call('PATCH', `/api/warehouses/${kidsWh}`, { active: false })
    expect(res.status).toBe(409)
  })
  it('85) deleting a warehouse with history rejected', async () => {
    const res = await call('DELETE', `/api/warehouses/${kidsWh}`)
    expect(res.status).toBe(409)
  })
  it('86) empty new warehouse can be deleted', async () => {
    const created = await call('POST', '/api/warehouses', { name: 'مؤقت' })
    expect(created.status).toBe(201)
    const res = await call('DELETE', `/api/warehouses/${created.data.id}`)
    expect(res.status, JSON.stringify(res.data)).toBe(200)
  })
  it('87) rename warehouse keeps its stock', async () => {
    const before = await whStock(storageWh, menVariant)
    const res = await call('PATCH', `/api/warehouses/${storageWh}`, { name: 'تخزين رئيسي' })
    expect(res.status).toBe(200)
    expect(await whStock(storageWh, menVariant)).toBe(before)
    await call('PATCH', `/api/warehouses/${storageWh}`, { name: 'تخزين' })
  })
  it('88) priority change flips auto allocation order', async () => {
    const v = await makeVariant({ qty: 3, warehouseId: menWh })
    await buy([{ variantId: v, quantity: 3, unitCost: 50, warehouseId: kidsWh }])
    await call('PATCH', `/api/warehouses/${kidsWh}`, { priority: 5 })
    const res = await sell([{ variantId: v, quantity: 2 }])
    expect(res.status).toBe(201)
    expect(await whStock(kidsWh, v)).toBe(1)
    expect(await whStock(menWh, v)).toBe(3)
    await call('PATCH', `/api/warehouses/${kidsWh}`, { priority: 20 })
  })
  it('89) allow-negative warehouse can sell below zero explicitly', async () => {
    const created = await call('POST', '/api/warehouses', {
      name: 'سالب مسموح', allowNegative: true, priority: 40,
    })
    const v = await makeVariant({ qty: 1, warehouseId: created.data.id })
    const res = await sell([{ variantId: v, quantity: 3, warehouseId: created.data.id }])
    expect(res.status, JSON.stringify(res.data)).toBe(201)
    expect(await whStock(created.data.id, v)).toBe(-2)
    await buy([{ variantId: v, quantity: 2, unitCost: 50, warehouseId: created.data.id }])
    await call('PATCH', `/api/warehouses/${created.data.id}`, { active: false })
  })
  it('90) cashier cannot create warehouses and sees no cost', async () => {
    const managerCookie = cookie
    const user = await call('POST', '/api/users', {
      name: 'كاشير مخازن', username: 'whcashier', role: 'cashier', pin: '246810', branchId,
    })
    expect([200, 201]).toContain(user.status)
    await markCredentialUpgraded(db, user.data.id)
    const login = await call('POST', '/api/auth/login', {
      username: 'whcashier', pin: '246810', shopCode,
    }, false)
    expect(login.status, JSON.stringify(login.data)).toBe(200)
    cashierCookie = login.setCookie
    cookie = managerCookie
    const create = await call('POST', '/api/warehouses', { name: 'مخزن كاشير' }, true, cashierCookie)
    expect(create.status).toBe(403)
    const list = await call('GET', '/api/warehouses', undefined, true, cashierCookie)
    expect(list.status).toBe(200)
    expect(list.data.items[0].costValue).toBeUndefined()
    const detail = await call('GET', `/api/warehouses/${menWh}`, undefined, true, cashierCookie)
    expect(detail.status).toBe(403)
  })
})

// ---- 91-100: offline, import, backup, reconciliation -----------------------
describe('offline, import, backup and final reconciliation', () => {
  it('91) offline sale sync allocates across warehouses', async () => {
    const v = await makeVariant({ qty: 2, warehouseId: menWh })
    await buy([{ variantId: v, quantity: 2, unitCost: 50, warehouseId: kidsWh }])
    const res = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'wh-device',
      sales: [{
        idempotencyKey: 'wh-offline-91', createdAt: new Date().toISOString(),
        items: [{ variantId: v, quantity: 3, unitPrice: 100 }],
        paymentMethod: 'cash', paid: 300,
      }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    expect(await whStock(menWh, v)).toBe(0)
    expect(await whStock(kidsWh, v)).toBe(1)
  })
  it('92) manager-approved offline negative lands in first warehouse', async () => {
    const v = await makeVariant({ qty: 1, warehouseId: kidsWh })
    const res = await call('POST', '/api/sync/sales-batch', {
      deviceId: 'wh-device',
      sales: [{
        idempotencyKey: 'wh-offline-92', createdAt: new Date().toISOString(),
        items: [{ variantId: v, quantity: 3, unitPrice: 100 }],
        paymentMethod: 'cash', paid: 300, allowNegativeStock: true,
      }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    const total = await whStock(menWh, v) + await whStock(kidsWh, v)
    expect(total).toBe(-2)
    expect(await branchStock(v)).toBe(-2)
  })
  it('93) excel import lands in the chosen warehouse', async () => {
    const res = await call('POST', '/api/products/import', {
      warehouseId: kidsWh,
      rows: [{
        productName: 'مستورد أطفال', categoryName: 'ملابس', sku: 'IMP-WH-93', size: 'M',
        color: 'أحمر', costPrice: 25, sellPrice: 60, quantity: 7,
      }],
    })
    expect(res.status, JSON.stringify(res.data)).toBe(200)
    const [variant] = await db.query(
      "SELECT id FROM product_variants WHERE sku='IMP-WH-93' AND organization_id=$1", [orgId])
    expect(await whStock(kidsWh, variant.id)).toBe(7)
    expect(await whStock(menWh, variant.id)).toBe(0)
  })
  it('94) import with quantities but no warehouse in multi-warehouse branch rejected', async () => {
    const res = await call('POST', '/api/products/import', {
      rows: [{
        productName: 'مستورد بلا مخزن', categoryName: 'ملابس', sku: 'IMP-WH-94', size: 'M',
        color: 'أحمر', costPrice: 25, sellPrice: 60, quantity: 7,
      }],
    })
    expect(res.status).toBe(409)
  })
  it('95) backup export includes warehouses and their stock', async () => {
    const exported: any = await exportShopData(db, orgId)
    const tables = exported.tables
    expect(tables.warehouses.length).toBeGreaterThanOrEqual(3)
    expect(tables.warehouse_inventory.length).toBeGreaterThan(0)
    expect(tables.sale_items.some((i: any) => i.warehouse_id)).toBe(true)
  })
  it('96) backup restore round-trip preserves warehouse stock', async () => {
    const menBefore = await whStock(menWh, menVariant)
    const kidsBefore = await whStock(kidsWh, kidsVariant)
    const exported: any = await exportShopData(db, orgId)
    const restored = await restoreShopBackup(db, orgId, exported, {
      source: 'upload', platformAdmin: true,
    } as any)
    expect(restored.restored.warehouses).toBeGreaterThanOrEqual(3)
    expect(await whStock(menWh, menVariant)).toBe(menBefore)
    expect(await whStock(kidsWh, kidsVariant)).toBe(kidsBefore)
  })
  it('97) pre-warehouse backup restores and migrates stock to one warehouse', async () => {
    const exported: any = await exportShopData(db, orgId)
    const tables = exported.tables
    // Simulate a backup taken before warehouses existed.
    delete tables.warehouses
    delete tables.warehouse_inventory
    delete tables.warehouse_stocktake_sessions
    delete tables.warehouse_stocktake_items
    for (const t of ['sale_items', 'purchase_items', 'sale_return_items',
      'purchase_return_items', 'stock_movements', 'online_order_allocations', 'expenses']) {
      for (const row of tables[t] ?? []) delete row.warehouse_id
    }
    for (const row of tables.stock_transfers ?? []) {
      delete row.from_warehouse_id; delete row.to_warehouse_id
    }
    for (const row of tables.stock_transfer_items ?? []) {
      delete row.unit_cost; delete row.received_quantity
    }
    const counts = Object.fromEntries(
      Object.entries(tables).map(([k, v]: any) => [k, v.length]))
    const legacy = { format: 'kayan-shop-backup', version: 1,
      organization: exported.organization,
      exportedAt: new Date().toISOString(), counts, tables }
    const checksum = createHash('sha256').update(JSON.stringify(tables)).digest('hex')
    const branchBefore = await branchStock(menVariant)
    await restoreShopBackup(db, orgId, { ...legacy, checksum }, {
      source: 'upload', platformAdmin: true,
    } as any)
    // Branch stock intact and now sitting in exactly one warehouse.
    expect(await branchStock(menVariant)).toBe(branchBefore)
    const rows = await db.query(
      `SELECT wi.quantity FROM warehouse_inventory wi
       JOIN warehouses w ON w.id=wi.warehouse_id
       WHERE w.branch_id=$1 AND wi.variant_id=$2 AND wi.quantity <> 0`,
      [branchId, menVariant])
    expect(rows.reduce((a: number, r: any) => a + Number(r.quantity), 0)).toBe(branchBefore)
  })
  it('98) cross-tenant warehouse id is invisible', async () => {
    const res = await call('GET', '/api/warehouses/00000000-0000-4000-8000-000000000001')
    expect(res.status).toBe(404)
  })
  it('99) branch aggregate equals sum of warehouses for every variant', async () => {
    const drift = await db.query(
      `SELECT bi.variant_id, bi.quantity AS branch_qty,
              COALESCE(SUM(wi.quantity),0) AS wh_qty
       FROM branch_inventory bi
       LEFT JOIN warehouses w ON w.branch_id = bi.branch_id
       LEFT JOIN warehouse_inventory wi
         ON wi.warehouse_id = w.id AND wi.variant_id = bi.variant_id
       GROUP BY bi.branch_id, bi.variant_id, bi.quantity
       HAVING bi.quantity <> COALESCE(SUM(wi.quantity),0)`)
    expect(drift).toEqual([])
  })
  it('100) warehouse report totals reconcile with branch', async () => {
    const report = (await call('GET', '/api/reports/warehouses')).data
    const pieces = report.warehouses.reduce((a: number, w: any) => a + w.pieces, 0)
    expect(report.totals.pieces).toBe(pieces)
    expect(report.totals.netSales).toBe(report.branchNetSales)
    const list = (await call('GET', '/api/warehouses')).data
    expect(list.totals.pieces).toBe(pieces)
  })
})
