// Scenario-5 admin combinations (permissions/subscriptions/management),
// all new vs rounds 2-4 (no legacy-InstaPay, downgrade, mid-shift move,
// "false" flags, settings objects, expired-lock, disabled branch,
// over-limit reactivation, platform-admin takeover, PIN-reset lock,
// subscription expiry mid-shift):
//  - a promoted-but-not-upgraded manager (must_change_credential) must not
//    approve discounts / returns / drawer opening with the old PIN
//  - manager is org-wide: a manager homed in another branch approves a
//    >5% discount; exactly 5% needs no approval, 5.01% does
//  - manager cannot manage users/branches/billing; cashier direct-API
//    sweep over manager-only reads + cost/settings leakage
//  - plan limits at the exact boundary (branches/users/products) and
//    plan features (transfers/ETA/hardware) actually gated
//  - last admin cannot demote/deactivate/delete themselves; a no-op
//    role/active edit must not 409 or kill sessions
//  - credential change / admin PIN reset kill other sessions
//  - trial expiring with a live store order: new orders + confirming
//    stop, but wind-down (cancel order, deactivate a user, revoke a
//    branch grant, revoke other sessions) stays possible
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
let variantId = ''
let cashierId = ''
let cashierCookie = ''
let customerId = ''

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
async function makeUser(username: string, pin: string, role = 'cashier',
    password?: string, branch = branchId, cookie = ownerCookie) {
  const r = await call('POST', '/api/users', {
    username, pin, role, name: username, branchId: branch,
    ...(password ? { password } : {}),
  }, cookie)
  expect(r.status, JSON.stringify(r.data)).toBe(201)
  await markCredentialUpgraded(db, r.data.id)
  return r.data
}
async function makeProduct(cookie: string, name: string, sku: string,
    quantity = 20, extra: any = {}) {
  const cat = await call('POST', '/api/categories', { name: `تصنيف ${sku}` }, cookie)
  expect(cat.status, JSON.stringify(cat.data)).toBe(201)
  const r = await call('POST', '/api/products', {
    name, categoryId: cat.data.id, ...extra,
    variants: [{ sku, costPrice: 40, sellPrice: 100, quantity, size: 'M' }],
  }, cookie)
  expect(r.status, JSON.stringify(r.data)).toBe(201)
  return r.data
}
const stockOf = async (vid: string, branch = branchId) => Number((await db.query(
  'SELECT quantity FROM branch_inventory WHERE branch_id=$1 AND variant_id=$2',
  [branch, vid]))[0]?.quantity ?? 0)

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of readdirSync(path.join(process.cwd(), 'db/migrations')).sort())
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل سيناريو5', slug: 'scenario5-shop',
  }, '')
  expect(setup.status, JSON.stringify(setup.data)).toBe(201)
  ownerCookie = setup.cookie
  shopCode = setup.data.organization.shopCode
  orgId = setup.data.organization.id
  branchId = setup.data.user.branch_id
  const b2 = await call('POST', '/api/branches', { code: 'B2', name: 'فرع تاني' })
  expect(b2.status, JSON.stringify(b2.data)).toBe(201)
  branch2Id = b2.data.id
  const product = await makeProduct(ownerCookie, 'بيجامة س5', 'S5-MAIN-1')
  variantId = product.variants[0].id
  const cust = await call('POST', '/api/customers',
    { name: 'عميلة س5', phone: '01012345678' })
  expect(cust.status, JSON.stringify(cust.data)).toBe(201)
  customerId = cust.data.id
  const cashier = await makeUser('till1', '246810')
  cashierId = cashier.id
  const session = await login('till1', '246810')
  expect(session.status).toBe(200)
  cashierCookie = session.cookie
  const shift = await call('POST', '/api/register-sessions',
    { pin: '246810', openingFloat: 0 }, cashierCookie)
  expect(shift.status, JSON.stringify(shift.data)).toBe(201)
  const sale = await call('POST', '/api/sales', {
    items: [{ variantId, quantity: 1 }], paymentMethod: 'cash', paid: 100,
  }, cashierCookie)
  expect(sale.status, JSON.stringify(sale.data)).toBe(201)
  ;(globalThis as any).__saleId = sale.data.id
}, 60000)

