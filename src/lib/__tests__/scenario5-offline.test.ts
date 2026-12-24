// Scenario 5 (offline / sync / print / PWA / UI), 2026-12-23: fresh
// combinations only — deleted-variant + price/stock double conflicts,
// queue visibility across a manager branch switch, pruning another
// shop's queue history, label with no price / very long mixed name,
// 100%-discount receipt, catalog re-prime after a product deletion,
// SW update while another tab still runs the previous build.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CatalogCache } from '../offline/catalog-cache'
import { MemoryStorage } from '../offline/storage'
import { SaleQueue, SALE_QUEUE_KEY } from '../offline/sale-queue'
import { buildBarcodeLabelsHtml } from '../barcode-labels'
import { buildReceiptHtml } from '../receipt'

const root = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')
const T0 = Date.parse('2026-12-23T10:00:00.000Z')
const BRANCH_A = '11111111-1111-4111-8111-111111111111'
const BRANCH_B = '22222222-2222-4222-8222-222222222222'

describe('deleted variant / double conflict resolution', () => {
  it('adjust-to-available drops a deleted variant instead of looping forever', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'del-1', paid: 150,
      items: [
        { variantId: 'gone', quantity: 1, unitPrice: 100 },
        { variantId: 'kept', quantity: 1, unitPrice: 50 },
      ],
    })
    queue.markConflict('del-1', [{
      variantId: 'gone', reason: 'unknown_variant', requested: 1,
      available: null, clientPrice: 100, serverPrice: null,
    }])
    const resolved = queue.resolveConflict('del-1', 'adjust-to-available')
    expect(resolved.status).toBe('pending')
    expect(resolved.payload.items.map(i => i.variantId)).toEqual(['kept'])
    expect(resolved.payload.total).toBe(50)
    expect(resolved.payload.paid).toBe(50)
  })

  it('a sale whose only variant was deleted cancels, never resubmits', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'del-2', paid: 100,
      items: [{ variantId: 'gone', quantity: 1, unitPrice: 100 }],
    })
    queue.markConflict('del-2', [{
      variantId: 'gone', reason: 'unknown_variant', requested: 1,
      available: null, clientPrice: 100, serverPrice: null,
    }])
    expect(queue.resolveConflict('del-2', 'adjust-to-available').status).toBe('cancelled')
  })

  it('price_changed + insufficient_stock together resolve in one adjust', () => {
    // Server emits BOTH conflicts for one variant. Shrinking quantity
    // while keeping the old price just conflicts again on price, and
    // accepting price while keeping quantity conflicts again on stock:
    // adjust must take the server price for the shrunk line too.
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'both-1', paid: 500,
      items: [{ variantId: 'v1', quantity: 5, unitPrice: 100 }],
    })
    queue.markConflict('both-1', [
      { variantId: 'v1', reason: 'price_changed', requested: 5, available: 2, clientPrice: 100, serverPrice: 130, factor: 1, unit: 'piece' } as any,
      { variantId: 'v1', reason: 'insufficient_stock', requested: 5, available: 2, clientPrice: 100, serverPrice: 130, factor: 1, unit: 'piece' } as any,
    ])
    const resolved = queue.resolveConflict('both-1', 'adjust-to-available')
    expect(resolved.payload.items).toEqual([
      { variantId: 'v1', quantity: 2, unitPrice: 130 },
    ])
    expect(resolved.payload.total).toBe(260)
    expect(resolved.payload.paid).toBe(260)
  })

  it('panel names unknown_variant in Arabic, not the raw reason', () => {
    const panel = read('src/components/sellable/OfflineQueuePanel.tsx')
    expect(panel).toContain('unknown_variant')
    expect(panel).toContain('اتحذف')
  })
})

