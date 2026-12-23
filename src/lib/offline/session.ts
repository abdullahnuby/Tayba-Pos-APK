/**
 * Local session snapshot so closing and reopening the app with no network
 * does not lock the seller out (report item 21).
 *
 * Written only after the server confirms the session (/api/auth/me).
 * Used ONLY when the network itself fails — a definitive server answer
 * (401/403) always wins and clears the snapshot. It carries no credential:
 * the httpOnly cookie still authenticates sync when the network returns,
 * and queued sales stay pending until the server confirms them.
 * Expires after 7 days; explicit logout clears it immediately.
 */
import { defaultStorage, readJson, writeJson, type KeyValueStorage } from './storage'
import type { OfflineScope } from './scope'

export const OFFLINE_SESSION_KEY = 'kayan-offline-session-v1'
export const OFFLINE_SHIFT_KEY = 'kayan-offline-shift-v1'
export const OFFLINE_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

export interface OfflineSessionUser {
  id: string
  username: string
  name: string
  role: 'admin' | 'manager' | 'cashier'
  organizationId?: string | null
  branchId?: string | null
  organizationSlug?: string
  organizationShopCode?: string
  shopCode?: string
  mustChangeCredential?: boolean
  [key: string]: unknown
}

export interface OfflineSessionSnapshot {
  version: 1
  savedAt: string
  expiresAt: string
  user: OfflineSessionUser
  scope: OfflineScope
}

export interface OfflineShiftSnapshot {
  version: 1
  savedAt: string
  scope: OfflineScope
  shift: { id: string; userId: string; status: string; [key: string]: unknown } | null
}

export function saveOfflineSession(
  user: OfflineSessionUser,
  storage: KeyValueStorage = defaultStorage(),
  now: () => number = Date.now,
): OfflineSessionSnapshot {
  const snapshot: OfflineSessionSnapshot = {
    version: 1,
    savedAt: new Date(now()).toISOString(),
    expiresAt: new Date(now() + OFFLINE_SESSION_TTL_MS).toISOString(),
    user,
    scope: {
      organizationId: user.organizationId ?? null,
      userId: user.id,
      branchId: user.branchId ?? null,
    },
  }
  writeJson(storage, OFFLINE_SESSION_KEY, snapshot)
  return snapshot
}

export function loadOfflineSession(
  storage: KeyValueStorage = defaultStorage(),
  now: () => number = Date.now,
): OfflineSessionSnapshot | null {
  const snapshot = readJson<OfflineSessionSnapshot>(storage, OFFLINE_SESSION_KEY)
  if (!snapshot || snapshot.version !== 1 || !snapshot.user?.id) return null
  if (snapshot.user.mustChangeCredential) return null
  // Future-dated snapshot (clock skew at save time) would outlive its
  // 7-day TTL by the skew amount; refuse beyond a small tolerance.
  const savedAt = Date.parse(snapshot.savedAt)
  if (!Number.isFinite(savedAt) || savedAt - now() > 5 * 60_000) {
    storage.removeItem(OFFLINE_SESSION_KEY)
    return null
  }
  const expires = Date.parse(snapshot.expiresAt)
  if (!Number.isFinite(expires) || now() >= expires) {
    storage.removeItem(OFFLINE_SESSION_KEY)
    return null
  }
  return snapshot
}

export function clearOfflineSession(storage: KeyValueStorage = defaultStorage()): void {
  storage.removeItem(OFFLINE_SESSION_KEY)
  storage.removeItem(OFFLINE_SHIFT_KEY)
}

/** Remember the seller's open shift so offline reopening can keep selling. */
export function saveOfflineShift(
  shift: OfflineShiftSnapshot['shift'],
  scope: OfflineScope,
  storage: KeyValueStorage = defaultStorage(),
  now: () => number = Date.now,
): void {
  const snapshot: OfflineShiftSnapshot = {
    version: 1,
    savedAt: new Date(now()).toISOString(),
    scope,
    shift,
  }
  writeJson(storage, OFFLINE_SHIFT_KEY, snapshot)
}

export function loadOfflineShift(
  scope: OfflineScope,
  storage: KeyValueStorage = defaultStorage(),
): OfflineShiftSnapshot['shift'] {
  const snapshot = readJson<OfflineShiftSnapshot>(storage, OFFLINE_SHIFT_KEY)
  if (!snapshot || snapshot.version !== 1 || !snapshot.shift) return null
  if (snapshot.scope?.userId !== scope.userId) return null
  if (scope.organizationId && snapshot.scope?.organizationId !== scope.organizationId) return null
  // A shift belongs to one branch: serving branch B's open shift while
  // selling in branch A queues sales the server rejects (shift not in
  // this branch). Unknown branch on either side stays permissive.
  const shiftBranch = (snapshot.shift as { branchId?: string | null }).branchId
    ?? snapshot.scope?.branchId
  if (scope.branchId && shiftBranch && shiftBranch !== scope.branchId) return null
  if (snapshot.shift.status !== 'open') return null
  return snapshot.shift
}
