const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩'
const EASTERN_ARABIC_DIGITS = '۰۱۲۳۴۵۶۷۸۹'

/** Normalize scanner/manual input without destroying alphanumeric Code128 SKUs. */
export function normalizeBarcodeCode(value: string | null | undefined): string {
  const latin = String(value ?? '')
    .trim()
    .replace(/[٠-٩]/g, digit => String(ARABIC_DIGITS.indexOf(digit)))
    .replace(/[۰-۹]/g, digit => String(EASTERN_ARABIC_DIGITS.indexOf(digit)))
  // Human-readable EAN/UPC labels are often typed with spaces or hyphens.
  if (/^[\d\s-]+$/.test(latin)) return latin.replace(/\D/g, '')
  return latin.replace(/\s+/g, '')
}

function numericCandidates(code: string): Set<string> {
  const candidates = new Set([code])
  if (!/^\d+$/.test(code)) return candidates
  candidates.add(code.replace(/^0+(?=\d)/, ''))
  // UPC-A is commonly represented as EAN-13 with a leading zero.
  if (code.length === 12) candidates.add(`0${code}`)
  if (code.length === 13 && code.startsWith('0')) candidates.add(code.slice(1))
  return candidates
}

/** Match exact codes plus the UPC-A/EAN-13 leading-zero representations. */
export function barcodeCodesMatch(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = normalizeBarcodeCode(left)
  const b = normalizeBarcodeCode(right)
  if (!a || !b) return false
  if (a.toLowerCase() === b.toLowerCase()) return true
  const rightCandidates = numericCandidates(b)
  return [...numericCandidates(a)].some(candidate => rightCandidates.has(candidate))
}

export type CameraDeviceLike = Pick<MediaDeviceInfo, 'deviceId' | 'kind' | 'label'>

/**
 * Prefer the main rear camera. On iPhones the ultra-wide lens is poor at
 * close barcode focus, while telephoto is too tight for a seller's hand.
 */
export function chooseBackCamera<T extends CameraDeviceLike>(devices: T[]): T | undefined {
  const cameras = devices.filter(device => device.kind === 'videoinput')
  if (!cameras.length) return undefined
  const score = (device: T) => {
    const label = device.label.toLowerCase()
    let value = 0
    if (/back|rear|environment|خلف/.test(label)) value += 50
    if (/main|primary|wide camera|back camera$/.test(label)) value += 20
    if (/ultra|0\.5|telephoto|zoom|front|facetime|user|أمام/.test(label)) value -= 60
    return value
  }
  return [...cameras].sort((a, b) => score(b) - score(a))[0]
}

export type ScanCrop = { x: number; y: number; width: number; height: number }

/** Center band matching the on-screen guide; decoding this crop makes small labels larger. */
export function scanCropRect(videoWidth: number, videoHeight: number): ScanCrop {
  const width = Math.max(1, Math.round(videoWidth * 0.94))
  const height = Math.max(1, Math.round(videoHeight * 0.52))
  return {
    x: Math.max(0, Math.round((videoWidth - width) / 2)),
    y: Math.max(0, Math.round((videoHeight - height) / 2)),
    width,
    height,
  }
}
