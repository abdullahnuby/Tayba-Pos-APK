'use client'

/**
 * Safe UI wiring for src/lib/offline (see docs/offline-sync-backup-status.md).
 *
 * What is wired for real:
 *  - Catalog cache priming from GET /api/products (background, when stale).
 *  - Offline sale enqueue with a stable idempotency key (emergency sale UI
 *    in the launch hub + `enqueueOfflineSale` helper for the POS checkout).
 *  - Sync attempts on `online`, on app open and periodically — only when
 *    sales are actually due, respecting queue backoff.
 *  - Global error capture into the sanitized local queue + flush attempts.
 *
 * Server contracts POST /api/sync/sales-batch and POST /api/client-errors
 * exist in server mode; in local mode sync/flush defer with backoff and
 * the UI says so. Queued sales stay visible as pending/conflict until the
 * server confirms them, never as final success. POS checkout is wired
 * through src/lib/offline/checkout-offline.ts: a completed sale whose
 * network/server path fails without a definitive answer is enqueued here
 * with the checkout payload's exact idempotency key.
 */
import { useEffect, useState } from 'react'
import { CatalogCache } from '../../lib/offline/catalog-cache'
import { QueuePersistenceError, SaleQueue, type OfflineSaleInput } from '../../lib/offline/sale-queue'
import { SaleSyncClient, type SyncSummary } from '../../lib/offline/sync-client'
import { ErrorReporter, installGlobalErrorHandlers } from '../../lib/offline/error-reporter'
import { newId } from '../../lib/offline/storage'
import type { OfflineScope } from '../../lib/offline/scope'

export const OFFLINE_CHANGED_EVENT = 'kayan-offline-changed'
const DEVICE_ID_KEY = 'kayan-device-id-v1'
const PRIME_STALE_MS = 60 * 60 * 1000

export const catalogCache = new CatalogCache()
export const saleQueue = new SaleQueue()

const LEGACY_CLAIMED_KEY = 'kayan-offline-legacy-claimed-v1'
let currentScope: OfflineScope | null = null

export function getOfflineScope(): OfflineScope | null {
  return currentScope
}

/**
 * Bind queue + catalog to the signed-in shop/user/branch. Called on every
 * confirmed session (online or offline snapshot) before the shell renders,
 * so a shared device never shows or syncs another shop's offline data.
 * Pre-scoping legacy sales are claimed once by the first scoped login
 * (the device's existing shop); after that, unscoped entries quarantine.
 */
const UUID_RE = /^[0-9a-f-]{36}$/i

/** Branch the catalog cache must be scoped to: the manager's selected
 *  branch (persisted across reopen), not the user's home branch. Scoping
 *  to the home branch on reopen hid the selected branch's primed catalog
 *  (scope mismatch) until the next online prime. Cashiers never select. */
export function catalogScopeFor(scope: OfflineScope | null, selectedBranchId?: string | null): OfflineScope | null {
  if (!scope) return null
  let selected = selectedBranchId
  if (selected === undefined) {
    try { selected = localStorage.getItem('kayan-selected-branch-v1') || '' } catch { selected = '' }
  }
  if (scope.role !== 'cashier' && selected && UUID_RE.test(selected)) {
    return { ...scope, branchId: selected }
  }
  return scope
}

export function setOfflineScope(scope: OfflineScope | null): void {
  currentScope = scope
  saleQueue.setScope(scope)
  catalogCache.setScope(catalogScopeFor(scope))
  if (scope && (scope.organizationId || scope.userId)) {
    try {
      if (!localStorage.getItem(LEGACY_CLAIMED_KEY)) {
        const claimed = saleQueue.claimLegacy(scope)
        localStorage.setItem(LEGACY_CLAIMED_KEY, JSON.stringify({ at: new Date().toISOString(), claimed }))
      }
    } catch { /* storage unavailable: entries stay quarantined, never leaked */ }
  }
  notify()
}
export const errorReporter = new ErrorReporter({ appVersion: 'kayan-pos-web' })

export function deviceId(): string {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY)
    if (!id) {
      id = newId('device')
      localStorage.setItem(DEVICE_ID_KEY, id)
    }
    return id
  } catch {
    return 'device-ephemeral'
  }
}

const syncClient = new SaleSyncClient({ queue: saleQueue, deviceId: deviceId() })

function notify() {
  try {
    window.dispatchEvent(new CustomEvent(OFFLINE_CHANGED_EVENT))
  } catch {
    /* non-DOM */
  }
}

/** Stable key for one physical invoice: generate once, reuse on every retry. */
export function newOfflineSaleKey(): string {
  return newId('sale')
}

