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

/**
 * Crop that matches what the seller actually sees inside the guide frame.
 * The preview is a 4:3 box with object-cover, so a 16:9 camera frame is
 * cropped on the sides in the preview; decoding the full frame width would
 * include garment/background the seller cannot see (and that can destroy the
 * barcode quiet zones). Guide is 92% x 46% of the preview; we add a small
 * margin so quiet zones just outside the guide are still included.
 */
export function guideCropRect(videoWidth: number, videoHeight: number, previewAspect = 4 / 3): ScanCrop {
  const videoAspect = videoWidth / Math.max(1, videoHeight)
  let visibleWidth = videoWidth
  let visibleHeight = videoHeight
  if (videoAspect > previewAspect) visibleWidth = Math.round(videoHeight * previewAspect)
  else visibleHeight = Math.round(videoWidth / previewAspect)
  const width = Math.max(1, Math.min(videoWidth, Math.round(visibleWidth * 0.98)))
  const height = Math.max(1, Math.min(videoHeight, Math.round(visibleHeight * 0.58)))
  return {
    x: Math.max(0, Math.round((videoWidth - width) / 2)),
    y: Math.max(0, Math.round((videoHeight - height) / 2)),
    width,
    height,
  }
}

/**
 * Whiten strongly saturated pixels in-place (RGBA buffer).
 *
 * Clothing labels often sit on saturated garments (e.g. a white label on red
 * fabric). Standard luminance makes saturated red/blue/green look almost
 * black, so the garment merges with the bars and eats the quiet zones and
 * ZXing never finds the code — even when the label looks huge and clear.
 * Barcode bars/labels are near-neutral (low saturation), so whitening only
 * saturated pixels restores the quiet zones without touching the bars.
 * Verified on Abdullah's iPhone screenshot: Code128 "3003" on red fabric
 * fails every ZXing mode before, and decodes immediately after.
 */
export function whitenSaturatedPixels(data: Uint8ClampedArray, saturationThreshold = 45): void {
  for (let i = 0; i + 2 < data.length; i += 4) {
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const max = r > g ? (r > b ? r : b) : (g > b ? g : b)
    const min = r < g ? (r < b ? r : b) : (g < b ? g : b)
    if (max - min > saturationThreshold) {
      data[i] = 255
      data[i + 1] = 255
      data[i + 2] = 255
    }
  }
}