describe('queue across user / branch switch on a shared device', () => {
  it('manager in another branch still sees/drains same-shop sales; cashier does not', () => {
    const storage = new MemoryStorage()
    const managerHomeA = {
      organizationId: 'org1', userId: 'mgr-a', branchId: BRANCH_A, role: 'manager',
    }
    const queue = new SaleQueue({ storage, now: () => T0, scope: managerHomeA })
    // Manager rung this up while switched to branch B: payload carries B.
    queue.enqueue({
      idempotencyKey: 'br-1', branchId: BRANCH_B,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }],
    })
    expect(queue.get('br-1')?.owner?.branchId).toBe(BRANCH_B)

    const managerHomeB = new SaleQueue({
      storage, now: () => T0,
      scope: { organizationId: 'org1', userId: 'mgr-b', branchId: BRANCH_B, role: 'manager' },
    })
    expect(managerHomeB.list().map(s => s.idempotencyKey)).toEqual(['br-1'])
    expect(managerHomeB.dueForSync().map(s => s.idempotencyKey)).toEqual(['br-1'])

    const cashierB = new SaleQueue({
      storage, now: () => T0,
      scope: { organizationId: 'org1', userId: 'cashier-b', branchId: BRANCH_B, role: 'cashier' },
    })
    expect(cashierB.list()).toEqual([])

    // Legacy entry queued before the owner-branch stamp (owner = home
    // branch A, payload = branch B): re-enqueueing the same physical
    // sale after an update dedupes instead of throwing.
    const rows = JSON.parse(storage.getItem(SALE_QUEUE_KEY)!)
    rows[0].owner.branchId = BRANCH_A
    storage.setItem(SALE_QUEUE_KEY, JSON.stringify(rows))
    const retry = new SaleQueue({ storage, now: () => T0, scope: managerHomeA })
    expect(retry.enqueue({
      idempotencyKey: 'br-1', branchId: BRANCH_B,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }],
    }).deduped).toBe(true)

    const otherShopManager = new SaleQueue({
      storage, now: () => T0,
      scope: { organizationId: 'org2', userId: 'mgr-x', branchId: BRANCH_B, role: 'manager' },
    })
    expect(otherShopManager.list()).toEqual([])
  })

  it('prune only removes the visible shop terminal entries', () => {
    const storage = new MemoryStorage()
    const shopA = { organizationId: 'org1', userId: 'mgr-a', branchId: BRANCH_A, role: 'manager' }
    const queueA = new SaleQueue({ storage, now: () => T0, scope: shopA })
    queueA.enqueue({ idempotencyKey: 'a-done', items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }] })
    queueA.markSynced('a-done', 'srv-a')

    const queueB = new SaleQueue({
      storage, now: () => T0,
      scope: { organizationId: 'org2', userId: 'mgr-b', branchId: BRANCH_B, role: 'manager' },
    })
    queueB.enqueue({ idempotencyKey: 'b-done', items: [{ variantId: 'v2', quantity: 1, unitPrice: 20 }] })
    queueB.markSynced('b-done', 'srv-b')

    // Shop B tapping "تنضيف المنتهي" must not erase shop A's history.
    expect(queueB.prune(0)).toBe(1)
    expect(queueA.list().map(s => s.idempotencyKey)).toEqual(['a-done'])
  })
})

describe('catalog cache after a product is deleted', () => {
  it('re-prime replaces the snapshot: deleted product is unsearchable', () => {
    const cache = new CatalogCache({ storage: new MemoryStorage(), now: () => T0 })
    cache.save([
      { id: 'p1', name: 'بيجامة قطيفة', variants: [{ id: 'v1', sku: 'S1', barcode: '2010000000236', sellPrice: 300, quantity: 4 }] },
      { id: 'p2', name: 'شرابات', variants: [{ id: 'v2', sku: 'S2', barcode: '2010000000243', sellPrice: 50, quantity: 9 }] },
    ])
    expect(cache.findByCode('2010000000236')?.variant.id).toBe('v1')
    // p1 deleted on the server; the next prime must not keep selling it.
    cache.save([
      { id: 'p2', name: 'شرابات', variants: [{ id: 'v2', sku: 'S2', barcode: '2010000000243', sellPrice: 50, quantity: 9 }] },
    ])
    expect(cache.findByCode('2010000000236')).toBeNull()
    expect(cache.search('بيجامة')).toEqual([])
    expect(cache.priceOf('v1')).toBeNull()
  })

  it('a product with no sellable variant does not inflate the catalog', () => {
    const cache = new CatalogCache({ storage: new MemoryStorage(), now: () => T0 })
    const { snapshot, dropped } = cache.save([
      { id: 'p-empty', name: 'صنف بلا أصناف فرعية', variants: [] },
      { id: 'p-bad', name: 'صنف بسعر تالف', variants: [{ id: 'v-bad', sku: 'SX', sellPrice: Number.NaN, quantity: 1 }] },
      { id: 'p-ok', name: 'بيجامة', variants: [{ id: 'v-ok', sku: 'S1', sellPrice: 100, quantity: 1 }] },
    ])
    expect(snapshot.productCount).toBe(1)
    expect(snapshot.variantCount).toBe(1)
    expect(dropped).toBeGreaterThanOrEqual(2)
    expect(cache.search('صنف')).toEqual([])
  })
})

