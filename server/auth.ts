// Server-side PIN auth: scrypt hashing (slow KDF, unlike the offline SHA-256),
// opaque session token in an httpOnly cookie, only its SHA-256 stored in DB.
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
}

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = randomBytes(32).toString('hex')
  const tokenHash = createHash('sha256').update(token).digest('hex')
  await db.query(
    `INSERT INTO sessions(token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + ($3 || ' days')::interval)`,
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
    `SELECT u.id, u.username, u.name, u.role, u.branch_id, u.platform_admin
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`,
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
