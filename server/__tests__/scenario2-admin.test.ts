// Scenario-2 admin fixes: expired+must-change deadlock, disabled/revoked
// branch, plan-limit reactivation, platform-admin takeover, atomic
// settings + domain claim, strict report/expense dates + period cap,
// recurring start/end/delete-recreate, closed-shift expense, owner
// contribution delete overdraft, cash-movement idempotency, deferred
// plan downgrade, Drive list pagination + prune exclusion.
// Note: advisory-lock races (concurrent create/domain/cash) need real
// Postgres connections; PGlite is one session, so these tests pin the
// sequential semantics the locks serialize.
import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest, assertValidPeriod, isValidDateOnly } from '../app'
import { listBackupFiles, pruneBackupFiles } from '../drive'
import { markCredentialUpgraded } from './activate-user'
import type { Db } from '../db'

let db: Db
let ownerCookie = ''
let shopCode = ''
let orgId = ''
let ownerId = ''
let branchId = ''
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })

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

async function call(method: string, p: string, body?: any,
    cookie = ownerCookie, headers: Record<string, string> = {}) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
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
const setSub = (plan: string, status: string, periodEnd: string | null) => db.query(
  `UPDATE subscriptions SET plan_code=$2, status=$3, current_period_end=$4,
     trial_ends_at=NULL WHERE organization_id=$1`, [orgId, plan, status, periodEnd])

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort())
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل أدمن', slug: 'admin-shop',
  }, '')
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  ownerCookie = setup.cookie
  shopCode = setup.data.organization.shopCode
  orgId = setup.data.organization.id
  ownerId = setup.data.user.id
  branchId = setup.data.user.branch_id
}, 60000)

afterEach(() => vi.unstubAllGlobals())

describe('strict dates + period cap', () => {
  it('calendar validity, reversed and huge periods', () => {
    expect(isValidDateOnly('2026-02-31')).toBe(false)
    expect(isValidDateOnly('2024-02-29')).toBe(true)
    expect(isValidDateOnly('2026-02-29')).toBe(false)
    expect(() => assertValidPeriod('2026-02-31', '2026-03-01')).toThrow()
    expect(() => assertValidPeriod('2026-12-10', '2026-12-01')).toThrow()
    expect(() => assertValidPeriod('0001-01-01', '9999-12-31')).toThrow()
    expect(() => assertValidPeriod('2026-01-01', '2027-01-01')).not.toThrow() // 366d
    expect(() => assertValidPeriod('2026-01-01', '2027-01-02')).toThrow()
  })
  it('report/export/expense endpoints reject invalid, reversed, huge', async () => {
    for (const p of [
      '/api/reports?from=2026-02-31&to=2026-03-01',
      '/api/reports?from=2026-12-10&to=2026-12-01',
      '/api/reports?from=2020-01-01&to=2026-01-01',
      '/api/reports/pnl?from=garbage&to=2026-01-01',
      '/api/dashboard/stats?from=2020-01-01&to=2026-01-01',
      '/api/sync/report-export?from=2026-02-31&to=2026-03-01',
      '/api/sync/report-export?from=2026-12-10&to=2026-12-01',
      '/api/sync/report-export?from=2020-01-01&to=2026-01-01',
      '/api/expenses?from=2026-02-31&to=2026-03-01',
      '/api/expenses?from=2026-12-10&to=2026-12-01',
      '/api/reports/branches-summary?from=2026-02-31&to=2026-03-01',
    ]) expect((await call('GET', p)).status, p).toBe(400)
    // all-time branches summary (no params) still works
    expect((await call('GET', '/api/reports/branches-summary')).status).toBe(200)
    const bad = await call('POST', '/api/expenses',
      { category: 'x', amount: 10, date: '2026-02-31', paymentMethod: 'card' })
    expect(bad.status).toBe(400)
    const garbage = await call('POST', '/api/expenses',
      { category: 'x', amount: 10, date: 'امبارح', paymentMethod: 'card' })
    expect(garbage.status).toBe(400)
  })
})

