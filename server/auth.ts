// Server-side auth: scrypt hashing (slow KDF), opaque session token in an
// httpOnly cookie, only its SHA-256 stored in DB. Login is store-bound:
// store code (slug) + username + secret. Admins/managers use a strong
// password; cashiers use a 6-digit PIN; the PIN hash also serves as the
// operational PIN for shifts/manager approval.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto'
import type { Db } from './db'

export const SESSION_COOKIE = 'tayba_session'
const SESSION_DAYS = 30
export const MAX_FAILED_LOGINS = 5
export const LOCK_MINUTES = 15

export function hashPin(pin: string): string {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(pin, salt, 64).toString('hex')
  return `${salt}:${hash}`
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

export function verifyPin(pin: string, stored: string): boolean {
  const [salt, hash] = String(stored || '').split(':')
  if (!salt || !hash) return false
  const attempt = scryptSync(pin, salt, 64)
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
            now() + ($3 || ' days')::interval
       FROM users u WHERE u.id = $2`,
    [tokenHash, userId, String(SESSION_DAYS)],
  )
  return token
}

export function sessionCookie(token: string): string {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''
  return `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`
}

export function clearCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`
}

export async function userFromRequest(db: Db, req: Request): Promise<SessionUser | null> {
  const cookie = req.headers.get('cookie') || ''
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-f0-9]{64})`))
  if (!match) return null
  const tokenHash = createHash('sha256').update(match[1]).digest('hex')
  const rows = await db.query<SessionUser>(
    `SELECT u.id, u.username, u.name, u.role, u.branch_id, u.platform_admin,
            u.organization_id, u.must_change_password, u.must_change_pin,
            (u.must_change_password OR u.must_change_pin) AS "mustChangeCredential"
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active
       AND s.organization_id = u.organization_id
       AND s.credential_version = u.credential_version`,
    [tokenHash],
  )
  return rows[0] ?? null
}

export async function destroySession(db: Db, req: Request): Promise<void> {
  const cookie = req.headers.get('cookie') || ''
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-f0-9]{64})`))
  if (!match) return
  const tokenHash = createHash('sha256').update(match[1]).digest('hex')
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash])
}
