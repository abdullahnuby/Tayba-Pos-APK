import { describe, expect, it } from 'vitest'
import { BinaryBitmap, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from '@zxing/library'

/** Render label bits (with quiet zones) and decode them like the camera scanner does. */
function decodeLabelBits(bits: string): string {
  const scale = 3
  const quiet = 12
  const width = (bits.length + quiet * 2) * scale
  const height = 60
  const luminances = new Uint8ClampedArray(width * height).fill(255)
  for (let y = 0; y < height; y++) {
    for (let i = 0; i < bits.length; i++) {
      if (bits[i] !== '1') continue
      for (let dx = 0; dx < scale; dx++) luminances[y * width + (quiet + i) * scale + dx] = 0
    }
  }
  const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(luminances, width, height)))
  return new MultiFormatReader().decode(bitmap).getText()
}
import {
  barcodeBits,
  barcodeLabelProblem,
  buildBarcodeLabelsHtml,
  countBarcodeLabels,
  isScannableBarcodeLabel,
  labelPrintHint,
  LABEL_SIZES,
  activeLabelCalibration,
  defaultLabelCalibration,
  normalizeBarcode,
  normalizeLabelCalibration,
  parseLabelCalibrationProfiles,
  validEAN13,
  validUPCA,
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
      // 50×30 gets wider margins: it printed too big on the XP-233B roll.
      expect(html).toContain(size.id === '50x30' ? 'padding:1.2mm 3mm' : 'padding:1mm 2.5mm')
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
      // Calibration now lives in the app; no driver edit required.
      expect(hint).toContain('مش لازم تعدّل في الطابعة')
      expect(hint).toContain('تظبيط ملصق الباركود')
      expect(hint).toContain('ملصق اختبار')
    }
  })

  it('keeps 50×30 content small enough to sit inside the sticker', () => {
    const html = buildBarcodeLabelsHtml([item(1)], '50x30')
    // Smaller type and bars than the old 10px/9mm/11px layout that crowded
    // the sticker and clipped the digits under the bars.
    expect(html).toContain('.name{font-weight:800;font-size:9px')
    expect(html).toContain('.meta{font-size:7px')
    expect(html).toContain('.bars{margin:.3mm 1.5mm}')
    expect(html).toContain('.bars svg{width:100%;height:7.5mm')
    expect(html).toContain('.price{font-weight:800;font-size:10px')
    // Digits sit inside the SVG viewBox, not on its bottom edge.
    expect(html).toContain('height="34"')
    expect(html).toContain('y="42"')
    // If the sticker prints rotated, fix rotation inside the app.
    expect(labelPrintHint('50x30')).toContain('الدوران')
  })

  it('validates EAN-13 and UPC-A check digits strictly', () => {
    expect(validEAN13('2010000000236')).toBe(true)
    expect(validEAN13('2010000000237')).toBe(false)
    expect(validEAN13('201000000023')).toBe(false)
    expect(validUPCA('012345678905')).toBe(true)
    expect(validUPCA('012345678906')).toBe(false)
    expect(validEAN13('3003')).toBe(false)
  })

  it('prints a valid UPC-A in EAN-13 form instead of appending a check digit', () => {
    expect(normalizeBarcode('012345678905')).toBe('0012345678905')
    const { code, bits } = barcodeBits('012345678905')
    expect(code).toBe('0012345678905')
    expect(bits).toHaveLength(95)
    expect(validEAN13(code)).toBe(true)
  })

  it('never draws an EAN with a wrong check digit; Code 128 carries the exact digits', () => {
    const { code, bits } = barcodeBits('2010000000237')
    expect(code).toBe('2010000000237')
    // Code 128: start + 13 digits + checksum + stop, 11 modules each + 13.
    expect(bits).toHaveLength(11 * 15 + 13)
    expect(isScannableBarcodeLabel('2010000000237')).toBe(true)
  })

  it('Code 128 keeps characters Code 39 used to drop silently', () => {
    for (const code of ['abc_123', 'SKU-9/x', '3003']) {
      const { code: printed, bits } = barcodeBits(code)
      expect(printed).toBe(code)
      expect(bits).toHaveLength(11 * (code.length + 2) + 13)
      expect(isScannableBarcodeLabel(code)).toBe(true)
    }
    // The printed bars really decode back to the stored code.
    expect(decodeLabelBits(barcodeBits('abc_123').bits)).toBe('abc_123')
    expect(decodeLabelBits(barcodeBits('2010000000237').bits)).toBe('2010000000237')
    expect(decodeLabelBits(barcodeBits('012345678905').bits)).toBe('012345678905') // ZXing reads the EAN form back as UPC-A
    expect(decodeLabelBits(barcodeBits('2010000000236').bits)).toBe('2010000000236')
    expect(barcodeLabelProblem('بيجامة-1')).toContain('لا تُطبع')
    expect(barcodeBits('بيجامة-1').bits).toBe('')
    expect(isScannableBarcodeLabel('')).toBe(false)
  })
})


describe('in-app label calibration', () => {
  it('rotates, resizes, offsets and scales without touching the printer', () => {
    const html = buildBarcodeLabelsHtml([item(1)], '50x30', {
      rotation: 90, widthMm: 30, heightMm: 50,
      marginXMm: 2, marginYMm: 1, offsetXMm: 1.5, offsetYMm: -1,
      fontScale: 0.8, barcodeHeightMm: 6,
    })
    expect(html).toContain('@page{size:30mm 50mm;margin:0}')
    expect(html).toContain('rotate(90deg)')
    // Content box swaps back to the readable 50×30 inside the 30×50 page.
    expect(html).toContain('width:calc(50mm - 0.4mm);height:calc(30mm - 0.4mm)')
    expect(html).toContain('left:calc(50% + 1.5mm);top:calc(50% + -1mm)')
    expect(html).toContain('padding:1mm 2mm')
    expect(html).toContain('.name{font-weight:800;font-size:7.2px')
    expect(html).toContain('.bars svg{width:100%;height:6mm')
  })

  it('clamps wild calibration values and defaults per size', () => {
    const cal = normalizeLabelCalibration({ rotation: 45, widthMm: 999, offsetXMm: -99, fontScale: 9 }, '50x30')
    expect(cal.rotation).toBe(0)
    expect(cal.widthMm).toBe(120)
    expect(cal.offsetXMm).toBe(-20)
    expect(cal.fontScale).toBe(1.6)
    expect(defaultLabelCalibration('50x30')).toMatchObject({ widthMm: 50, heightMm: 30, barcodeHeightMm: 7.5 })
  })

  it('parses saved per-printer profiles and picks the active one', () => {
    const raw = JSON.stringify({ active: 'XP-233B', profiles: {
      'XP-233B': { rotation: 270, widthMm: 30, heightMm: 50 },
      'طابعة تانية': { rotation: 0 },
    } })
    const parsed = parseLabelCalibrationProfiles(raw, '50x30')
    expect(parsed.active).toBe('XP-233B')
    expect(activeLabelCalibration(raw, '50x30').rotation).toBe(270)
    expect(parseLabelCalibrationProfiles('مش JSON', '50x30').active).toBe('الطابعة الافتراضية')
  })
})
