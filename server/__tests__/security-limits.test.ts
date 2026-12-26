// Security limits package 2026-12-23 (report bundle 2): per-route body
// caps, IP rate limits (signup/login/InstaPay), async scrypt + dummy-hash
// timing, supplier-statement XSS escape, xlsx upgrade + import plan limit,
// CSP/Permissions-Policy, Secure cookie, Origin check on mutations.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { createHash, scryptSync } from 'node:crypto'
import path from 'node:path'
import {
  handleRequest, bodyLimitForPath,
  CONTENT_SECURITY_POLICY, PERMISSIONS_POLICY,
} from '../app'
import { hashPin, verifyPin, verifySecret, DUMMY_SECRET_HASH } from '../auth'
import type { Db } from '../db'

let db: Db
let shopCode = ''
let adminCookie = ''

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

async function call(method: string, p: string, body?: any, opts: {
  cookie?: string; ip?: string; origin?: string; headers?: Record<string, string>; base?: string
} = {}) {
  const res = await handleRequest(db, new Request(`${opts.base || 'http://test'}${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.ip ? { 'x-real-ip': opts.ip } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.headers || {}),
    },
    body: body === undefined ? undefined
      : typeof body === 'string' ? body : JSON.stringify(body),
  }))
  const setCookie = res.headers.get('set-cookie')
  const text = await res.text()
  let data: any = null
  try { data = JSON.parse(text) } catch { /* html */ }
  return {
    status: res.status, data, text, headers: res.headers, setCookie,
    cookie: setCookie ? setCookie.split(';')[0] : (opts.cookie || ''),
  }
}
const login = (username: string, secret: string, opts: any = {}) =>
  call('POST', '/api/auth/login', { username, password: secret, shopCode }, opts)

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
    name: 'المالك', storeName: 'محل الحدود', slug: 'limits-store',
  }, { ip: '10.0.0.1' })
  expect(setup.status).toBe(201)
  shopCode = setup.data.organization.shopCode
  adminCookie = setup.cookie
}, 60000)

describe('body size caps per route', () => {
  it('caps are sized per route, not one global number', () => {
    expect(bodyLimitForPath('/auth/login', 'POST')).toBe(16 * 1024)
    expect(bodyLimitForPath('/auth/signup', 'POST')).toBe(16 * 1024)
    expect(bodyLimitForPath('/billing/instapay', 'POST')).toBe(16 * 1024)
    expect(bodyLimitForPath('/shop/tayba/orders', 'POST')).toBe(64 * 1024)
    expect(bodyLimitForPath('/sales', 'POST')).toBe(512 * 1024)
    expect(bodyLimitForPath('/products/import', 'POST')).toBe(4 * 1024 * 1024)
    expect(bodyLimitForPath('/sync/sales-batch', 'POST')).toBe(4 * 1024 * 1024)
    expect(bodyLimitForPath('/backups/restore', 'POST')).toBeGreaterThan(4 * 1024 * 1024)
  })

  it('oversized public bodies are 413 before auth/scrypt', async () => {
    const big = JSON.stringify({ username: 'owner', password: 'x'.repeat(64 * 1024), shopCode })
    expect((await call('POST', '/api/auth/login', big, { ip: '10.1.0.1' })).status).toBe(413)
    const bigSignup = JSON.stringify({ organizationName: 'x'.repeat(64 * 1024) })
    expect((await call('POST', '/api/auth/signup', bigSignup, { ip: '10.1.0.2' })).status).toBe(413)
    // Chunked/streamed body with no honest Content-Length is counted too.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"username":"' + 'x'.repeat(64 * 1024) + '"}'))
        controller.close()
      },
    })
    const res = await handleRequest(db, new Request('http://test/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: stream, // @ts-expect-error Node fetch stream bodies need duplex
      duplex: 'half',
    }))
    expect(res.status).toBe(413)
  })

  it('a normal-sized sale body still passes the cap', async () => {
    const res = await call('POST', '/api/sales', { items: [] }, { cookie: adminCookie })
    expect(res.status).not.toBe(413)
  })
})

describe('Origin check on mutations', () => {
  it('cross-origin POST is 403, same-origin and no-Origin pass through', async () => {
    const evil = await login('owner', 'KayanTest2026', { origin: 'https://evil.example', ip: '10.2.0.1' })
    expect(evil.status).toBe(403)
    const same = await login('owner', 'KayanTest2026', { origin: 'http://test', ip: '10.2.0.2' })
    expect(same.status).toBe(200)
    const none = await login('owner', 'KayanTest2026', { ip: '10.2.0.3' })
    expect(none.status).toBe(200)
    // GETs are never blocked by Origin.
    const get = await call('GET', '/api/auth/me', undefined,
      { cookie: adminCookie, origin: 'https://evil.example' })
    expect(get.status).toBe(200)
  })
})

describe('async scrypt + dummy hash', () => {
  it('hash/verify roundtrip is async and legacy hashes still verify', async () => {
    const stored = await hashPin('135790')
    expect(stored.startsWith('s2:')).toBe(true)
    expect(await verifyPin('135790', stored)).toBe(true)
    expect(await verifyPin('000000', stored)).toBe(false)
    const salt = 'a'.repeat(32)
    const legacy = `${salt}:${scryptSync('135790', salt, 64).toString('hex')}`
    expect(await verifyPin('135790', legacy)).toBe(true)
    expect(await verifySecret('whatever', DUMMY_SECRET_HASH)).toBe(false)
    expect(await verifyPin('135790', 'garbage')).toBe(false)
  })

  it('unknown user pays scrypt and gets the same 401 as a wrong password', async () => {
    const t0 = Date.now()
    const unknown = await login('no-such-user', 'WrongPass2026', { ip: '10.3.0.1' })
    const elapsed = Date.now() - t0
    expect(unknown.status).toBe(401)
    // scrypt N=32768 cannot complete in a few ms; the old short-circuit
    // answered unknown users instantly.
    expect(elapsed).toBeGreaterThan(40)
    const wrong = await login('owner', 'WrongPass2026', { ip: '10.3.0.2' })
    expect(wrong.status).toBe(401)
    expect(unknown.data.error).toBe(wrong.data.error)
  })
})

describe('IP rate limits', () => {
  it('signup: 11th shop from one IP in an hour is 429', async () => {
    const ip = '10.4.0.1'
    for (let i = 0; i < 10; i++) {
      const res = await call('POST', '/api/auth/signup', {
        organizationName: `محل تجريبي ${i}`, username: `shop${i}`,
        pin: '135790', password: 'KayanTest2026', name: 'مالك',
      }, { ip })
      expect(res.status).toBe(201)
    }
    const eleventh = await call('POST', '/api/auth/signup', {
      organizationName: 'محل زيادة', username: 'shopx',
      pin: '135790', password: 'KayanTest2026', name: 'مالك',
    }, { ip })
    expect(eleventh.status).toBe(429)
    // A different IP is unaffected.
    const other = await call('POST', '/api/auth/signup', {
      organizationName: 'محل تاني', username: 'othershop',
      pin: '135790', password: 'KayanTest2026', name: 'مالك',
    }, { ip: '10.4.0.2' })
    expect(other.status).toBe(201)
  }, 60000)

  it('login: per-IP cap stops guessing across usernames; success refunds', async () => {
    const ip = '10.5.0.1'
    for (let i = 0; i < 30; i++) {
      const res = await login(`ghost${i}`, 'WrongPass2026', { ip })
      expect(res.status).toBe(401)
    }
    const blocked = await login('ghost-x', 'WrongPass2026', { ip })
    expect(blocked.status).toBe(429)
    // Even the real owner is refused from the locked IP (scrypt shield)…
    expect((await login('owner', 'KayanTest2026', { ip })).status).toBe(429)
    // …but not from another address.
    expect((await login('owner', 'KayanTest2026', { ip: '10.5.0.2' })).status).toBe(200)

    // Refund: one success gives its reservation back.
    const ip2 = '10.5.0.3'
    await login('ghost-a', 'WrongPass2026', { ip: ip2 })
    await login('owner', 'KayanTest2026', { ip: ip2 })
    const key = createHash('sha256').update(`login-ip:${ip2}`).digest('hex')
    const rows = await db.query(
      'SELECT failed_count FROM login_attempts WHERE attempt_key = $1', [key])
    expect(Number(rows[0].failed_count)).toBe(1)
  }, 60000)

  it('InstaPay proof submissions are capped per IP', async () => {
    // A trial shop submits proofs; the setup shop is legacy (no expiry)
    // and is refused at submit since scenario-4.
    const signup = await call('POST', '/api/auth/signup', {
      organizationName: 'محل حدود الدفع', username: 'payowner', pin: '135791',
      password: 'KayanPay2026', name: 'صاحب المحل', slug: 'limits-pay-store',
    }, { ip: '10.6.0.2' })
    expect(signup.status).toBe(201)
    const ip = '10.6.0.1'
    for (let i = 0; i < 10; i++) {
      const res = await call('POST', '/api/billing/instapay', {
        planCode: 'basic', months: 1, proofReference: `TXN-LIMIT-${i}`,
        senderName: 'المالك',
      }, { cookie: signup.cookie, ip })
      expect(res.status).toBe(201)
    }
    const eleventh = await call('POST', '/api/billing/instapay', {
      planCode: 'basic', months: 1, proofReference: 'TXN-LIMIT-X', senderName: 'المالك',
    }, { cookie: signup.cookie, ip })
    expect(eleventh.status).toBe(429)
  }, 60000)
})

describe('Secure cookie + security headers', () => {
  it('session cookie is Secure over HTTPS / forwarded proto, plain on http dev', async () => {
    const https = await login('owner', 'KayanTest2026',
      { ip: '10.7.0.1', base: 'https://kayan-pos.vercel.app' })
    expect(https.setCookie).toContain('; Secure')
    expect(https.setCookie).toContain('HttpOnly')
    expect(https.setCookie).toContain('SameSite=Lax')
    const proxied = await login('owner', 'KayanTest2026',
      { ip: '10.7.0.2', headers: { 'x-forwarded-proto': 'https' } })
    expect(proxied.setCookie).toContain('; Secure')
    const dev = await login('owner', 'KayanTest2026', { ip: '10.7.0.3' })
    expect(dev.setCookie).not.toContain('; Secure')
  })

  it('shop HTML carries CSP + Permissions-Policy and no inline slug script', async () => {
    const page = await call('GET', '/api/shop-page/limits-store')
    expect(page.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY)
    expect(page.headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY)
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self'")
    expect(CONTENT_SECURITY_POLICY).toContain("'wasm-unsafe-eval'") // sql.js offline WASM
    expect(CONTENT_SECURITY_POLICY).not.toContain("script-src 'self' 'unsafe-inline'")
    expect(CONTENT_SECURITY_POLICY).toContain("object-src 'none'")
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'")
    expect(PERMISSIONS_POLICY).toContain('camera=(self)')
    expect(PERMISSIONS_POLICY).toContain('microphone=(self)')
  })

  it('vercel.json headers match the server constants (no drift)', () => {
    const vercel = JSON.parse(readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8'))
    const all = vercel.headers.find((h: any) => h.source === '/(.*)')
    const byKey = Object.fromEntries(all.headers.map((h: any) => [h.key, h.value]))
    expect(byKey['Content-Security-Policy']).toBe(CONTENT_SECURITY_POLICY)
    expect(byKey['Permissions-Policy']).toBe(PERMISSIONS_POLICY)
  })
})

describe('xlsx upgrade + import plan limit', () => {
  it('xlsx dependency is the patched SheetJS build, not npm 0.18.5', () => {
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'))
    expect(pkg.dependencies.xlsx).not.toContain('0.18.5')
    expect(pkg.dependencies.xlsx).toContain('cdn.sheetjs.com/xlsx-0.20.3')
  })

  it('supplier statement print escapes user-entered text', () => {
    const src = readFileSync(
      path.join(process.cwd(), 'src/components/sellable/GrowthToolsPanel.tsx'), 'utf8')
    expect(src).toContain('escapeHtml(supplier.name)')
    expect(src).toContain('escapeHtml(e.label)')
    expect(src).not.toContain('${supplier.name}')
    expect(src).not.toContain('${e.label}')
  })

  it('import refuses atomically past max_products; variants of existing pass', async () => {
    await db.query("UPDATE subscription_plans SET max_products = 2 WHERE code = 'trial'")
    const signup = await call('POST', '/api/auth/signup', {
      organizationName: 'محل الخطة', username: 'planowner',
      pin: '135790', password: 'KayanTest2026', name: 'مالك الخطة',
    }, { ip: '10.8.0.1' })
    expect(signup.status).toBe(201)
    const cookie = signup.cookie
    const row = (name: string, sku: string) => ({
      productName: name, categoryName: 'بيجامات', sku, costPrice: 100, sellPrice: 200, quantity: 5,
    })
    const tooMany = await call('POST', '/api/products/import',
      { rows: [row('أ', 'A-1'), row('ب', 'B-1'), row('ج', 'C-1')] }, { cookie })
    expect(tooMany.status).toBe(403)
    expect(tooMany.data.code).toBe('PLAN_LIMIT')
    // Atomic: nothing from the refused import landed.
    const after = await call('GET', '/api/products', undefined, { cookie })
    expect(JSON.stringify(after.data)).not.toContain('A-1')

    const fits = await call('POST', '/api/products/import',
      { rows: [row('أ', 'A-1'), row('ب', 'B-1')] }, { cookie })
    expect(fits.status).toBe(200)
    expect(fits.data.created).toBe(2)
    // A new variant (size) of an existing product is not a new product.
    const variant = await call('POST', '/api/products/import',
      { rows: [{ ...row('أ', 'A-2'), size: 'L' }] }, { cookie })
    expect(variant.status).toBe(200)
    // But a third distinct product still hits the limit.
    const third = await call('POST', '/api/products/import',
      { rows: [row('ج', 'C-1')] }, { cookie })
    expect(third.status).toBe(403)
    await db.query("UPDATE subscription_plans SET max_products = 1000 WHERE code = 'trial'")
  }, 60000)
})
