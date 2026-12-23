/**
 * Offline catalog / price cache.
 *
 * Stores a snapshot of products + variants (sell price, barcode, last known
 * stock) so the cashier can keep searching and pricing while offline.
 * Cost prices are deliberately stripped: the cache lives in localStorage on
 * the device and margins are not needed to sell.
 */
import { scopeMatches, type OfflineScope } from './scope'
import { barcodeCodesMatch, normalizeBarcodeCode } from '../barcode-scan'
import {
  defaultStorage,
  readJson,
  writeJson,
  type KeyValueStorage,
} from './storage'

export const CATALOG_CACHE_KEY = 'kayan-offline-catalog-v1'
export const DEFAULT_CATALOG_TTL_MS = 24 * 60 * 60 * 1000 // 24h

export interface CachedVariant {
  id: string
  sku: string
  barcode: string | null
  size: string | null
  color: string | null
  /** Per-piece sell price snapshot at fetch time (EGP). */
  sellPrice: number
  /** Sale unit the shop prices by (e.g. 'dozen'); sellPrice stays per piece. */
  saleUnit?: string | null
  saleUnitFactor?: number
  /** Pack prices (quarter/half/dozen). Dropping them made the unit picker
   *  vanish offline and dozen lines price as pieces x12. */
  quarterDozenPrice?: number | null
  halfDozenPrice?: number | null
  dozenPrice?: number | null
  /** Last known stock at fetch time; may be stale while offline. */
  quantity: number
}

export interface CachedProduct {
  id: string
  name: string
  categoryId: string | null
  categoryName: string | null
  variants: CachedVariant[]
}

export interface CatalogTaxTerms {
  /** VAT rate % the customer was charged with; 0 = no VAT. */
  rate: number
  inclusive: boolean
}

export interface CatalogSnapshot {
  version: 1
  /** Shop VAT terms at prime time, so an offline/emergency sale charges
   *  (and queues) the same tax the server would apply at sync instead of
   *  having VAT added on top of the total the customer already paid.
   *  Absent on snapshots primed before this field existed. */
  tax?: CatalogTaxTerms | null
  /** Shop/user/branch this catalog belongs to; absent on legacy snapshots. */
  scope?: OfflineScope | null
  fetchedAt: string
  expiresAt: string
  productCount: number
  variantCount: number
  products: CachedProduct[]
}

/** Loose input shape: accepts the app's Product/Variant rows as-is. */
export interface CatalogProductInput {
  id: string
  name: string
  category_id?: string | null
  categoryId?: string | null
  category_name?: string | null
  categoryName?: string | null
  variants?: Array<{
    id: string
    sku?: string | null
    barcode?: string | null
    size?: string | null
    color?: string | null
    sell_price?: number
    sellPrice?: number
    saleUnit?: string | null
    sale_unit?: string | null
    saleUnitFactor?: number
    sale_unit_factor?: number
    quarterDozenPrice?: number | null
    quarter_dozen_price?: number | null
    halfDozenPrice?: number | null
    half_dozen_price?: number | null
    dozenPrice?: number | null
    dozen_price?: number | null
    quantity?: number
    // cost_price may be present on input; it is never copied to the cache.
    [key: string]: unknown
  }>
}

export interface CatalogCacheOptions {
  storage?: KeyValueStorage
  scope?: OfflineScope | null
  now?: () => number
  ttlMs?: number
}

export class CatalogCache {
  private scope: OfflineScope | null
  private storage: KeyValueStorage
  private now: () => number
  private ttlMs: number

  constructor(options: CatalogCacheOptions = {}) {
    this.scope = options.scope ?? null
    this.storage = options.storage ?? defaultStorage()
    this.now = options.now ?? (() => Date.now())
    this.ttlMs = options.ttlMs ?? DEFAULT_CATALOG_TTL_MS
  }

  setScope(scope: OfflineScope | null): void {
    this.scope = scope
  }

  getScope(): OfflineScope | null {
    return this.scope
  }

  /** Normalize + persist a fresh snapshot. Invalid rows are dropped, counted. */
  save(
    products: CatalogProductInput[],
    scope?: OfflineScope | null,
    tax?: CatalogTaxTerms | null,
  ): { snapshot: CatalogSnapshot; dropped: number } {
    let dropped = 0
    const seenVariants = new Set<string>()
    const normalized: CachedProduct[] = []

    for (const product of products ?? []) {
      if (!product || !product.id || !product.name) {
        dropped++
        continue
      }
      const variants: CachedVariant[] = []
      for (const v of product.variants ?? []) {
        // sellPrice is per sale unit (e.g. dozen): cache the per-piece
        // price the emergency sale charges by.
        const factor = Math.max(1, Math.trunc(Number(v.saleUnitFactor ?? v.sale_unit_factor) || 1))
        const sellPrice = Number(v.sellPrice ?? v.sell_price) / factor
        if (!v.id || !Number.isFinite(sellPrice) || sellPrice < 0 || seenVariants.has(v.id)) {
          dropped++
          continue
        }
        seenVariants.add(v.id)
        const packPrice = (value: unknown) => {
          const n = Number(value)
          return Number.isFinite(n) && n > 0 ? n : null
        }
        variants.push({
          id: String(v.id),
          sku: String(v.sku ?? ''),
          barcode: v.barcode ? String(v.barcode) : null,
          size: v.size ? String(v.size) : null,
          color: v.color ? String(v.color) : null,
          sellPrice,
          saleUnit: v.saleUnit ?? v.sale_unit ?? null,
          saleUnitFactor: factor,
          quarterDozenPrice: packPrice(v.quarterDozenPrice ?? v.quarter_dozen_price),
          halfDozenPrice: packPrice(v.halfDozenPrice ?? v.half_dozen_price),
          dozenPrice: packPrice(v.dozenPrice ?? v.dozen_price),
          quantity: Number.isFinite(Number(v.quantity)) ? Number(v.quantity) : 0,
        })
      }
      // A product with no sellable variant (none, or all invalid) cannot
      // be sold offline; keeping it inflated the catalog count and
      // returned search hits with nothing to pick.
      if (!variants.length) {
        dropped++
        continue
      }
      normalized.push({
        id: String(product.id),
        name: String(product.name),
        categoryId: product.categoryId ?? product.category_id ?? null,
        categoryName: product.categoryName ?? product.category_name ?? null,
        variants,
      })
    }

    const fetchedAtMs = this.now()
    const snapshot: CatalogSnapshot = {
      version: 1,
      tax: tax && Number.isFinite(Number(tax.rate))
        ? { rate: Math.max(0, Math.min(100, Number(tax.rate))), inclusive: Boolean(tax.inclusive) }
        : null,
      scope: scope ?? this.scope,
      fetchedAt: new Date(fetchedAtMs).toISOString(),
      expiresAt: new Date(fetchedAtMs + this.ttlMs).toISOString(),
      productCount: normalized.length,
      variantCount: seenVariants.size,
      products: normalized,
    }
    writeJson(this.storage, CATALOG_CACHE_KEY, snapshot)
    return { snapshot, dropped }
  }

