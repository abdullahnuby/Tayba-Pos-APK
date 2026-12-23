import { findAllByBarcodeCode, findByBarcodeCode } from './barcode-scan'

/**
 * Barcode stocktake counting.
 *
 * A count session is a plain map of variantId -> pieces physically counted.
 * Only variants present in the map were counted: a variant that was never
 * scanned is absent, so approving the count can never zero stock that
 * simply was not reached during the count.
 */
export type CountMap = Record<string, number>

export interface CountableVariant {
  id: string
  sku: string
  barcode?: string | null
  quantity: number
}

/** Find the variant a scanned/typed code belongs to (exact barcode, exact SKU, then UPC/EAN form). */
export function findVariantByCode<T extends CountableVariant>(variants: T[], rawCode: string): T | null {
  return findByBarcodeCode(variants, rawCode, v => v.barcode, v => v.sku)
}

/**
 * Every variant carrying a scanned code. A shared factory barcode returns
 * all its sizes/colors so the counter picks the piece in hand — counting
 * the first match silently credited the wrong size.
 */
export function findVariantsByCode<T extends CountableVariant>(variants: T[], rawCode: string): T[] {
  return findAllByBarcodeCode(variants, rawCode, v => v.barcode, v => v.sku)
}

/** One scan = one more piece counted. */
export function incrementCount(counts: CountMap, variantId: string): CountMap {
  return { ...counts, [variantId]: Math.max(0, Math.trunc(counts[variantId] || 0)) + 1 }
}

/**
 * One piece less. With removeAtZero (undoing a scan) reaching zero drops the
 * variant back to "not counted"; without it, zero stays as a deliberate
 * counted-zero (the shelf was checked and it is empty).
 */
export function decrementCount(counts: CountMap, variantId: string, removeAtZero = false): CountMap {
  const next = Math.max(0, Math.trunc(counts[variantId] || 0) - 1)
  if (next === 0 && removeAtZero) {
    const { [variantId]: _removed, ...rest } = counts
    return rest
  }
  return { ...counts, [variantId]: next }
}

/** Drop a variant from the session entirely: back to "not counted", untouched on approval. */
export function removeCount(counts: CountMap, variantId: string): CountMap {
  const { [variantId]: _removed, ...rest } = counts
  return rest
}

export function setCount(counts: CountMap, variantId: string, value: number): CountMap {
  if (!Number.isFinite(value)) return counts
  return { ...counts, [variantId]: Math.max(0, Math.trunc(value)) }
}

/**
 * Merge manually typed actuals with scanned counts. A scanned count wins
 * over a typed one for the same variant because it came from the shelf;
 * typing a value in the UI removes the scanned entry first, so the merge
 * never silently overrides a deliberate edit.
 */
export function effectiveActuals(
  manual: Record<string, string>,
  scanned: CountMap,
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [id, raw] of Object.entries(manual)) {
    if (raw === '' || raw == null) continue
    const n = Number(raw)
    if (Number.isFinite(n)) out[id] = Math.max(0, Math.trunc(n))
  }
  for (const [id, n] of Object.entries(scanned)) {
    if (Number.isFinite(n)) out[id] = Math.max(0, Math.trunc(n))
  }
  return out
}

export interface StocktakeSummary {
  countedItems: number
  countedPieces: number
  matchedItems: number
  changedItems: number
  increasePieces: number
  decreasePieces: number
  notCountedItems: number
}

export function summarizeStocktake(
  variants: CountableVariant[],
  actuals: Record<string, number>,
): StocktakeSummary {
  let countedItems = 0
  let countedPieces = 0
  let matchedItems = 0
  let changedItems = 0
  let increasePieces = 0
  let decreasePieces = 0
  for (const v of variants) {
    const actual = actuals[v.id]
    if (actual === undefined) continue
    countedItems += 1
    countedPieces += actual
    const diff = actual - v.quantity
    if (diff === 0) matchedItems += 1
    else {
      changedItems += 1
      if (diff > 0) increasePieces += diff
      else decreasePieces += -diff
    }
  }
  return {
    countedItems,
    countedPieces,
    matchedItems,
    changedItems,
    increasePieces,
    decreasePieces,
    notCountedItems: variants.length - countedItems,
  }
}

export interface StocktakeApprovalItem {
  variantId: string
  actualQuantity: number
  expectedQuantity: number
  quantityChange: number
  reason: string
  type: 'stocktake' | 'adjustment'
}

/**
 * Approval payload: only counted variants whose physical count differs from
 * the branch book quantity. Uncounted variants are absent (never zeroed),
 * and expectedQuantity lets the server reject the whole batch if stock
 * moved while counting.
 */
export function stocktakeApprovalItems(
  variants: CountableVariant[],
  actuals: Record<string, number>,
  mode: 'stocktake' | 'opening',
  reason: string,
): StocktakeApprovalItem[] {
  const fallback = mode === 'opening' ? 'رصيد افتتاحي' : 'جرد مخزون'
  return variants
    .filter(v => actuals[v.id] !== undefined && actuals[v.id] !== v.quantity)
    .map(v => ({
      variantId: v.id,
      actualQuantity: actuals[v.id],
      expectedQuantity: v.quantity,
      quantityChange: actuals[v.id] - v.quantity,
      reason: reason.trim() || fallback,
      type: mode === 'opening' ? 'adjustment' : 'stocktake',
    }))
}