export function enqueueOfflineSale(input: OfflineSaleInput & { idempotencyKey: string }) {
  // The queue hashes the normalized payload including createdAt, which is
  // regenerated on every call — so a straight re-enqueue of the same
  // physical sale would look like a different payload and throw. Dedupe
  // here on the meaningful fields (items/payment/discount) instead; a
  // genuinely different sale under the same key still throws in enqueue.
  const existing = saleQueue.get(input.idempotencyKey)
  if (existing) {
    const sameItems =
      existing.payload.items.length === input.items.length &&
      existing.payload.items.every((item, i) => {
        const next = input.items[i]
        return (
          item.variantId === next.variantId &&
          item.quantity === next.quantity &&
          item.unitPrice === next.unitPrice &&
          (item.factor ?? 1) === (next.factor ?? 1)
        )
      })
    const sameMeta =
      existing.payload.paymentMethod === (input.paymentMethod ?? 'cash') &&
      existing.payload.discount === (input.discount ?? 0) &&
      (existing.payload.taxRate ?? null) === (input.taxRate ?? null) &&
      Boolean(existing.payload.taxInclusive) === Boolean(input.taxInclusive) &&
      existing.payload.customerId === (input.customerId ?? null) &&
      existing.payload.shiftId === (input.shiftId ?? null) &&
      (existing.payload.branchId ?? null) === (input.branchId ?? null) &&
      (existing.payload.paid ?? null) === (input.paid ?? null) &&
      JSON.stringify(existing.payload.payments ?? []) === JSON.stringify(input.payments ?? [])
    if (sameItems && sameMeta) {
      // Deduped is only "saved" if it actually reached storage (P1-6):
      // retry the write and fail loudly while storage is still full.
      if (!saleQueue.flushPersistence())
        throw new QueuePersistenceError(saleQueue.persistenceStatus().error ?? 'unknown')
      return { sale: existing, deduped: true }
    }
  }
  const result = saleQueue.enqueue(input)
  notify()
  return result
}

let primeSeq = 0

export async function primeCatalogCache(force = false): Promise<{ ok: boolean; productCount?: number; variantCount?: number; error?: string }> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'غير متصل' }
  const age = catalogCache.ageMs()
  if (!force && age != null && age < PRIME_STALE_MS) {
    const snap = catalogCache.load({ allowStale: true })
    return { ok: true, productCount: snap?.productCount, variantCount: snap?.variantCount }
  }
  // Only the LATEST prime may save: branch switch A->B starts a second
  // prime, and the slower A response used to land last and re-scope the
  // cache to A while the seller is selling in B. A logout/login during
  // the fetch likewise discards the previous shop's catalog.
  const seq = ++primeSeq
  const scopeAtStart = currentScope
  try {
    // Cashiers never select a branch: a stale selected-branch value from
    // a manager's session on this shared device must not prime (or
    // serve) another branch's stock to the cashier.
    const scope = catalogScopeFor(currentScope)
    const branchId = scope?.branchId || ''
    const branchParam = branchId ? `&branchId=${branchId}` : ''
    // Every page, verified against the server total: a catalog cache that
    // silently stops at 1000 products makes the rest unsellable offline.
    const { fetchAllPages } = await import('../../lib/pagination')
    const { items } = await fetchAllPages<any>(`/api/products?x=1${branchParam}`, { pageSize: 500 })
    // VAT terms ride with the catalog: an offline/emergency sale must
    // charge and queue the same tax the server applies at sync.
    let tax: { rate: number; inclusive: boolean } | null = null
    try {
      const settingsRes = await fetch('/api/store-settings')
      if (settingsRes.ok) {
        const settings = await settingsRes.json()
        const enabled = String(settings?.vatEnabled) === 'true'
        tax = {
          rate: enabled ? Math.max(0, Math.min(100, Number(settings?.vatRate) || 0)) : 0,
          inclusive: String(settings?.vatInclusive) === 'true',
        }
      }
    } catch { /* keep previous terms below */ }
    if (!tax) tax = catalogCache.load({ allowStale: true })?.tax ?? null
    if (seq !== primeSeq || currentScope !== scopeAtStart) {
      return { ok: false, error: 'اتغير الفرع أو المستخدم أثناء تعبئة الكاش — اتعاد التعبئة للفرع الحالي' }
    }
    catalogCache.setScope(scope)
    const { snapshot } = catalogCache.save(items, scope, tax)
    notify()
    return { ok: true, productCount: snapshot.productCount, variantCount: snapshot.variantCount }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    errorReporter.capture(e, { area: 'catalog-prime' })
    return { ok: false, error: message }
  }
}

export interface SyncAttempt {
  skippedOffline: boolean
  nothingDue: boolean
  summary: SyncSummary | null
  errorsSent: number
  errorsRemaining: number
  errorsError: string | null
}

