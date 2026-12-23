// Scenario 4 (offline / sync / PWA / UI / print), 2026-12-23: fresh
// combinations only — price-drop conflict resolution, queue payload
// validation, malformed legacy queue rows, auth/413 sync recovery,
// catalog search by size/color/canonical code, cart-draft clock skew,
// shift branch scope, 35x25 label density + Arabic digits + cross-size
// calibration profiles, dozen/returned receipt lines, SW shell cache.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CatalogCache } from '../offline/catalog-cache'
import { MemoryStorage } from '../offline/storage'
import { SaleQueue, normalizeSalePayload, SALE_QUEUE_KEY } from '../offline/sale-queue'
import { SaleSyncClient } from '../offline/sync-client'
import { loadCartDraft, saveCartDraft } from '../offline/cart-draft'
import { loadOfflineSession, loadOfflineShift, saveOfflineSession, saveOfflineShift } from '../offline/session'
import {
  barcodeLabelProblem, buildBarcodeLabelsHtml, mergeLabelCalibrationProfiles,
  normalizeBarcode, parseLabelCalibrationProfiles, MAX_LABELS_PER_PRINT,
} from '../barcode-labels'
import { buildReceiptHtml } from '../receipt'

const root = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')
const T0 = Date.parse('2026-12-23T10:00:00.000Z')
const BRANCH_A = '11111111-1111-4111-8111-111111111111'
const BRANCH_B = '22222222-2222-4222-8222-222222222222'

describe('queue payload validation matches the sync contract', () => {
  it('rejects fractional pieces and pack quantities not divisible by factor', () => {
    expect(() => normalizeSalePayload(
      { items: [{ variantId: 'v1', quantity: 1.5, unitPrice: 100 }] }, T0)).toThrow()
    expect(() => normalizeSalePayload(
      { items: [{ variantId: 'v1', quantity: 13, unitPrice: 10, factor: 12 }] }, T0)).toThrow()
  })

  it('rejects discount over subtotal and invalid payment allocations', () => {
    expect(() => normalizeSalePayload(
      { items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }], discount: 150 }, T0)).toThrow()
    expect(() => normalizeSalePayload({
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
      payments: [{ method: 'bitcoin', amount: 100 }],
    }, T0)).toThrow()
    expect(() => normalizeSalePayload({
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
      payments: [{ method: 'card', amount: Number.NaN }],
    }, T0)).toThrow()
    expect(() => normalizeSalePayload(
      { items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }], paymentMethod: 'bitcoin' }, T0)).toThrow()
  })

  it('clamped tax rate is the rate used in the queued total', () => {
    const high = normalizeSalePayload(
      { items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }], taxRate: 140 }, T0)
    expect(high.taxRate).toBe(100)
    expect(high.total).toBe(200)
    const negative = normalizeSalePayload(
      { items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }], taxRate: -14 }, T0)
    expect(negative.taxRate).toBe(0)
    expect(negative.total).toBe(100)
  })
})

describe('accept-server-price after a price drop', () => {
  it('caps discount and card payment at the new total', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'drop-1', discount: 30, paid: 70,
      payments: [{ method: 'card', amount: 70 }],
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    })
    queue.markConflict('drop-1', [{
      variantId: 'v1', reason: 'price_changed', requested: 1,
      available: 5, clientPrice: 100, serverPrice: 20,
    }])
    const resolved = queue.resolveConflict('drop-1', 'accept-server-price')
    expect(resolved.payload.discount).toBeLessThanOrEqual(20)
    expect(resolved.payload.total).toBe(0)
    expect(resolved.payload.paid).toBe(0)
    expect(resolved.payload.payments ?? []).toEqual([])
  })

  it('matches piece and dozen conflicts of one variant by factor', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'pack-1', paid: 110,
      items: [
        { variantId: 'v1', quantity: 1, unitPrice: 10 },
        { variantId: 'v1', quantity: 12, unitPrice: 10, factor: 12, unit: 'dozen' },
      ],
    })
    queue.markConflict('pack-1', [
      { variantId: 'v1', reason: 'price_changed', requested: 1, available: 99, clientPrice: 10, serverPrice: 11, factor: 1, unit: 'piece' } as any,
      { variantId: 'v1', reason: 'price_changed', requested: 12, available: 99, clientPrice: 10, serverPrice: 8.3333, factor: 12, unit: 'dozen' } as any,
    ])
    const resolved = queue.resolveConflict('pack-1', 'accept-server-price')
    expect(resolved.payload.items[0].unitPrice).toBe(11)
    expect(resolved.payload.items[1].unitPrice).toBe(8.33)
    // Server emits factor/unit so the client can tell the lines apart.
    const server = read('server/app.ts')
    expect(server).toContain("reason: 'price_changed', requested: qty,\n                  available: Number(v.available), clientPrice, serverPrice, factor, unit")
  })
})

