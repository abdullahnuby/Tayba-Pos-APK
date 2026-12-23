// Scenario 2 (offline) fixes, 2026-12-23: ZXing precache/native-first,
// dozen prices in catalog cache, selected-branch catalog on reopen,
// WebUSB Permissions-Policy, emergency-sale VAT at sync, cart draft
// persistence, numeric-pad horizontal clipping, cashier tablet strip.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CatalogCache } from '../offline/catalog-cache'
import { MemoryStorage } from '../offline/storage'
import { normalizeSalePayload } from '../offline/sale-queue'
import { offlineInputFromCheckout } from '../offline/checkout-offline'
import {
  CART_DRAFT_TTL_MS,
  cartDraftKey,
  loadCartDraft,
  saveCartDraft,
} from '../offline/cart-draft'
import { catalogScopeFor } from '../../components/sellable/offline-runtime'

const root = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')
const T0 = Date.parse('2026-12-23T10:00:00.000Z')
const BRANCH_A = '11111111-1111-4111-8111-111111111111'
const BRANCH_B = '22222222-2222-4222-8222-222222222222'

describe('ZXing chunk precache + native-first fallback', () => {
  it('precache plugin collects the dynamically imported @zxing chunk', () => {
    const vite = read('vite.config.ts')
    expect(vite).toContain("id.includes('@zxing')")
    expect(vite).toContain('collect(name)')
  })

  it('scanner keeps native BarcodeDetector when the ZXing chunk cannot load', () => {
    const dialog = read('src/components/sections/sales/BarcodeScannerDialog.tsx')
    expect(dialog).toContain("await import('@zxing/library').catch(() => null)")
    expect(dialog).toContain('if (!zxing && !NativeDetectorCtor) throw')
    expect(dialog).toContain('native-only mode')
  })
})

describe('dozen prices survive the offline catalog cache', () => {
  it('pack prices and sale unit round-trip through save/load', () => {
    const storage = new MemoryStorage()
    const cache = new CatalogCache({ storage, now: () => T0 })
    cache.save([{
      id: 'p1', name: 'شرابات',
      variants: [{
        id: 'v1', sku: 'S1', sellPrice: 120, saleUnit: 'dozen', saleUnitFactor: 12,
        quarterDozenPrice: 35, halfDozenPrice: 65, dozenPrice: 120, quantity: 48,
      }],
    }], null, { rate: 14, inclusive: false })
    const variant = new CatalogCache({ storage, now: () => T0 })
      .load({ allowStale: true })?.products[0].variants[0]
    expect(variant?.sellPrice).toBe(10) // per piece
    expect(variant?.saleUnit).toBe('dozen')
    expect(variant?.saleUnitFactor).toBe(12)
    expect(variant?.quarterDozenPrice).toBe(35)
    expect(variant?.halfDozenPrice).toBe(65)
    expect(variant?.dozenPrice).toBe(120)
  })

  it('POS offline mapping restores pack prices and per-sale-unit price', () => {
    const sales = read('src/components/sections/sales-section.tsx')
    expect(sales).toContain('dozenPrice: v.dozenPrice ?? null')
    expect(sales).toContain('sellPrice: v.sellPrice * (v.saleUnitFactor || 1)')
  })
})

describe('selected-branch catalog cache survives reopen', () => {
  const manager = { organizationId: 'org1', userId: 'mgr', branchId: BRANCH_A, role: 'manager' }

  it('catalog scope follows the persisted selected branch for managers only', () => {
    expect(catalogScopeFor(manager, BRANCH_B)?.branchId).toBe(BRANCH_B)
    expect(catalogScopeFor({ ...manager, role: 'cashier' }, BRANCH_B)?.branchId).toBe(BRANCH_A)
    expect(catalogScopeFor(manager, '')?.branchId).toBe(BRANCH_A)
    expect(catalogScopeFor(null, BRANCH_B)).toBeNull()
  })

  it('reopen with home-branch session still loads the selected-branch snapshot', () => {
    const storage = new MemoryStorage()
    const primed = new CatalogCache({ storage, now: () => T0 })
    primed.save(
      [{ id: 'p1', name: 'بيجامة', variants: [{ id: 'v1', sku: 'S1', sellPrice: 100, quantity: 3 }] }],
      { ...manager, branchId: BRANCH_B },
    )
    // Reopen: session scope carries the home branch; selected branch persisted.
    const reopened = new CatalogCache({
      storage, now: () => T0, scope: catalogScopeFor(manager, BRANCH_B),
    })
    expect(reopened.load({ allowStale: true })?.productCount).toBe(1)
    // The old behavior (home-branch scope) hid it:
    const hidden = new CatalogCache({ storage, now: () => T0, scope: manager })
    expect(hidden.load({ allowStale: true })).toBeNull()
  })
})

describe('printer detection is not blocked by Permissions-Policy', () => {
  it('vercel.json and server headers allow usb=(self), never usb=()', () => {
    for (const source of [read('vercel.json'), read('server/app.ts')]) {
      expect(source).toContain('usb=(self)')
      expect(source).not.toContain('usb=()')
    }
  })
})

