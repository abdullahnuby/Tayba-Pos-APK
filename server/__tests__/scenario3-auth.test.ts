// Scenario-3 auth/session/subscription fixes: credential reset must clear
// lockouts, an expired subscription must still let an open shift close
// (wind-down), deactivating a user / revoking their branch grant during an
// open shift is refused, offline sync honours a revoked primary-branch
// grant, and non-boolean `active` / invalid `role` values cannot bypass
// the strict checks (plan-limit reactivation, open-shift branch guard).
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
let orgId = ''
let branchId = ''
let branch2Id = ''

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
  try { data = JSON.parse(text) } catch { /* csv etc */ }
  return { status: res.status, data, text, cookie: setCookie }
}
const login = (username: string, secret: string) =>
  call('POST', '/api/auth/login', { username, password: secret, shopCode }, '')
async function makeUser(username: string, pin: string, role = 'cashier', password?: string) {
  const r = await call('POST', '/api/users', {
    username, pin, role, name: username, branchId,
    ...(password ? { password } : {}),
  })
  expect(r.status, JSON.stringify(r.data)).toBe(201)
  await markCredentialUpgraded(db, r.data.id)
  return r.data
}

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort())
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو3', slug: 'scenario3-shop',
  }, '')
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  ownerCookie = setup.cookie
  shopCode = setup.data.organization.shopCode
  orgId = setup.data.organization.id
  branchId = setup.data.user.branch_id
  const b2 = await call('POST', '/api/branches', { code: 'B2', name: 'فرع تاني' })
  expect(b2.status, JSON.stringify(b2.data)).toBe(201)
  branch2Id = b2.data.id
}, 60000)

describe('admin credential reset clears lockouts', () => {
  it('new operational PIN works after PIN-guessing lock + admin reset', async () => {
    const cashier = await makeUser('cash1', '246810')
    const session = await login('cash1', '246810')
    expect(session.status).toBe(200)
    for (let i = 0; i < 6; i++)
      await call('POST', '/api/register-sessions',
        { pin: '111222', openingFloat: 0 }, session.cookie)
    const reset = await call('PATCH', `/api/users/${cashier.id}`, { pin: '975310' })
    expect(reset.status, JSON.stringify(reset.data)).toBe(200)
    const relogin = await login('cash1', '975310')
    expect(relogin.status, JSON.stringify(relogin.data)).toBe(200)
    // Admin reset re-arms the forced change: restricted until the cashier
    // sets their own PIN, then the new PIN opens/closes the shift.
    expect(relogin.data.user.mustChangeCredential).toBe(true)
    const upgraded = await call('POST', '/api/auth/change-credential',
      { currentSecret: '975310', newPin: '975311' }, relogin.cookie)
    expect(upgraded.status, JSON.stringify(upgraded.data)).toBe(200)
    const shift = await call('POST', '/api/register-sessions',
      { pin: '975311', openingFloat: 0 }, upgraded.cookie)
    expect(shift.status, JSON.stringify(shift.data)).toBe(201)
    const close = await call('PATCH', '/api/register-sessions',
      { sessionId: shift.data.id, pin: '975311', closingFloat: 0 }, upgraded.cookie)
    expect(close.status, JSON.stringify(close.data)).toBe(200)
  })

  it('new manager password works after login lock + admin reset; old one dies', async () => {
    const mgr = await makeUser('mgr1', '135791', 'manager', 'ManagerPass2026')
    for (let i = 0; i < 6; i++) await login('mgr1', 'WrongPass2026')
    expect((await login('mgr1', 'ManagerPass2026')).status).toBe(429)
    const reset = await call('PATCH', `/api/users/${mgr.id}`,
      { password: 'NewManagerPass2027' })
    expect(reset.status, JSON.stringify(reset.data)).toBe(200)
    expect((await login('mgr1', 'ManagerPass2026')).status).toBe(401)
    expect((await login('mgr1', 'NewManagerPass2027')).status).toBe(200)
  })
})

describe('deactivate / revoke during an open shift', () => {
  it('user deactivation and branch-grant revoke wait for shift close', async () => {
    const cashier = await makeUser('cash2', '246811')
    const session = await login('cash2', '246811')
    const shift = await call('POST', '/api/register-sessions',
      { pin: '246811', openingFloat: 100 }, session.cookie)
    expect(shift.status, JSON.stringify(shift.data)).toBe(201)

    const patch = await call('PATCH', `/api/users/${cashier.id}`, { active: false })
    expect(patch.status, JSON.stringify(patch.data)).toBe(409)
    const del = await call('DELETE', `/api/users/${cashier.id}`)
    expect(del.status, JSON.stringify(del.data)).toBe(409)
    const revoke = await call('POST', `/api/users/${cashier.id}/branches`,
      { branchId, grant: false })
    expect(revoke.status, JSON.stringify(revoke.data)).toBe(409)
    // Still able to work and close their own shift.
    expect((await call('GET', '/api/auth/me', undefined, session.cookie)).status).toBe(200)
    const close = await call('PATCH', '/api/register-sessions',
      { sessionId: shift.data.id, pin: '246811', closingFloat: 100 }, session.cookie)
    expect(close.status, JSON.stringify(close.data)).toBe(200)
    // After close, deactivation goes through.
    expect((await call('PATCH', `/api/users/${cashier.id}`, { active: false })).status).toBe(200)
  })
})