describe('expired subscription + forced credential change', () => {
  it('change-credential is reachable while expired, writes stay locked', async () => {
    const mgr = await call('POST', '/api/users', {
      username: 'mgr1', pin: '112233', password: 'ManagerPass2026',
      name: 'مدير', role: 'manager', branchId,
    })
    expect(mgr.status, JSON.stringify(mgr.data)).toBe(201)
    await db.query('UPDATE users SET must_change_password=true WHERE id=$1', [mgr.data.id])
    await setSub('basic', 'active', '2020-01-01T00:00:00Z')
    const session = await login('mgr1', 'ManagerPass2026')
    expect(session.status).toBe(200)
    expect(session.data.user.mustChangeCredential).toBe(true)
    const write = await call('POST', '/api/categories', { name: 'ممنوع' }, session.cookie)
    expect(write.status).toBe(402)
    const changed = await call('POST', '/api/auth/change-credential', {
      currentSecret: 'ManagerPass2026', newPassword: 'ManagerNew2026', newPin: '445566',
    }, session.cookie)
    expect(changed.status, JSON.stringify(changed.data)).toBe(200)
    // Still expired: reads open, writes locked.
    expect((await call('GET', '/api/products', undefined, changed.cookie)).status).toBe(200)
    expect((await call('POST', '/api/categories', { name: 'ممنوع2' }, changed.cookie)).status).toBe(402)
    await setSub('legacy', 'active', null)
  })
})

describe('disabled branch / revoked primary grant', () => {
  it('cashier loses the primary branch on revoke and on disable', async () => {
    const branch2 = await call('POST', '/api/branches', { code: 'B2', name: 'فرع تاني' })
    expect(branch2.status, JSON.stringify(branch2.data)).toBe(201)
    const cashier = await call('POST', '/api/users', {
      username: 'cash1', pin: '246810', name: 'كاشير', role: 'cashier', branchId: branch2.data.id,
    })
    expect(cashier.status).toBe(201)
    await markCredentialUpgraded(db, cashier.data.id)
    const session = await login('cash1', '246810')
    expect(session.status).toBe(200)
    const before = await call('GET', '/api/branches', undefined, session.cookie)
    expect(before.data.map((b: any) => b.id)).toContain(branch2.data.id)
    // Revoke the primary branch grant.
    const revoke = await call('POST', `/api/users/${cashier.data.id}/branches`,
      { branchId: branch2.data.id, grant: false })
    expect(revoke.status).toBe(200)
    const after = await call('GET', '/api/branches', undefined, session.cookie)
    expect(after.data.map((b: any) => b.id)).not.toContain(branch2.data.id)
    expect((await call('GET', `/api/products?branchId=${branch2.data.id}`,
      undefined, session.cookie)).status).toBe(403)
    expect((await call('GET', '/api/register-sessions', undefined, session.cookie)).status).toBe(400)
    // Grant back, then disable the branch: default resolution must drop it.
    await call('POST', `/api/users/${cashier.data.id}/branches`,
      { branchId: branch2.data.id, grant: true })
    expect((await call('PATCH', `/api/branches/${branch2.data.id}`, { active: false })).status).toBe(200)
    expect((await call('GET', '/api/register-sessions', undefined, session.cookie)).status).toBe(400)
    expect((await call('GET', `/api/products?branchId=${branch2.data.id}`,
      undefined, session.cookie)).status).toBe(404)
    expect((await call('PATCH', `/api/branches/${branch2.data.id}`, { active: true })).status).toBe(200)
    ;(globalThis as any).__branch2 = branch2.data.id
    ;(globalThis as any).__cashier = cashier.data.id
  })
})

describe('plan limits: reactivation counts like creation', () => {
  it('branch/user reactivation past the plan is refused', async () => {
    const branch2 = (globalThis as any).__branch2
    await setSub('basic', 'active', new Date(Date.now() + 86400000 * 30).toISOString())
    // basic = 1 branch; main + branch2 active already. Disable + reactivate.
    expect((await call('PATCH', `/api/branches/${branch2}`, { active: false })).status).toBe(200)
    const reactivate = await call('PATCH', `/api/branches/${branch2}`, { active: true })
    expect(reactivate.status).toBe(403)
    expect(reactivate.data.code).toBe('PLAN_LIMIT')
    // basic = 5 users; owner+mgr1+cash1 = 3. Fill to 5, swap, reactivate.
    const u4 = await call('POST', '/api/users',
      { username: 'u4', pin: '111222', name: 'رابع', role: 'cashier', branchId })
    const u5 = await call('POST', '/api/users',
      { username: 'u5', pin: '111333', name: 'خامس', role: 'cashier', branchId })
    expect(u4.status).toBe(201); expect(u5.status).toBe(201)
    expect((await call('POST', '/api/users',
      { username: 'u6', pin: '111444', name: 'سادس', role: 'cashier', branchId })).status).toBe(403)
    expect((await call('DELETE', `/api/users/${u5.data.id}`)).status).toBe(200)
    const u6 = await call('POST', '/api/users',
      { username: 'u6', pin: '111444', name: 'سادس', role: 'cashier', branchId })
    expect(u6.status).toBe(201)
    const back = await call('PATCH', `/api/users/${u5.data.id}`, { active: true })
    expect(back.status).toBe(403)
    expect(back.data.code).toBe('PLAN_LIMIT')
    await setSub('legacy', 'active', null)
    expect((await call('PATCH', `/api/branches/${branch2}`, { active: true })).status).toBe(200)
  })
})

