import { describe, it, expect, vi } from 'vitest'
import { SaleQueue } from '../sale-queue'
import { SaleSyncClient, SALES_BATCH_ENDPOINT } from '../sync-client'
import { MemoryStorage } from '../storage'

const T0 = Date.parse('2026-12-22T10:00:00.000Z')

function setup(fetchFn: typeof fetch) {
  const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0, random: () => 0 })
  queue.enqueue({ idempotencyKey: 'k1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 45 }] })
  queue.enqueue({ idempotencyKey: 'k2', items: [{ variantId: 'v2', quantity: 2, unitPrice: 100 }] })
  queue.enqueue({ idempotencyKey: 'k3', items: [{ variantId: 'v3', quantity: 1, unitPrice: 10 }] })
  const client = new SaleSyncClient({
    queue,
    deviceId: 'device-1',
    fetchFn,
    getAuthToken: () => 'test-token',
    now: () => T0,
  })
  return { queue, client }
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('SaleSyncClient', () => {
  it('posts the batch to /api/sync/sales-batch and applies per-sale results', async () => {
    const fetchFn = vi.fn(async (url: any, init: any) => {
      expect(url).toBe(SALES_BATCH_ENDPOINT)
      expect(init.headers.Authorization).toBe('Bearer test-token')
      const body = JSON.parse(init.body)
      expect(body.deviceId).toBe('device-1')
      expect(body.sales.map((s: any) => s.idempotencyKey)).toEqual(['k1', 'k2', 'k3'])
      expect(body.sales[0]).toMatchObject({ total: 45, payloadHash: expect.any(String) })
      return jsonResponse({
        results: [
          { idempotencyKey: 'k1', status: 'applied', serverSaleId: 'srv-1' },
          { idempotencyKey: 'k2', status: 'duplicate', serverSaleId: 'srv-2' },
          {
            idempotencyKey: 'k3',
            status: 'conflict',
            conflicts: [
              { variantId: 'v3', reason: 'insufficient_stock', requested: 1, available: 0, clientPrice: 10, serverPrice: 10 },
            ],
          },
        ],
      })
    }) as unknown as typeof fetch

    const { queue, client } = setup(fetchFn)
    const summary = await client.syncOnce()
    expect(summary).toMatchObject({ attempted: 3, applied: 1, duplicates: 1, conflicts: 1, deferred: 0 })
    expect(queue.get('k1')).toMatchObject({ status: 'synced', serverSaleId: 'srv-1' })
    expect(queue.get('k2')?.status).toBe('synced') // duplicate = success, never resent
    expect(queue.get('k3')?.status).toBe('conflict')
    expect(queue.dueForSync()).toHaveLength(0)
  })

  it('defers the whole batch on network error and on HTTP 500', async () => {
    const offline = setup(vi.fn(async () => { throw new Error('fetch failed') }) as unknown as typeof fetch)
    const s1 = await offline.client.syncOnce()
    expect(s1).toMatchObject({ attempted: 3, deferred: 3, error: 'fetch failed' })
    expect(offline.queue.stats().failed).toBe(3)
    expect(offline.queue.dueForSync()).toHaveLength(0) // waiting for backoff

    const fiveHundred = setup(vi.fn(async () => jsonResponse({ error: 'boom' }, 500)) as unknown as typeof fetch)
    const s2 = await fiveHundred.client.syncOnce()
    expect(s2).toMatchObject({ deferred: 3, error: 'HTTP 500' })
  })

  it('401 defers with backoff (re-login resumes sync), missing results deferred', async () => {
    const auth = setup(vi.fn(async () => jsonResponse({ error: 'no' }, 401)) as unknown as typeof fetch)
    const s1 = await auth.client.syncOnce()
    expect(s1.deferred).toBe(3)
    expect(s1.rejected).toBe(0)
    // Not parked terminally: a retry time is set, so after re-login the
    // periodic sync picks the sales up on its own.
    expect(auth.queue.get('k1')?.nextRetryAt).not.toBeNull()

    const partial = setup(
      vi.fn(async () =>
        jsonResponse({ results: [{ idempotencyKey: 'k1', status: 'applied', serverSaleId: 'srv-1' }] }),
      ) as unknown as typeof fetch,
    )
    const s2 = await partial.client.syncOnce()
    expect(s2).toMatchObject({ applied: 1, deferred: 2 })
    expect(partial.queue.get('k2')?.status).toBe('failed')
    expect(partial.queue.get('k2')?.nextRetryAt).not.toBeNull()
  })

  it('skips when a sync is already in flight and when nothing is due', async () => {
    let release!: (r: Response) => void
    const fetchFn = vi.fn(() => new Promise<Response>((resolve) => { release = resolve })) as unknown as typeof fetch
    const { client } = setup(fetchFn)
    const first = client.syncOnce()
    const second = await client.syncOnce()
    expect(second.skipped).toBe(true)
    release(jsonResponse({ results: [] }))
    await first
    const third = await client.syncOnce()
    expect(third.attempted).toBe(0) // all deferred, none due yet
  })
})

describe('SaleSyncClient storage failure', () => {
  it('a throwing markSyncing/storage does not wedge inFlight or kill sync', async () => {
    const storage = new MemoryStorage()
    const queue = new SaleQueue({ storage, now: () => T0, random: () => 0 })
    queue.enqueue({ idempotencyKey: 'k1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 45 }] })
    const realSet = storage.setItem.bind(storage)
    let failWrites = true
    storage.setItem = (k: string, v: string) => {
      if (failWrites) throw new Error('QuotaExceededError')
      realSet(k, v)
    }
    const client = new SaleSyncClient({
      queue, deviceId: 'device-1', now: () => T0,
      fetchFn: (async () => jsonResponse({
        results: [{ idempotencyKey: 'k1', status: 'applied', serverSaleId: 'srv-1' }],
      })) as unknown as typeof fetch,
    })
    const summary = await client.syncOnce()
    expect(summary.applied).toBe(1)
    expect(queue.get('k1')?.status).toBe('synced') // served from memory
    failWrites = false
    const again = await client.syncOnce() // inFlight not wedged
    expect(again.skipped).toBe(false)
  })
})
