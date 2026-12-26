import { describe, it, expect } from 'vitest'
import { CatalogCache } from '../catalog-cache'
import { SaleQueue, IdempotencyConflictError, QueuePersistenceError, SALE_QUEUE_KEY, SALE_QUEUE_CORRUPT_KEY } from '../sale-queue'
import { MemoryStorage } from '../storage'

const T0 = Date.parse('2026-12-22T10:00:00.000Z')

describe('CatalogCache', () => {
  it('caches prices/barcodes, strips cost price, and expires by TTL', () => {
    let now = T0
    const cache = new CatalogCache({ storage: new MemoryStorage(), now: () => now, ttlMs: 60_000 })
    const { snapshot, dropped } = cache.save([
      {
        id: 'p1',
        name: 'شراب أطفال',
        category_id: 'c1',
        variants: [
          { id: 'v1', sku: 'SKU-1', barcode: '6220001', sell_price: 45, cost_price: 20, quantity: 12 },
          { id: 'v2', sku: 'SKU-2', barcode: null, sell_price: -5, quantity: 1 }, // invalid price
          { id: 'v1', sku: 'DUP', barcode: null, sell_price: 99, quantity: 1 }, // duplicate id
        ],
      },
      { id: '', name: 'broken', variants: [] },
    ])
    expect(dropped).toBe(3)
    expect(snapshot.productCount).toBe(1)
    expect(snapshot.variantCount).toBe(1)
    expect(JSON.stringify(snapshot)).not.toContain('cost')
    expect(cache.priceOf('v1')).toBe(45)
    expect(cache.findByCode('6220001')?.variant.id).toBe('v1')
    expect(cache.findByCode('SKU-1')?.product.name).toBe('شراب أطفال')
    expect(cache.search('شراب')).toHaveLength(1)
    expect(cache.isStale()).toBe(false)

    now = T0 + 61_000
    expect(cache.isStale()).toBe(true)
    expect(cache.load()).toBeNull() // stale hidden by default
    expect(cache.load({ allowStale: true })?.variantCount).toBe(1) // still usable offline
    expect(cache.priceOf('v1')).toBe(45)
  })
})

describe('SaleQueue idempotency + retry', () => {
  const saleInput = {
    idempotencyKey: 'sale_fixed_1',
    items: [{ variantId: 'v1', quantity: 2, unitPrice: 45 }],
    discount: 10,
    paymentMethod: 'cash',
  }

  it('dedupes same key+payload and refuses same key with different payload', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    const first = queue.enqueue(saleInput)
    expect(first.deduped).toBe(false)
    expect(first.sale.payload.total).toBe(80)
    const again = queue.enqueue(saleInput)
    expect(again.deduped).toBe(true)
    expect(queue.stats()).toMatchObject({ pending: 1, total: 1 })
    expect(() =>
      queue.enqueue({ ...saleInput, items: [{ variantId: 'v1', quantity: 3, unitPrice: 45 }] }),
    ).toThrow(IdempotencyConflictError)
    expect(queue.get('sale_fixed_1')?.payload.items[0].quantity).toBe(2)
  })

  it('backs off exponentially and only becomes due after nextRetryAt', () => {
    let now = T0
    const queue = new SaleQueue({
      storage: new MemoryStorage(),
      now: () => now,
      baseRetryMs: 5_000,
      random: () => 0,
    })
    queue.enqueue(saleInput)
    queue.markSyncing(['sale_fixed_1'])
    queue.markFailed('sale_fixed_1', 'network down')
    expect(queue.dueForSync()).toHaveLength(0)
    now = T0 + 5_000
    expect(queue.dueForSync()).toHaveLength(1)
    queue.markSyncing(['sale_fixed_1'])
    queue.markFailed('sale_fixed_1', 'network down')
    // second attempt waits 10s
    now = T0 + 5_000 + 9_999
    expect(queue.dueForSync()).toHaveLength(0)
    now = T0 + 5_000 + 10_000
    expect(queue.dueForSync()).toHaveLength(1)
  })

  it('terminal failures park until requeued; stale syncing recovers to pending', () => {
    let now = T0
    const storage = new MemoryStorage()
    const queue = new SaleQueue({ storage, now: () => now, staleSyncingMs: 60_000 })
    queue.enqueue(saleInput)
    queue.markSyncing(['sale_fixed_1'])
    now = T0 + 61_000 // app was closed mid-sync
    expect(queue.get('sale_fixed_1')?.status).toBe('pending')

    queue.markFailed('sale_fixed_1', 'auth rejected', { retryable: false })
    now = T0 + 10 * 60_000
    expect(queue.dueForSync()).toHaveLength(0)
    queue.requeue('sale_fixed_1')
    expect(queue.dueForSync()).toHaveLength(1)
  })
})

