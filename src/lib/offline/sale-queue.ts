/**
 * Idempotent offline sale queue.
 *
 * A sale rung up while offline is stored here with a client-generated
 * idempotency key. The same key is sent on every retry, so the server can
 * dedupe (`duplicate` = already applied = success) and a sale is never
 * applied twice even if the response was lost.
 *
 * Stock/price conflicts reported by the server park the sale in `conflict`
 * state — never auto-retried, never silently dropped. A human (or an
 * explicit policy) resolves it with one of the strategies in
 * resolveConflict(); every resolution is recorded in `resolutions`.
 */
import { scopeMatches, type OfflineScope } from './scope'
import {
  defaultStorage,
  isPersistentStorage,
  newId,
  readableLocalStorage,
  payloadFingerprint,
  roundMoney,
  writeJson,
  type KeyValueStorage,
} from './storage'

export const SALE_QUEUE_KEY = 'kayan-offline-sale-queue-v1'
/** Corrupt queue JSON is quarantined here verbatim, never overwritten. */
export const SALE_QUEUE_CORRUPT_KEY = 'kayan-offline-sale-queue-corrupt-v1'

export type QueuedSaleStatus =
  | 'pending' // waiting to be sent (or waiting for its retry time)
  | 'syncing' // a sync attempt is in flight
  | 'synced' // server applied it (or reported duplicate)
  | 'conflict' // server refused: stock/price conflict, needs resolution
  | 'failed' // terminal or retryable failure; see nextRetryAt
  | 'cancelled' // resolved by cancelling; never sent again

export interface OfflineSaleItem {
  variantId: string
  /** Pieces. For pack lines this is packs * factor (same as checkout). */
  quantity: number
  /** Price per piece (pack price / factor for pack lines). */
  unitPrice: number
  /**
   * Pack factor (3/6/12) or sale-unit factor when > 1. The sync endpoint
   * prices pack lines from the pack price exactly like online checkout;
   * without it a dozen line would look like a price change. Omitted = 1.
   */
  factor?: number
  /** Sold unit name (dozen/half_dozen/...) kept with the factor. */
  unit?: string
  /**
   * Per-piece price this line was rung up at offline. Set only by the
   * accept-server-price / adjust-to-available resolutions alongside
   * honorPaidTotal (which rewrite unitPrice to the server price): it is
   * the proof the server checks before booking a price difference, so
   * no difference is generated when the price never actually changed.
   */
  offlineOriginalUnitPrice?: number
}

export interface OfflineSalePayload {
  /** Client clock time the sale was rung up (ISO). Server keeps its own time too. */
  createdAt: string
  customerId: string | null
  shiftId: string | null
  /** Branch the sale was rung up in; omitted = syncing user's branch. */
  branchId?: string
  paymentMethod: string
  /** Amount actually taken (allocations sum); omitted on legacy queue entries = full total. */
  paid?: number
  /** Split allocations; omitted on legacy entries. */
  payments?: Array<{ method: string; amount: number }>
  items: OfflineSaleItem[]
  discount: number
  taxRate?: number
  taxInclusive?: boolean
  /** items total - discount + VAT, recomputed locally; server recomputes too. */
  total: number
  note: string | null
  /** Set only by the 'retry-as-is' conflict resolution. */
  allowNegativeStock?: boolean
  /**
   * Set by accept-server-price / adjust-to-available when the server
   * total rose above the amount actually taken and there is no customer
   * to carry the difference: the server books the shortfall as an
   * audited price-difference discount so the invoice total equals the
   * money already in the drawer (never an invented receivable).
   */
  honorPaidTotal?: boolean
  /** Total the customer actually paid under, before the rise. The server
   *  verifies paid >= this before honoring (partial payments refuse). */
  offlineOriginalTotal?: number
  /** Tax terms the sale was rung up under, preserved with honorPaidTotal
   *  so the server can verify the rise over the original terms. */
  offlineOriginalTaxRate?: number
  offlineOriginalTaxInclusive?: boolean
  /**
   * Set only by 'retry-as-is': apply the sale at the exact price/tax
   * terms it was rung up under. Manager-only on the server, like
   * allowNegativeStock.
   */
  honorOfflineTerms?: boolean
}

export interface OfflineSaleInput {
  /** Caller-supplied idempotency key; generated when omitted. Reuse the
   *  same key when re-enqueueing the same physical sale. */
  idempotencyKey?: string
  createdAt?: string
  customerId?: string | null
  shiftId?: string | null
  branchId?: string | null
  paymentMethod?: string
  paid?: number
  payments?: Array<{ method: string; amount: number }>
  /** Shop/user/branch that rung this sale up (shared-device isolation). */
  scope?: OfflineScope | null
  items: OfflineSaleItem[]
  discount?: number
  taxRate?: number
  taxInclusive?: boolean
  note?: string | null
  allowNegativeStock?: boolean
  honorPaidTotal?: boolean
  offlineOriginalTotal?: number
  offlineOriginalTaxRate?: number
  offlineOriginalTaxInclusive?: boolean
  honorOfflineTerms?: boolean
}

