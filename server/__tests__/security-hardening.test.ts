// Security package 2026-12-23 (report items 1-6, 18 + session/audit):
// slug is not a login factor, atomic attempt locks, promotion forces a
// strong password, operational-PIN guessing locks, cashier data scoping,
// return rules, offline-sync shift/date binding.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'
import { markCredentialUpgraded } from './activate-user'

let db: Db
let shopCode = ''
let branchId = ''
let variantId = ''
let adminCookie = ''
let cashierCookie = ''
let cashierId = ''
let managerId = ''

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

async function call(method: string, p: string, body?: any, cookie = '') {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  return {
    status: res.status,
    data: await res.json().catch(() => null),
    cookie: setCookie ? setCookie.split(';')[0] : cookie,
  }
}
const login = (username: string, secret: string, code = shopCode) =>
  call('POST', '/api/auth/login',
    { username, ...(secret.length === 6 && /^\d+$/.test(secret) ? { pin: secret } : { password: secret }), shopCode: code })

beforeAll(async () => {
  const pg = new PGlite()
  for (const f of ['0001_init.sql', '0002_legacy_history.sql', '0003_customers_intelligence.sql',
    '0004_multi_tenant.sql', '0005_manual_instapay_subscriptions.sql', '0006_online_store.sql',
    '0007_auth_hardening.sql', '0008_drive_backup.sql', '0009_online_order_delivered_at.sql', '0010_sale_payments.sql',
    '0011_accounts_fixes.sql', '0012_store_customers_fixes.sql', '0013_backup_safety_snapshots.sql','0014_read_perf_indexes.sql','0015_functional_fixes.sql']) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'المالك', storeName: 'محل الأمان', slug: 'aman-store',
  })
  expect(setup.status).toBe(201)
  shopCode = setup.data.organization.shopCode
  branchId = setup.data.user.branch_id
  adminCookie = setup.cookie
  const cat = await call('POST', '/api/categories', { name: 'بيجامات' }, adminCookie)
  const product = await call('POST', '/api/products', {
    name: 'بيجامة', categoryId: cat.data.id,
    variants: [{ sku: 'SEC-1', costPrice: 200, sellPrice: 350, quantity: 100 }],
  }, adminCookie)
  variantId = product.data.variants[0].id
  const cashier = await call('POST', '/api/users', {
    username: 'cashier1', pin: '246810', name: 'كاشير', role: 'cashier', branchId,
  }, adminCookie)
  cashierId = cashier.data.id
  await markCredentialUpgraded(db, cashierId)
  const manager = await call('POST', '/api/users', {
    username: 'manager1', pin: '975310', password: 'ManagerPass2026',
    name: 'مدير', role: 'manager', branchId,
  }, adminCookie)
  managerId = manager.data.id
  await markCredentialUpgraded(db, managerId)
  cashierCookie = (await login('cashier1', '246810')).cookie
}, 60000)

