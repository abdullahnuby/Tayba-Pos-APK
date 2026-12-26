// P1-5 / P1-6 (Claude review #2): an offline sale paid in full with no
// customer must not strand when the server price/tax rose, and a full
// device storage must never be reported as "saved".
import { describe, expect, it } from 'vitest'
import { SaleQueue, QueuePersistenceError } from '../sale-queue'
import { MemoryStorage } from '../storage'

const T0 = Date.parse('2026-12-26T10:00:00.000Z')

function priceRiseQueue() {
  const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
  queue.enqueue({
    idempotencyKey: 'rise-1', paymentMethod: 'cash', paid: 100,
    payments: [{ method: 'cash', amount: 100 }],
    taxRate: 0, taxInclusive: false,
    items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
  })
  queue.markConflict('rise-1', [{
    variantId: 'v1', reason: 'price_changed', requested: 1,
    available: 5, clientPrice: 100, serverPrice: 120,
  }])
  return queue
}

describe('P1-5 accept-server-price with a price rise and no customer', () => {
  it('honors the amount actually taken instead of creating an unpayable receivable', () => {
    const resolved = priceRiseQueue().resolveConflict('rise-1', 'accept-server-price')
    expect(resolved.status).toBe('pending')
    expect(resolved.payload.items[0].unitPrice).toBe(120)
    // Server is told to book the 20 difference as an audited price
    // difference so the final total equals the 100 already in the drawer.
    expect(resolved.payload.honorPaidTotal).toBe(true)
    expect(resolved.payload.paid).toBe(100)
    expect(resolved.resolutions[0].detail).toContain('honorPaidTotal')
  })

  it('cash tendered over the original total was change, not drawer money', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'rise-change', paymentMethod: 'cash', paid: 150,
      payments: [{ method: 'cash', amount: 150 }],
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    })
    queue.markConflict('rise-change', [{
      variantId: 'v1', reason: 'price_changed', requested: 1,
      available: 5, clientPrice: 100, serverPrice: 120,
    }])
    const resolved = queue.resolveConflict('rise-change', 'accept-server-price')
    expect(resolved.payload.paid).toBe(100)
    expect(resolved.payload.payments).toEqual([{ method: 'cash', amount: 100 }])
    expect(resolved.payload.honorPaidTotal).toBe(true)
    expect(resolved.payload.offlineOriginalTotal).toBe(100)
  })

  it('does not honor when a customer can carry the difference as receivable', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'rise-cust', customerId: 'cust-1', paymentMethod: 'cash', paid: 100,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    })
    queue.markConflict('rise-cust', [{
      variantId: 'v1', reason: 'price_changed', requested: 1,
      available: 5, clientPrice: 100, serverPrice: 120,
    }])
    const resolved = queue.resolveConflict('rise-cust', 'accept-server-price')
    expect(resolved.payload.honorPaidTotal).toBeUndefined()
    expect(resolved.payload.total).toBe(120)
    expect(resolved.payload.paid).toBe(100)
  })

  it('adjust-to-available also honors paid when the shrunk total still exceeds it', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'adj-1', paymentMethod: 'cash', paid: 225,
      items: [{ variantId: 'v1', quantity: 5, unitPrice: 45 }],
    })
    queue.markConflict('adj-1', [
      { variantId: 'v1', reason: 'price_changed', requested: 5, available: 2, clientPrice: 45, serverPrice: 200 },
      { variantId: 'v1', reason: 'insufficient_stock', requested: 5, available: 2, clientPrice: 45, serverPrice: 200 },
    ])
    const resolved = queue.resolveConflict('adj-1', 'adjust-to-available')
    expect(resolved.payload.items).toEqual([
      { variantId: 'v1', quantity: 2, unitPrice: 200, offlineOriginalUnitPrice: 45 },
    ])
    expect(resolved.payload.total).toBe(400)
    expect(resolved.payload.honorPaidTotal).toBe(true)
  })

  it('accept-server-price adopts server tax terms from a tax_changed conflict', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'tax-1', paymentMethod: 'cash', paid: 100,
      taxRate: 0, taxInclusive: false,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    })
    queue.markConflict('tax-1', [{
      variantId: 'v1', reason: 'tax_changed', requested: 1,
      available: 5, clientPrice: 100, serverPrice: 100,
      serverTaxRate: 14, serverTaxInclusive: false,
    } as any])
    const resolved = queue.resolveConflict('tax-1', 'accept-server-price')
    expect(resolved.payload.taxRate).toBe(14)
    expect(resolved.payload.total).toBe(114)
    expect(resolved.payload.honorPaidTotal).toBe(true)
    expect(resolved.payload.paid).toBe(100)
  })
})