export interface SaleConflict {
  variantId: string
  reason: 'insufficient_stock' | 'price_changed' | 'unknown_variant' | string
  requested: number
  available: number | null
  clientPrice: number | null
  serverPrice: number | null
  /** Pack factor/unit of the conflicting line: one variant can conflict
   *  as pieces AND as a dozen at different per-piece prices. */
  factor?: number
  unit?: string
  /** tax_changed conflicts: the shop tax terms now in force. */
  serverTaxRate?: number
  serverTaxInclusive?: boolean
}

export interface ConflictResolution {
  strategy: ConflictStrategy
  at: string
  detail: string
}

export type ConflictStrategy =
  | 'adjust-to-available' // shrink quantities to available stock (drop empty lines)
  | 'accept-server-price' // take server prices, keep quantities
  | 'retry-as-is' // force: server may drive stock negative (explicit override)
  | 'cancel' // abandon the sale locally; server never sees it again

export interface QueuedSale {
  idempotencyKey: string
  /** Owner scope; absent only on legacy entries queued before scoping. */
  owner?: OfflineScope | null
  payload: OfflineSalePayload
  payloadHash: string
  status: QueuedSaleStatus
  attempts: number
  nextRetryAt: string | null
  lastError: string | null
  serverSaleId: string | null
  conflicts: SaleConflict[]
  resolutions: ConflictResolution[]
  createdAt: string
  updatedAt: string
}

/**
 * The queue could not be persisted (storage full / unavailable). Thrown
 * by human-facing actions (enqueue, conflict resolution, requeue) so the
 * seller is told immediately and keeps the cart — a sale must never be
 * reported saved when it only exists in memory and a reload would lose it.
 */
export class QueuePersistenceError extends Error {
  constructor(cause: string) {
    super(`تعذّر حفظ الفاتورة على الجهاز (التخزين مليان أو غير متاح: ${cause}) — الفاتورة ما اتحفظتش، فضّي مساحة وحاول تاني وما تسلّمش البضاعة قبل ما تتحفظ`)
    this.name = 'QueuePersistenceError'
  }
}

export interface QueuePersistenceStatus {
  /** True when the queue is durably stored (or storage is injected). */
  ok: boolean
  /** Storage backend survives a reload. */
  persistent: boolean
  /** In-memory state is ahead of storage (last write failed). */
  dirty: boolean
  error: string | null
}

export class IdempotencyConflictError extends Error {
  constructor(key: string) {
    super(
      `Idempotency key "${key}" already exists with a different payload; refusing to overwrite the queued sale`,
    )
    this.name = 'IdempotencyConflictError'
  }
}

export interface SaleQueueOptions {
  storage?: KeyValueStorage
  /** Override persistence detection (injected storage defaults to trusted). */
  persistent?: boolean
  scope?: OfflineScope | null
  now?: () => number
  /** Base for exponential backoff; attempt n waits base * 2^(n-1), capped. */
  baseRetryMs?: number
  maxRetryMs?: number
  /** A sale stuck in `syncing` longer than this is recovered to `pending`. */
  staleSyncingMs?: number
  random?: () => number
}

const DEFAULT_BASE_RETRY_MS = 5_000
const DEFAULT_MAX_RETRY_MS = 5 * 60_000
const DEFAULT_STALE_SYNCING_MS = 2 * 60_000

