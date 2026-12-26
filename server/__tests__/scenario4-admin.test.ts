// Scenario-4 admin combinations (login/permissions/subscriptions/branches/
// settings), all new vs rounds 2-3:
//  - legacy (grandfathered) shop must not lose its plan via InstaPay flow
//  - plan-downgrade deferral cannot be bypassed via cancelled/past_due
//    status, and a renewal must not move current_period_start into future
//  - moving a user's primary branch / changing their role mid-shift
//  - non-boolean grant/onboarding flags must not invert intent
//  - user creation: invalid role/branchId must not silently fall back, and
//    a disabled home branch must not block creating a user
//  - settings: non-scalar values and unvalidated loyalty toggle/rate
//  - admin resetting their OWN credential via user management keeps a
//    fresh session; manager credential change cannot keep the same PIN;
//    blanking a user's name is refused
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
let ownerId = ''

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
const login = (username: string, secret: string, code = shopCode) =>
  call('POST', '/api/auth/login', { username, password: secret, shopCode: code }, '')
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
    name: 'المالك', storeName: 'محل سيناريو4', slug: 'scenario4-shop',
  }, '')
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  ownerCookie = setup.cookie
  shopCode = setup.data.organization.shopCode
  orgId = setup.data.organization.id
  ownerId = setup.data.user.id
  branchId = setup.data.user.branch_id
  const b2 = await call('POST', '/api/branches', { code: 'B2', name: 'فرع تاني' })
  expect(b2.status, JSON.stringify(b2.data)).toBe(201)
  branch2Id = b2.data.id
}, 60000)

describe('legacy plan + InstaPay flow', () => {
  it('legacy shop cannot submit, and a queued payment cannot strip legacy on approval', async () => {
    const submit = await call('POST', '/api/billing/instapay',
      { planCode: 'basic', months: 1, proofReference: 'LEGACY-PROOF-1' })
    expect(submit.status, JSON.stringify(submit.data)).toBe(409)
    // A payment queued before the guard existed still must not activate.
    const [pay] = await db.query(
      `INSERT INTO payment_transactions(organization_id, branch_id, provider, purpose,
         plan_code, amount, months, status, proof_reference, submitted_at)
       VALUES ($1,$2,'instapay','subscription','basic',399,1,'pending_review','LEGACY-PROOF-2',now())
       RETURNING id`, [orgId, branchId])
    const approve = await call('PATCH', `/api/admin/subscription-payments/${pay.id}`,
      { action: 'approve' })
    expect(approve.status, JSON.stringify(approve.data)).toBe(409)
    const sub = await call('GET', '/api/subscription')
    expect(sub.data.subscription.planCode).toBe('legacy')
    expect(sub.data.subscription.writable).toBe(true)
    await db.query('DELETE FROM payment_transactions WHERE id=$1', [pay.id])
  })
})

describe('subscription lifecycle: downgrade deferral + renewal start', () => {
  it('cancelled-but-paid period still defers downgrade; renewal keeps period start', async () => {
    const signup = await call('POST', '/api/auth/signup', {
      organizationName: 'محل اشتراك س4', username: 'subowner', pin: '135791',
      password: 'KayanSub2026', name: 'صاحب المحل', slug: 'scenario4-sub',
    }, '')
    expect(signup.status, JSON.stringify(signup.data)).toBe(201)
    const subCookie = signup.cookie
    const subOrg = signup.data.organization.id
    const pay1 = await call('POST', '/api/billing/instapay',
      { planCode: 'basic', months: 1, proofReference: 'S4-DOWN-1' }, subCookie)
    expect(pay1.status, JSON.stringify(pay1.data)).toBe(201)
    // Paid growth period still running, status flipped to cancelled.
    await db.query(
      `UPDATE subscriptions SET plan_code='growth', status='cancelled',
         current_period_start = now() - interval '10 days',
         current_period_end = now() + interval '20 days', trial_ends_at = NULL
       WHERE organization_id=$1`, [subOrg])
    const approveDown = await call('PATCH',
      `/api/admin/subscription-payments/${pay1.data.request.id}`, { action: 'approve' })
    expect(approveDown.status, JSON.stringify(approveDown.data)).toBe(409)
    expect(approveDown.data.code).toBe('PLAN_DOWNGRADE_DEFERRED')

    // Same-plan renewal before period end: start stays in the past,
    // end extends from the old end, trial marker is cleared.
    await db.query(
      `UPDATE subscriptions SET plan_code='basic', status='active',
         trial_ends_at = now() + interval '5 days' WHERE organization_id=$1`, [subOrg])
    const before = (await db.query(
      'SELECT current_period_start, current_period_end FROM subscriptions WHERE organization_id=$1',
      [subOrg]))[0]
    const approve = await call('PATCH',
      `/api/admin/subscription-payments/${pay1.data.request.id}`, { action: 'approve' })
    expect(approve.status, JSON.stringify(approve.data)).toBe(200)
    const after = (await db.query(
      `SELECT current_period_start, current_period_end, trial_ends_at, status
       FROM subscriptions WHERE organization_id=$1`, [subOrg]))[0]
    expect(new Date(after.current_period_start).getTime())
      .toBe(new Date(before.current_period_start).getTime())
    expect(new Date(after.current_period_end).getTime())
      .toBeGreaterThan(new Date(before.current_period_end).getTime())
    expect(after.trial_ends_at).toBeNull()
    expect(after.status).toBe('active')
  })
})

