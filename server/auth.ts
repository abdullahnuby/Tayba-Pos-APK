// Server-side auth: scrypt hashing (slow KDF), opaque session token in an
// httpOnly cookie, only its SHA-256 stored in DB. Login is store-bound:
// store code (slug) + username + secret. Admins/managers use a strong
// password; cashiers use a 6-digit PIN; the PIN hash also serves as the
// operational PIN for shifts/manager approval.
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto'
import { promisify } from 'node:util'
import type { Db } from './db'

export const SESSION_COOKIE = 'tayba_session'
// Absolute cap 30 days, but a session idle for 24h dies: a shared shop
// device left logged in overnight must ask for the PIN/password again.
// expires_at is the idle deadline (sliding, see userFromRequest);
// created_at + SESSION_DAYS is the absolute cap.
const SESSION_DAYS = 30
const SESSION_IDLE_HOURS = 24
export const MAX_FAILED_LOGINS = 5
export const LOCK_MINUTES = 15

// scrypt N=32768,r=8,p=1 (OWASP minimum for scrypt), versioned format
// "s2:<salt>:<hash>". Legacy "salt:hash" (Node default N=16384) still
// verifies and is upgraded on next successful login / credential change.
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
// Async scrypt on the libuv threadpool: the sync variant blocked the whole
// event loop for every login/signup/PIN check, so a burst of auth attempts
// froze sales for everyone on the instance (report 2026-12-23).
const scryptAsync = promisify(scrypt) as (
  password: string, salt: string, keylen: number,
  options?: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>
export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16).toString('hex')
  const hash = (await scryptAsync(pin, salt, 64, SCRYPT_PARAMS)).toString('hex')
  return `s2:${salt}:${hash}`
}
// Well-formed s2 hash that matches nothing: unknown user/shop logins verify
// against this so they pay the same scrypt cost as a real account and
// response timing cannot enumerate which usernames exist.
export const DUMMY_SECRET_HASH =
  's2:00000000000000000000000000000000:' + '0'.repeat(128)
export function needsRehash(stored: string): boolean {
  return !String(stored || '').startsWith('s2:')
}

export const hashSecret = hashPin
export const verifySecret = verifyPin

const WEAK_PASSWORDS = new Set(['password123','1234567890','qwerty1234','admin12345','kayan12345','tayba12345'])
export function validateStrongPassword(password: string, username = ''): string | null {
  if (password.length < 10) return 'كلمة المرور لازم تكون 10 حروف على الأقل'
  if (!/[A-Za-z\u0600-\u06FF]/.test(password) || !/\d/.test(password))
    return 'كلمة المرور لازم فيها حروف وأرقام'
  if (username && password.toLowerCase().includes(username.toLowerCase()))
    return 'كلمة المرور ما ينفعش تحتوي اسم المستخدم'
  if (WEAK_PASSWORDS.has(password.toLowerCase()) || /^(.)\1+$/.test(password))
    return 'كلمة المرور ضعيفة، اختر واحدة أصعب'
  return null
}

export function validateCashierPin(pin: string): string | null {
  if (!/^\d{6}$/.test(pin)) return 'PIN الكاشير لازم يكون 6 أرقام بالضبط'
  if (/^(.)\1{5}$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin))
    return 'PIN سهل التخمين، اختر 6 أرقام مختلفة'
  return null
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  const parts = String(stored || '').split(':')
  const [salt, hash] = parts[0] === 's2' ? [parts[1], parts[2]] : parts
  // A malformed stored hash still pays full scrypt (against the dummy), so
  // timing never reveals which accounts have legacy/broken hashes.
  if (!salt || !hash) {
    await scryptAsync(pin, '0'.repeat(32), 64, SCRYPT_PARAMS).catch(() => undefined)
    return false
  }
  const attempt = parts[0] === 's2'
    ? await scryptAsync(pin, salt, 64, SCRYPT_PARAMS)
    : await scryptAsync(pin, salt, 64)
  const expected = Buffer.from(hash, 'hex')
  return attempt.length === expected.length && timingSafeEqual(attempt, expected)
}