describe('SaleQueue stock conflict resolution', () => {
  function conflictedQueue() {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'sale_conflict',
      items: [
        { variantId: 'v1', quantity: 5, unitPrice: 45 },
        { variantId: 'v2', quantity: 1, unitPrice: 100 },
      ],
    })
    queue.markSyncing(['sale_conflict'])
    queue.markConflict('sale_conflict', [
      { variantId: 'v1', reason: 'insufficient_stock', requested: 5, available: 2, clientPrice: 45, serverPrice: 45 },
      { variantId: 'v2', reason: 'price_changed', requested: 1, available: 9, clientPrice: 100, serverPrice: 120 },
    ])
    return queue
  }

  it('conflicts never auto-retry', () => {
    const queue = conflictedQueue()
    expect(queue.stats().conflict).toBe(1)
    expect(queue.dueForSync()).toHaveLength(0)
  })

  it('adjust-to-available shrinks quantities, recomputes total, keeps the key', () => {
    const queue = conflictedQueue()
    const resolved = queue.resolveConflict('sale_conflict', 'adjust-to-available')
    expect(resolved.status).toBe('pending')
    expect(resolved.idempotencyKey).toBe('sale_conflict')
    expect(resolved.payload.items).toEqual([
      { variantId: 'v1', quantity: 2, unitPrice: 45 },
      { variantId: 'v2', quantity: 1, unitPrice: 100 },
    ])
    expect(resolved.payload.total).toBe(190)
    expect(resolved.resolutions[0].strategy).toBe('adjust-to-available')
    expect(queue.dueForSync()).toHaveLength(1)
  })

  it('accept-server-price, retry-as-is and cancel are explicit and audited', () => {
    const priced = conflictedQueue().resolveConflict('sale_conflict', 'accept-server-price')
    expect(priced.payload.items[1].unitPrice).toBe(120)
    expect(priced.payload.total).toBe(345)

    const forced = conflictedQueue().resolveConflict('sale_conflict', 'retry-as-is')
    expect(forced.status).toBe('pending')
    expect(forced.payload.allowNegativeStock).toBe(true)

    const queue = conflictedQueue()
    const cancelled = queue.resolveConflict('sale_conflict', 'cancel')
    expect(cancelled.status).toBe('cancelled')
    expect(queue.dueForSync()).toHaveLength(0)
    expect(() => queue.requeue('sale_conflict')).toThrow()
  })

  it('adjust-to-available cancels when nothing is left in stock', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({ idempotencyKey: 'k', items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }] })
    queue.markConflict('k', [
      { variantId: 'v1', reason: 'insufficient_stock', requested: 1, available: 0, clientPrice: 10, serverPrice: 10 },
    ])
    expect(queue.resolveConflict('k', 'adjust-to-available').status).toBe('cancelled')
  })
})

describe('SaleQueue corrupt JSON', () => {
  it('quarantines corrupt raw and salvages complete pending sales', () => {
    const storage = new MemoryStorage()
    const queue = new SaleQueue({ storage, now: () => T0, random: () => 0 })
    queue.enqueue({ idempotencyKey: 'keep-1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 45 }] })
    queue.enqueue({ idempotencyKey: 'keep-2', items: [{ variantId: 'v2', quantity: 1, unitPrice: 50 }] })
    const raw = storage.getItem(SALE_QUEUE_KEY)!
    const truncated = raw.slice(0, raw.length - 30) // corrupt tail
    storage.setItem(SALE_QUEUE_KEY, truncated)
    const recovered = new SaleQueue({ storage, now: () => T0, random: () => 0 })
    const list = recovered.list()
    expect(list.map(s => s.idempotencyKey)).toContain('keep-1')
    // Raw blob preserved verbatim for manual recovery, never overwritten.
    expect(storage.getItem(SALE_QUEUE_CORRUPT_KEY)).toBe(truncated)
    expect(recovered.corruptQuarantine()).toBe(truncated)
    // New sales still enqueue without destroying the quarantine.
    recovered.enqueue({ idempotencyKey: 'new-1', items: [{ variantId: 'v3', quantity: 1, unitPrice: 10 }] })
    expect(storage.getItem(SALE_QUEUE_CORRUPT_KEY)).toBe(truncated)
    expect(recovered.get('new-1')?.status).toBe('pending')
  })

  it('storage write failure throws on enqueue instead of claiming saved (P1-6)', () => {
    const storage = new MemoryStorage()
    storage.setItem = () => { throw new Error('QuotaExceededError') }
    const queue = new SaleQueue({ storage, now: () => T0, random: () => 0 })
    // The seller must be told immediately; a memory-only copy would be
    // lost on reload while the UI said "saved".
    expect(() => queue.enqueue({
      idempotencyKey: 'mem-1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 45 }],
    })).toThrow(QueuePersistenceError)
    expect(queue.persistenceStatus()).toMatchObject({ ok: false, dirty: true })
    // Still held in memory for this session so sync can apply it once.
    expect(queue.get('mem-1')?.status).toBe('pending')
    expect(queue.dueForSync()).toHaveLength(1)
  })
})