describe('open shift: primary-branch move / role change wait for close', () => {
  it('PATCH branchId or role during an open shift is 409; name edit still works', async () => {
    const cashier = await makeUser('shiftcash', '246810')
    const session = await login('shiftcash', '246810')
    const shift = await call('POST', '/api/register-sessions',
      { pin: '246810', openingFloat: 0 }, session.cookie)
    expect(shift.status, JSON.stringify(shift.data)).toBe(201)

    const move = await call('PATCH', `/api/users/${cashier.id}`, { branchId: branch2Id })
    expect(move.status, JSON.stringify(move.data)).toBe(409)
    const promote = await call('PATCH', `/api/users/${cashier.id}`,
      { role: 'manager', password: 'Promoted2026' })
    expect(promote.status, JSON.stringify(promote.data)).toBe(409)
    const rename = await call('PATCH', `/api/users/${cashier.id}`, { name: 'كاشير الوردية' })
    expect(rename.status, JSON.stringify(rename.data)).toBe(200)

    const close = await call('PATCH', '/api/register-sessions',
      { sessionId: shift.data.id, pin: '246810', closingFloat: 0 }, session.cookie)
    expect(close.status, JSON.stringify(close.data)).toBe(200)
    const moveAfter = await call('PATCH', `/api/users/${cashier.id}`, { branchId: branch2Id })
    expect(moveAfter.status, JSON.stringify(moveAfter.data)).toBe(200)
    expect(moveAfter.data.branch_id).toBe(branch2Id)
  })
})

describe('non-boolean flags cannot invert intent', () => {
  it('grant:"false" does not grant; onboarding "false" does not mark done', async () => {
    const cashier = await makeUser('flagcash', '246811')
    const grant = await call('POST', `/api/users/${cashier.id}/branches`,
      { branchId: branch2Id, grant: 'false' })
    expect(grant.status, JSON.stringify(grant.data)).toBe(400)
    const users = await call('GET', '/api/users')
    const row = users.data.find((u: any) => u.username === 'flagcash')
    expect(row.branchIds).not.toContain(branch2Id)

    const ob = await call('PATCH', '/api/onboarding', { printerTested: 'false' })
    expect(ob.status, JSON.stringify(ob.data)).toBe(400)
    const state = await call('GET', '/api/onboarding')
    expect(state.data.steps.find((s: any) => s.key === 'printer').done).toBe(false)
  })
})