describe('P1-5 retry-as-is actually forces the original terms', () => {
  it('sets honorOfflineTerms alongside allowNegativeStock', () => {
    const resolved = priceRiseQueue().resolveConflict('rise-1', 'retry-as-is')
    expect(resolved.status).toBe('pending')
    expect(resolved.payload.allowNegativeStock).toBe(true)
    expect(resolved.payload.honorOfflineTerms).toBe(true)
    expect(resolved.payload.items[0].unitPrice).toBe(100)
    expect(resolved.payload.total).toBe(100)
  })
})

describe('P1-6 storage-full enqueue is never reported as saved', () => {
  it('throws QueuePersistenceError and exposes the dirty state', () => {
    const storage = new MemoryStorage()
    storage.setItem = () => { throw new Error('QuotaExceededError') }
    const queue = new SaleQueue({ storage, now: () => T0 })
    expect(() => queue.enqueue({
      idempotencyKey: 'full-1', paid: 45,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 45 }],
    })).toThrow(QueuePersistenceError)
    const status = queue.persistenceStatus()
    expect(status.ok).toBe(false)
    expect(status.dirty).toBe(true)
    expect(status.error).toContain('QuotaExceededError')
    // Kept in memory for this session so a sync before reload still works,
    // but a re-enqueue of the same key must not claim success either.
    expect(queue.get('full-1')?.status).toBe('pending')
    expect(() => queue.enqueue({
      idempotencyKey: 'full-1', paid: 45,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 45 }],
    })).toThrow(QueuePersistenceError)
  })

  it('recovers once storage frees up: flush persists and enqueue succeeds', () => {
    const storage = new MemoryStorage()
    const realSet = storage.setItem.bind(storage)
    let full = true
    storage.setItem = (k: string, v: string) => {
      if (full) throw new Error('QuotaExceededError')
      realSet(k, v)
    }
    const queue = new SaleQueue({ storage, now: () => T0 })
    expect(() => queue.enqueue({
      idempotencyKey: 'full-2', paid: 45,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 45 }],
    })).toThrow(QueuePersistenceError)
    full = false
    const again = queue.enqueue({
      idempotencyKey: 'full-2', paid: 45,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 45 }],
    })
    expect(again.deduped).toBe(true)
    expect(queue.persistenceStatus().ok).toBe(true)
    // A fresh queue over the same storage (app reload) sees the sale.
    const reloaded = new SaleQueue({ storage, now: () => T0 })
    expect(reloaded.get('full-2')?.status).toBe('pending')
  })

  it('resolveConflict surfaces a persistence failure instead of claiming success', () => {
    const storage = new MemoryStorage()
    const queue = new SaleQueue({ storage, now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'res-1', paid: 100,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    })
    queue.markConflict('res-1', [{
      variantId: 'v1', reason: 'price_changed', requested: 1,
      available: 5, clientPrice: 100, serverPrice: 120,
    }])
    storage.setItem = () => { throw new Error('QuotaExceededError') }
    expect(() => queue.resolveConflict('res-1', 'accept-server-price'))
      .toThrow(QueuePersistenceError)
    expect(queue.persistenceStatus().dirty).toBe(true)
  })
})