describe('cashier direct-API sweep: manager reads + cost leakage', () => {
  it('every manager-only read is 403 and no cost/settings leak', async () => {
    const settings = await call('POST', '/api/store-settings', { settings: {
      onlineWhatsapp: '01012345678', loyaltyEnabled: true, loyaltyRate: '0.01',
    } })
    expect(settings.status, JSON.stringify(settings.data)).toBe(200)
    for (const p of [
      '/api/reports', '/api/reports/pnl', '/api/dashboard/stats',
      '/api/reports/branches-summary', '/api/sync/report-export',
      '/api/products/export', '/api/customers/export.csv', '/api/audit-logs',
      '/api/online-orders', '/api/online-store', '/api/intelligence',
      '/api/treasury', '/api/expenses', '/api/suppliers', '/api/purchases',
      '/api/users', '/api/billing/instapay', '/api/billing/payments',
      '/api/drive/status', '/api/backups/export', '/api/error-logs',
      '/api/monitoring', '/api/reconciliation', '/api/stock-transfers',
      '/api/recurring-expenses', '/api/owner-transactions',
      '/api/integrations/eta/status', `/api/customers/${customerId}/history`,
    ]) expect((await call('GET', p, undefined, cashierCookie)).status, p).toBe(403)

    const products = await call('GET', '/api/products', undefined, cashierCookie)
    expect(products.status).toBe(200)
    const variant = products.data.items[0].variants[0]
    expect(variant.sellPrice).toBe(100)
    expect(variant).not.toHaveProperty('costPrice')
    const detail = await call('GET', `/api/sales/${(globalThis as any).__saleId}`,
      undefined, cashierCookie)
    expect(detail.status).toBe(200)
    expect(detail.data.items[0]).not.toHaveProperty('unitCost')
    const safe = await call('GET', '/api/store-settings', undefined, cashierCookie)
    expect(safe.data).not.toHaveProperty('onlineWhatsapp')
    expect(safe.data).not.toHaveProperty('loyaltyEnabled')
    expect(safe.data.storeName).toBeTruthy()
  })

  it('billing checkout instructions are admin-only, like submitting', async () => {
    expect((await call('POST', '/api/billing/checkout', {}, cashierCookie)).status).toBe(403)
    await makeUser('mgrb', '864209', 'manager', 'ManagerB2026', branch2Id)
    const mgr = await login('mgrb', 'ManagerB2026')
    expect(mgr.status).toBe(200)
    ;(globalThis as any).__mgrCookie = mgr.cookie
    expect((await call('POST', '/api/billing/checkout', {}, mgr.cookie)).status).toBe(403)
    expect((await call('POST', '/api/billing/checkout', {})).status).toBe(200)
  })
})

describe('manager scope: no user/branch/billing management', () => {
  it('a manager homed in branch 2 cannot edit branch-1 users', async () => {
    const mgrCookie = (globalThis as any).__mgrCookie
    expect((await call('GET', '/api/users', undefined, mgrCookie)).status).toBe(403)
    expect((await call('POST', '/api/users', {
      username: 'mgrmade', pin: '246811', role: 'cashier', name: 'x', branchId,
    }, mgrCookie)).status).toBe(403)
    expect((await call('PATCH', `/api/users/${cashierId}`,
      { name: 'اتغير' }, mgrCookie)).status).toBe(403)
    expect((await call('DELETE', `/api/users/${cashierId}`, undefined, mgrCookie)).status).toBe(403)
    expect((await call('POST', `/api/users/${cashierId}/branches`,
      { branchId: branch2Id, grant: true }, mgrCookie)).status).toBe(403)
    expect((await call('POST', '/api/branches',
      { code: 'B3', name: 'فرع مدير' }, mgrCookie)).status).toBe(403)
    expect((await call('PATCH', `/api/branches/${branchId}`,
      { name: 'اتغير' }, mgrCookie)).status).toBe(403)
    expect((await call('POST', '/api/billing/instapay',
      { planCode: 'basic', months: 1, proofReference: 'MGR-PROOF-1' },
      mgrCookie)).status).toBe(403)
    // Reading billing state stays manager-visible.
    expect((await call('GET', '/api/billing/instapay', undefined, mgrCookie)).status).toBe(200)
  })

  it('discount boundary: exactly 5% free, above needs approval, other-branch manager approves', async () => {
    const exact = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      discount: 5, paid: 95,
    }, cashierCookie)
    expect(exact.status, JSON.stringify(exact.data)).toBe(201)
    const over = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      discount: 5.01, paid: 94.99,
    }, cashierCookie)
    expect(over.status).toBe(403)
    expect(over.data.needsManagerApproval).toBe(true)
    // Manager is org-wide (sees/operates every branch), so the branch-2
    // manager's PIN approves a branch-1 till discount.
    const approved = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      discount: 20, paid: 80, managerUsername: 'mgrb', managerPin: '864209',
    }, cashierCookie)
    expect(approved.status, JSON.stringify(approved.data)).toBe(201)
    expect(Number(approved.data.total)).toBe(80)
  })
})