describe('security hardening', () => {
  it('1: public slug is not a login factor; shop code is', async () => {
    expect((await login('owner', 'KayanTest2026', 'aman-store')).status).toBe(401)
    expect((await call('POST', '/api/auth/login',
      { username: 'owner', password: 'KayanTest2026', organizationSlug: 'aman-store' })).status).toBe(400)
    expect((await login('owner', 'KayanTest2026')).status).toBe(200)
    // Cashier never receives the shop code back from the API.
    const cashierLogin = await login('cashier1', '246810')
    expect(cashierLogin.data.user.shopCode).toBeUndefined()
    const me = await call('GET', '/api/auth/me', undefined, cashierLogin.cookie)
    expect(me.data.organization.shopCode).toBeUndefined()
    const org = await call('GET', '/api/organization', undefined, cashierLogin.cookie)
    expect(org.data.organization.shopCode).toBeUndefined()
  })

  it('2: parallel PIN guesses cannot slip past the lock', async () => {
    await call('POST', '/api/users', {
      username: 'victim', pin: '864209', name: 'هدف', role: 'cashier', branchId,
    }, adminCookie)
    const results = await Promise.all(
      Array.from({ length: 20 }, () => login('victim', '111111')))
    const unauthorized = results.filter(r => r.status === 401).length
    const locked = results.filter(r => r.status === 429).length
    expect(unauthorized).toBeLessThanOrEqual(5)
    expect(locked).toBeGreaterThanOrEqual(15)
    // Correct PIN is refused while locked.
    expect((await login('victim', '864209')).status).toBe(429)
  })

  it('3: promoting a cashier without a password forces credential upgrade', async () => {
    const promoted = await call('POST', '/api/users', {
      username: 'promotee', pin: '112233', name: 'هيترقى', role: 'cashier', branchId,
    }, adminCookie)
    const patch = await call('PATCH', `/api/users/${promoted.data.id}`,
      { role: 'manager' }, adminCookie)
    expect(patch.status).toBe(200)
    const restricted = await login('promotee', '112233')
    expect(restricted.status).toBe(200)
    expect(restricted.data.user.mustChangeCredential).toBe(true)
    // PIN alone does not open the shop.
    expect((await call('GET', '/api/products', undefined, restricted.cookie)).status).toBe(403)
    const upgraded = await call('POST', '/api/auth/change-credential', {
      currentSecret: '112233', newPassword: 'PromotedPass2026', newPin: '445566',
    }, restricted.cookie)
    expect(upgraded.status).toBe(200)
    expect((await call('GET', '/api/products', undefined, upgraded.cookie)).status).toBe(200)
    // PIN no longer logs the manager in; the strong password does.
    expect((await login('promotee', '445566')).status).toBe(401)
    expect((await login('promotee', 'PromotedPass2026')).status).toBe(200)
  })

  it('5+18: cashier API reads are scoped; consent cannot be flipped by cashier', async () => {
    const cust = await call('POST', '/api/customers',
      { name: 'عميلة سرية', phone: '01099998888', address: 'عنوان سري', marketingConsent: false },
      adminCookie)
    expect(cust.status).toBe(201)
    // No bulk customer pull, search returns minimal fields only.
    expect((await call('GET', '/api/customers', undefined, cashierCookie)).data).toEqual([])
    const found = await call('GET', '/api/customers?q=عميلة', undefined, cashierCookie)
    expect(found.data).toHaveLength(1)
    expect(found.data[0].address).toBeUndefined()
    expect(found.data[0].totalPurchases).toBeUndefined()
    expect(found.data[0].marketingConsent).toBeUndefined()
    // Suppliers, purchases (cost), exports are manager-only.
    expect((await call('GET', '/api/suppliers', undefined, cashierCookie)).status).toBe(403)
    expect((await call('GET', '/api/purchases', undefined, cashierCookie)).status).toBe(403)
    // Products carry no cost for cashiers.
    const products = await call('GET', '/api/products?q=SEC-1', undefined, cashierCookie)
    expect(products.data.items[0].variants[0].costPrice).toBeUndefined()
    expect(products.data.items[0].variants[0].sellPrice).toBe(350)
    const adminProducts = await call('GET', '/api/products?q=SEC-1', undefined, adminCookie)
    expect(adminProducts.data.items[0].variants[0].costPrice).toBe(200)
    // Re-typing the phone with consent=true must not flip consent.
    const dup = await call('POST', '/api/customers',
      { name: 'عميلة سرية', phone: '01099998888', marketingConsent: true }, cashierCookie)
    expect(dup.data.duplicate).toBe(true)
    const after = await call('GET', '/api/customers?q=0109999', undefined, adminCookie)
    expect(after.data[0].marketingConsent).toBe(false)
  })

  it('4: manager PIN guessing in discount approval locks', async () => {
    await call('POST', '/api/register-sessions', { openingFloat: 0, pin: '246810' }, cashierCookie)
    const attempt = (pin: string) => call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'cash',
      discount: 100, paid: 250, managerUsername: 'manager1', managerPin: pin,
      idempotencyKey: `disc-${pin}-${Math.random()}`,
    }, cashierCookie)
    for (let i = 0; i < 5; i++) {
      const r = await attempt('000001')
      expect(r.status).toBe(403)
      expect(r.data.needsManagerApproval).toBe(true)
    }
    // Even the correct manager PIN is refused while locked.
    expect((await attempt('975310')).status).toBe(429)
    await db.query("DELETE FROM login_attempts")
    const approved = await attempt('975310')
    expect(approved.status).toBe(201)
  })

  it('6: returns are own-sale, original-method, capped for cashiers', async () => {
    // Admin (manager) sells by card; cashier may not return it at all.
    await call('POST', '/api/register-sessions', { openingFloat: 0, pin: '135790' }, adminCookie)
    const cardSale = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'card', paid: 350,
      idempotencyKey: 'sec-card-1',
    }, adminCookie)
    expect(cardSale.status).toBe(201)
    const cardItem = cardSale.data.items[0].id
    const otherSeller = await call('POST', '/api/sale-returns', {
      saleId: cardSale.data.id, refundMethod: 'card',
      items: [{ saleItemId: cardItem, quantity: 1 }],
    }, cashierCookie)
    expect(otherSeller.status).toBe(403)
    // Manager may not cash-refund a card sale either.
    const wrongMethod = await call('POST', '/api/sale-returns', {
      saleId: cardSale.data.id, refundMethod: 'cash',
      items: [{ saleItemId: cardItem, quantity: 1 }],
    }, adminCookie)
    expect(wrongMethod.status).toBe(403)
    // Cashier's own card sale over 200 needs a manager for ANY method.
    const ownCard = await call('POST', '/api/sales', {
      items: [{ variantId, quantity: 1 }], paymentMethod: 'card', paid: 350,
      idempotencyKey: 'sec-card-2',
    }, cashierCookie)
    const bigReturn = await call('POST', '/api/sale-returns', {
      saleId: ownCard.data.id, refundMethod: 'card',
      items: [{ saleItemId: ownCard.data.items[0].id, quantity: 1 }],
    }, cashierCookie)
    expect(bigReturn.status).toBe(403)
    // Cashier return list shows only own returns.
    const list = await call('GET', '/api/sale-returns', undefined, cashierCookie)
    expect(list.data.items.every((r: any) => r.user_id === cashierId)).toBe(true)
  })

  it('6: offline sync binds date and seller shift', async () => {
    const sync = (sale: any, cookie = cashierCookie) =>
      call('POST', '/api/sync/sales-batch', { deviceId: 'sec-dev', sales: [sale] }, cookie)
    const base = {
      paymentMethod: 'cash', discount: 0, total: 350,
      items: [{ variantId, quantity: 1, unitPrice: 350 }],
    }
    // Backdated a month by a cashier: rejected.
    const old = await sync({ ...base, idempotencyKey: 'sec-old',
      createdAt: new Date(Date.now() - 30 * 86400_000).toISOString() })
    expect(old.data.results[0].status).toBe('rejected')
    // Another seller's shift: rejected. (Admin shift is open from before.)
    const adminShift = (await db.query(
      `SELECT rs.id FROM register_sessions rs JOIN users u ON u.id = rs.user_id
       WHERE u.username = 'owner' AND rs.status = 'open'`))[0]
    const foreign = await sync({ ...base, idempotencyKey: 'sec-foreign',
      shiftId: adminShift.id, createdAt: new Date().toISOString() })
    expect(foreign.data.results[0].status).toBe('rejected')
    // Own open shift + fresh date: applied, attributed to the cashier.
    const ownShift = (await db.query(
      `SELECT id FROM register_sessions WHERE user_id = $1 AND status = 'open'`,
      [cashierId]))[0]
    const okSync = await sync({ ...base, idempotencyKey: 'sec-ok',
      shiftId: ownShift.id, createdAt: new Date().toISOString() })
    expect(okSync.data.results[0].status).toBe('applied')
    // Cash sale with no shift anywhere: a fresh cashier with no shift.
    const noshift = await call('POST', '/api/users', {
      username: 'noshift', pin: '667788', name: 'بلا وردية', role: 'cashier', branchId,
    }, adminCookie)
    await markCredentialUpgraded(db, noshift.data.id)
    const noShiftCookie = (await login('noshift', '667788')).cookie
    const noShift = await sync({ ...base, idempotencyKey: 'sec-noshift',
      createdAt: new Date().toISOString() }, noShiftCookie)
    expect(noShift.data.results[0].status).toBe('rejected')
  })

  it('session/audit: security events are audited; sessions can be revoked', async () => {
    const audit = await call('GET', '/api/audit-logs', undefined, adminCookie)
    const actions = audit.data.items.map((r: any) => r.action)
    expect(actions).toContain('login')
    expect(actions).toContain('login_failed')
    expect(actions).toContain('pin_failed')
    expect(actions).toContain('user_updated')
    const sessions = await call('GET', '/api/auth/sessions', undefined, adminCookie)
    expect(sessions.data.items.length).toBeGreaterThan(0)
    expect(sessions.data.items.some((s: any) => s.current)).toBe(true)
    const revoked = await call('POST', '/api/auth/sessions/revoke-others', {}, adminCookie)
    expect(revoked.data.ok).toBe(true)
    // Current session survives revocation of the others.
    expect((await call('GET', '/api/auth/me', undefined, adminCookie)).status).toBe(200)
  })
})