describe('platform admin takeover', () => {
  it('a shop admin cannot reset/demote/delete/revoke the platform admin', async () => {
    const admin2 = await call('POST', '/api/users', {
      username: 'admin2', pin: '998877', password: 'AdminTwo2026',
      name: 'أدمن محل', role: 'admin', branchId,
    })
    expect(admin2.status, JSON.stringify(admin2.data)).toBe(201)
    await markCredentialUpgraded(db, admin2.data.id)
    const session = await login('admin2', 'AdminTwo2026')
    expect(session.status).toBe(200)
    expect((await call('PATCH', `/api/users/${ownerId}`,
      { password: 'TakenOver2026', pin: '000111' }, session.cookie)).status).toBe(403)
    expect((await call('PATCH', `/api/users/${ownerId}`,
      { role: 'cashier' }, session.cookie)).status).toBe(403)
    expect((await call('DELETE', `/api/users/${ownerId}`, undefined, session.cookie)).status).toBe(403)
    expect((await call('POST', `/api/users/${ownerId}/branches`,
      { branchId, grant: false }, session.cookie)).status).toBe(403)
    // Owner credentials untouched.
    expect((await login('owner', 'KayanTest2026')).status).toBe(200)
  })
})

describe('settings atomicity + domain claim', () => {
  it('a bad late key saves nothing; www/bare domain is one claim', async () => {
    const before = await call('GET', '/api/store-settings')
    const bad = await call('POST', '/api/store-settings',
      { storeName: 'اسم ما يتحفظش', onlineStoreDomain: 'bad domain!' })
    expect(bad.status).toBe(400)
    const after = await call('GET', '/api/store-settings')
    expect(after.data.storeName).toBe(before.data.storeName)
    const other = await call('POST', '/api/auth/signup', {
      organizationName: 'محل تاني', username: 'other1', pin: '121212',
      password: 'OtherShop2026', name: 'تاني',
    }, '')
    expect(other.status, JSON.stringify(other.data)).toBe(201)
    expect((await call('POST', '/api/store-settings',
      { onlineStoreDomain: 'www.claimed-shop.example.com' }, other.cookie)).status).toBe(200)
    const clash = await call('POST', '/api/store-settings',
      { storeName: 'اسم ما يتحفظش٢', onlineStoreDomain: 'claimed-shop.example.com' })
    expect(clash.status).toBe(409)
    expect((await call('GET', '/api/store-settings')).data.storeName).toBe(before.data.storeName)
  })
})