describe('offline/emergency sale VAT is not added at sync', () => {
  it('explicit taxRate 0 survives queue normalization and checkout mapping', () => {
    const payload = normalizeSalePayload(
      { items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }], taxRate: 0, taxInclusive: false }, T0)
    expect(payload.taxRate).toBe(0)
    expect(payload.total).toBe(100)
    const input = offlineInputFromCheckout({
      idempotencyKey: 'k1', taxRate: 0, taxInclusive: false,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    } as any)
    expect(input.taxRate).toBe(0)
  })

  it('catalog snapshot carries VAT terms and emergency sale queues them', () => {
    const storage = new MemoryStorage()
    const cache = new CatalogCache({ storage, now: () => T0 })
    cache.save(
      [{ id: 'p1', name: 'بيجامة', variants: [{ id: 'v1', sku: 'S1', sellPrice: 100, quantity: 3 }] }],
      null, { rate: 14, inclusive: false })
    expect(cache.load({ allowStale: true })?.tax).toEqual({ rate: 14, inclusive: false })

    const panel = read('src/components/sellable/OfflineQueuePanel.tsx')
    expect(panel).toContain('taxRate: tax.rate')
    expect(panel).toContain('paid: total')
    const runtime = read('src/components/sellable/offline-runtime.ts')
    expect(runtime).toContain("fetch('/api/store-settings')")
    expect(runtime).toContain('catalogCache.save(items, scope, tax)')
    const sales = read('src/components/sections/sales-section.tsx')
    expect(sales).toContain('taxRate: vatRate,')
    expect(sales).not.toContain('taxRate: vatRate || undefined')
  })
})

describe('cart draft persistence scoped to user/branch', () => {
  const line = {
    variantId: 'v1', name: 'بيجامة', sku: 'S1', size: 'L', color: null,
    price: 120, quantity: 1, max: 10, unit: 'dozen', factor: 12, packLabel: 'دستة',
  }
  const draft = {
    cart: [line], discount: 10, customerId: 'c1',
    pickedCustomer: { id: 'c1', name: 'عميل', phone: null },
    cartIdemKey: 'key-1', resumedDraftId: null,
  }
  const scope = { organizationId: 'org1', userId: 'cashier-a', branchId: BRANCH_A }

  it('round-trips for the same user+branch, invisible to others', () => {
    const storage = new MemoryStorage()
    saveCartDraft(scope, draft, { storage, now: () => T0 })
    const loaded = loadCartDraft(scope, { storage, now: () => T0 + 1000 })
    expect(loaded?.cart).toEqual([line])
    expect(loaded?.discount).toBe(10)
    expect(loaded?.cartIdemKey).toBe('key-1')
    expect(loadCartDraft({ ...scope, userId: 'cashier-b' }, { storage, now: () => T0 })).toBeNull()
    expect(loadCartDraft({ ...scope, branchId: BRANCH_B }, { storage, now: () => T0 })).toBeNull()
    expect(loadCartDraft({ ...scope, organizationId: 'org2' }, { storage, now: () => T0 })).toBeNull()
    expect(cartDraftKey(scope)).not.toBe(cartDraftKey({ ...scope, userId: 'cashier-b' }))
  })

  it('empty cart clears the draft and stale drafts expire', () => {
    const storage = new MemoryStorage()
    saveCartDraft(scope, draft, { storage, now: () => T0 })
    saveCartDraft(scope, { ...draft, cart: [] }, { storage, now: () => T0 })
    expect(loadCartDraft(scope, { storage, now: () => T0 })).toBeNull()

    saveCartDraft(scope, draft, { storage, now: () => T0 })
    expect(loadCartDraft(scope, { storage, now: () => T0 + CART_DRAFT_TTL_MS + 1 })).toBeNull()
  })

  it('sales section loads and saves the scoped draft', () => {
    const sales = read('src/components/sections/sales-section.tsx')
    expect(sales).toContain('loadCartDraft(draftScope)')
    expect(sales).toContain('saveCartDraft(draftScope')
    expect(sales).toContain('kayan-selected-branch-changed')
  })
})

describe('numeric pad is not clipped horizontally', () => {
  it('panel shrinks below content width and keys can shrink', () => {
    const pad = read('src/components/numeric-pad.tsx')
    expect(pad).toContain('min-w-0 max-w-[min(520px,100%)]')
    expect(pad).toContain('overflow-x-hidden')
    expect(pad).toContain('h-16 min-w-0')
    expect(pad).toContain('max-w-full break-all')
  })
})

describe('cashier tablet has no empty strip under the invoice', () => {
  it('tablet breakpoint removes the bottom-nav reservation for cashier', () => {
    const css = read('src/styles.css')
    const tablet = css.slice(css.indexOf('Tablet (768-1023px) had the same empty strip'))
    expect(tablet).toContain('@media (min-width: 768px) and (max-width: 1023px)')
    expect(tablet).toContain('.cashier-app-shell main { padding-bottom: 0 !important; }')
    expect(tablet).toContain('calc(100dvh - 81px - env(safe-area-inset-bottom))')
  })
})