describe('label: no price, very long mixed Arabic/English name', () => {
  const longName = 'بيجامة قطيفة شتوي حريمي Winter Collection 2026 مقاس خاص تطريز يدوي فاخر جدًا'

  it('zero / missing price prints بدون سعر, never 0 ج.م on the shelf', () => {
    for (const sellPrice of [0, Number.NaN, -50]) {
      const html = buildBarcodeLabelsHtml([{
        productName: 'بيجامة', sku: 'S1', barcode: '2010000000236',
        sellPrice, copies: 1,
      }], '35x25')
      expect(html).toContain('بدون سعر')
      expect(html).not.toContain('0 ج.م')
      expect(html).not.toContain('-50 ج')
    }
    const a4 = buildBarcodeLabelsHtml([{
      productName: 'بيجامة', sku: 'S1', barcode: '2010000000236',
      sellPrice: 0, copies: 1,
    }], 'a4')
    expect(a4).toContain('بدون سعر')
  })

  it('long mixed name shrinks for name+color together and stays bidi-safe', () => {
    const html = buildBarcodeLabelsHtml([{
      productName: longName, sku: 'S1', barcode: '2010000000236',
      size: 'XXL', color: 'أحمر غامق', sellPrice: 450, copies: 1,
    }], '35x25')
    expect(html).toContain('450 جنيه') // Easy Store 35x25: جنيه beside the price (Abdullah, 2026-12-23)
    expect(html).toContain('size-badge')
    expect(html).toContain('XXL')
    // Font fit must account for the appended color, not the name alone:
    // full text is far past the 18-char budget, so it sits at the floor.
    expect(html).toMatch(/class="name" style="font-size:5px"/)
    expect(html).toContain('unicode-bidi:plaintext')
    // Medium name: fits at ~6.4px alone, but name+color must shrink more.
    const medium = buildBarcodeLabelsHtml([{
      productName: 'بيجامة قطيفة شتوي حريمي', sku: 'S1', barcode: '2010000000236',
      size: 'XL', color: 'أحمر غامق جدًا', sellPrice: 450, copies: 1,
    }], '35x25')
    const fontPx = Number(medium.match(/class="name" style="font-size:([\d.]+)px"/)?.[1])
    expect(fontPx).toBeLessThan(6)
  })
})

describe('receipt: 100% discount', () => {
  it('zero-total receipt says no payment due, no phantom payment rows', () => {
    const html = buildReceiptHtml({
      invoiceNo: 'S-100', date: '2026-12-23T10:00:00Z',
      subtotal: 200, discount: 200, total: 0, paid: 0,
      paymentMethod: 'credit',
      payments: [{ method: 'card', amount: 0 }],
      items: [{ quantity: 1, unitPrice: 200, total: 200, product_name: 'بيجامة' }],
    } as any, { storeName: 'طيبه' }, '80mm')
    expect(html).toContain('خصم كامل')
    expect(html).not.toContain('مدفوع بطاقة')
    expect(html).not.toContain('المتبقي على العميل')
    expect(html).not.toContain('الباقي للعميل')
  })

  it('normal paid receipt still names its payment method', () => {
    const html = buildReceiptHtml({
      invoiceNo: 'S-101', date: '2026-12-23T10:00:00Z',
      subtotal: 200, discount: 0, total: 200, paid: 200,
      paymentMethod: 'cash',
      items: [{ quantity: 1, unitPrice: 200, total: 200, product_name: 'بيجامة' }],
    } as any, { storeName: 'طيبه' }, '80mm')
    expect(html).toContain('الدفع: نقدي')
    expect(html).toContain('مدفوع نقدي')
  })
})

describe('PWA update while another tab runs the previous build', () => {
  it('SW keeps one previous asset cache and serves old chunks from it', () => {
    const sw = read('public/sw.js')
    // cacheFirstAsset must look beyond the current build's cache, and
    // activate must not delete the previous build's assets outright:
    // a second tab mid-sale lazy-loads hashed chunks of the old build.
    expect(sw).toContain('caches.match(request)')
    expect(sw).toContain("endsWith('-assets')")
    expect(sw).not.toContain(
      'keys.filter((key) => !key.startsWith(CACHE_VERSION)).map((key) => caches.delete(key))')
  })
})