describe('recurring expenses: start day, end_date, delete/recreate', () => {
  const countCat = async (cat: string) => Number((await db.query(
    'SELECT COUNT(*)::int AS n FROM expenses WHERE branch_id=$1 AND category=$2',
    [branchId, cat]))[0].n)
  it('end_date in the past posts nothing; invalid dates refused', async () => {
    const bad = await call('POST', '/api/recurring-expenses', {
      name: 'x', category: 'ثابت-غلط', amount: 10, dayOfMonth: 1,
      startDate: '2026-02-31', paymentMethod: 'card',
    })
    expect(bad.status).toBe(400)
    const ended = await call('POST', '/api/recurring-expenses', {
      name: 'منتهي', category: 'ثابت-منتهي', amount: 10, dayOfMonth: 1,
      startDate: '2020-01-01', endDate: '2020-06-30', paymentMethod: 'card',
    })
    expect(ended.status, JSON.stringify(ended.data)).toBe(201)
    expect(ended.data.generated).toBe(0)
    expect(await countCat('ثابت-منتهي')).toBe(0)
    const reversed = await call('POST', '/api/recurring-expenses', {
      name: 'x', category: 'ثابت-معكوس', amount: 10, dayOfMonth: 1,
      startDate: today, endDate: '2020-01-01', paymentMethod: 'card',
    })
    expect(reversed.status).toBe(400)
  })
  it('first period posts on start date, not backdated to day_of_month', async () => {
    const r = await call('POST', '/api/recurring-expenses', {
      name: 'إيجار جديد', category: 'ثابت-بدء', amount: 10, dayOfMonth: 1,
      startDate: today, paymentMethod: 'card',
    })
    expect(r.status, JSON.stringify(r.data)).toBe(201)
    expect(r.data.generated).toBe(1)
    const rows = await db.query(
      'SELECT legacy_date FROM expenses WHERE branch_id=$1 AND category=$2', [branchId, 'ثابت-بدء'])
    expect(String(rows[0].legacy_date).slice(0, 10)).toBe(today)
    ;(globalThis as any).__recurring = r.data.id
  })
  it('delete definition + recreate same month does not double-post', async () => {
    const id = (globalThis as any).__recurring
    expect((await call('DELETE', `/api/recurring-expenses/${id}`)).status).toBe(200)
    const again = await call('POST', '/api/recurring-expenses', {
      name: 'إيجار جديد', category: 'ثابت-بدء', amount: 10, dayOfMonth: 1,
      startDate: today, paymentMethod: 'card',
    })
    expect(again.status).toBe(201)
    expect(again.data.generated).toBe(0)
    expect(await countCat('ثابت-بدء')).toBe(1)
  })
  it('deleting the generated expense does not re-post it', async () => {
    const exp = (await db.query(
      'SELECT id FROM expenses WHERE branch_id=$1 AND category=$2', [branchId, 'ثابت-بدء']))[0]
    expect((await call('DELETE', `/api/expenses/${exp.id}`)).status).toBe(200)
    const gen = await call('POST', '/api/recurring-expenses/generate-due', {})
    expect(gen.status).toBe(200)
    expect(await countCat('ثابت-بدء')).toBe(0)
  })
})

describe('cash movement idempotency + closed-shift expense', () => {
  it('LIKE wildcards in keys are literal; duplicates exact; mismatch 409', async () => {
    const open = await call('POST', '/api/register-sessions', { openingFloat: 1000, pin: '135790' })
    expect(open.status, JSON.stringify(open.data)).toBe(201)
    const sessionId = open.data.id
    const first = await call('POST', '/api/cash-movements',
      { registerSessionId: sessionId, direction: 'in', amount: 50, category: 'تسوية' },
      ownerCookie, { 'Idempotency-Key': 'a%b' })
    expect(first.status, JSON.stringify(first.data)).toBe(201)
    const wildcardTwin = await call('POST', '/api/cash-movements',
      { registerSessionId: sessionId, direction: 'in', amount: 50, category: 'تسوية' },
      ownerCookie, { 'Idempotency-Key': 'aXb' })
    expect(wildcardTwin.status).toBe(201)
    expect(wildcardTwin.data.duplicate).toBeUndefined()
    expect(wildcardTwin.data.id).not.toBe(first.data.id)
    const retry = await call('POST', '/api/cash-movements',
      { registerSessionId: sessionId, direction: 'in', amount: 50, category: 'تسوية' },
      ownerCookie, { 'Idempotency-Key': 'a%b' })
    expect(retry.data.duplicate).toBe(true)
    expect(retry.data.id).toBe(first.data.id)
    const mismatch = await call('POST', '/api/cash-movements',
      { registerSessionId: sessionId, direction: 'in', amount: 999, category: 'تسوية' },
      ownerCookie, { 'Idempotency-Key': 'a%b' })
    expect(mismatch.status).toBe(409)
    ;(globalThis as any).__session = sessionId
  })
  it('expense of a closed shift cannot be edited or deleted', async () => {
    const sessionId = (globalThis as any).__session
    const exp = await call('POST', '/api/expenses', {
      category: 'مصروف وردية', amount: 20, date: today,
      expenseType: 'shift', paymentMethod: 'cash',
    })
    expect(exp.status, JSON.stringify(exp.data)).toBe(201)
    const badDate = await call('PATCH', `/api/expenses/${exp.data.id}`, { date: '2026-02-31' })
    expect(badDate.status).toBe(400)
    const close = await call('PATCH', '/api/register-sessions',
      { sessionId, pin: '135790', closingFloat: 1080 })
    expect(close.status, JSON.stringify(close.data)).toBe(200)
    expect((await call('PATCH', `/api/expenses/${exp.data.id}`, { amount: 25 })).status).toBe(409)
    expect((await call('DELETE', `/api/expenses/${exp.data.id}`)).status).toBe(409)
  })
})