describe('malformed / legacy queue rows cannot crash the panel', () => {
  it('unknown status is dropped and missing arrays are defaulted', () => {
    const storage = new MemoryStorage()
    storage.setItem(SALE_QUEUE_KEY, JSON.stringify([
      {
        idempotencyKey: 'legacy-1', status: 'pending', attempts: 0,
        payload: { items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }], total: 10 },
        createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
      },
      {
        idempotencyKey: 'bogus-1', status: 'done', attempts: 0,
        payload: { items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }], total: 10 },
        createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
      },
      { idempotencyKey: 'bogus-2', status: 'pending', payload: { items: 'nope' } },
    ]))
    const queue = new SaleQueue({ storage, now: () => T0 })
    const list = queue.list()
    expect(list.map(s => s.idempotencyKey)).toEqual(['legacy-1'])
    expect(list[0].conflicts).toEqual([])
    expect(list[0].resolutions).toEqual([])
    expect(queue.stats().total).toBe(1)
  })

  it('markSyncing never resurrects conflict/cancelled sales', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({ idempotencyKey: 'c1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }] })
    queue.markConflict('c1', [])
    queue.markSyncing(['c1'])
    expect(queue.get('c1')?.status).toBe('conflict')
    expect(queue.get('c1')?.attempts).toBe(0)
  })
})