export function normalizeSalePayload(input: OfflineSaleInput, nowMs: number): OfflineSalePayload {
  // Validate against the sync contract HERE, while the customer is still
  // at the counter: the server terminally rejects fractional pieces,
  // pack quantities not divisible by their factor, discount over the
  // subtotal and unknown payment methods — queueing those would park a
  // paid sale that can never sync.
  const items = (input.items ?? []).map((item) => {
    const quantity = Number(item.quantity)
    const unitPrice = Number(item.unitPrice)
    if (!item.variantId) throw new Error('Offline sale item is missing variantId')
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new Error(`Offline sale item ${item.variantId} has invalid quantity ${item.quantity}`)
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new Error(`Offline sale item ${item.variantId} has invalid unitPrice ${item.unitPrice}`)
    }
    const factor = item.factor == null ? 1 : Number(item.factor)
    if (!Number.isInteger(factor) || factor < 1 || quantity % factor !== 0) {
      throw new Error(`Offline sale item ${item.variantId} has invalid factor ${item.factor}`)
    }
    // Omit factor=1 / no branchId so payloads queued before these fields
    // existed keep the exact same fingerprint (no false idempotency
    // conflict when the same sale is re-enqueued after an app update).
    return {
      variantId: String(item.variantId),
      quantity,
      unitPrice: roundMoney(unitPrice),
      ...(factor > 1 ? { factor } : {}),
      ...(typeof item.unit === 'string' && item.unit ? { unit: item.unit } : {}),
      ...(item.offlineOriginalUnitPrice != null
        && Number.isFinite(Number(item.offlineOriginalUnitPrice))
        && Number(item.offlineOriginalUnitPrice) >= 0
        ? { offlineOriginalUnitPrice: roundMoney(Number(item.offlineOriginalUnitPrice)) } : {}),
    }
  })
  if (items.length === 0) throw new Error('Offline sale has no items')
  if (items.length > 200) throw new Error('Offline sale has more than 200 items')
  const subtotal = roundMoney(items.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0))
  const discountRaw = Number(input.discount ?? 0)
  if (!Number.isFinite(discountRaw) || discountRaw < 0) throw new Error('Offline sale discount is invalid')
  const discount = roundMoney(discountRaw)
  if (discount > subtotal) throw new Error('Offline sale discount exceeds subtotal')
  const paymentMethod = input.paymentMethod ?? 'cash'
  if (!['cash', 'card', 'transfer', 'credit'].includes(paymentMethod)) {
    throw new Error(`Offline sale payment method is invalid: ${paymentMethod}`)
  }
  if (input.paid != null && (!Number.isFinite(Number(input.paid)) || Number(input.paid) < 0)) {
    throw new Error('Offline sale paid amount is invalid')
  }
  const payments = (input.payments ?? []).flatMap((pay) => {
    if (!['cash', 'card', 'transfer'].includes(pay.method)
      || !Number.isFinite(Number(pay.amount)) || Number(pay.amount) < 0) {
      throw new Error(`Offline sale payment allocation is invalid: ${pay.method} ${pay.amount}`)
    }
    return Number(pay.amount) > 0 ? [{ method: pay.method, amount: roundMoney(pay.amount) }] : []
  })
  // The clamped rate is the rate the total is computed with: a stored
  // taxRate of 140 (or -14) used to queue a total the server would
  // never reproduce, so paid and total disagreed at sync.
  const hasTax = input.taxRate != null && Number.isFinite(Number(input.taxRate))
  const taxRate = hasTax ? Math.max(0, Math.min(100, Number(input.taxRate))) : null
  const net = roundMoney(subtotal - discount)
  return {
    createdAt: input.createdAt ?? new Date(nowMs).toISOString(),
    customerId: input.customerId ?? null,
    shiftId: input.shiftId ?? null,
    ...(input.branchId ? { branchId: input.branchId } : {}),
    paymentMethod,
    ...(input.paid != null ? { paid: roundMoney(Number(input.paid)) } : {}),
    ...(payments.length ? { payments } : {}),
    items,
    discount,
    // Explicit taxRate: 0 must survive: it is the terms the customer paid
    // under. Dropping it made the sync endpoint fall back to current shop
    // VAT and add tax on top of an already-paid total.
    ...(taxRate != null ? { taxRate, taxInclusive: Boolean(input.taxInclusive) } : {}),
    total: taxRate && !input.taxInclusive
      ? roundMoney(net + roundMoney(net * taxRate / 100)) : net,
    note: input.note ?? null,
    ...(input.allowNegativeStock ? { allowNegativeStock: true } : {}),
    ...(input.honorPaidTotal ? { honorPaidTotal: true } : {}),
    ...(input.honorPaidTotal && input.offlineOriginalTotal != null
      ? { offlineOriginalTotal: roundMoney(Number(input.offlineOriginalTotal)) } : {}),
    ...(input.honorPaidTotal && input.offlineOriginalTaxRate != null
      && Number.isFinite(Number(input.offlineOriginalTaxRate))
      ? {
          offlineOriginalTaxRate: Math.max(0, Math.min(100, Number(input.offlineOriginalTaxRate))),
          offlineOriginalTaxInclusive: Boolean(input.offlineOriginalTaxInclusive),
        } : {}),
    ...(input.honorOfflineTerms ? { honorOfflineTerms: true } : {}),
  }
}

const QUEUED_STATUSES = new Set(['pending', 'syncing', 'synced', 'conflict', 'failed', 'cancelled'])

/**
 * A stored row from an older build (or a partially corrupted write) must
 * never crash the queue panel or poison stats with NaN: unknown statuses
 * and non-array items are dropped (raw stays quarantined by the caller),
 * missing arrays/counters default instead of throwing on .length.
 */
function sanitizeQueuedSale(e: any): QueuedSale | null {
  if (!e || typeof e.idempotencyKey !== 'string' || !e.idempotencyKey) return null
  if (!QUEUED_STATUSES.has(e.status)) return null
  if (!e.payload || !Array.isArray(e.payload.items) || e.payload.items.length === 0) return null
  return {
    ...e,
    attempts: Number.isFinite(Number(e.attempts)) ? Math.max(0, Math.trunc(Number(e.attempts))) : 0,
    nextRetryAt: typeof e.nextRetryAt === 'string' ? e.nextRetryAt : null,
    lastError: typeof e.lastError === 'string' ? e.lastError : null,
    serverSaleId: typeof e.serverSaleId === 'string' ? e.serverSaleId : null,
    conflicts: Array.isArray(e.conflicts) ? e.conflicts : [],
    resolutions: Array.isArray(e.resolutions) ? e.resolutions : [],
    payloadHash: typeof e.payloadHash === 'string' ? e.payloadHash : '',
    createdAt: typeof e.createdAt === 'string' ? e.createdAt : new Date(0).toISOString(),
    updatedAt: typeof e.updatedAt === 'string' ? e.updatedAt : new Date(0).toISOString(),
  }
}

export class SaleQueue {
  private scope: OfflineScope | null
  private storage: KeyValueStorage
  /** Last known queue kept in memory when persistence fails (quota /
   *  private mode): sync keeps working from memory instead of dying
   *  until reload, and the next successful save flushes everything. */
  private memory: QueuedSale[] | null = null
  private memoryDirty = false
  private persistent: boolean
  private lastPersistenceError: string | null = null
  private quarantinedRaw: string | null = null
  private now: () => number
  private baseRetryMs: number
  private maxRetryMs: number
  private staleSyncingMs: number
  private random: () => number