describe('must-change manager cannot approve with the old PIN', () => {
  it('discount, big return and drawer all refuse until the upgrade', async () => {
    const promoted = await makeUser('promoted', '135791')
    const patch = await call('PATCH', `/api/users/${promoted.id}`, { role: 'manager' })
    expect(patch.status, JSON.stringify(patch.data)).toBe(200)
    const users = await call('GET', '/api/users')
    expect(users.data.find((u: any) => u.username === 'promoted').mustChangePassword).toBe(true)

    const before = await stockOf(variantId)
    const discount = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      discount: 20, paid: 80, managerUsername: 'promoted', managerPin: '135791',
    }, cashierCookie)
    expect(discount.status, JSON.stringify(discount.data)).toBe(403)
    expect(await stockOf(variantId)).toBe(before)

    const bigSale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 3 }], paymentMethod: 'cash', paid: 300,
    }, cashierCookie)
    expect(bigSale.status, JSON.stringify(bigSale.data)).toBe(201)
    const detail = await call('GET', `/api/sales/${bigSale.data.id}`, undefined, cashierCookie)
    const ret = await call('POST', '/api/sale-returns', {
      saleId: bigSale.data.id, refundMethod: 'cash',
      managerUsername: 'promoted', managerPin: '135791',
      items: [{ saleItemId: detail.data.items[0].id, quantity: 3 }],
    }, cashierCookie)
    expect(ret.status, JSON.stringify(ret.data)).toBe(403)

    const drawer = await call('POST', '/api/hardware/jobs', {
      deviceType: 'cash_drawer', jobType: 'open_drawer', payload: {},
      managerUsername: 'promoted', managerPin: '135791',
    }, cashierCookie)
    expect(drawer.status, JSON.stringify(drawer.data)).toBe(403)

    // Upgrade: restricted PIN login, then set password + a fresh PIN.
    const restricted = await login('promoted', '135791')
    expect(restricted.status).toBe(200)
    expect(restricted.data.user.mustChangeCredential).toBe(true)
    const changed = await call('POST', '/api/auth/change-credential', {
      currentSecret: '135791', newPassword: 'Upgraded2026', newPin: '975312',
    }, restricted.cookie)
    expect(changed.status, JSON.stringify(changed.data)).toBe(200)

    const okDiscount = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      discount: 20, paid: 80, managerUsername: 'promoted', managerPin: '975312',
    }, cashierCookie)
    expect(okDiscount.status, JSON.stringify(okDiscount.data)).toBe(201)
    const okReturn = await call('POST', '/api/sale-returns', {
      saleId: bigSale.data.id, refundMethod: 'cash',
      managerUsername: 'promoted', managerPin: '975312',
      items: [{ saleItemId: detail.data.items[0].id, quantity: 3 }],
    }, cashierCookie)
    expect(okReturn.status, JSON.stringify(okReturn.data)).toBe(201)
    const okDrawer = await call('POST', '/api/hardware/jobs', {
      deviceType: 'cash_drawer', jobType: 'open_drawer', payload: {},
      managerUsername: 'promoted', managerPin: '975312',
    }, cashierCookie)
    expect(okDrawer.status, JSON.stringify(okDrawer.data)).toBe(201)
  })
})

