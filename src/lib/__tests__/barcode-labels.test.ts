import { describe, expect, it } from 'vitest'
import {
  buildBarcodeLabelsHtml,
  countBarcodeLabels,
  labelPrintHint,
  LABEL_SIZES,
  validEAN13,
  wholeLabelCopies,
  type BarcodeLabelItem,
} from '../barcode-labels'

const item = (copies: number, overrides: Partial<BarcodeLabelItem> = {}): BarcodeLabelItem => ({
  productName: 'بيجامة قطيفة',
  sku: 'PJ-001',
  barcode: '2010000000236',
  size: 'L',
  color: 'وردي',
  sellPrice: 350,
  copies,
  ...overrides,
})

describe('barcode label quantities', () => {
  it('prints the current stock quantity per selected item', () => {
    const items = [item(wholeLabelCopies(17)), item(wholeLabelCopies(0), { sku: 'ZERO' }), item(wholeLabelCopies(3.9), { sku: 'THREE' })]
    expect(countBarcodeLabels(items)).toBe(20)
    const html = buildBarcodeLabelsHtml(items, '50x30')
    expect(html.match(/class="label"/g)).toHaveLength(20)
    expect(html).not.toContain('ZERO')
  })

  it('prints a new purchase quantity separately in base pieces', () => {
    // A purchase entered as 2 dozen is stored as quantity=24 base pieces.
    const purchaseItems = [item(wholeLabelCopies(24)), item(wholeLabelCopies(5), { sku: 'SK-001', barcode: '3003' })]
    expect(countBarcodeLabels(purchaseItems)).toBe(29)
    const html = buildBarcodeLabelsHtml(purchaseItems, '38x25')
    expect(html.match(/class="label"/g)).toHaveLength(29)
    expect(html).toContain('@page{size:38mm 25mm')
    expect(html).toContain('3003')
  })

  it('never creates labels for zero, negative, or invalid quantities', () => {
    expect(wholeLabelCopies(0)).toBe(0)
    expect(wholeLabelCopies(-4)).toBe(0)
    expect(wholeLabelCopies(Number.NaN)).toBe(0)
    expect(buildBarcodeLabelsHtml([item(0)], 'a4')).not.toContain('class="label"')
  })

  it('reuses one barcode symbol for all copies and escapes label text', () => {
    const html = buildBarcodeLabelsHtml([item(100, { productName: '<script>بيجامة</script>' })], '50x30')
    expect(html.match(/<symbol /g)).toHaveLength(1)
    expect(html.match(/<use href="#barcode-0"\/>/g)).toHaveLength(100)
    expect(html).not.toContain('<script>بيجامة</script>')
    expect(html).toContain('&lt;script&gt;بيجامة&lt;/script&gt;')
  })

  it('keeps every roll label on its own page without blank labels or clipping', () => {
    for (const size of LABEL_SIZES.filter(x => x.id !== 'a4')) {
      const html = buildBarcodeLabelsHtml([item(3)], size.id)
      // Page is exactly the physical label, with no printer margins added.
      expect(html).toContain(`@page{size:${size.w}mm ${size.h}mm;margin:0}`)
      expect(html).toContain('html,body{margin:0;padding:0}')
      // Label box is a hair smaller than the page in both directions so
      // rounding cannot overflow onto a blank label between stickers.
      expect(html).toContain(`width:calc(${size.w}mm - 0.4mm);height:calc(${size.h}mm - 0.4mm)`)
      expect(html).not.toContain(`width:${size.w}mm;`)
      expect(html).not.toContain(`height:${size.h}mm;`)
      expect(html).toContain('break-inside:avoid')
      expect(html).toContain('break-after:page')
      expect(html).toContain('.label:last-child{break-after:auto;page-break-after:auto}')
      expect(html.match(/class="label"/g)).toHaveLength(3)
      // Content stays inside safe margins instead of touching the edges.
      expect(html).toContain('padding:1mm 2.5mm')
      // The page box is anchored top-left (LTR) so a driver paper wider
      // than the label cannot push the label flush to the right edge and
      // crop it; the Arabic text inside the label stays RTL.
      expect(html).toContain('<html dir="ltr" lang="ar">')
      expect(html).toContain('body{font-family:Arial;color:#111;direction:ltr}')
      expect(html).toContain('.label{direction:rtl;')
      expect(html).toContain('margin:0 auto 0 0')
      // The hint must cover drivers that only offer USER/2x4 (XP-233B):
      // USER has to be defined as the label size in Portrait with gap
      // media, and a tall portrait preview means stop, do not print.
      const hint = labelPrintHint(size.id)
      expect(hint).toContain(`${size.w}×${size.h}`)
      expect(hint).toContain('100%')
      expect(hint).toContain('USER')
      expect(hint).toContain(`العرض ${size.w} مم والارتفاع ${size.h} مم`)
      expect(hint).toContain('Portrait')
      expect(hint).toContain('Labels with gaps')
      expect(hint).toContain('ما تطبعش')
    }
  })

  it('validates EAN-13 including a normalized 12-digit code', () => {
    expect(validEAN13('2010000000236')).toBe(true)
    expect(validEAN13('201000000023')).toBe(true)
    expect(validEAN13('3003')).toBe(false)
  })
})