describe('owner contribution delete overdraft', () => {
  it('deleting a spent contribution needs explicit confirmation', async () => {
    const contribution = await call('POST', '/api/owner-transactions',
      { type: 'contribution', amount: 500, date: today, paymentMethod: 'cash' })
    expect(contribution.status, JSON.stringify(contribution.data)).toBe(201)
    const treasury = await call('GET', '/api/treasury')
    const spend = Math.max(1, Math.round(treasury.data.treasuryNet - 100))
    const exp = await call('POST', '/api/expenses', {
      category: 'صرف الخزنة', amount: spend, date: today,
      paymentMethod: 'cash', confirmOverdraft: true,
    })
    expect(exp.status, JSON.stringify(exp.data)).toBe(201)
    const del = await call('DELETE', `/api/owner-transactions/${contribution.data.id}`, {})
    expect(del.status).toBe(409)
    expect(del.data.code).toBe('CASH_OVERDRAFT_CONFIRM')
    const confirmed = await call('DELETE', `/api/owner-transactions/${contribution.data.id}`,
      { confirmOverdraft: true })
    expect(confirmed.status).toBe(200)
    expect(confirmed.data.overdraft).toBeGreaterThan(0)
  })
})

describe('plan downgrade during a paid period', () => {
  it('approval is deferred until the paid period ends', async () => {
    await setSub('growth', 'active', new Date(Date.now() + 86400000 * 30).toISOString())
    const submit = await call('POST', '/api/billing/instapay', {
      planCode: 'basic', months: 1, proofReference: 'DOWNGRADE1', senderName: 'المالك',
    })
    expect(submit.status, JSON.stringify(submit.data)).toBe(201)
    const paymentId = submit.data.request.id
    const approve = await call('PATCH', `/api/admin/subscription-payments/${paymentId}`,
      { action: 'approve' })
    expect(approve.status).toBe(409)
    expect(approve.data.code).toBe('PLAN_DOWNGRADE_DEFERRED')
    const sub = (await db.query(
      'SELECT plan_code FROM subscriptions WHERE organization_id=$1', [orgId]))[0]
    expect(sub.plan_code).toBe('growth')
    const payment = (await db.query(
      'SELECT status FROM payment_transactions WHERE id=$1', [paymentId]))[0]
    expect(payment.status).toBe('pending_review')
    await setSub('growth', 'active', '2020-01-01T00:00:00Z')
    const after = await call('PATCH', `/api/admin/subscription-payments/${paymentId}`,
      { action: 'approve' })
    expect(after.status, JSON.stringify(after.data)).toBe(200)
    const sub2 = (await db.query(
      'SELECT plan_code FROM subscriptions WHERE organization_id=$1', [orgId]))[0]
    expect(sub2.plan_code).toBe('basic')
    await setSub('legacy', 'active', null)
  })
})

describe('Drive backup list pagination + prune', () => {
  it('lists past 100 and prune never trashes the excluded oldest', async () => {
    const files = Array.from({ length: 105 }, (_, i) => ({
      id: `f${i}`, name: `kayan-backup-${i}.json.gz`, size: '10',
      createdTime: new Date(Date.now() - i * 1000).toISOString(),
    }))
    const trashed: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: any = {}) => {
      if (init.method === 'PATCH') {
        trashed.push(decodeURIComponent(String(url).split('/').pop()!))
        return { ok: true, status: 200, json: async () => ({}) }
      }
      const token = new URL(String(url)).searchParams.get('pageToken')
      const page = token ? files.slice(100) : files.slice(0, 100)
      return { ok: true, status: 200, json: async () => ({
        files: page, ...(token ? {} : { nextPageToken: 'page2' }) }) }
    })
    const listed = await listBackupFiles('token', 'folder')
    expect(listed).toHaveLength(105)
    expect(listed[104].id).toBe('f104')
    const pruned = await pruneBackupFiles('token', 'folder', 14, 'f104')
    expect(pruned).toBe(90)
    expect(trashed).not.toContain('f104')
    expect(trashed).toContain('f103')
  })
})