describe('subscription expiry during an open shift', () => {
  it('shift close (wind-down) still works; new sales stay 402', async () => {
    await makeUser('cash3', '246812')
    const session = await login('cash3', '246812')
    const shift = await call('POST', '/api/register-sessions',
      { pin: '246812', openingFloat: 50 }, session.cookie)
    expect(shift.status, JSON.stringify(shift.data)).toBe(201)
    await db.query(
      `UPDATE subscriptions SET plan_code='basic', status='expired',
         current_period_end = now() - interval '1 day', trial_ends_at=NULL
       WHERE organization_id=$1`, [orgId])
    try {
      const sale = await call('POST', '/api/sales',
        { items: [{ variantId: branchId, quantity: 1 }] }, session.cookie)
      expect(sale.status).toBe(402)
      const close = await call('PATCH', '/api/register-sessions',
        { sessionId: shift.data.id, pin: '246812', closingFloat: 50 }, session.cookie)
      expect(close.status, JSON.stringify(close.data)).toBe(200)
      expect(close.data.status).toBe('closed')
    } finally {
      await db.query(
        `UPDATE subscriptions SET plan_code='legacy', status='active',
           current_period_end=NULL WHERE organization_id=$1`, [orgId])
    }
  })
})

describe('offline sync + revoked primary-branch grant', () => {
  it('revoked cashier cannot sync a sale into their primary branch', async () => {
    const cat = await call('POST', '/api/categories', { name: 'تصنيف س3' })
    const product = await call('POST', '/api/products', {
      name: 'منتج س3', categoryId: cat.data.id,
      variants: [{ sku: 'S3-1', sellPrice: 100, costPrice: 50, quantity: 5 }],
    })
    expect(product.status, JSON.stringify(product.data)).toBe(201)
    const variantId = product.data.variants[0].id
    const cashier = await makeUser('cash4', '246813')
    const session = await login('cash4', '246813')
    const shift = await call('POST', '/api/register-sessions',
      { pin: '246813', openingFloat: 0 }, session.cookie)
    expect(shift.status, JSON.stringify(shift.data)).toBe(201)
    // Pre-existing revoked state (grant removed while the shift was open).
    await db.query('DELETE FROM user_branches WHERE user_id=$1 AND branch_id=$2',
      [cashier.id, branchId])
    const sync = await call('POST', '/api/sync/sales-batch', {
      deviceId: 's3-device',
      sales: [{
        idempotencyKey: 's3-revoked-1', branchId, shiftId: shift.data.id,
        items: [{ variantId, quantity: 1, unitPrice: 100 }],
        paymentMethod: 'cash', paid: 100, createdAt: new Date().toISOString(),
      }],
    }, session.cookie)
    expect(sync.status, JSON.stringify(sync.data)).toBe(200)
    expect(sync.data.results[0].status).toBe('rejected')
    const stock = await db.query(
      'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
      [branchId, variantId])
    expect(Number(stock[0].quantity)).toBe(5)
  })
})

describe('non-boolean active / invalid role cannot bypass guards', () => {
  it('active:0 does not deactivate a branch; active:"false" does not reactivate a user', async () => {
    const branchPatch = await call('PATCH', `/api/branches/${branch2Id}`, { active: 0 })
    expect(branchPatch.status, JSON.stringify(branchPatch.data)).toBe(400)
    const branches = await call('GET', '/api/branches')
    expect(branches.data.some((b: any) => b.id === branch2Id)).toBe(true)

    const users = await call('GET', '/api/users')
    const cash2 = users.data.find((u: any) => u.username === 'cash2')
    expect(cash2.active).toBe(false)
    const userPatch = await call('PATCH', `/api/users/${cash2.id}`, { active: 'false' })
    expect(userPatch.status, JSON.stringify(userPatch.data)).toBe(400)
    const after = await call('GET', '/api/users')
    expect(after.data.find((u: any) => u.username === 'cash2').active).toBe(false)
  })

  it('invalid role is refused and does not kill the target session', async () => {
    const mgrSession = await login('mgr1', 'NewManagerPass2027')
    expect(mgrSession.status).toBe(200)
    const users = await call('GET', '/api/users')
    const mgr = users.data.find((u: any) => u.username === 'mgr1')
    const patch = await call('PATCH', `/api/users/${mgr.id}`, { role: 'superadmin' })
    expect(patch.status, JSON.stringify(patch.data)).toBe(400)
    expect((await call('GET', '/api/auth/me', undefined, mgrSession.cookie)).status).toBe(200)
    const after = await call('GET', '/api/users')
    expect(after.data.find((u: any) => u.username === 'mgr1').role).toBe('manager')
  })
})
