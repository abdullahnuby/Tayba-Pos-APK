import { describe, expect, it } from 'vitest'
import {
  decrementCount,
  effectiveActuals,
  findVariantByCode,
  findVariantsByCode,
  incrementCount,
  removeCount,
  setCount,
  stocktakeApprovalItems,
  summarizeStocktake,
  type CountableVariant,
} from '../barcode-stocktake'

const variants: CountableVariant[] = [
  { id: 'v1', sku: 'SK-001', barcode: '2010000000236', quantity: 10 },
  { id: 'v2', sku: 'SK-002', barcode: '3003', quantity: 4 },
  { id: 'v3', sku: 'SK-003', barcode: null, quantity: 7 },
]

describe('barcode stocktake counting', () => {
  it('finds a variant by barcode, by SKU, and by UPC/EAN leading-zero form', () => {
    expect(findVariantByCode(variants, '2010000000236')?.id).toBe('v1')
    expect(findVariantByCode(variants, 'sk-003')?.id).toBe('v3')
    expect(findVariantByCode(variants, '012345678905')).toBeNull()
    const upc = [{ id: 'u', sku: 'U-1', barcode: '012345678905', quantity: 1 }]
    expect(findVariantByCode(upc, '0012345678905')?.id).toBe('u')
  })

  it('shared factory barcode returns every size, never just the first', () => {
    const shared = [
      { id: 'l', sku: 'A-L', barcode: '6221234567890', quantity: 5 },
      { id: 'xl', sku: 'A-XL', barcode: '6221234567890', quantity: 3 },
      { id: 'm', sku: 'B-M', barcode: '999', quantity: 1 },
    ]
    expect(findVariantsByCode(shared, '6221234567890').map(v => v.id)).toEqual(['l', 'xl'])
    expect(findVariantsByCode(shared, '999').map(v => v.id)).toEqual(['m'])
  })

  it('returns null for an unknown code instead of guessing', () => {
    expect(findVariantByCode(variants, '999999')).toBeNull()
    expect(findVariantByCode(variants, '  ')).toBeNull()
  })

  it('each scan adds one piece; undo removes the variant at zero', () => {
    let counts = incrementCount({}, 'v1')
    counts = incrementCount(counts, 'v1')
    counts = incrementCount(counts, 'v2')
    expect(counts).toEqual({ v1: 2, v2: 1 })
    counts = decrementCount(counts, 'v2', true)
    expect(counts).toEqual({ v1: 2 })
    // A deliberate step down to zero stays counted-zero.
    expect(decrementCount({ v1: 1 }, 'v1')).toEqual({ v1: 0 })
    expect(removeCount(counts, 'v1')).toEqual({})
    expect(setCount(counts, 'v1', 9.8)).toEqual({ v1: 9 })
    expect(setCount(counts, 'v1', Number.NaN)).toEqual(counts)
  })

  it('scanned counts win over typed actuals, typed-only rows still count', () => {
    expect(effectiveActuals({ v1: '10', v2: '3', v3: '' }, { v1: 8 })).toEqual({ v1: 8, v2: 3 })
  })

  it('summarizes counted, matched, differences and not-counted', () => {
    const summary = summarizeStocktake(variants, { v1: 8, v2: 4 })
    expect(summary).toEqual({
      countedItems: 2,
      countedPieces: 12,
      matchedItems: 1,
      changedItems: 1,
      increasePieces: 0,
      decreasePieces: 2,
      notCountedItems: 1,
    })
  })

  it('approval contains only counted differences — uncounted stock is never zeroed', () => {
    const items = stocktakeApprovalItems(variants, { v1: 8, v2: 4 }, 'stocktake', '')
    expect(items).toEqual([
      {
        variantId: 'v1',
        actualQuantity: 8,
        expectedQuantity: 10,
        quantityChange: -2,
        reason: 'جرد مخزون',
        type: 'stocktake',
      },
    ])
    // v3 (7 in stock, never counted) must not appear at all.
    expect(items.some(i => i.variantId === 'v3')).toBe(false)
  })

  it('a counted zero is a real difference and is approved as zero', () => {
    const items = stocktakeApprovalItems(variants, { v2: 0 }, 'stocktake', 'جرد بالباركود')
    expect(items).toHaveLength(1)
    expect(items[0].actualQuantity).toBe(0)
    expect(items[0].quantityChange).toBe(-4)
  })
})