describe('plan limits at the exact boundary + feature gates', () => {
  it('branches/users/products fill to the limit, next is refused, freeing a slot works', async () => {
    const signup = await call('POST', '/api/auth/signup', {
      organizationName: 'محل حدود س5', username: 'limitowner', pin: '135792',
      password: 'KayanLimit2026', name: 'صاحب الحدود', slug: 'scenario5-limits',
    }, '')
    expect(signup.status, JSON.stringify(signup.data)).toBe(201)
    const cookie = signup.cookie
    const limitOrg = signup.data.organization.id
    const home = signup.data.user.branch_id
    await db.query(
      `INSERT INTO subscription_plans(code, name, max_branches, max_users, max_products,
         monthly_price_egp, features)
       VALUES ('s5test', 'خطة اختبار س5', 2, 3, 2, 100,
         '{"multiBranch":true,"transfers":false,"eta":false,"hardwareQueue":false}'::jsonb)
       ON CONFLICT (code) DO NOTHING`)
    await db.query(
      `UPDATE subscriptions SET plan_code='s5test', status='active',
         trial_ends_at=NULL, current_period_end=now() + interval '30 days'
       WHERE organization_id=$1`, [limitOrg])

    const b2 = await call('POST', '/api/branches', { code: 'B2', name: 'فرع تاني' }, cookie)
    expect(b2.status, JSON.stringify(b2.data)).toBe(201) // 2/2 branches
    const b3 = await call('POST', '/api/branches', { code: 'B3', name: 'فرع تالت' }, cookie)
    expect(b3.status).toBe(403)
    expect(b3.data.code).toBe('PLAN_LIMIT')

    const u2 = await makeUser('limitu2', '246812', 'cashier', undefined, home, cookie)
    await makeUser('limitu3', '246813', 'cashier', undefined, home, cookie) // 3/3 users
    const u4 = await call('POST', '/api/users', {
      username: 'limitu4', pin: '246814', role: 'cashier', name: 'رابع', branchId: home,
    }, cookie)
    expect(u4.status).toBe(403)
    expect(u4.data.code).toBe('PLAN_LIMIT')
    expect((await call('DELETE', `/api/users/${u2.id}`, undefined, cookie)).status).toBe(200)
    await makeUser('limitu4', '246814', 'cashier', undefined, home, cookie)

    const p1 = await makeProduct(cookie, 'منتج حد ١', 'S5-LIM-1', 5)
    const p2 = await makeProduct(cookie, 'منتج حد ٢', 'S5-LIM-2', 0) // 2/2 products
    const cat = await call('POST', '/api/categories', { name: 'تصنيف حد ٣' }, cookie)
    const p3 = await call('POST', '/api/products', {
      name: 'منتج حد ٣', categoryId: cat.data.id,
      variants: [{ sku: 'S5-LIM-3', costPrice: 40, sellPrice: 100, quantity: 0 }],
    }, cookie)
    expect(p3.status).toBe(403)
    expect(p3.data.code).toBe('PLAN_LIMIT')
    expect((await call('DELETE', `/api/products/${p2.id}`, undefined, cookie)).status).toBe(200)
    const p3ok = await call('POST', '/api/products', {
      name: 'منتج حد ٣', categoryId: cat.data.id,
      variants: [{ sku: 'S5-LIM-3', costPrice: 40, sellPrice: 100, quantity: 0 }],
    }, cookie)
    expect(p3ok.status, JSON.stringify(p3ok.data)).toBe(201)

    // Features off in this plan are gated, not just reported.
    const transfer = await call('POST', '/api/stock-transfers', {
      fromBranchId: home, toBranchId: b2.data.id,
      items: [{ variantId: p1.variants[0].id, quantity: 1 }],
    }, cookie)
    expect(transfer.status, JSON.stringify(transfer.data)).toBe(403)
    expect(transfer.data.code).toBe('PLAN_FEATURE')
    const shift = await call('POST', '/api/register-sessions',
      { pin: '135792', openingFloat: 0 }, cookie)
    expect(shift.status, JSON.stringify(shift.data)).toBe(201)
    const sale = await call('POST', '/api/sales', {
      items: [{ variantId: p1.variants[0].id, quantity: 1 }],
      paymentMethod: 'cash', paid: 100,
    }, cookie)
    expect(sale.status, JSON.stringify(sale.data)).toBe(201)
    const eta = await call('POST', '/api/integrations/eta/documents',
      { saleId: sale.data.id }, cookie)
    expect(eta.status, JSON.stringify(eta.data)).toBe(403)
    expect(eta.data.code).toBe('PLAN_FEATURE')
    const hardware = await call('POST', '/api/hardware/jobs', {
      deviceType: 'printer_80', jobType: 'print_receipt', payload: {},
    }, cookie)
    expect(hardware.status, JSON.stringify(hardware.data)).toBe(403)
    expect(hardware.data.code).toBe('PLAN_FEATURE')
  })
})

