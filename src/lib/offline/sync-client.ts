/**
 * Sync client for the offline sale queue.
 *
 * Expected server contract (NOT implemented here — see
 * docs/offline-sync-backup-status.md for the server-side checklist):
 *
 *   POST /api/sync/sales-batch
 *   { deviceId, sentAt, sales: [{ idempotencyKey, payloadHash, ...payload }] }
 *   payload may carry branchId and per-item pack `factor`; the server
 *   also dedupes against an online checkout already applied under the
 *   same idempotencyKey (lost-response case) as `duplicate`.
 *   -> 200 { results: [{ idempotencyKey,
 *              status: 'applied' | 'duplicate' | 'conflict' | 'rejected',
 *              serverSaleId?, conflicts?, error?, retryable? }] }
 *
 * `duplicate` means the key was already applied: treated as success.
 * `conflict` parks the sale for explicit resolution (no auto-retry).
 * Network errors / 5xx retry the whole batch with queue backoff.
 * 401/403 also retry with backoff: an expired session is fixed by
 * logging in again, and parking the sales terminally used to strand
 * them forever after a routine re-login.
 */
import type { QueuedSale, SaleConflict, SaleQueue } from './sale-queue'

export const SALES_BATCH_ENDPOINT = '/api/sync/sales-batch'

export interface SalesBatchResult {
  idempotencyKey: string
  status: 'applied' | 'duplicate' | 'conflict' | 'rejected'
  serverSaleId?: string | null
  conflicts?: SaleConflict[]
  error?: string
  retryable?: boolean
}

export interface SyncSummary {
  attempted: number
  applied: number
  duplicates: number
  conflicts: number
  rejected: number
  /** Sales put back for a later retry (network/5xx/missing result). */
  deferred: number
  skipped: boolean
  error: string | null
}

export interface SyncClientOptions {
  queue: SaleQueue
  deviceId: string
  endpoint?: string
  batchSize?: number
  timeoutMs?: number
  fetchFn?: typeof fetch
  /** Returns the current auth token, if any. Never stored by this client. */
  getAuthToken?: () => string | null | Promise<string | null>
  now?: () => number
}

const emptySummary = (): SyncSummary => ({
  attempted: 0,
  applied: 0,
  duplicates: 0,
  conflicts: 0,
  rejected: 0,
  deferred: 0,
  skipped: false,
  error: null,
})

export class SaleSyncClient {
  private queue: SaleQueue
  private deviceId: string
  private endpoint: string
  private batchSize: number
  private timeoutMs: number
  private fetchFn: typeof fetch
  private getAuthToken?: SyncClientOptions['getAuthToken']
  private now: () => number
  private inFlight = false

  constructor(options: SyncClientOptions) {
    this.queue = options.queue
    this.deviceId = options.deviceId
    this.endpoint = options.endpoint ?? SALES_BATCH_ENDPOINT
    this.batchSize = options.batchSize ?? 50
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.fetchFn = options.fetchFn ?? ((...args) => fetch(...args))
    this.getAuthToken = options.getAuthToken
    this.now = options.now ?? (() => Date.now())
  }

  /** One sync pass over due sales. Concurrent calls are skipped, not queued. */
  async syncOnce(): Promise<SyncSummary> {
    const summary = emptySummary()
    if (this.inFlight) return { ...summary, skipped: true }
    this.inFlight = true
    try {
      const due = this.queue.dueForSync(this.batchSize)
      if (due.length === 0) return summary
      summary.attempted = due.length
      await this.processBatch(due, summary)
      return summary
    } finally {
      this.inFlight = false
    }
  }

  private async processBatch(due: QueuedSale[], summary: SyncSummary): Promise<void> {
    const keys = due.map((s) => s.idempotencyKey)
    // A storage failure here must not kill sync (or wedge inFlight):
    // the queue keeps state in memory and the idempotency keys make
    // sending anyway safe.
    try { this.queue.markSyncing(keys) } catch { /* send anyway */ }
    let response: Response
    try {
      response = await this.postBatch(due)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      for (const key of keys) this.queue.markFailed(key, message)
      summary.deferred += keys.length
      summary.error = message
      return
    }
    if (response.status === 413 && due.length > 1) {
      // Oversized batch (many sales x many lines): retrying it whole
      // would 413 forever and block every sale behind it. Split and
      // send the halves; idempotency keys make this safe.
      const mid = Math.ceil(due.length / 2)
      await this.processBatch(due.slice(0, mid), summary)
      await this.processBatch(due.slice(mid), summary)
      return
    }
    if (response.status === 401 || response.status === 403) {
      // Short fixed retry: the fix is re-login, after which the next
      // periodic sync must pick these up in seconds — exponential
      // backoff parked them for minutes past a successful re-login.
      for (const key of keys) {
        this.queue.markFailed(
          key,
          `auth rejected (HTTP ${response.status}) — سجّل دخولك تاني والمزامنة هتكمل`,
          { retryDelayMs: 10_000 },
        )
      }
      summary.deferred += keys.length
      summary.error = `auth rejected (HTTP ${response.status})`
      return
    }
    if (!response.ok) {
      // 5xx / 429 / anything else: whole batch retries with backoff.
      // A single sale that alone exceeds the body limit can never sync:
      // park it terminally instead of looping on 413.
      const terminal = response.status === 413
      for (const key of keys) {
        this.queue.markFailed(key, `HTTP ${response.status}`, { retryable: !terminal })
      }
      summary.deferred += keys.length
      summary.error = `HTTP ${response.status}`
      return
    }

    const body = (await response.json().catch(() => null)) as {
      results?: SalesBatchResult[]
    } | null
    const results = new Map((body?.results ?? []).map((r) => [r.idempotencyKey, r]))

    for (const sale of due) {
      const result = results.get(sale.idempotencyKey)
      if (!result) {
        // Server did not mention this sale: unknown outcome, retry later.
        // Idempotency key makes the retry safe either way.
        this.queue.markFailed(sale.idempotencyKey, 'missing result in batch response')
        summary.deferred++
        continue
      }
      switch (result.status) {
        case 'applied':
          this.queue.markSynced(sale.idempotencyKey, result.serverSaleId ?? null)
          summary.applied++
          break
        case 'duplicate':
          this.queue.markSynced(sale.idempotencyKey, result.serverSaleId ?? null)
          summary.duplicates++
          break
        case 'conflict':
          this.queue.markConflict(sale.idempotencyKey, result.conflicts ?? [])
          summary.conflicts++
          break
        case 'rejected':
          this.queue.markFailed(sale.idempotencyKey, result.error ?? 'rejected by server', {
            retryable: result.retryable ?? false,
          })
          summary.rejected++
          break
        default:
          this.queue.markFailed(
            sale.idempotencyKey,
            `unknown result status: ${String(result.status)}`,
          )
          summary.deferred++
      }
    }
  }

  private async postBatch(due: QueuedSale[]): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const token = this.getAuthToken ? await this.getAuthToken() : null
      if (token) headers.Authorization = `Bearer ${token}`
      return await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          deviceId: this.deviceId,
          sentAt: new Date(this.now()).toISOString(),
          sales: due.map((sale) => ({
            ...sale.payload,
            idempotencyKey: sale.idempotencyKey,
            payloadHash: sale.payloadHash,
          })),
        }),
      })
    } finally {
      clearTimeout(timer)
    }
  }
}