  constructor(options: SaleQueueOptions = {}) {
    this.scope = options.scope ?? null
    // Prefer readable localStorage over the memory fallback: a full
    // storage must fail writes loudly (enqueue throws) instead of
    // silently "saving" sales into memory that a reload would lose,
    // and existing queued sales must stay visible.
    this.storage = options.storage ?? readableLocalStorage() ?? defaultStorage()
    this.persistent = options.persistent
      ?? (options.storage ? true : isPersistentStorage(this.storage))
    this.now = options.now ?? (() => Date.now())
    this.baseRetryMs = options.baseRetryMs ?? DEFAULT_BASE_RETRY_MS
    this.maxRetryMs = options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS
    this.staleSyncingMs = options.staleSyncingMs ?? DEFAULT_STALE_SYNCING_MS
    this.random = options.random ?? Math.random
  }

  /** Set the signed-in shop/user/branch. All reads/sync are scoped to it. */
  setScope(scope: OfflineScope | null): void {
    this.scope = scope
  }

  getScope(): OfflineScope | null {
    return this.scope
  }

  private visible(sale: QueuedSale): boolean {
    if (!this.scope || (!this.scope.organizationId && !this.scope.userId)) return true
    // Legacy unscoped entries stay quarantined (invisible, never synced
    // under whoever logs in next) until explicitly claimed.
    // A cashier sees/syncs only their own queue; a manager may drain a
    // cashier's pending sales for the same shop. Branch does not hide a
    // sale from a manager: the payload carries the branch it was rung
    // up in, and a manager whose home branch differs (or who switched
    // branches after queueing) must still see and drain it — scoping
    // managers to their home branch stranded branch-B sales forever.
    // (The catalog cache keeps its branch scope: serving branch A's
    // prices/stock in branch B is a different, real hazard.)
    return scopeMatches(sale.owner, this.scope,
      { requireUser: this.scope.role === 'cashier', ignoreBranch: this.scope.role !== 'cashier' })
  }

  /**
   * One-time migration: assign pre-scoping entries to the current scope.
   * Only call for the shop that owned this device before the upgrade —
   * the runtime claims automatically on first scoped login and records it.
   */
  claimLegacy(scope: OfflineScope): number {
    const sales = this.loadAll()
    let claimed = 0
    for (const sale of sales) {
      if (!sale.owner || (!sale.owner.organizationId && !sale.owner.userId)) {
        sale.owner = scope
        claimed++
      }
    }
    if (claimed) this.saveAll(sales)
    return claimed
  }

  /** Entries owned by other shops/users on this device (count only). */
  foreignCount(): number {
    return this.loadAll().filter((s) => !this.visible(s)).length
  }

  /** Raw corrupt queue JSON preserved for manual recovery, if any. */
  corruptQuarantine(): string | null {
    if (this.quarantinedRaw) return this.quarantinedRaw
    try { return this.storage.getItem(SALE_QUEUE_CORRUPT_KEY) } catch { return null }
  }

  private quarantine(raw: string): void {
    this.quarantinedRaw = raw
    try {
      const existing = this.storage.getItem(SALE_QUEUE_CORRUPT_KEY)
      if (existing !== raw) this.storage.setItem(SALE_QUEUE_CORRUPT_KEY, raw)
    } catch { /* memory copy above still holds it for this session */ }
  }