describe('sync recovery: auth and oversized batches', () => {
  it('401 retries soon after re-login, not after full backoff', async () => {
    const storage = new MemoryStorage()
    const seed = new SaleQueue({ storage, now: () => T0, random: () => 0 })
    seed.enqueue({ idempotencyKey: 'a1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }] })
    // Many auth-failed attempts while logged out must not grow the delay:
    // after re-login the sale is due again within seconds.
    const rows = JSON.parse(storage.getItem(SALE_QUEUE_KEY)!)
    rows[0].attempts = 8
    storage.setItem(SALE_QUEUE_KEY, JSON.stringify(rows))
    const queue = new SaleQueue({ storage, now: () => T0, random: () => 0 })
    const client = new SaleSyncClient({
      queue, deviceId: 'd1', now: () => T0,
      fetchFn: async () => new Response('{}', { status: 401 }),
    })
    await client.syncOnce()
    const sale = queue.get('a1')
    expect(sale?.status).toBe('failed')
    expect(Date.parse(sale!.nextRetryAt!) - T0).toBeLessThanOrEqual(15_000)
  })

  it('413 splits the batch instead of retrying it whole forever', async () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({ idempotencyKey: 's1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 10 }] })
    queue.enqueue({ idempotencyKey: 's2', items: [{ variantId: 'v2', quantity: 1, unitPrice: 20 }] })
    const sizes: number[] = []
    const client = new SaleSyncClient({
      queue, deviceId: 'd1', now: () => T0,
      fetchFn: async (_url: any, init: any) => {
        const sales = JSON.parse(init.body).sales
        sizes.push(sales.length)
        if (sales.length > 1) return new Response('{}', { status: 413 })
        return Response.json({
          results: sales.map((s: any) => ({
            idempotencyKey: s.idempotencyKey, status: 'applied', serverSaleId: 'srv',
          })),
        })
      },
    })
    const summary = await client.syncOnce()
    expect(sizes).toEqual([2, 1, 1])
    expect(summary.applied).toBe(2)
    expect(queue.stats().synced).toBe(2)
  })

  it('runtime drains more than one batch and emergency sales carry their branch', () => {
    const runtime = read('src/components/sellable/offline-runtime.ts')
    expect(runtime).toContain('for (let batch = 0; batch < 10; batch++)')
    expect(runtime).toContain('catalogScopeFor(currentScope)')
    expect(runtime).toContain('primeSeq')
    const panel = read('src/components/sellable/OfflineQueuePanel.tsx')
    expect(panel).toContain('branchId: catalogCache.load({ allowStale: true })?.scope?.branchId')
    const main = read('src/main.tsx')
    expect(main).toContain('sync')
    expect(main).toMatch(/auth\|branches\|shop\|billing\|admin\|drive\|backups\|client-errors\|onboarding\|sync/)
  })
})

describe('offline catalog search finds the exact variant', () => {
  const storage = new MemoryStorage()
  const cache = new CatalogCache({ storage, now: () => T0 })
  cache.save([{
    id: 'p1', name: 'بيجامة قطيفة', categoryName: 'حريمي',
    variants: [
      { id: 'v-xl-red', sku: 'PJ-XL-R', barcode: '012345678905', size: 'XL', color: 'أحمر', sellPrice: 300, quantity: 4 },
      { id: 'v-l-blue', sku: 'PJ-L-B', barcode: '6220000000017', size: 'L', color: 'أزرق', sellPrice: 280, quantity: 2 },
    ],
  }])

  it('searches size, color and category; variant match narrows variants', () => {
    expect(cache.search('أحمر')[0]?.variants.map(v => v.id)).toEqual(['v-xl-red'])
    expect(cache.search('XL')[0]?.variants.map(v => v.id)).toEqual(['v-xl-red'])
    expect(cache.search('حريمي')[0]?.variants).toHaveLength(2)
  })

  it('canonical codes match: Arabic digits and UPC/EAN form', () => {
    expect(cache.findByCode('٠٠١٢٣٤٥٦٧٨٩٠٥')?.variant.id).toBe('v-xl-red')
    expect(cache.findByCode('0012345678905')?.variant.id).toBe('v-xl-red')
    expect(cache.search('٠٠١٢٣٤٥٦٧٨٩٠٥')[0]?.variants.map(v => v.id)).toEqual(['v-xl-red'])
  })
})

describe('cart draft clock skew and stock clamp', () => {
  const scope = { organizationId: 'org1', userId: 'cashier-a', branchId: BRANCH_A }
  const draft = {
    cart: [{
      variantId: 'v1', name: 'بيجامة', sku: 'S1', size: 'L', color: null,
      price: 100, quantity: 5, max: 24, unit: 'dozen', factor: 12, packLabel: 'دستة',
    }],
    discount: 999, customerId: '', pickedCustomer: null,
    cartIdemKey: 'key-1', resumedDraftId: null,
  }

  it('quantity clamps to whole packs in stock and discount to subtotal', () => {
    const storage = new MemoryStorage()
    saveCartDraft(scope, draft, { storage, now: () => T0 })
    const loaded = loadCartDraft(scope, { storage, now: () => T0 + 1000 })
    expect(loaded?.cart[0].quantity).toBe(2)
    expect(loaded?.discount).toBe(200)
  })

  it('a draft saved in the future (clock skew) is not immortal', () => {
    const storage = new MemoryStorage()
    saveCartDraft(scope, draft, { storage, now: () => T0 + 7 * 24 * 3600_000 })
    expect(loadCartDraft(scope, { storage, now: () => T0 })).toBeNull()
  })
})

describe('offline session / shift scope', () => {
  it('future-dated session snapshot is refused', () => {
    const storage = new MemoryStorage()
    saveOfflineSession(
      { id: 'u1', username: 'a', name: 'A', role: 'cashier', organizationId: 'org1', branchId: BRANCH_A },
      storage, () => T0 + 7 * 24 * 3600_000)
    expect(loadOfflineSession(storage, () => T0)).toBeNull()
  })

  it('shift snapshot from another branch is not served', () => {
    const storage = new MemoryStorage()
    const scopeB = { organizationId: 'org1', userId: 'u1', branchId: BRANCH_B }
    saveOfflineShift(
      { id: 'shift-b', userId: 'u1', status: 'open', branchId: BRANCH_B } as any, scopeB, storage)
    expect(loadOfflineShift(scopeB, storage)?.id).toBe('shift-b')
    expect(loadOfflineShift({ ...scopeB, branchId: BRANCH_A }, storage)).toBeNull()
    const sales = read('src/components/sections/sales-section.tsx')
    expect(sales).toContain('branchId: draftScope.branchId')
  })
})

describe('35x25 label: Arabic digits, density, profiles, print cap', () => {
  it('Arabic-digit EAN prints as the same Latin EAN', () => {
    // 2010000000236 in Arabic-Indic digits
    expect(normalizeBarcode('٢٠١٠٠٠٠٠٠٠٢٣٦')).toBe('2010000000236')
    expect(barcodeLabelProblem('٢٠١٠٠٠٠٠٠٠٢٣٦', '35x25')).toBeNull()
  })

  it('a long Code128 that cannot scan on 35x25 is flagged, EAN is not', () => {
    expect(barcodeLabelProblem('TAYBA-STORE-SKU-2026-000123', '35x25')).toContain('طويل')
    expect(barcodeLabelProblem('2010000000236', '35x25')).toBeNull()
    expect(barcodeLabelProblem('TAYBA-STORE-SKU-2026-000123', 'a4')).toBeNull()
    const printCenter = read('src/components/sections/print-center-section.tsx')
    expect(printCenter).toContain('isScannableBarcodeLabel(item.barcode, labelSize)')
  })

  it('saving a 50x30 profile does not destroy the saved 35x25 profile', () => {
    const raw35 = JSON.stringify({
      active: 'XP-233B 35x25',
      profiles: {
        'XP-233B 35x25': {
          rotation: 0, widthMm: 35, heightMm: 25, marginXMm: 3, marginYMm: 2,
          offsetXMm: 2, offsetYMm: 1, fontScale: 1.05, contentScale: 1, barcodeHeightMm: 9,
        },
      },
    })
    const merged = mergeLabelCalibrationProfiles(raw35, '50x30', 'XP-233B 50x30', {
      rotation: 90, widthMm: 30, heightMm: 50, marginXMm: 2, marginYMm: 1,
      offsetXMm: 0, offsetYMm: 0, fontScale: 1.05, contentScale: 1, barcodeHeightMm: 8.5,
    })
    const back35 = parseLabelCalibrationProfiles(merged, '35x25')
    expect(back35.profiles['XP-233B 35x25'].offsetXMm).toBe(2)
    const back50 = parseLabelCalibrationProfiles(merged, '50x30')
    expect(back50.profiles['XP-233B 50x30'].rotation).toBe(90)
    const printCenter = read('src/components/sections/print-center-section.tsx')
    expect(printCenter).toContain('mergeLabelCalibrationProfiles(')
  })

  it('one print job is capped instead of freezing on stock-wide labels', () => {
    expect(MAX_LABELS_PER_PRINT).toBeGreaterThan(0)
    expect(() => buildBarcodeLabelsHtml([{
      productName: 'بيجامة', sku: 'S1', barcode: '2010000000236',
      sellPrice: 100, copies: MAX_LABELS_PER_PRINT + 1,
    }], '35x25')).toThrow()
    const printCenter = read('src/components/sections/print-center-section.tsx')
    expect(printCenter).toContain('MAX_LABELS_PER_PRINT')
  })

  it('calibration preview shows the size badge like the printed 35x25', () => {
    const panel = read('src/components/sections/label-calibration-panel.tsx')
    expect(panel).toContain('size-badge-preview')
  })
})

describe('receipt: dozen lines, returns, long text', () => {
  it('dozen line reads as packs, remaining nets returns', () => {
    const html = buildReceiptHtml({
      invoiceNo: 'S-1', date: '2026-12-23T10:00:00Z',
      subtotal: 100, discount: 0, total: 100, paid: 40, returnedAmount: 30,
      paymentMethod: 'cash',
      items: [{
        quantity: 12, unitPrice: 8.33, total: 100, product_name: 'شرابات',
        unit: 'dozen', unit_factor: 12,
      } as any],
    } as any, { storeName: 'طيبه', receiptFooter: 'سطر أول\nسطر تاني' }, '80mm')
    expect(html).toContain('1 دستة (12 قطعة)')
    expect(html).toContain('مرتجعات')
    expect(html).toContain('المتبقي على العميل')
    expect(html).toContain('30')
    expect(html).toContain('white-space:pre-line')
    expect(html).toContain('overflow-wrap:anywhere')
  })
})

describe('PWA shell cache and install/print UI guards', () => {
  it('SW never caches a file/shop navigation as the POS shell', () => {
    const sw = read('public/sw.js')
    expect(sw).toContain('isShellNavigation')
    expect(sw).toContain("content-type")
    expect(sw).toContain("startsWith('/shop/')")
  })

  it('dismissed install prompt falls back to manual steps immediately', () => {
    const install = read('src/components/pwa-install.tsx')
    expect(install).toContain("outcome === 'dismissed'")
  })

  it('print button waits for the preview frame to load', () => {
    const dialog = read('src/components/print-preview-dialog.tsx')
    expect(dialog).toContain('frameLoaded')
    expect(dialog).toContain('disabled={!frameLoaded}')
  })

  it('offline panel queue list refreshes with background sync', () => {
    const panel = read('src/components/sellable/OfflineQueuePanel.tsx')
    expect(panel).toContain('OFFLINE_CHANGED_EVENT')
    expect(panel).not.toContain('نقطة البيع نفسها لسه ما بتحفظش أوفلاين')
  })
})