describe('user creation strictness + disabled home branch', () => {
  it('invalid role / branchId are refused instead of silently falling back', async () => {
    const badRole = await call('POST', '/api/users', {
      username: 'badrole', pin: '246812', role: 'superadmin',
      name: 'دور غلط', password: 'BadRole2026', branchId,
    })
    expect(badRole.status, JSON.stringify(badRole.data)).toBe(400)
    const badBranch = await call('POST', '/api/users', {
      username: 'badbranch', pin: '246813', role: 'cashier',
      name: 'فرع غلط', branchId: 'not-a-branch',
    })
    expect(badBranch.status, JSON.stringify(badBranch.data)).toBe(400)
    const users = await call('GET', '/api/users')
    expect(users.data.some((u: any) => u.username === 'badrole')).toBe(false)
    expect(users.data.some((u: any) => u.username === 'badbranch')).toBe(false)
  })

  it('creating a user without branchId works when the admin home branch is disabled', async () => {
    const disable = await call('PATCH', `/api/branches/${branchId}`, { active: false })
    expect(disable.status, JSON.stringify(disable.data)).toBe(200)
    try {
      const created = await call('POST', '/api/users', {
        username: 'fallbackcash', pin: '246814', role: 'cashier', name: 'كاشير بديل',
      })
      expect(created.status, JSON.stringify(created.data)).toBe(201)
      expect(created.data.branch_id).toBe(branch2Id)
    } finally {
      const enable = await call('PATCH', `/api/branches/${branchId}`, { active: true })
      expect(enable.status, JSON.stringify(enable.data)).toBe(200)
    }
  })
})

describe('settings value strictness', () => {
  it('non-scalar values and bad loyalty toggle/rate save nothing', async () => {
    const before = await call('GET', '/api/store-settings')
    const objName = await call('POST', '/api/store-settings',
      { settings: { storeName: { nested: true } } })
    expect(objName.status, JSON.stringify(objName.data)).toBe(400)
    const badToggle = await call('POST', '/api/store-settings',
      { settings: { loyaltyEnabled: 'yes' } })
    expect(badToggle.status, JSON.stringify(badToggle.data)).toBe(400)
    const badRate = await call('POST', '/api/store-settings',
      { settings: { loyaltyRate: 'abc' } })
    expect(badRate.status, JSON.stringify(badRate.data)).toBe(400)
    const after = await call('GET', '/api/store-settings')
    expect(after.data.storeName).toBe(before.data.storeName)
    // Valid loyalty values canonicalize (Arabic digits rate included).
    const ok = await call('POST', '/api/store-settings',
      { settings: { loyaltyEnabled: true, loyaltyRate: '٠٫٠١' } })
    expect(ok.status, JSON.stringify(ok.data)).toBe(200)
    const saved = await call('GET', '/api/store-settings')
    expect(saved.data.loyaltyEnabled).toBe('true')
    expect(Number(saved.data.loyaltyRate)).toBeCloseTo(0.01)
  })
})

describe('credential combinations', () => {
  it('admin resetting their own PIN via user management keeps a fresh session', async () => {
    const other = await login('owner', 'KayanTest2026')
    expect(other.status).toBe(200)
    const patch = await call('PATCH', `/api/users/${ownerId}`, { pin: '975311' })
    expect(patch.status, JSON.stringify(patch.data)).toBe(200)
    expect(patch.cookie).toContain('tayba_session=')
    // Current device continues on the fresh cookie; the other device dies.
    expect((await call('GET', '/api/auth/me', undefined, patch.cookie)).status).toBe(200)
    expect((await call('GET', '/api/auth/me', undefined, other.cookie)).status).toBe(401)
    ownerCookie = patch.cookie
  })

  it('manager credential change cannot keep the same operational PIN', async () => {
    await makeUser('mgrpin', '135792', 'manager', 'ManagerPin2026')
    const session = await login('mgrpin', 'ManagerPin2026')
    expect(session.status).toBe(200)
    const same = await call('POST', '/api/auth/change-credential', {
      currentSecret: 'ManagerPin2026', newPassword: 'ManagerPin2027', newPin: '135792',
    }, session.cookie)
    expect(same.status, JSON.stringify(same.data)).toBe(400)
    const fresh = await call('POST', '/api/auth/change-credential', {
      currentSecret: 'ManagerPin2026', newPassword: 'ManagerPin2027', newPin: '864209',
    }, session.cookie)
    expect(fresh.status, JSON.stringify(fresh.data)).toBe(200)
  })

  it('blanking a user name is refused', async () => {
    const users = await call('GET', '/api/users')
    const target = users.data.find((u: any) => u.username === 'flagcash')
    const patch = await call('PATCH', `/api/users/${target.id}`, { name: '   ' })
    expect(patch.status, JSON.stringify(patch.data)).toBe(400)
    const after = await call('GET', '/api/users')
    expect(after.data.find((u: any) => u.username === 'flagcash').name).toBeTruthy()
  })
})
