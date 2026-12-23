/**
 * Identity scope for everything stored on a (possibly shared) device:
 * offline sale queue, catalog cache, cached session and open shift.
 * A sale rung up for shop A must never sync under shop B's login, and
 * shop B must never see shop A's catalog/prices on the same phone.
 */
export interface OfflineScope {
  organizationId: string | null
  userId: string | null
  branchId?: string | null
  role?: string | null
}

export function scopeKey(scope: OfflineScope | null | undefined): string {
  if (!scope) return ''
  return [scope.organizationId || '', scope.userId || '', scope.branchId || ''].join('|')
}

/**
 * True when `stored` may be used under `current`.
 * - No current scope (tests / local mode): everything is visible.
 * - Stored scope missing (legacy data from before scoping): NOT usable
 *   until claimed — see SaleQueue.claimLegacy / catalog re-prime.
 * - Organization must match exactly; user/branch match when both sides
 *   know them (a manager opening the queue still sees the cashier's
 *   pending sales for the same shop+branch, but another shop never does).
 */
export function scopeMatches(
  stored: OfflineScope | null | undefined,
  current: OfflineScope | null | undefined,
  options: { requireUser?: boolean; ignoreBranch?: boolean } = {},
): boolean {
  if (!current || (!current.organizationId && !current.userId)) return true
  if (!stored || (!stored.organizationId && !stored.userId)) return false
  if (current.organizationId && stored.organizationId !== current.organizationId) return false
  if (options.requireUser && current.userId && stored.userId !== current.userId) return false
  if (!options.ignoreBranch && current.branchId && stored.branchId && stored.branchId !== current.branchId) return false
  return true
}
