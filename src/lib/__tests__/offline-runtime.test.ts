import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  catalogCache,
  enqueueOfflineSale,
  errorReporter,
  newOfflineSaleKey,
  primeCatalogCache,
  saleQueue,
  syncNow,
} from '../../components/sellable/offline-runtime'

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('offline runtime wiring', () => {
  it('enqueues with a stable key and dedupes the same physical sale', () => {
    const key = newOfflineSaleKey()
    const input = { idempotencyKey: key, paymentMethod: 'cash', items: [{ variantId: 'v1', quantity: 2, unitPrice: 100 }] }
    expect(enqueueOfflineSale(input).deduped).toBe(false)
    expect(enqueueOfflineSale(input).deduped).toBe(true)
    expect(saleQueue.stats().pending).toBe(1)
    expect(saleQueue.get(key)?.payload.total).toBe(200)
  })

  it('primes the catalog cache from the API and strips cost prices', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ items: [{ id: 'p1', name: 'بيجامة', variants: [{ id: 'v1', sku: 'S1', sellPrice: 250, costPrice: 90, quantity: 4 }] }] }),
    })))
    const result = await primeCatalogCache(true)
    expect(result).toMatchObject({ ok: true, productCount: 1, variantCount: 1 })
    const snap = catalogCache.load({ allowStale: true })
    expect(snap?.products[0].variants[0].sellPrice).toBe(250)
    expect(JSON.stringify(snap)).not.toContain('costPrice')
    expect(snap?.products[0].variants[0]).not.toHaveProperty('costPrice')
    expect(catalogCache.findByCode('S1')?.product.name).toBe('بيجامة')
  })

  it('defers sync safely when the server endpoint does not exist yet', async () => {
    const key = newOfflineSaleKey()
    enqueueOfflineSale({ idempotencyKey: key, items: [{ variantId: 'v1', quantity: 1, unitPrice: 50 }] })
    errorReporter.capture(new Error('boom token=abc123'))
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })))
    const attempt = await syncNow()
    expect(attempt.summary?.deferred).toBe(1)
    expect(attempt.errorsRemaining).toBe(1)
    const sale = saleQueue.get(key)
    expect(sale?.status).toBe('failed')
    expect(sale?.nextRetryAt).toBeTruthy() // backoff, same key on retry
    expect(JSON.stringify(errorReporter.pending())).not.toContain('abc123')
  })
})