  /** Salvage complete sale objects from truncated/corrupt queue JSON. */
  private salvage(raw: string): QueuedSale[] {
    const out: QueuedSale[] = []
    let depth = 0; let start = -1; let inString = false; let escaped = false
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') { if (depth === 0) start = i; depth++ }
      else if (ch === '}') {
        depth--
        if (depth === 0 && start >= 0) {
          try {
            const entry = JSON.parse(raw.slice(start, i + 1))
            if (entry && typeof entry.idempotencyKey === 'string' && entry.payload?.items)
              out.push(entry)
          } catch { /* incomplete object: raw stays quarantined */ }
          start = -1
        }
      }
    }
    return out
  }

  private loadAll(): QueuedSale[] {
    if (this.memoryDirty && this.memory) return structuredClone(this.memory)
    let rawText: string | null = null
    try { rawText = this.storage.getItem(SALE_QUEUE_KEY) } catch { rawText = null }
    let sales: QueuedSale[] = []
    if (rawText) {
      let parsed: unknown = null
      try { parsed = JSON.parse(rawText) } catch { parsed = null }
      if (Array.isArray(parsed)) {
        sales = parsed.flatMap((e: any) => {
          const clean = sanitizeQueuedSale(e)
          return clean ? [clean] : []
        })
        if (sales.length !== parsed.length) this.quarantine(rawText)
      } else {
        // Corrupt JSON must never silently wipe pending invoices: keep
        // the raw blob quarantined and salvage every complete entry.
        this.quarantine(rawText)
        sales = this.salvage(rawText).flatMap((e: any) => {
          const clean = sanitizeQueuedSale(e)
          return clean ? [clean] : []
        })
        if (sales.length) this.saveAll(sales)
      }
    }
    // Crash recovery: a sale left in `syncing` by a closed app goes back to
    // pending. Safe because the idempotency key is unchanged — if the
    // server did apply it, the retry comes back `duplicate`.
    let changed = false
    for (const sale of sales) {
      if (
        sale.status === 'syncing' &&
        this.now() - Date.parse(sale.updatedAt) > this.staleSyncingMs
      ) {
        sale.status = 'pending'
        sale.nextRetryAt = null
        changed = true
      }
    }
    if (changed) this.saveAll(sales)
    return sales
  }

  private saveAll(sales: QueuedSale[]): boolean {
    this.memory = structuredClone(sales)
    if (!this.persistent) {
      // Memory-only backend: nothing here survives a reload. Keep the
      // in-memory copy for this session, but report not-saved so
      // human-facing actions throw instead of claiming success.
      this.memoryDirty = true
      this.lastPersistenceError = 'persistent storage unavailable'
      return false
    }
    try {
      writeJson(this.storage, SALE_QUEUE_KEY, sales)
      this.memoryDirty = false
      this.lastPersistenceError = null
      return true
    } catch (e) {
      // Quota/private-mode: keep serving from memory; a later save
      // retries persistence. Sync marks must not throw (the sale is
      // safe in memory + idempotency key), but enqueue/resolve/requeue
      // check this result and surface the failure to the seller.
      this.memoryDirty = true
      this.lastPersistenceError = e instanceof Error ? e.message : String(e)
      return false
    }
  }

  /** Durability of the queue right now, for UI warnings. */
  persistenceStatus(): QueuePersistenceStatus {
    return {
      ok: this.persistent && !this.memoryDirty,
      persistent: this.persistent,
      dirty: this.memoryDirty,
      error: this.lastPersistenceError,
    }
  }

  /** Retry persisting the in-memory queue (e.g. after freeing space). */
  flushPersistence(): boolean {
    if (!this.memoryDirty) return this.persistent
    return this.saveAll(this.loadAll())
  }

  private requirePersisted(saved: boolean): void {
    if (!saved) throw new QueuePersistenceError(this.lastPersistenceError ?? 'unknown')
  }

  private touch(sale: QueuedSale): void {
    sale.updatedAt = new Date(this.now()).toISOString()
  }

  /**
   * Add a sale. Re-enqueueing the same key + same payload returns the
   * existing entry (deduped). `createdAt` is excluded from that
   * comparison: it is regenerated on every enqueue attempt, so the same
   * physical sale retried a second later is still the same sale (the
   * first createdAt is kept). Same key + genuinely different payload
   * throws — that is a caller bug and must never silently replace a
   * rung-up sale.
   */
  enqueue(input: OfflineSaleInput): { sale: QueuedSale; deduped: boolean } {
    const payload = normalizeSalePayload(input, this.now())
    const key = input.idempotencyKey?.trim() || newId('sale')
    const hash = payloadFingerprint(payload)
    const sales = this.loadAll()
    // The owner branch is the branch the sale was rung up in (payload),
    // not the seller's home branch: a manager switched to branch B
    // queues a branch-B sale even though their scope says branch A.
    const baseOwner = input.scope ?? this.scope
    const owner = baseOwner && payload.branchId
      ? { ...baseOwner, branchId: payload.branchId }
      : baseOwner
    const existing = sales.find((s) => s.idempotencyKey === key)
    // Branch is not identity here: a legacy entry queued before the
    // owner-branch stamp carries the seller's home branch, and the
    // same physical sale re-enqueued after an update must dedupe,
    // not throw. Organization/user mismatch still refuses.
    if (existing && owner && existing.owner && !scopeMatches(existing.owner, owner, { ignoreBranch: true })) {
      throw new IdempotencyConflictError(key)
    }
    if (existing) {
      const { createdAt: _existingAt, ...existingRest } = existing.payload
      const { createdAt: _newAt, ...newRest } = payload
      if (payloadFingerprint(existingRest) !== payloadFingerprint(newRest)) {
        throw new IdempotencyConflictError(key)
      }
      // A deduped sale that never reached storage is still not saved:
      // retry the write (space may have freed) and fail loudly if not.
      if (this.memoryDirty || !this.persistent) this.requirePersisted(this.flushPersistence())
      return { sale: existing, deduped: true }
    }
    const nowIso = new Date(this.now()).toISOString()
    const sale: QueuedSale = {
      idempotencyKey: key,
      owner: owner ?? null,
      payload,
      payloadHash: hash,
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      lastError: null,
      serverSaleId: null,
      conflicts: [],
      resolutions: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    sales.push(sale)
    // Never report "saved" for a memory-only copy: the caller keeps the
    // cart and warns the seller. The entry stays in memory so a sync
    // before reload can still apply it exactly once (same key).
    this.requirePersisted(this.saveAll(sales))
    return { sale, deduped: false }
  }

  list(status?: QueuedSaleStatus): QueuedSale[] {
    const sales = this.loadAll().filter((s) => this.visible(s))
    return status ? sales.filter((s) => s.status === status) : sales
  }

  get(idempotencyKey: string): QueuedSale | null {
    return this.loadAll().find((s) => s.idempotencyKey === idempotencyKey && this.visible(s)) ?? null
  }

  stats(): Record<QueuedSaleStatus, number> & { total: number } {
    const counts: Record<QueuedSaleStatus, number> = {
      pending: 0,
      syncing: 0,
      synced: 0,
      conflict: 0,
      failed: 0,
      cancelled: 0,
    }
    for (const sale of this.loadAll()) if (this.visible(sale)) counts[sale.status]++
    return { ...counts, total: Object.values(counts).reduce((a, b) => a + b, 0) }
  }

  /** Sales ready to send now: pending, or failed whose retry time arrived. */
  dueForSync(limit = 50): QueuedSale[] {
    const nowMs = this.now()
    return this.loadAll()
      .filter(
        (s) =>
          this.visible(s) &&
          (s.status === 'pending' ||
            (s.status === 'failed' && s.nextRetryAt !== null && Date.parse(s.nextRetryAt) <= nowMs)),
      )
      .slice(0, Math.max(0, limit))
  }

  markSyncing(keys: string[]): void {
    const sales = this.loadAll()
    for (const sale of sales) {
      if (keys.includes(sale.idempotencyKey) && (sale.status === 'pending' || sale.status === 'failed')) {
        sale.status = 'syncing'
        sale.attempts++
        this.touch(sale)
      }
    }
    this.saveAll(sales)
  }

  markSynced(key: string, serverSaleId: string | null): void {
    this.update(key, (sale) => {
      sale.status = 'synced'
      sale.serverSaleId = serverSaleId
      sale.conflicts = []
      sale.lastError = null
      sale.nextRetryAt = null
    })
  }

  markConflict(key: string, conflicts: SaleConflict[]): void {
    this.update(key, (sale) => {
      sale.status = 'conflict'
      sale.conflicts = conflicts
      sale.nextRetryAt = null // conflicts never auto-retry
      sale.lastError = conflicts
        .map((c) => `${c.variantId}: ${c.reason} (requested ${c.requested}, available ${c.available ?? '?'})`)
        .join('; ')
    })
  }

  /**
   * Record a failed attempt. Retryable failures get exponential backoff
   * with jitter; terminal failures (retryable=false) park in `failed`
   * with no retry time until a human requeues them.
   */
  markFailed(key: string, error: string, options: { retryable?: boolean; retryDelayMs?: number } = {}): void {
    const retryable = options.retryable ?? true
    this.update(key, (sale) => {
      sale.status = 'failed'
      sale.lastError = String(error).slice(0, 500)
      if (retryable) {
        // Auth failures pass a short fixed delay: the fix is re-login,
        // and exponential backoff would keep the sale parked for minutes
        // after the seller is back in.
        const backoff = options.retryDelayMs != null
          ? Math.max(0, options.retryDelayMs)
          : Math.min(
            this.maxRetryMs,
            this.baseRetryMs * 2 ** Math.max(0, sale.attempts - 1),
          )
        const jitter = options.retryDelayMs != null ? 0 : Math.floor(this.random() * Math.min(1000, backoff * 0.2))
        sale.nextRetryAt = new Date(this.now() + backoff + jitter).toISOString()
      } else {
        sale.nextRetryAt = null
      }
    })
  }

  /** Human action: put a terminally failed sale back in line. */
  requeue(key: string): QueuedSale {
    return this.update(key, (sale) => {
      if (sale.status === 'synced' || sale.status === 'cancelled') {
        throw new Error(`Cannot requeue a ${sale.status} sale`)
      }
      sale.status = 'pending'
      sale.nextRetryAt = null
      sale.lastError = null
    }, true)
  }

  /**
   * Resolve a stock/price conflict explicitly. The idempotency key stays
   * the same: the server must only dedupe *applied* sales, so resubmitting
   * an adjusted payload under the same key is safe (documented contract).
   */
  resolveConflict(key: string, strategy: ConflictStrategy): QueuedSale {
    return this.update(key, (sale) => {
      if (sale.status !== 'conflict') {
        throw new Error(`Sale ${key} is ${sale.status}, not conflict`)
      }
      const at = new Date(this.now()).toISOString()
      let detail = ''
      // Money actually taken at the counter, and whether it covered the
      // original total in full. When a server price/tax rise pushes the
      // new total above that and no customer can carry the difference,
      // honorPaidTotal tells the server to book the shortfall as an
      // audited price-difference discount — otherwise the resubmitted
      // sale is rejected forever as partial payment without a customer.
      const paidTaken = sale.payload.payments?.length
        ? roundMoney(sale.payload.payments.reduce((sum, pay) => sum + pay.amount, 0))
        : sale.payload.paid ?? null
      const paidInFull = paidTaken != null && paidTaken >= sale.payload.total - 0.01
      // Cash tendered over the original total was handed back as change;
      // only the original total stayed in the drawer.
      const keptPaid = paidTaken != null ? Math.min(paidTaken, sale.payload.total) : null
      // Original offline terms, captured before any resolution rewrites
      // prices/tax: the proof of rise sent with honorPaidTotal. A price
      // difference is honored only when the new total actually rose over
      // these terms for the resubmitted lines — VAT switching to
      // tax-inclusive at the same total, or a stock-only shrink, must
      // not invent one.
      const originalPriceOf = (item: OfflineSaleItem): number =>
        sale.payload.items.find((o) => o.variantId === item.variantId
          && (o.factor || 1) === (item.factor || 1))?.unitPrice ?? item.unitPrice
      const originalTermsTotalFor = (items: OfflineSaleItem[], discount: number): number => {
        const subtotal = roundMoney(items.reduce(
          (sum, i) => sum + i.quantity * originalPriceOf(i), 0))
        const net = Math.max(0, roundMoney(subtotal - discount))
        const rate = sale.payload.taxRate ?? 0
        return rate && !sale.payload.taxInclusive
          ? roundMoney(net + roundMoney(net * rate / 100)) : net
      }
      const withOriginalTerms = (items: OfflineSaleItem[]): OfflineSaleItem[] =>
        items.map((i) => ({ ...i, offlineOriginalUnitPrice: originalPriceOf(i) }))
      const honorFor = (newTotal: number, items: OfflineSaleItem[], discount: number): boolean =>
        !sale.payload.customerId && paidInFull
        && newTotal > (keptPaid as number) + 0.005
        && newTotal > originalTermsTotalFor(items, discount) + 0.005
      const honorDetail = (newTotal: number): string =>
        `honorPaidTotal: total ${newTotal} over paid ${keptPaid}, difference booked as price-difference discount; `

      if (strategy === 'cancel') {
        sale.status = 'cancelled'
        detail = 'Cancelled locally; will not be sent again'
      } else if (strategy === 'retry-as-is') {
        // Force means the original terms: stock may go negative AND the
        // price/tax the customer actually paid under is honored. Without
        // honorOfflineTerms a price_changed sale conflicted forever.
        const {
          honorPaidTotal: _dropped, offlineOriginalTotal: _droppedTotal,
          offlineOriginalTaxRate: _droppedRate,
          offlineOriginalTaxInclusive: _droppedIncl, ...rest
        } = sale.payload
        sale.payload = { ...rest, allowNegativeStock: true, honorOfflineTerms: true }
        sale.status = 'pending'
        detail = 'Forced retry at original price/tax terms; server may drive stock negative (manager-only)'
      } else if (strategy === 'adjust-to-available') {
        const items: OfflineSaleItem[] = []
        // Available stock is shared across lines of one variant (piece +
        // dozen), and a pack line may only shrink in whole packs —
        // otherwise the resubmitted invoice is rejected again.
        const remainingByVariant = new Map<string, number>()
        for (const item of sale.payload.items) {
          const factor = Math.max(1, item.factor || 1)
          const conflicts = sale.conflicts.filter((c) => c.variantId === item.variantId)
          // A variant deleted while offline can never sync: keeping the
          // line (the old behavior) looped conflict -> adjust -> conflict
          // forever. Drop it like zero available stock.
          if (conflicts.some((c) => c.reason === 'unknown_variant')) {
            detail += `${item.variantId}: deleted variant dropped; `
            continue
          }
          const conflict = conflicts.find((c) => c.reason === 'insufficient_stock')
          // Price + stock conflicts arrive together for one variant.
          // Shrinking that line at the old price conflicts again on
          // price, so a line shrunk for stock also takes the server
          // price (factor-matched). A price-only line keeps its price:
          // that is accept-server-price's explicit decision.
          const priceConflict = conflict ? conflicts.find((c) =>
            c.reason === 'price_changed' && c.serverPrice != null
            && (c.factor == null || c.factor === factor)) : undefined
          const priced = priceConflict?.serverPrice != null
            ? { ...item, unitPrice: priceConflict.serverPrice }
            : item
          if (priced !== item)
            detail += `${item.variantId}: price ${item.unitPrice} -> ${priced.unitPrice}; `
          if (!conflict) {
            items.push(priced)
            continue
          }
          if (!remainingByVariant.has(item.variantId))
            remainingByVariant.set(item.variantId, Math.max(0, conflict.available ?? 0))
          const available = remainingByVariant.get(item.variantId)!
          const shrunk = Math.min(item.quantity, Math.floor(available / factor) * factor)
          remainingByVariant.set(item.variantId, available - shrunk)
          if (shrunk > 0) items.push({ ...priced, quantity: shrunk })
          detail += `${item.variantId}: ${item.quantity} -> ${shrunk}; `
        }
        if (items.length === 0) {
          sale.status = 'cancelled'
          detail += 'nothing left in stock, sale cancelled'
        } else {
          const subtotal = roundMoney(items.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0))
          const discount = Math.min(sale.payload.discount, subtotal)
          const net = roundMoney(subtotal - discount)
          const total = sale.payload.taxRate && !sale.payload.taxInclusive
            ? roundMoney(net + roundMoney(net * sale.payload.taxRate / 100)) : net
          // Cap payments at the new total (excess was refunded at the
          // counter): non-cash first, cash takes the remainder.
          let payments = sale.payload.payments
          let paid = sale.payload.paid
          if (payments?.length) {
            let room = Math.min(total, sale.payload.total)
            payments = [...payments]
              .sort((a, b) => (a.method === 'cash' ? 1 : 0) - (b.method === 'cash' ? 1 : 0))
              .map(pay => { const kept = roundMoney(Math.min(pay.amount, room)); room = roundMoney(room - kept); return { ...pay, amount: kept } })
              .filter(pay => pay.amount > 0)
            paid = roundMoney(payments.reduce((sum, pay) => sum + pay.amount, 0))
          } else if (paid != null) {
            paid = Math.min(paid, total, sale.payload.total)
          }
          const honor = honorFor(total, items, discount)
          if (honor) detail += honorDetail(total)
          sale.payload = normalizeSalePayload(
            {
              ...sale.payload,
              items: honor ? withOriginalTerms(items) : items,
              discount, payments, paid,
              honorPaidTotal: honor || undefined,
              offlineOriginalTotal: honor ? sale.payload.total : undefined,
              offlineOriginalTaxRate: honor ? (sale.payload.taxRate ?? 0) : undefined,
              offlineOriginalTaxInclusive: honor
                ? Boolean(sale.payload.taxInclusive) : undefined,
              honorOfflineTerms: undefined,
            },
            this.now(),
          )
          sale.status = 'pending'
        }
      } else if (strategy === 'accept-server-price') {
        const items = sale.payload.items.map((item) => {
          const factor = Math.max(1, item.factor || 1)
          // One variant can conflict as pieces and as a dozen at
          // different per-piece prices; match by factor when the server
          // sent it, never let the last conflict overwrite the others.
          const conflict = sale.conflicts.find((c) =>
            c.variantId === item.variantId && c.serverPrice != null
            && (c.factor == null || c.factor === factor))
          if (conflict?.serverPrice != null) {
            detail += `${item.variantId}: price ${item.unitPrice} -> ${conflict.serverPrice}; `
            return { ...item, unitPrice: conflict.serverPrice }
          }
          return item
        })
        // A tax rise arrives as its own conflict: adopt the server tax
        // terms so the queued total matches what sync will compute.
        const taxConflict = sale.conflicts.find(
          (c) => c.reason === 'tax_changed' && c.serverTaxRate != null)
        const taxRate = taxConflict ? taxConflict.serverTaxRate : sale.payload.taxRate
        const taxInclusive = taxConflict
          ? Boolean(taxConflict.serverTaxInclusive) : sale.payload.taxInclusive
        if (taxConflict)
          detail += `tax ${sale.payload.taxRate ?? 0}% -> ${taxRate}%; `
        // A price DROP can leave discount over the new subtotal and a
        // card payment over the new total — both terminally rejected at
        // sync. Cap them like adjust-to-available (excess refunded).
        const subtotal = roundMoney(items.reduce(
          (sum, i) => sum + i.quantity * roundMoney(i.unitPrice), 0))
        const discount = Math.min(sale.payload.discount, subtotal)
        const net = roundMoney(subtotal - discount)
        const total = taxRate && !taxInclusive
          ? roundMoney(net + roundMoney(net * taxRate / 100)) : net
        let payments = sale.payload.payments
        let paid = sale.payload.paid
        if (payments?.length) {
          let room = Math.min(total, sale.payload.total)
          payments = [...payments]
            .sort((a, b) => (a.method === 'cash' ? 1 : 0) - (b.method === 'cash' ? 1 : 0))
            .map(pay => { const kept = roundMoney(Math.min(pay.amount, room)); room = roundMoney(room - kept); return { ...pay, amount: kept } })
            .filter(pay => pay.amount > 0)
          paid = roundMoney(payments.reduce((sum, pay) => sum + pay.amount, 0))
        } else if (paid != null) {
          paid = Math.min(paid, total, sale.payload.total)
        }
        const honor = honorFor(total, items, discount)
        if (honor) detail += honorDetail(total)
        sale.payload = normalizeSalePayload(
          {
            ...sale.payload,
            items: honor ? withOriginalTerms(items) : items,
            discount, payments, paid,
            ...(taxConflict ? { taxRate, taxInclusive } : {}),
            honorPaidTotal: honor || undefined,
            offlineOriginalTotal: honor ? sale.payload.total : undefined,
            offlineOriginalTaxRate: honor ? (sale.payload.taxRate ?? 0) : undefined,
            offlineOriginalTaxInclusive: honor
              ? Boolean(sale.payload.taxInclusive) : undefined,
            honorOfflineTerms: undefined,
          },
          this.now(),
        )
        sale.status = 'pending'
      }

      sale.payloadHash = payloadFingerprint(sale.payload)
      sale.conflicts = []
      sale.nextRetryAt = null
      sale.lastError = null
      sale.resolutions.push({ strategy, at, detail: detail.trim() || strategy })
    }, true)
  }

  /** Drop synced/cancelled entries older than maxAgeMs. Returns removed count.
   *  Only entries visible to the current scope: on a shared device, shop
   *  B tapping "تنضيف المنتهي" must not erase shop A's queue history. */
  prune(maxAgeMs = 7 * 24 * 60 * 60 * 1000): number {
    const cutoff = this.now() - maxAgeMs
    const sales = this.loadAll()
    const kept = sales.filter(
      (s) =>
        !(
          this.visible(s) &&
          (s.status === 'synced' || s.status === 'cancelled') &&
          Date.parse(s.updatedAt) <= cutoff
        ),
    )
    if (kept.length !== sales.length) this.saveAll(kept)
    return sales.length - kept.length
  }

  private update(
    key: string,
    mutate: (sale: QueuedSale) => void,
    requirePersist = false,
  ): QueuedSale {
    const sales = this.loadAll()
    const sale = sales.find((s) => s.idempotencyKey === key)
    if (!sale) throw new Error(`Queued sale not found: ${key}`)
    mutate(sale)
    this.touch(sale)
    const saved = this.saveAll(sales)
    if (requirePersist) this.requirePersisted(saved)
    return sale
  }
}