describe('last admin + no-op edits', () => {
  it('the sole admin cannot demote/deactivate/delete themselves; no-op edits pass', async () => {
    const signup = await call('POST', '/api/auth/signup', {
      organizationName: 'محل آخر أدمن', username: 'lastowner', pin: '135793',
      password: 'KayanLast2026', name: 'المالك', slug: 'scenario5-last',
    }, '')
    expect(signup.status, JSON.stringify(signup.data)).toBe(201)
    const owner = signup.cookie
    const code = signup.data.organization.shopCode
    const ownerId = signup.data.user.id
    const home = signup.data.user.branch_id
    const admin2 = await makeUser('admin2s5', '998877', 'admin',
      'AdminTwo2026', home, owner)
    const admin2Session = await login('admin2s5', 'AdminTwo2026', code)
    expect(admin2Session.status).toBe(200)

    // No-op role/active edits: not a demotion, must not 409 or kill sessions.
    const noopSelf = await call('PATCH', `/api/users/${ownerId}`,
      { role: 'admin', active: true }, owner)
    expect(noopSelf.status, JSON.stringify(noopSelf.data)).toBe(200)
    expect((await call('GET', '/api/auth/me', undefined, owner)).status).toBe(200)
    const noopOther = await call('PATCH', `/api/users/${admin2.id}`,
      { role: 'admin' }, owner)
    expect(noopOther.status, JSON.stringify(noopOther.data)).toBe(200)
    expect((await call('GET', '/api/auth/me', undefined, admin2Session.cookie)).status).toBe(200)

    // Admin2 demotes the owner; now admin2 is the last admin standing.
    const demote = await call('PATCH', `/api/users/${ownerId}`,
      { role: 'manager' }, admin2Session.cookie)
    expect(demote.status, JSON.stringify(demote.data)).toBe(200)
    const selfDemote = await call('PATCH', `/api/users/${admin2.id}`,
      { role: 'cashier' }, admin2Session.cookie)
    expect(selfDemote.status).toBe(409)
    const selfOff = await call('PATCH', `/api/users/${admin2.id}`,
      { active: false }, admin2Session.cookie)
    expect(selfOff.status).toBe(409)
    const selfDelete = await call('DELETE', `/api/users/${admin2.id}`,
      undefined, admin2Session.cookie)
    expect(selfDelete.status).toBe(409)
    // The demoted owner is a manager now: user management is closed.
    const ownerMgr = await login('lastowner', 'KayanLast2026', code)
    expect(ownerMgr.status).toBe(200)
    expect((await call('GET', '/api/users', undefined, ownerMgr.cookie)).status).toBe(403)
    // Restore for cleanliness.
    const back = await call('PATCH', `/api/users/${ownerId}`,
      { role: 'admin' }, admin2Session.cookie)
    expect(back.status, JSON.stringify(back.data)).toBe(200)
  })
})

describe('credential change kills other sessions', () => {
  it('manager change + admin PIN reset both cut the other device', async () => {
    await makeUser('credmgr', '135794', 'manager', 'SecretMgr2026')
    const s1 = await login('credmgr', 'SecretMgr2026')
    const s2 = await login('credmgr', 'SecretMgr2026')
    expect(s1.status).toBe(200); expect(s2.status).toBe(200)
    const changed = await call('POST', '/api/auth/change-credential', {
      currentSecret: 'SecretMgr2026', newPassword: 'SecretMgr2027', newPin: '864210',
    }, s1.cookie)
    expect(changed.status, JSON.stringify(changed.data)).toBe(200)
    expect((await call('GET', '/api/auth/me', undefined, changed.cookie)).status).toBe(200)
    expect((await call('GET', '/api/auth/me', undefined, s2.cookie)).status).toBe(401)
    expect((await login('credmgr', 'SecretMgr2026')).status).toBe(401)
    expect((await login('credmgr', 'SecretMgr2027')).status).toBe(200)

    const resetme = await makeUser('resetme', '246815')
    const cashSession = await login('resetme', '246815')
    expect(cashSession.status).toBe(200)
    const reset = await call('PATCH', `/api/users/${resetme.id}`, { pin: '975313' })
    expect(reset.status, JSON.stringify(reset.data)).toBe(200)
    expect((await call('GET', '/api/auth/me', undefined, cashSession.cookie)).status).toBe(401)
    expect((await login('resetme', '246815')).status).toBe(401)
    expect((await login('resetme', '975313')).status).toBe(200)
  })
})