export async function syncNow(): Promise<SyncAttempt> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { skippedOffline: true, nothingDue: false, summary: null, errorsSent: 0, errorsRemaining: errorReporter.pending().length, errorsError: null }
  }
  let due = 0
  try { due = saleQueue.dueForSync(1).length } catch { due = 1 }
  // Drain more than one batch: a long offline day can queue hundreds of
  // sales, and one 50-sale batch per minute left the rest pending long
  // after the network returned. Stop on error/deferred (backoff owns
  // the retry) or when nothing is due anymore.
  let summary: SyncSummary | null = null
  if (due) {
    for (let batch = 0; batch < 10; batch++) {
      const part = await syncClient.syncOnce().catch(() => null)
      if (!part || part.skipped || part.attempted === 0) break
      summary = summary
        ? {
            attempted: summary.attempted + part.attempted,
            applied: summary.applied + part.applied,
            duplicates: summary.duplicates + part.duplicates,
            conflicts: summary.conflicts + part.conflicts,
            rejected: summary.rejected + part.rejected,
            deferred: summary.deferred + part.deferred,
            skipped: false,
            error: part.error ?? summary.error,
          }
        : part
      if (part.error || part.deferred > 0) break
      try { if (!saleQueue.dueForSync(1).length) break } catch { break }
    }
  }
  const flush = errorReporter.pending().length ? await errorReporter.flush() : { sent: 0, remaining: 0, error: null }
  notify()
  return {
    skippedOffline: false,
    nothingDue: due === 0,
    summary,
    errorsSent: flush.sent,
    errorsRemaining: flush.remaining,
    errorsError: flush.error,
  }
}

let installed = false

/** Install once from the app shell. Returns an uninstall function. */
export function installOfflineRuntime(): () => void {
  if (installed || typeof window === 'undefined') return () => {}
  installed = true
  const uninstallErrors = installGlobalErrorHandlers(errorReporter)
  const onOnline = () => {
    void primeCatalogCache()
    void syncNow()
  }
  window.addEventListener('online', onOnline)
  // Manager switched branch: re-scope the catalog immediately (the old
  // branch's snapshot must not serve) and prime the new branch while online.
  const onBranchChanged = (event: Event) => {
    const id = (event as CustomEvent<string>).detail || ''
    catalogCache.setScope(catalogScopeFor(currentScope, id))
    notify()
    if (navigator.onLine) void primeCatalogCache()
  }
  window.addEventListener('kayan-selected-branch-changed', onBranchChanged)
  // Background: prime when stale + attempt sync of anything due.
  const kick = window.setTimeout(() => {
    void primeCatalogCache()
    void syncNow()
  }, 1500)
  const interval = window.setInterval(() => {
    if (navigator.onLine && saleQueue.dueForSync(1).length) void syncNow()
  }, 60_000)
  return () => {
    installed = false
    uninstallErrors()
    window.removeEventListener('online', onOnline)
    window.removeEventListener('kayan-selected-branch-changed', onBranchChanged)
    window.clearTimeout(kick)
    window.clearInterval(interval)
  }
}

export interface OfflineStatus {
  online: boolean
  stats: ReturnType<SaleQueue['stats']>
  /** Queue durability: ok=false means sales exist in memory only. */
  queuePersistence: ReturnType<SaleQueue['persistenceStatus']>
  /** Pending entries belonging to another shop/user on this device. */
  foreignQueued: number
  catalog: { productCount: number; variantCount: number; ageMs: number | null; stale: boolean } | null
  pendingErrors: number
}

export function readOfflineStatus(): OfflineStatus {
  const snap = catalogCache.load({ allowStale: true })
  return {
    online: typeof navigator !== 'undefined' ? navigator.onLine : true,
    stats: saleQueue.stats(),
    queuePersistence: saleQueue.persistenceStatus(),
    foreignQueued: saleQueue.foreignCount(),
    catalog: snap
      ? { productCount: snap.productCount, variantCount: snap.variantCount, ageMs: catalogCache.ageMs(snap), stale: catalogCache.isStale(snap) }
      : null,
    pendingErrors: errorReporter.pending().length,
  }
}

export function useOfflineStatus(): OfflineStatus {
  const [status, setStatus] = useState<OfflineStatus>(() => readOfflineStatus())
  useEffect(() => {
    const refresh = () => setStatus(readOfflineStatus())
    window.addEventListener(OFFLINE_CHANGED_EVENT, refresh)
    window.addEventListener('online', refresh)
    window.addEventListener('offline', refresh)
    window.addEventListener('storage', refresh)
    const interval = window.setInterval(refresh, 10_000)
    refresh()
    return () => {
      window.removeEventListener(OFFLINE_CHANGED_EVENT, refresh)
      window.removeEventListener('online', refresh)
      window.removeEventListener('offline', refresh)
      window.removeEventListener('storage', refresh)
      window.clearInterval(interval)
    }
  }, [])
  return status
}

export function formatAge(ageMs: number | null): string {
  if (ageMs == null) return 'غير معروف'
  const minutes = Math.floor(ageMs / 60_000)
  if (minutes < 1) return 'منذ أقل من دقيقة'
  if (minutes < 60) return `منذ ${minutes} دقيقة`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `منذ ${hours} ساعة`
  return `منذ ${Math.floor(hours / 24)} يوم`
}
