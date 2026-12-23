import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fetchAllPages, fetchPagesUpTo } from '../pagination'
import { SaleQueue } from '../offline/sale-queue'
import { CatalogCache } from '../offline/catalog-cache'
import { MemoryStorage } from '../offline/storage'
import {
  clearOfflineSession, loadOfflineSession, loadOfflineShift,
  saveOfflineSession, saveOfflineShift, OFFLINE_SESSION_TTL_MS,
} from '../offline/session'

const shopA = { organizationId: 'org-a', userId: 'user-a', branchId: 'branch-a' }
const shopB = { organizationId: 'org-b', userId: 'user-b', branchId: 'branch-b' }

describe('server pagination client', () => {
  it('walks every page and verifies the total', async () => {
    const pages: Record<string, any> = {
      '1': { items: [1, 2], total: 5, page: 1, pageSize: 2, hasMore: true },
      '2': { items: [3, 4], total: 5, page: 2, pageSize: 2, hasMore: true },
      '3': { items: [5], total: 5, page: 3, pageSize: 2, hasMore: false },
    }
    const fetchFn = (async (url: string) => ({
      ok: true,
      json: async () => pages[new URL(url, 'http://x').searchParams.get('page')!],
    })) as any
    const all = await fetchAllPages<number>('/api/products', { pageSize: 2, fetchFn })
    expect(all.items).toEqual([1, 2, 3, 4, 5])
    expect(all.total).toBe(5)
    const upTo = await fetchPagesUpTo<number>('/api/products', 2, 2, fetchFn)
    expect(upTo.items).toEqual([1, 2, 3, 4])
    expect(upTo.hasMore).toBe(true)
  })

  it('fails loudly instead of returning a truncated list', async () => {
    const fetchFn = (async (url: string) => {
      const page = new URL(url, 'http://x').searchParams.get('page')
      if (page === '2') return { ok: false, status: 500, json: async () => ({ error: 'boom' }) }
      return { ok: true, json: async () => ({ items: [1], total: 3, page: 1, pageSize: 1, hasMore: true }) }
    }) as any
    await expect(fetchAllPages('/api/sales', { pageSize: 1, fetchFn })).rejects.toThrow('boom')
  })
})

describe('offline queue/catalog scoping on a shared device', () => {
  it('another shop never sees or syncs the first shop queued sales', () => {
    const storage = new MemoryStorage()
    const queue = new SaleQueue({ storage, scope: shopA })
    queue.enqueue({ idempotencyKey: 'a1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }] })
    expect(queue.stats().pending).toBe(1)
    expect(queue.dueForSync()).toHaveLength(1)

    queue.setScope(shopB)
    expect(queue.list()).toHaveLength(0)
    expect(queue.stats().total).toBe(0)
    expect(queue.dueForSync()).toHaveLength(0)
    expect(queue.get('a1')).toBeNull()
    expect(queue.foreignCount()).toBe(1)

    queue.setScope(shopA)
    expect(queue.dueForSync()).toHaveLength(1)
  })

  it('legacy unscoped sales quarantine until claimed once', () => {
    const storage = new MemoryStorage()
    const legacy = new SaleQueue({ storage })
    legacy.enqueue({ idempotencyKey: 'old1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }] })
    const queue = new SaleQueue({ storage, scope: shopA })
    expect(queue.list()).toHaveLength(0)
    expect(queue.dueForSync()).toHaveLength(0)
    expect(queue.claimLegacy(shopA)).toBe(1)
    expect(queue.dueForSync()).toHaveLength(1)
    queue.setScope(shopB)
    expect(queue.dueForSync()).toHaveLength(0)
  })

  it('catalog cache is not served to another shop or branch', () => {
    const storage = new MemoryStorage()
    const cache = new CatalogCache({ storage, scope: shopA })
    cache.save([{ id: 'p1', name: 'بيجامة', variants: [{ id: 'v1', sku: 'S1', sellPrice: 100, quantity: 3 }] }])
    expect(cache.load({ allowStale: true })?.productCount).toBe(1)
    cache.setScope(shopB)
    expect(cache.load({ allowStale: true })).toBeNull()
    expect(cache.findByCode('S1')).toBeNull()
    cache.setScope({ ...shopA, branchId: 'branch-other' })
    expect(cache.load({ allowStale: true })).toBeNull()
    cache.setScope(shopA)
    expect(cache.findByCode('S1')?.product.name).toBe('بيجامة')
  })
})

describe('offline session snapshot', () => {
  it('reopens offline, expires, and clears on logout', () => {
    const storage = new MemoryStorage()
    let now = Date.parse('2026-12-23T10:00:00Z')
    saveOfflineSession(
      { id: 'user-a', username: 'a', name: 'أ', role: 'cashier', organizationId: 'org-a', branchId: 'branch-a' },
      storage, () => now)
    expect(loadOfflineSession(storage, () => now)?.user.id).toBe('user-a')
    expect(loadOfflineSession(storage, () => now)?.scope.organizationId).toBe('org-a')
    now += OFFLINE_SESSION_TTL_MS + 1
    expect(loadOfflineSession(storage, () => now)).toBeNull()

    saveOfflineSession(
      { id: 'user-a', username: 'a', name: 'أ', role: 'cashier' }, storage, () => now)
    clearOfflineSession(storage)
    expect(loadOfflineSession(storage, () => now)).toBeNull()
  })

  it('open shift snapshot is scoped to its user/shop', () => {
    const storage = new MemoryStorage()
    saveOfflineShift({ id: 'shift-1', userId: 'user-a', status: 'open' }, shopA, storage)
    expect(loadOfflineShift(shopA, storage)?.id).toBe('shift-1')
    expect(loadOfflineShift(shopB, storage)).toBeNull()
    saveOfflineShift(null, shopA, storage)
    expect(loadOfflineShift(shopA, storage)).toBeNull()
  })
})

describe('service worker precache + setup tax step contracts', () => {
  const root = process.cwd()
  it('SW precaches build assets from the manifest at install', () => {
    const sw = readFileSync(resolve(root, 'public/sw.js'), 'utf8')
    expect(sw).toContain('precache-manifest.json')
    expect(sw).toContain('__BUILD_VERSION__')
    const vite = readFileSync(resolve(root, 'vite.config.ts'), 'utf8')
    expect(vite).toContain('precache-manifest.json')
    expect(vite).toContain('sales-section')
    const vercel = JSON.parse(readFileSync(resolve(root, 'vercel.json'), 'utf8'))
    const assets = vercel.headers.find((h: any) => h.source === '/assets/(.*)')
    expect(assets.headers[0].value).toContain('immutable')
    expect(vercel.crons).toHaveLength(4) // + hourly reservation expiry // failed Drive backup retries same day
  })

  it('setup form cannot create the system before the tax step', () => {
    const setup = readFileSync(resolve(root, 'src/components/setup-section.tsx'), 'utf8')
    expect(setup).toContain('if (step < 3) { next(); return }')
  })
})