describe('trial expires with a live store order: wind-down stays open', () => {
  it('confirm/new orders stop; cancel, deactivate, revoke grant/sessions work', async () => {
    const signup = await call('POST', '/api/auth/signup', {
      organizationName: 'محل تجربة س5', username: 'trialowner', pin: '135795',
      password: 'KayanTrial2026', name: 'صاحب التجربة', slug: 'scenario5-trial',
    }, '')
    expect(signup.status, JSON.stringify(signup.data)).toBe(201)
    const cookie = signup.cookie
    const code = signup.data.organization.shopCode
    const trialOrg = signup.data.organization.id
    const home = signup.data.user.branch_id
    const b2 = await call('POST', '/api/branches', { code: 'B2', name: 'فرع تاني' }, cookie)
    expect(b2.status, JSON.stringify(b2.data)).toBe(201)
    const product = await makeProduct(cookie, 'منتج متجر س5', 'S5-TRIAL-1', 5,
      { onlineVisible: true })
    const vid = product.variants[0].id
    const cashier = await makeUser('trialcash', '246816', 'cashier', undefined, home, cookie)
    const grant = await call('POST', `/api/users/${cashier.id}/branches`,
      { branchId: b2.data.id, grant: true }, cookie)
    expect(grant.status, JSON.stringify(grant.data)).toBe(200)
    const cashSession = await login('trialcash', '246816', code)
    expect(cashSession.status).toBe(200)
    const secondAdmin = await login('trialowner', 'KayanTrial2026', code)
    expect(secondAdmin.status).toBe(200)

    const order = await call('POST', '/api/shop/scenario5-trial/orders', {
      customerName: 'عميلة المتجر', customerPhone: '01012345678',
      fulfillment: 'delivery', city: 'الأقصر', address: 'شارع التلفزيون',
      items: [{ variantId: vid, quantity: 2 }],
    }, '')
    expect(order.status, JSON.stringify(order.data)).toBe(201)
    expect(await stockOf(vid, home)).toBe(3)
    const orders = await call('GET', '/api/online-orders', undefined, cookie)
    const orderId = orders.data.items[0].id

    // The trial ends while the order is still unconfirmed.
    await db.query(
      `UPDATE subscriptions SET trial_ends_at = now() - interval '1 hour'
       WHERE organization_id=$1`, [trialOrg])
    const catalog = await call('GET', '/api/shop/scenario5-trial', undefined, '')
    expect(catalog.data.open).toBe(false)
    const newOrder = await call('POST', '/api/shop/scenario5-trial/orders', {
      customerName: 'عميلة تانية', customerPhone: '01098765432',
      fulfillment: 'delivery', city: 'الأقصر', address: 'شارع تاني',
      items: [{ variantId: vid, quantity: 1 }],
    }, '')
    expect(newOrder.status).toBe(403)
    // Confirming = continuing to sell on an expired plan: still locked.
    const confirm = await call('PATCH', `/api/online-orders/${orderId}`,
      { status: 'confirmed' }, cookie)
    expect(confirm.status).toBe(402)
    // Cancelling is wind-down: stock comes back, nobody is charged.
    const cancel = await call('PATCH', `/api/online-orders/${orderId}`,
      { status: 'cancelled' }, cookie)
    expect(cancel.status, JSON.stringify(cancel.data)).toBe(200)
    expect(await stockOf(vid, home)).toBe(5)

    // A compromised/left cashier can still be cut off while expired.
    expect((await call('GET', '/api/products', undefined, cashSession.cookie)).status).toBe(200)
    const revoke = await call('POST', `/api/users/${cashier.id}/branches`,
      { branchId: b2.data.id, grant: false }, cookie)
    expect(revoke.status, JSON.stringify(revoke.data)).toBe(200)
    const regrant = await call('POST', `/api/users/${cashier.id}/branches`,
      { branchId: b2.data.id, grant: true }, cookie)
    expect(regrant.status).toBe(402)
    const deactivate = await call('DELETE', `/api/users/${cashier.id}`, undefined, cookie)
    expect(deactivate.status, JSON.stringify(deactivate.data)).toBe(200)
    expect((await call('GET', '/api/auth/me', undefined, cashSession.cookie)).status).toBe(401)
    expect((await login('trialcash', '246816', code)).status).toBe(401)

    // Revoking my other sessions is security wind-down too.
    const revokeOthers = await call('POST', '/api/auth/sessions/revoke-others', {}, cookie)
    expect(revokeOthers.status, JSON.stringify(revokeOthers.data)).toBe(200)
    expect((await call('GET', '/api/auth/me', undefined, secondAdmin.cookie)).status).toBe(401)
    expect((await call('GET', '/api/auth/me', undefined, cookie)).status).toBe(200)
  })
})
