// Barcode camera edit + POS scanner auto-close (2026-12-25, Abdullah):
// 1) Product edit can scan the factory barcode with the camera and write it
//    into the variant instead of typing it.
// 2) The POS camera scanner closes as soon as the item is added — it must
//    not stay open (continuous counting stays only in stocktake).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8')

describe('barcode camera edit in product form', () => {
  const products = read('src/components/sections/products-section.tsx')

  it('offers camera scan next to the barcode field and before opening codes', () => {
    expect(products).toContain('مسح بالكاميرا')
    expect(products).toContain('تعديل الباركود بالكاميرا')
    expect(products).toContain('BarcodeScannerDialog')
  })

  it('writes the scanned code into the variant and cancels regeneration', () => {
    expect(products).toContain("setVariant(scanVariant,'barcode',code)")
    expect(products).toContain("setVariant(scanVariant,'regenerateBarcode',false)")
  })
})

describe('POS scanner closes after the item is added', () => {
  const sales = read('src/components/sections/sales-section.tsx')
  const dialog = read('src/components/sections/sales/BarcodeScannerDialog.tsx')
  const stocktake = read('src/components/sections/stock-adjustments-section.tsx')

  it('POS scanner is not continuous', () => {
    const posScanner = sales.match(/<BarcodeScannerDialog[^>]*onScan=\{scanBarcode\}[^>]*\/>/)?.[0] || ''
    expect(posScanner).not.toContain('continuous')
    expect(posScanner).toContain('الماسح هيقفل')
  })

  it('stocktake counting stays continuous', () => {
    expect(stocktake).toContain('continuous')
  })

  it('dialog closes only on an accepted scan and re-arms on rejection', () => {
    expect(dialog).toContain('const accepted = onScan(code) !== false')
    expect(dialog).toContain('if (accepted) {')
    expect(dialog).toContain('stopCamera()')
    expect(dialog).toContain('doneRef.current = false')
  })
})

describe('purchases barcode reader like sales, dialogs centered', () => {
  const purchases = read('src/components/sections/purchases-section.tsx')
  const dialog = read('src/components/sections/sales/BarcodeScannerDialog.tsx')

  it('purchases has the same camera reader button in the top toolbar', () => {
    expect(purchases).toContain('مسح باركود بالكاميرا')
    expect(purchases).toContain('scanPurchaseBarcode')
    expect(purchases).toContain('اتضاف لفاتورة الشراء')
  })

  it('hardware reader Enter in purchase search adds the line', () => {
    expect(purchases).toContain('scanPurchaseBarcode(code)')
  })

  it('every dialog centers in the page, camera scanner included', () => {
    const styles = read('src/styles.css')
    expect(dialog).not.toContain('top-2')
    expect(styles).toContain('translate: -50% -50% !important')
    expect(styles).toContain('top: 50% !important')
  })
})
