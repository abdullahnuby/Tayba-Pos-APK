import { describe, expect, it } from 'vitest'
import { barcodeCodesMatch, chooseBackCamera, normalizeBarcodeCode, scanCropRect } from '../barcode-scan'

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
})
