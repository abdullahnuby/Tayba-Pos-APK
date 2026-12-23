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

/**
 * The only leading-zero equivalence that exists in the real world:
 * UPC-A (12 digits) is the same code as EAN-13 with one leading zero.
 * Stripping arbitrary leading zeros made "00123", "0123" and "123" the
 * same code, so a scan could silently pick the wrong variant.
 */
function isUpcEanPair(a: string, b: string): boolean {
  if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return false
  if (a.length === 12 && b.length === 13) return b === `0${a}`
  if (a.length === 13 && b.length === 12) return a === `0${b}`
  return false
}

/** Match exact codes plus the UPC-A/EAN-13 leading-zero representation. */
export function barcodeCodesMatch(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = normalizeBarcodeCode(left)
  const b = normalizeBarcodeCode(right)
  if (!a || !b) return false
  if (a.toLowerCase() === b.toLowerCase()) return true
  return isUpcEanPair(a, b)
}

function exactCodeMatch(left: string | null | undefined, code: string): boolean {
  const a = normalizeBarcodeCode(left)
  return !!a && a.toLowerCase() === code.toLowerCase()
}

/**
 * Resolve a scanned/typed code to one variant without guessing:
 * exact barcode, then exact SKU, then the UPC/EAN form of a barcode,
 * then of a SKU. Exact always beats equivalent, so a shop that really
 * has both "012345678905" and "0012345678905" gets the one scanned.
 */
export function findByBarcodeCode<T>(
  items: readonly T[],
  rawCode: string,
  barcodeOf: (item: T) => string | null | undefined,
  skuOf: (item: T) => string | null | undefined,
): T | null {
  const code = normalizeBarcodeCode(rawCode)
  if (!code) return null
  return (
    items.find(item => exactCodeMatch(barcodeOf(item), code)) ??
    items.find(item => exactCodeMatch(skuOf(item), code)) ??
    items.find(item => barcodeCodesMatch(barcodeOf(item), code)) ??
    items.find(item => barcodeCodesMatch(skuOf(item), code)) ??
    null
  )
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

/**
 * Convert an RGBA frame straight to the luminance array ZXing consumes,
 * optionally whitening saturated garment colors in the same pass.
 *
 * The old pipeline whitened in place, put the pixels back on the canvas, and
 * let decodeFromCanvas read them out again — two extra full-frame copies per
 * attempt. Fusing whitening + luminance removes both, which matters because
 * a failed decode attempt is the expensive case while the seller is aiming.
 */
export function rgbaToLuminances(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  whitenSaturated = true,
  saturationThreshold = 45,
): Uint8ClampedArray {
  const luminances = new Uint8ClampedArray(width * height)
  for (let i = 0, j = 0; j < luminances.length; i += 4, j += 1) {
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    if (whitenSaturated) {
      const max = r > g ? (r > b ? r : b) : (g > b ? g : b)
      const min = r < g ? (r < b ? r : b) : (g < b ? g : b)
      if (max - min > saturationThreshold) {
        luminances[j] = 255
        continue
      }
    }
    luminances[j] = (306 * r + 601 * g + 117 * b + 0x200) >> 10
  }
  return luminances
}

/** Decode width for the fast path: enough for EAN-13/Code128 filling the guide, ~2x fewer pixels than 1400. */
export const FAST_SCAN_WIDTH = 960

export type ScanAttemptMode = 'guide-fast' | 'guide-hires' | 'full-frame' | 'wide-crop' | 'guide-plain'

const ESCALATION_MODES: ScanAttemptMode[] = ['guide-hires', 'full-frame', 'wide-crop', 'guide-plain']

/**
 * Attempt schedule, fastest first. Almost every attempt is the whitened
 * guide crop, which reads both plain labels and labels on saturated garments
 * (e.g. Code128 "3003" on red fabric) — the old 4-way rotation wasted half
 * its attempts on modes that can never read a red garment, plus a fixed
 * 90ms pause after each. One harder/wider attempt is interleaved every
 * `escalateEvery` attempts (~1.2s) for small, distant, or off-center labels.
 */
export function scanAttemptMode(attempt: number, escalateEvery = 24): ScanAttemptMode {
  if (attempt > 0 && attempt % escalateEvery === 0) {
    return ESCALATION_MODES[(attempt / escalateEvery - 1) % ESCALATION_MODES.length]
  }
  return 'guide-fast'
}

/** Formats the shop actually uses, in native BarcodeDetector naming. */
export const NATIVE_BARCODE_FORMATS = ['ean_13', 'upc_a', 'ean_8', 'upc_e', 'code_128', 'code_39', 'itf'] as const

/** Intersect desired formats with what this device's BarcodeDetector supports. */
export function supportedNativeFormats(supported: readonly string[] | null | undefined): string[] {
  if (!supported?.length) return [...NATIVE_BARCODE_FORMATS]
  return NATIVE_BARCODE_FORMATS.filter(format => supported.includes(format))
}

/** All variants carrying a (possibly shared factory) code, exact first. */
export function findAllByBarcodeCode<T>(
  items: readonly T[],
  rawCode: string,
  barcodeOf: (item: T) => string | null | undefined,
  skuOf: (item: T) => string | null | undefined,
): T[] {
  const code = normalizeBarcodeCode(rawCode)
  if (!code) return []
  const exact = items.filter(item => exactCodeMatch(barcodeOf(item), code))
  if (exact.length) return exact
  const sku = items.filter(item => exactCodeMatch(skuOf(item), code))
  if (sku.length) return sku
  return items.filter(item => barcodeCodesMatch(barcodeOf(item), code)
    || barcodeCodesMatch(skuOf(item), code))
}
