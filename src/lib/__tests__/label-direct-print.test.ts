import { describe, expect, it } from 'vitest'
import { barcodeModuleDots, buildTsplBitmapJob, dotsForMm, packTsplBitmap, tsplLabelHeader } from '../label-direct-print'

describe('direct TSPL label printing', () => {
  it('35×25 at 203dpi is 280×200 dots', () => {
    expect(dotsForMm(35)).toBe(280)
    expect(dotsForMm(25)).toBe(200)
  })

  it('barcode modules are whole dots so bars never bleed', () => {
    expect(barcodeModuleDots(246, 95)).toBe(2)
    expect(() => barcodeModuleDots(246, 300)).toThrow()
  })

  it('header declares the exact sticker size and gap', () => {
    const h = tsplLabelHeader(35, 25)
    expect(h).toContain('SIZE 35 mm,25 mm')
    expect(h).toContain('GAP 2 mm,0 mm')
    expect(h).toContain('CLS')
  })

  it('bitmap bits are inverted for TSPL (0 prints, 1 blank)', () => {
    const packed = packTsplBitmap(8, 1, x => x === 0)
    expect(packed[0]).toBe(0x7f)
    expect(packTsplBitmap(8, 1, () => false)[0]).toBe(0xff)
  })

  it('job wraps bitmap with BITMAP dimensions and PRINT copies', () => {
    const bitmap = packTsplBitmap(280, 200, () => false)
    const job = buildTsplBitmapJob(35, 25, bitmap, 3)
    const text = new TextDecoder().decode(job)
    expect(text).toContain('BITMAP 0,0,35,200,0,')
    expect(text.endsWith('PRINT 3,1\r\n')).toBe(true)
    expect(job.length).toBeGreaterThan(bitmap.length)
  })
})