  /** Snapshot or null. Stale snapshots are returned only with allowStale. */
  load(options: { allowStale?: boolean } = {}): CatalogSnapshot | null {
    const snapshot = readJson<CatalogSnapshot>(this.storage, CATALOG_CACHE_KEY)
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.products)) return null
    // Another shop's catalog (or a legacy unscoped one) is never served
    // under the current login — the caller re-primes from the server.
    if (this.scope && (this.scope.organizationId || this.scope.userId)
      && !scopeMatches(snapshot.scope, this.scope)) return null
    if (!options.allowStale && this.isStale(snapshot)) return null
    return snapshot
  }

  isStale(snapshot?: CatalogSnapshot | null): boolean {
    const snap = snapshot ?? readJson<CatalogSnapshot>(this.storage, CATALOG_CACHE_KEY)
    if (!snap) return true
    const expires = Date.parse(snap.expiresAt)
    return !Number.isFinite(expires) || this.now() >= expires
  }

  ageMs(snapshot?: CatalogSnapshot | null): number | null {
    const snap = snapshot ?? this.load({ allowStale: true })
    if (!snap) return null
    const fetched = Date.parse(snap.fetchedAt)
    return Number.isFinite(fetched) ? Math.max(0, this.now() - fetched) : null
  }

  clear(): void {
    this.storage.removeItem(CATALOG_CACHE_KEY)
  }

  /** Barcode or SKU lookup (scanner path): canonical forms match, so a
   *  UPC-A stored code is found by its EAN-13 label scan and Arabic-Indic
   *  digits typed on an Arabic keyboard find the Latin code. Exact
   *  barcode beats exact SKU beats canonical equivalents. */
  findByCode(code: string): { product: CachedProduct; variant: CachedVariant } | null {
    const needle = normalizeBarcodeCode(code)
    if (!needle) return null
    const snapshot = this.load({ allowStale: true })
    if (!snapshot) return null
    const flat = snapshot.products.flatMap((product) =>
      (product.variants ?? []).map((variant) => ({ product, variant })))
    const exact = (value: string | null | undefined) =>
      Boolean(value) && normalizeBarcodeCode(value).toLowerCase() === needle.toLowerCase()
    return flat.find(({ variant }) => exact(variant.barcode))
      ?? flat.find(({ variant }) => exact(variant.sku))
      ?? flat.find(({ variant }) => barcodeCodesMatch(variant.barcode, needle))
      ?? flat.find(({ variant }) => barcodeCodesMatch(variant.sku, needle))
      ?? null
  }

  /** Sell-price snapshot for a variant, or null when not cached. */
  priceOf(variantId: string): number | null {
    const snapshot = this.load({ allowStale: true })
    if (!snapshot) return null
    for (const product of snapshot.products) {
      const variant = (product.variants ?? []).find((v) => v.id === variantId)
      if (variant) return variant.sellPrice
    }
    return null
  }

  /**
   * Substring search over product name / category / SKU / barcode /
   * size / color (the fields the print center searches online). A
   * variant-level match narrows the product to the matching variants
   * only, so an emergency sale searching "أحمر" or "XL" cannot pick
   * the wrong size from a full variant list. Codes match canonically
   * (Arabic digits, UPC/EAN form).
   */
  search(query: string, limit = 50): CachedProduct[] {
    const q = String(query ?? '').trim().toLowerCase()
    const snapshot = this.load({ allowStale: true })
    if (!snapshot) return []
    if (!q) return snapshot.products.slice(0, limit)
    const codeQ = normalizeBarcodeCode(query)
    const hits: CachedProduct[] = []
    for (const product of snapshot.products) {
      const variants = product.variants ?? []
      const inProduct = product.name.toLowerCase().includes(q)
        || (product.categoryName ?? '').toLowerCase().includes(q)
      const matching = variants.filter((v) =>
        v.sku.toLowerCase().includes(q)
        || (v.barcode ?? '').toLowerCase().includes(q)
        || (v.size ?? '').toLowerCase() === q
        || (v.color ?? '').toLowerCase().includes(q)
        || (codeQ.length >= 4 && (barcodeCodesMatch(v.barcode, codeQ)
          || barcodeCodesMatch(v.sku, codeQ))))
      if (inProduct) hits.push(product)
      else if (matching.length) hits.push({ ...product, variants: matching })
      if (hits.length >= limit) break
    }
    return hits
  }
}