export interface SessionUser {
  id: string; username: string; name: string
  role: 'admin' | 'manager' | 'cashier'; branch_id: string | null
  platform_admin?: boolean
  organization_id?: string
  must_change_password?: boolean
  must_change_pin?: boolean
  mustChangeCredential?: boolean
}

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = randomBytes(32).toString('hex')
  const tokenHash = createHash('sha256').update(token).digest('hex')
  await db.query(
    `INSERT INTO sessions(token_hash, user_id, organization_id, credential_version, expires_at)
     SELECT $1, u.id, u.organization_id, u.credential_version,
            now() + ($3 || ' hours')::interval
       FROM users u WHERE u.id = $2`,
    [tokenHash, userId, String(SESSION_IDLE_HOURS)],
  )
  return token
}

// Secure whenever the request arrived over HTTPS (directly or via the
// platform proxy) or in production — not only when NODE_ENV happens to be
// set. Plain-HTTP localhost/LAN dev keeps working because browsers would
// drop a Secure cookie there and lock the developer out.
function isSecureRequest(req?: Request): boolean {
  if (process.env.NODE_ENV === 'production') return true
  if (!req) return false
  const proto = (req.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase()
  if (proto) return proto === 'https'
  try { return new URL(req.url).protocol === 'https:' } catch { return false }
}
// The bundled Capacitor shell runs on https://localhost (Android) or
// capacitor://localhost (iOS) and calls the production API cross-site.
// Only those exact native-shell origins get SameSite=None (with Secure,
// which SameSite=None requires); every web origin keeps SameSite=Lax.
// The API additionally allowlists these origins for CORS/CSRF, so a
// random website still cannot ride the cookie.
export const NATIVE_SHELL_ORIGINS = new Set([
  'https://localhost', 'capacitor://localhost', 'ionic://localhost',
])
export function isNativeShellOrigin(origin: string | null | undefined): boolean {
  return !!origin && NATIVE_SHELL_ORIGINS.has(origin)
}
function cookieAttrs(req?: Request): string {
  if (isNativeShellOrigin(req?.headers.get('origin')))
    return 'SameSite=None; Secure'
  const secure = isSecureRequest(req) ? '; Secure' : ''
  return `SameSite=Lax${secure}`
}
export function sessionCookie(token: string, req?: Request): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; ${cookieAttrs(req)}; Max-Age=${SESSION_DAYS * 86400}`
}

export function clearCookie(req?: Request): string {
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; ${cookieAttrs(req)}; Max-Age=0`
}

export async function userFromRequest(db: Db, req: Request): Promise<SessionUser | null> {
  const cookie = req.headers.get('cookie') || ''
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-f0-9]{64})`))
  if (!match) return null
  const tokenHash = createHash('sha256').update(match[1]).digest('hex')
  const rows = await db.query<SessionUser & { session_expires_at: any; session_created_at: any }>(
    `SELECT u.id, u.username, u.name, u.role, u.branch_id, u.platform_admin,
            u.organization_id, u.must_change_password, u.must_change_pin,
            (u.must_change_password OR u.must_change_pin) AS "mustChangeCredential",
            s.expires_at AS session_expires_at, s.created_at AS session_created_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active
       AND s.created_at > now() - ($2 || ' days')::interval
       AND s.organization_id = u.organization_id
       AND s.credential_version = u.credential_version`,
    [tokenHash, String(SESSION_DAYS)],
  )
  const row = rows[0]
  if (!row) return null
  // Slide the idle deadline at most once an hour (and clamp pre-existing
  // 30-day sessions down to the idle window on first use after deploy).
  const idleDeadline = Math.min(
    Date.now() + SESSION_IDLE_HOURS * 3600_000,
    new Date(row.session_created_at).getTime() + SESSION_DAYS * 86400_000)
  if (Math.abs(new Date(row.session_expires_at).getTime() - idleDeadline) > 3600_000) {
    await db.query('UPDATE sessions SET expires_at = $2 WHERE token_hash = $1',
      [tokenHash, new Date(idleDeadline).toISOString()]).catch(() => undefined)
  }
  const { session_expires_at: _e, session_created_at: _c, ...user } = row
  return user as SessionUser
}

export async function destroySession(db: Db, req: Request): Promise<void> {
  const cookie = req.headers.get('cookie') || ''
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-f0-9]{64})`))
  if (!match) return
  const tokenHash = createHash('sha256').update(match[1]).digest('hex')
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash])
}
