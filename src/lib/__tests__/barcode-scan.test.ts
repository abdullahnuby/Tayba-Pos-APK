import { describe, expect, it } from 'vitest'
import { barcodeCodesMatch, chooseBackCamera, guideCropRect, normalizeBarcodeCode, scanCropRect, whitenSaturatedPixels } from '../barcode-scan'

describe('barcode scan helpers', () => {
  it('normalizes Arabic digits and grouped EAN input', () => {
    expect(normalizeBarcodeCode(' ٢٠١٠ ٠٠٠-٠٠٠٢٣٦ ')).toBe('2010000000236')
    expect(normalizeBarcodeCode(' KIDS-128 A ')).toBe('KIDS-128A')
  })

  it('matches UPC-A with its EAN-13 leading-zero form', () => {
    expect(barcodeCodesMatch('012345678905', '0012345678905')).toBe(true)
    expect(barcodeCodesMatch('2010000000236', '2010000000236')).toBe(true)
    expect(barcodeCodesMatch('2010000000236', '2010000000237')).toBe(false)
  })

  it('prefers the main iPhone back camera over ultra-wide and telephoto', () => {
    const devices = [
      { deviceId: 'front', kind: 'videoinput', label: 'Front Camera' },
      { deviceId: 'ultra', kind: 'videoinput', label: 'Back Ultra Wide Camera' },
      { deviceId: 'tele', kind: 'videoinput', label: 'Back Telephoto Camera' },
      { deviceId: 'main', kind: 'videoinput', label: 'Back Camera' },
    ] as MediaDeviceInfo[]
    expect(chooseBackCamera(devices)?.deviceId).toBe('main')
  })

  it('crops a wide center band for small clothing labels', () => {
    expect(scanCropRect(1920, 1080)).toEqual({ x: 58, y: 259, width: 1805, height: 562 })
  })

  it('crops to the visible guide area of a 16:9 frame in a 4:3 preview', () => {
    // object-cover hides the sides of a 1920x1080 frame in the 4:3 preview;
    // the guide crop must stay inside the visible 1440px-wide region.
    const crop = guideCropRect(1920, 1080)
    expect(crop.width).toBeLessThanOrEqual(1440)
    expect(crop.x).toBeGreaterThanOrEqual(240)
    expect(crop.x + crop.width).toBeLessThanOrEqual(1680)
    expect(crop.height).toBe(Math.round(1080 * 0.58))
  })

  it('whitens saturated garment colors but keeps bars and label intact', () => {
    // red fabric, black bar, white label, gray shadow
    const data = new Uint8ClampedArray([
      165, 20, 35, 255,
      25, 25, 28, 255,
      245, 240, 242, 255,
      120, 118, 122, 255,
      20, 60, 180, 255,
    ])
    whitenSaturatedPixels(data)
    expect([...data]).toEqual([
      255, 255, 255, 255,
      25, 25, 28, 255,
      245, 240, 242, 255,
      120, 118, 122, 255,
      255, 255, 255, 255,
    ])
  })
})
