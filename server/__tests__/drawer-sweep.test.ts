// Drawer sweep on shift close (Abdullah, 2026-12-26): the seller is
// asked whether money stays in the drawer — usually small change (فكة)
// for the next shift — or everything sweeps to the treasury. The swept
// amount posts drawer-out/treasury-in; the kept float is remembered as
// the next default and never double-counted.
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
let whA = ''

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

async function call(method: string, p: string, body?: any) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie && !cookie) cookie = setCookie.split(';')[0]
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  return { status: res.status, data }
}

const treasury = async () => (await call('GET', '/api/treasury')).data
const openShift = async (openingFloat: number) => {
  const r = await call('POST', '/api/register-sessions', { openingFloat, pin: '135790' })
  expect(r.status, JSON.stringify(r.data)).toBe(201)
  return r.data.id as string
}
const sellCash = async (qty: number, key: string) => {
  const r = await call('POST', '/api/sales', {
    items: [{ variantId, quantity: qty, warehouseId: whA }],
    paymentMethod: 'cash', paid: qty * 100, idempotencyKey: key,
  })
  expect(r.status, JSON.stringify(r.data)).toBe(201)
}
const closeShift = (sessionId: string, closingFloat: number, keepFloat?: number) =>
  call('PATCH', '/api/register-sessions',
    { sessionId, closingFloat, ...(keepFloat === undefined ? {} : { keepFloat }), pin: '135790' })

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort())
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل أ', slug: 'shop-a',
  })
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  branchId = setup.data.user.branch_id
  const cat = await call('POST', '/api/categories', { name: 'ملابس' })
  const product = await call('POST', '/api/products', {
    name: 'بيجامة', categoryId: cat.data.id,
    variants: [{ sku: 'A-001', size: 'L', costPrice: 40, sellPrice: 100, quantity: 100 }],
  })
  expect(product.status, JSON.stringify(product.data)).toBe(201)
  variantId = product.data.variants[0].id
  whA = (await call('GET', '/api/warehouses')).data.items[0].id
}, 60000)

describe('drawer sweep on shift close', () => {
  it('keep فكة: sweeps the rest to treasury, remembers the float', async () => {
    const sid = await openShift(0)
    await sellCash(10, 'sweep-keep-sale') // 1000 cash in drawer
    const before = await treasury()
    const closed = await closeShift(sid, 1000, 150)
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)
    expect(closed.data.report.keepFloat).toBe(150)
    expect(closed.data.report.sweptAmount).toBe(850)
    expect(closed.data.report.difference).toBe(0)
    const after = await treasury()
    expect(after.treasuryNet - before.treasuryNet).toBe(850)
    expect(after.drawerNet).toBe(150) // only the فكة remains
    expect(after.balance).toBe(before.balance) // nothing vanished/doubled
    const rows = await db.query(
      `SELECT account, amount_in, amount_out FROM cash_ledger
       WHERE entry_type='DRAWER_SWEEP' AND reference_id=$1 ORDER BY account`, [sid])
    expect(rows).toHaveLength(2)
    // remembered default for the next shift
    const list = await call('GET', '/api/register-sessions')
    expect(list.data.lastKeepFloat).toBe(150)
  })

  it('next shift opens on the kept فكة and sweeps all when keep=0', async () => {
    const sid = await openShift(150) // the فكة left in the drawer
    await sellCash(5, 'sweep-all-sale') // +500 => 650 actual
    const before = await treasury()
    const closed = await closeShift(sid, 650, 0)
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)
    expect(closed.data.report.keepFloat).toBe(0)
    expect(closed.data.report.sweptAmount).toBe(650)
    const after = await treasury()
    expect(after.treasuryNet - before.treasuryNet).toBe(650)
    expect(after.drawerNet).toBe(0)
    expect(after.balance).toBe(before.balance)
    const list = await call('GET', '/api/register-sessions')
    expect(list.data.lastKeepFloat).toBe(0)
  })

  it('keep larger than the counted drawer is refused, shift stays open', async () => {
    const sid = await openShift(0)
    await sellCash(2, 'sweep-big-sale') // 200
    const bad = await closeShift(sid, 200, 250)
    expect(bad.status).toBe(400)
    expect(bad.data.error).toContain('أكبر من النقد الفعلي')
    const list = await call('GET', '/api/register-sessions')
    expect(list.data.items.find((s: any) => s.id === sid).status).toBe('open')
    // negative / fractional-piastre keep also refused
    expect((await closeShift(sid, 200, -5)).status).toBe(400)
    expect((await closeShift(sid, 200, 10.005)).status).toBe(400)
    // keep == closing sweeps nothing, posts no sweep rows
    const before = await treasury()
    const closed = await closeShift(sid, 200, 200)
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)
    expect(closed.data.report.sweptAmount).toBe(0)
    const after = await treasury()
    expect(after.treasuryNet).toBe(before.treasuryNet)
    expect(after.drawerNet).toBe(200)
    const rows = await db.query(
      `SELECT 1 FROM cash_ledger WHERE entry_type='DRAWER_SWEEP' AND reference_id=$1`, [sid])
    expect(rows).toHaveLength(0)
  })

  it('legacy close without keepFloat does not sweep (old APK behaviour)', async () => {
    const sid = await openShift(200)
    await sellCash(1, 'sweep-legacy-sale') // 300 actual
    const before = await treasury()
    const closed = await closeShift(sid, 300)
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)
    expect(closed.data.report.keepFloat).toBeNull()
    expect(closed.data.report.sweptAmount).toBeNull()
    const after = await treasury()
    expect(after.treasuryNet).toBe(before.treasuryNet)
    expect(after.drawerNet).toBe(before.drawerNet)
  })

  it('POST /:id/close honours keepFloat too', async () => {
    const sid = await openShift(0)
    await sellCash(3, 'sweep-post-sale') // drawer 300 legacy + 300 = 600 net, actual 300 this shift
    const before = await treasury()
    const closed = await call('POST', `/api/register-sessions/${sid}/close`,
      { closingFloat: 300, keepFloat: 100, pin: '135790' })
    expect(closed.status, JSON.stringify(closed.data)).toBe(200)
    expect(closed.data.keepFloat).toBe(100)
    expect(closed.data.sweptAmount).toBe(200)
    const after = await treasury()
    expect(after.treasuryNet - before.treasuryNet).toBe(200)
    expect(after.drawerNet - before.drawerNet).toBe(-200)
    expect(branchId).toBeTruthy()
  })
})
