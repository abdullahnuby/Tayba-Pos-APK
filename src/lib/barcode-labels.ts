import { formatEGP } from './format'
import { escapeHtml } from './utils'

export interface BarcodeLabelItem {
  productName: string
  sku: string
  barcode?: string | null
  size?: string | null
  color?: string | null
  sellPrice: number
  copies: number
}

export const LABEL_SIZES = [
  { id: '35x25', label: 'ملصق رول 35×25 مم (3.5×2.5)', w: 35, h: 25 },
  { id: '38x25', label: 'ملصق رول 38×25 مم', w: 38, h: 25 },
  { id: '50x30', label: 'ملصق رول 50×30 مم', w: 50, h: 30 },
  { id: '58x40', label: 'ملصق رول 58×40 مم', w: 58, h: 40 },
  { id: 'a4', label: 'ورق A4 — شبكة ملصقات', w: 0, h: 0 },
] as const

export type LabelSizeId = (typeof LABEL_SIZES)[number]['id']

/**
 * In-app label calibration, so the shop fixes a rotated / shifted /
 * oversized sticker from inside KAYAN instead of editing the printer
 * driver (Abdullah, 2026-12-23: «مش هينفع اعدل في الطابعه اعمل زي
 * برنامج تظبيط للباركود جوه البرنامج»). Saved per shop in store
 * settings under named printer profiles.
 */
export interface LabelCalibration {
  rotation: 0 | 90 | 180 | 270
  /** Page sent to the printer, mm — set it to whatever paper the driver offers. */
  widthMm: number
  heightMm: number
  marginXMm: number
  marginYMm: number
  offsetXMm: number
  offsetYMm: number
  /** 1 = current type sizes. */
  fontScale: number
  /** Scales the whole label content (text + bars + spacing), 1 = 100%. */
  contentScale: number
  barcodeHeightMm: number
}

export interface LabelCalibrationProfiles {
  active: string
  profiles: Record<string, LabelCalibration>
}

const clampNum = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}


export interface LabelPrinterPreset {
  id: string
  labelSize: LabelSizeId
  name: string
  description: string
  profileName: string
  calibration: LabelCalibration
}

/**
 * Ready preset for Abdullah's Xprinter XP-233B on a 50×30 roll.
 * The driver only offers USER / 2x4 and USER ended up defined swapped
 * (1.18×1.97 in = 30×50 mm portrait). Sending a 50×30 landscape page
 * against that portrait paper made Chrome/driver rotate and shrink the
 * label to a tiny strip in the middle of the sticker (seen 2026-12-23).
 * So the preset sends a page that matches the driver paper exactly —
 * 30×50 mm — and rotates the readable 50×30 content 90° inside it.
 * No printer-driver edit needed; in Chrome pick USER, margins None,
 * scale 100%. If the sticker comes out upside down use rotation 270.
 */
/**
 * Default preset for Abdullah's Xprinter XP-233B, matching his old
 * Easy Store barcode report «3.5x2.5» (seen 2026-12-23): one small
 * 35×25 mm label, no rotation — barcode on top, code + price under
 * it, product name at the bottom. The 50×30 attempts split across
 * two stickers in both rotations, so 35×25 is now the default.
 */
export const XP233B_35X25_PRESET: LabelPrinterPreset = {
  id: 'xp233b-35x25-easystore',
  labelSize: '35x25',
  name: 'XP-233B — ملصق 35×25 (3.5×2.5) جاهز',
  description: 'زي تقرير Easy Store: صفحة 35×25 دوران 0°، باركود فوق وتحته الكود والسعر واسم الصنف',
  profileName: 'XP-233B 35x25',
  calibration: {
    rotation: 0, widthMm: 35, heightMm: 25,
    marginXMm: 3, marginYMm: 2, offsetXMm: 0, offsetYMm: 0,
    fontScale: 1.05, contentScale: 1, barcodeHeightMm: 9,
  },
}

export const XP233B_50X30_PRESET: LabelPrinterPreset = {
  id: 'xp233b-50x30-user',
  labelSize: '50x30',
  name: 'XP-233B — ملصق 50×30 (جاهز)',
  description: 'ورق USER بالعكس 30×50 · دوران 90° · محتوى 100% — من غير تعديل في الطابعة',
  profileName: 'XP-233B 50x30',
  calibration: {
    rotation: 90, widthMm: 30, heightMm: 50,
    marginXMm: 2, marginYMm: 1, offsetXMm: 0, offsetYMm: 0,
    fontScale: 1.05, contentScale: 1, barcodeHeightMm: 8.5,
  },
}

export function labelPrinterPresets(labelSize: LabelSizeId): LabelPrinterPreset[] {
  if (labelSize === '35x25') return [
    XP233B_35X25_PRESET,
    {
      id: 'xp233b-35x25-flipped', labelSize: '35x25', name: 'XP-233B — 35×25 لو طالع مقلوب',
      description: 'نفس البريسيت بدوران 180° لو الملصق طلع رأسًا على عقب',
      profileName: 'XP-233B 35x25',
      calibration: { ...XP233B_35X25_PRESET.calibration, rotation: 180 },
    },
  ]
  if (labelSize !== '50x30') return []
  return [
    XP233B_50X30_PRESET,
    {
      id: 'xp233b-50x30-flipped', labelSize: '50x30', name: 'XP-233B — لو طالع مقلوب',
      description: 'نفس البريسيت بدوران 270° لو الملصق طلع رأسًا على عقب',
      profileName: 'XP-233B 50x30',
      calibration: { ...XP233B_50X30_PRESET.calibration, rotation: 270 },
    },
    {
      id: 'generic-50x30-landscape', labelSize: '50x30', name: 'طابعة تانية — 50×30 بالعرض',
      description: 'صفحة 50×30 دوران 0° للطابعات اللي عارضة المقاس صح',
      profileName: 'الطابعة الافتراضية',
      calibration: {
        rotation: 0, widthMm: 50, heightMm: 30,
        marginXMm: 2, marginYMm: 1, offsetXMm: 0, offsetYMm: 0,
        fontScale: 1.05, contentScale: 1, barcodeHeightMm: 8.5,
      },
    },
  ]
}

/** Match a detected/typed printer name to a ready preset, if we know it. */
export function presetForPrinterName(name: string | null | undefined, labelSize: LabelSizeId): LabelPrinterPreset | null {
  const n = String(name || '').toLowerCase()
  if (!n) return null
  if (/xp[- ]?233|xprinter|xp[- ]?2/.test(n)) return XP233B_35X25_PRESET
  return null
}

export function defaultLabelCalibration(labelSize: LabelSizeId): LabelCalibration {
  const size = LABEL_SIZES.find(x => x.id === labelSize) || LABEL_SIZES[0]
  if (size.id === '35x25') return { ...XP233B_35X25_PRESET.calibration }
  if (size.id === '50x30') return { ...XP233B_50X30_PRESET.calibration }
  return {
    rotation: 0,
    widthMm: size.w || 50,
    heightMm: size.h || 30,
    marginXMm: 2.5,
    marginYMm: 1,
    offsetXMm: 0,
    offsetYMm: 0,
    fontScale: 1,
    contentScale: 1,
    barcodeHeightMm: size.h >= 40 ? 12 : 7,
  }
}

export function normalizeLabelCalibration(raw: unknown, labelSize: LabelSizeId): LabelCalibration {
  const d = defaultLabelCalibration(labelSize)
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const rotation = [0, 90, 180, 270].includes(Number(r.rotation)) ? (Number(r.rotation) as LabelCalibration['rotation']) : d.rotation
  return {
    rotation,
    widthMm: clampNum(r.widthMm, 15, 120, d.widthMm),
    heightMm: clampNum(r.heightMm, 10, 120, d.heightMm),
    marginXMm: clampNum(r.marginXMm, 0, 12, d.marginXMm),
    marginYMm: clampNum(r.marginYMm, 0, 12, d.marginYMm),
    offsetXMm: clampNum(r.offsetXMm, -20, 20, d.offsetXMm),
    offsetYMm: clampNum(r.offsetYMm, -20, 20, d.offsetYMm),
    fontScale: clampNum(r.fontScale, 0.6, 1.6, d.fontScale),
    contentScale: clampNum(r.contentScale, 0.5, 1.8, d.contentScale),
    barcodeHeightMm: clampNum(r.barcodeHeightMm, 3, 30, d.barcodeHeightMm),
  }
}

/**
 * Rotate the WHOLE label — page, frame, margins and content together.
 *
 * Abdullah, 2026-12-23: «مش المفروض لو اختارت ٩٠ تلف كلها». The old
 * rotation buttons only changed the inner content's CSS rotate() while
 * the page stayed 50×30, so picking 90° squeezed a portrait 30×50
 * content box inside the same landscape page instead of turning the
 * sticker itself. Crossing between landscape (0/180) and portrait
 * (90/270) must swap the page width/height (and the x/y margins) so
 * the preview frame, the @page size and the printed sticker all turn
 * together and the readable content keeps its real 50×30 shape.
 * Offsets rotate with the label so a nudge stays on the same edge.
 */
export function rotateLabelCalibration(cal: LabelCalibration, rotation: LabelCalibration['rotation']): LabelCalibration {
  const wasSwapped = cal.rotation === 90 || cal.rotation === 270
  const isSwapped = rotation === 90 || rotation === 270
  const swap = wasSwapped !== isSwapped
  const delta = ((rotation - cal.rotation) % 360 + 360) % 360
  const { offsetXMm: x, offsetYMm: y } = cal
  const offset = delta === 90 ? { offsetXMm: -y, offsetYMm: x }
    : delta === 180 ? { offsetXMm: -x, offsetYMm: -y }
    : delta === 270 ? { offsetXMm: y, offsetYMm: -x }
    : { offsetXMm: x, offsetYMm: y }
  return {
    ...cal,
    rotation,
    widthMm: swap ? cal.heightMm : cal.widthMm,
    heightMm: swap ? cal.widthMm : cal.heightMm,
    marginXMm: swap ? cal.marginYMm : cal.marginXMm,
    marginYMm: swap ? cal.marginXMm : cal.marginYMm,
    ...offset,
  }
}

/** Parse the saved per-shop/per-printer profiles JSON from store settings. */
export function parseLabelCalibrationProfiles(raw: unknown, labelSize: LabelSizeId): LabelCalibrationProfiles {
  let parsed: any = raw
  if (typeof raw === 'string') { try { parsed = JSON.parse(raw) } catch { parsed = null } }
  const profiles: Record<string, LabelCalibration> = {}
  if (parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object') {
    for (const [name, value] of Object.entries(parsed.profiles)) {
      const clean = String(name).trim().slice(0, 60)
      if (clean) {
        const cal = normalizeLabelCalibration(value, labelSize)
        // Profiles saved with their label size (mergeLabelCalibrationProfiles)
        // belong to that size only, even when dimensions happen to be near.
        const storedSize = (value as { labelSize?: string } | null)?.labelSize
        if (storedSize && storedSize !== labelSize) {
          profiles[clean] = defaultLabelCalibration(labelSize)
          continue
        }
        // A profile saved for a different roll (e.g. 30x50 for 50x30)
        // must not leak into this label size; but a rotated profile of
        // THIS size (25x35, rotation 90) is the shop's calibration and
        // must stick exactly as saved.
        const size = LABEL_SIZES.find(x => x.id === labelSize)
        const near = (a: number, b: number) => Math.abs(a - b) <= 3
        const matches = !size || !size.w
          || (near(cal.widthMm, size.w) && near(cal.heightMm, size.h))
          || (near(cal.widthMm, size.h) && near(cal.heightMm, size.w))
        profiles[clean] = matches ? cal : defaultLabelCalibration(labelSize)
      }
    }
  } else if (parsed && typeof parsed === 'object' && ('rotation' in parsed || 'widthMm' in parsed)) {
    const cal = normalizeLabelCalibration(parsed, labelSize)
    if (parsed.labelSize && parsed.labelSize !== labelSize) {
      profiles['الطابعة الافتراضية'] = defaultLabelCalibration(labelSize)
      return { active: 'الطابعة الافتراضية', profiles }
    }
    const size = LABEL_SIZES.find(x => x.id === labelSize)
    const near = (a: number, b: number) => Math.abs(a - b) <= 3
    const matches = !size || !size.w
      || (near(cal.widthMm, size.w) && near(cal.heightMm, size.h))
      || (near(cal.widthMm, size.h) && near(cal.heightMm, size.w))
    profiles['الطابعة الافتراضية'] = matches ? cal : defaultLabelCalibration(labelSize)
  }
  if (!Object.keys(profiles).length) profiles['الطابعة الافتراضية'] = defaultLabelCalibration(labelSize)
  const active = typeof parsed?.active === 'string' && profiles[parsed.active] ? parsed.active : Object.keys(profiles)[0]
  return { active, profiles }
}

export function activeLabelCalibration(raw: unknown, labelSize: LabelSizeId): LabelCalibration {
  const { active, profiles } = parseLabelCalibrationProfiles(raw, labelSize)
  return profiles[active]
}

/**
 * Save one profile without destroying the others. The settings blob is
 * shared across label sizes, and parseLabelCalibrationProfiles converts
 * a 35x25 profile to the 50x30 default when read for 50x30 — spreading
 * that parsed view back into settings (the old save) permanently erased
 * the shop's 35x25 calibration the first time a 50x30 profile was saved.
 * Merge into the RAW saved profiles instead, stamping the label size.
 */
export function mergeLabelCalibrationProfiles(
  raw: unknown,
  labelSize: LabelSizeId,
  profileName: string,
  calibration: LabelCalibration,
): string {
  let parsed: any = raw
  if (typeof raw === 'string') { try { parsed = JSON.parse(raw) } catch { parsed = null } }
  const profiles: Record<string, unknown> = {}
  if (parsed && typeof parsed === 'object' && parsed.profiles && typeof parsed.profiles === 'object') {
    for (const [name, value] of Object.entries(parsed.profiles)) {
      const clean = String(name).trim().slice(0, 60)
      if (clean && value && typeof value === 'object') profiles[clean] = value
    }
  }
  const cleanName = String(profileName).trim().slice(0, 60) || 'الطابعة الافتراضية'
  profiles[cleanName] = { ...calibration, labelSize }
  return JSON.stringify({ active: cleanName, profiles })
}

/**
 * Printer settings that keep one roll label on one physical label.
 *
 * Seen on an Xprinter XP-233B with a 50×30 roll: Chrome only offered the
 * driver's "USER" and "2x4" papers, and picking USER printed cropped with
 * blank labels. USER is not a size by itself — it is whatever width/height
 * and orientation were last saved in the driver, and Chrome lays the label
 * out on that page, so @page alone cannot rescue a wrong driver paper.
 * The preview sheet is the tell: it must be wide and short, exactly the
 * label; a tall portrait sheet means the driver paper/orientation is wrong
 * and printing will crop and feed blank stickers.
 */
/**
 * The page size the roll label document is printed on, mm — one number
 * shared by the @page rule, the on-screen check in the print dialog and
 * the desktop silent print, so they can never disagree.
 */
export function rollLabelPageMm(labelSize: LabelSizeId, calibration?: Partial<LabelCalibration> | null) {
  const size = LABEL_SIZES.find(x => x.id === labelSize) || LABEL_SIZES[0]
  if (size.id === '35x25') return { w: 35, h: 25 }
  const cal = normalizeLabelCalibration(calibration, labelSize)
  return { w: cal.widthMm, h: cal.heightMm }
}

export function labelPrintHint(labelSize: LabelSizeId) {
  const size = LABEL_SIZES.find(x => x.id === labelSize)
  if (!size || size.id === 'a4') return 'في نافذة الطابعة اختر A4 والحجم الفعلي 100% وهوامش بلا حدود.'
  if (size.id === '35x25') return 'الأسهل: «طباعة مباشرة على الطابعة» — بتبعت الملصق للطابعة بمقاسه 35×25 من غير حوار كروم. ولو طبعت من كروم: المقاس لازم يظهر 35×25 مم — لو التعريف مش عارض غير USER، عرّفه مرة واحدة 35×25 (العرض 35 والارتفاع 25، Portrait)؛ والهوامش اختار «Default» ومش «None» — «None» بيخلي كروم يتجاهل مقاس الصفحة ويوسّط الملصق على ورق الطابعة الكبير، وده اللي بيقسّمه على ملصقين؛ والـScale ‏100% مش Fit to page؛ واقفل الترويسة والتذييل. معاينة كروم نفسها هي الفحص: الصفحة تبقى قد الملصق 35×25 والملصق ماليها — لو مش كده متطبعش. اطبع ملصق اختبار واحد الأول من «تظبيط ملصق الباركود».'
  return `الأسهل: «طباعة مباشرة على الطابعة» بمقاس الملصق ${size.w}×${size.h} من غير حوار كروم، وظبّط الدوران وأي لف أو إزاحة من «تظبيط ملصق الباركود» واطبع ملصق اختبار واحد. ولو طبعت من كروم اختار المقاس اللي الطابعة عارضاه (USER لو هو اللي ظاهر)، والهوامش «Default» مش «None» (‏None بيخلي كروم يتجاهل مقاس الصفحة)، والـScale ‏100%، واقفل الترويسة والتذييل. معاينة كروم لازم تبقى قد الملصق ${size.w}×${size.h} أو بالعكس لو الدوران 90/270 — لو مش كده متطبعش.`
}

const EAN_L = ['0001101','0011001','0010011','0111101','0100011','0110001','0101111','0111011','0110111','0001011']
const EAN_G = ['0100111','0110011','0011011','0100001','0011101','0111001','0000101','0010001','0001001','0010111']
const EAN_R = ['1110010','1100110','1101100','1000010','1011100','1001110','1010000','1000100','1001000','1110100']
const EAN_PARITY = ['LLLLLL','LLGLGG','LLGGLG','LLGGGL','LGLLGG','LGGLLG','LGGGLL','LGLGLG','LGLGGL','LGGLGL']

// Code 128 width patterns for values 0..106 (start B = 104, stop = 106).
// Every non-EAN code is printed as Code 128 subset B, which carries the
// exact stored text (lowercase, underscore, symbols). The old Code 39
// fallback silently dropped characters it could not represent, so the
// printed label scanned back as a different code than the one stored.
const CODE128_PATTERNS = (
  '212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 ' +
  '221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 ' +
  '221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 ' +
  '212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 ' +
  '231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 ' +
  '231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 ' +
  '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 ' +
  '112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 ' +
  '111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 ' +
  '214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 ' +
  '114131 311141 411131 211412 211214 211232 2331112'
).split(' ')

function code128Bits(raw: string): string {
  // Subset B covers printable ASCII 32..126. Anything else (Arabic,
  // control characters) cannot be printed faithfully: return no bars so
  // the label shows an explicit warning instead of a wrong code.
  if (!raw || [...raw].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) > 126)) return ''
  const values = [104, ...[...raw].map(ch => ch.charCodeAt(0) - 32)]
  const checksum = values.reduce((sum, value, i) => sum + value * (i === 0 ? 1 : i), 0) % 103
  values.push(checksum, 106)
  return values
    .map(value => CODE128_PATTERNS[value].split('').map((width, i) => (i % 2 === 0 ? '1' : '0').repeat(Number(width))).join(''))
    .join('')
}

function eanCheckDigit(first12: string): number {
  const sum = first12.split('').reduce((acc, digit, i) => acc + Number(digit) * (i % 2 ? 3 : 1), 0)
  return (10 - (sum % 10)) % 10
}

function upcCheckDigit(first11: string): number {
  const sum = first11.split('').reduce((acc, digit, i) => acc + Number(digit) * (i % 2 ? 1 : 3), 0)
  return (10 - (sum % 10)) % 10
}

/**
 * The code as it will be printed/scanned. A valid UPC-A (12 digits,
 * check digit included) is printed in its EAN-13 form with a leading
 * zero — appending a fresh check digit to it (the old behavior) produced
 * a 13-digit code that matched nothing in the catalog. Every other code
 * prints exactly as stored.
 */
export function normalizeBarcode(code: string | null | undefined) {
  // Arabic-Indic / Eastern digits are the same code the scanner's
  // canonical matching produces; printing them verbatim made Code128
  // return no bars for a perfectly valid EAN typed on an Arabic keyboard.
  const clean = String(code || '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/\s+/g, '')
  if (/^\d{12}$/.test(clean) && upcCheckDigit(clean.slice(0, 11)) === Number(clean[11])) {
    return `0${clean}`
  }
  return clean
}

export function validEAN13(code: string | null | undefined) {
  const clean = String(code || '').replace(/\s+/g, '')
  if (!/^\d{13}$/.test(clean)) return false
  return eanCheckDigit(clean.slice(0, 12)) === Number(clean[12])
}

export function validUPCA(code: string | null | undefined) {
  const clean = String(code || '').replace(/\s+/g, '')
  if (!/^\d{12}$/.test(clean)) return false
  return upcCheckDigit(clean.slice(0, 11)) === Number(clean[11])
}

/**
 * Why a label would not scan back as the stored code, or null when it
 * will. EAN-13/UPC-A print as EAN; other printable-ASCII codes print as
 * Code 128 with the exact text; anything else must be fixed in the
 * product data instead of printing a label that lies.
 */
export function barcodeLabelProblem(
  code: string | null | undefined,
  labelSize?: LabelSizeId,
): string | null {
  const clean = normalizeBarcode(code)
  if (!clean) return 'بدون باركود'
  if ([...clean].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) > 126)) {
    return 'باركود فيه حروف لا تُطبع — غيّره لأرقام/حروف إنجليزية'
  }
  if (labelSize && labelSize !== 'a4') {
    // Density: a long Code128 squeezed onto a 35mm roll has modules
    // narrower than a 203dpi print head dot (~0.125mm) and will not
    // scan back, however correct the digits are. Flag it before the
    // roll is wasted; EAN-13 (95 modules) stays comfortably readable.
    const size = LABEL_SIZES.find(x => x.id === labelSize)
    const cal = defaultLabelCalibration(labelSize)
    const printableMm = (size?.w ?? 35) - cal.marginXMm * 2 - 2
    const { bits } = barcodeBits(clean)
    if (bits && printableMm / bits.length < 0.15) {
      return 'باركود طويل على مقاس الملصق ده — خطوطه هتبقى أرفع من قدرة الطابعة ومش هيتقرأ، كبّر الملصق أو قصّر الكود'
    }
  }
  return null
}

export function isScannableBarcodeLabel(
  code: string | null | undefined,
  labelSize?: LabelSizeId,
): boolean {
  return barcodeLabelProblem(code, labelSize) === null
}

/** Labels are physical pieces: never print a fraction or a negative stock balance. */
export function wholeLabelCopies(quantity: number | null | undefined) {
  const value = Number(quantity)
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

/** One print job cap: stock-wide selection can mean 100k labels and a
 *  frozen tab. Print in batches instead. */
export const MAX_LABELS_PER_PRINT = 5000

export function countBarcodeLabels(items: BarcodeLabelItem[]) {
  return items.reduce((sum, item) => sum + wholeLabelCopies(item.copies), 0)
}

export function barcodeBits(rawCode: string | null | undefined) {
  const code = normalizeBarcode(rawCode)
  // A 13-digit code with a wrong check digit must not be drawn as EAN:
  // every scanner rejects it on checksum. Code 128 carries the exact
  // digits instead, so the label still scans back as the stored code.
  if (!validEAN13(code)) return { code, bits: code128Bits(code) }
  const digits = code.split('').map(Number)
  const bits = `101${digits.slice(1, 7).map((digit, i) => EAN_PARITY[digits[0]][i] === 'L' ? EAN_L[digit] : EAN_G[digit]).join('')}01010${digits.slice(7).map(digit => EAN_R[digit]).join('')}101`
  return { code, bits }
}

function barcodeSymbol(rawCode: string | null | undefined, id: string, showDigits = true) {
  const { code, bits } = barcodeBits(rawCode)
  if (!bits) return { id, viewBox: '0 0 100 45', content: `<text x="50" y="27" font-size="9" text-anchor="middle" font-family="Arial">بدون باركود صالح</text>` }
  // Keep the human-readable digits fully inside the viewBox: with the bars
  // ending at 38 and the text baseline at 44 of 45, the bottom of the digits
  // sat on the SVG edge and printed clipped on the XP-233B 50×30 roll.
  const rects = bits.split('').map((bit, i) => bit === '1' ? `<rect x="${i}" y="0" width="1" height="34" fill="#000"/>` : '').join('')
  if (!showDigits) return { id, viewBox: `0 0 ${bits.length} 34`, content: rects }
  return {
    id,
    viewBox: `0 0 ${bits.length} 45`,
    content: `${rects}<text x="${bits.length / 2}" y="42" font-size="7" text-anchor="middle" font-family="monospace" fill="#000">${escapeHtml(code)}</text>`,
  }
}

export function buildBarcodeLabelsHtml(items: BarcodeLabelItem[], labelSize: LabelSizeId, calibration?: Partial<LabelCalibration> | null, options?: { testPattern?: boolean }) {
  const size = LABEL_SIZES.find(x => x.id === labelSize) || LABEL_SIZES[0]
  const printable = items
    .map(item => ({ ...item, copies: wholeLabelCopies(item.copies) }))
    .filter(item => item.copies > 0)
  const totalCopies = printable.reduce((sum, item) => sum + item.copies, 0)
  if (totalCopies > MAX_LABELS_PER_PRINT) {
    throw new Error(`عدد الملصقات ${totalCopies} أكبر من حد الطبعة الواحدة ${MAX_LABELS_PER_PRINT} — اطبع على دفعات`)
  }

  // Define each distinct barcode once and <use> it for every copy. Printing the
  // whole stock (or a large purchase) therefore stays light instead of
  // repeating hundreds of SVG rectangles for every single label.
  const symbols = printable.map((item, index) => barcodeSymbol(item.barcode, `barcode-${index}`, size.id !== '35x25'))
  const defs = `<svg aria-hidden="true" style="position:absolute;width:0;height:0;overflow:hidden"><defs>${symbols.map(symbol => `<symbol id="${symbol.id}" viewBox="${symbol.viewBox}">${symbol.content}</symbol>`).join('')}</defs></svg>`
  const easyStore = size.id === '35x25'
  const labels = printable.flatMap((item, index) => Array.from({ length: item.copies }).map(() => {
    const bars = `<div class="bars"><svg xmlns="http://www.w3.org/2000/svg" viewBox="${symbols[index].viewBox}" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="باركود ${escapeHtml(normalizeBarcode(item.barcode))}"><use href="#${symbols[index].id}"/></svg></div>`
    const frame = options?.testPattern ? '<div class="test-frame"></div>' : ''
    // Easy Store 3.5×2.5 design: barcode on top, code + price under
    // it on one line, product name (with size) at the bottom.
    const hasPrice = Number.isFinite(Number(item.sellPrice)) && Number(item.sellPrice) > 0
    if (easyStore) {
      const code = normalizeBarcode(item.barcode) || item.sku
      const price = hasPrice ? `${formatEGP(item.sellPrice)} جنيه` : 'بدون سعر'
      const priceHtml = escapeHtml(price)
      const fit = (text: string, base: number, min: number, chars: number) =>
        Math.max(min, Math.min(base, base * chars / Math.max(chars, text.length)))
      const nameLine = [item.productName, item.color].filter(Boolean).join(' ')
      const nameFont = fit([nameLine, item.size].filter(Boolean).join(' '), 8.5, 5, 18)
      const sizeBadge = item.size
        ? `<span class="size-badge" style="font-size:${nameFont}px">${escapeHtml(item.size)}</span>`
        : ''
      return `
      <div class="label"><div class="label-inner">${frame}
        ${bars}
        <div class="code-price"><span class="code" style="font-size:${fit(code, 8, 5, 13)}px">${escapeHtml(code)}</span><span class="price" style="font-size:${fit(price, 9, 5.5, 12)}px">${priceHtml}</span></div>
        <div class="name-row"><div class="name" style="font-size:${nameFont}px">${escapeHtml(nameLine)}</div>${sizeBadge}</div>
      </div></div>`
    }
    return `
      <div class="label"><div class="label-inner">${frame}
        <div class="name">${escapeHtml(item.productName)}</div>
        <div class="meta">${escapeHtml(item.size || 'مقاس عام')}${item.color ? ` · ${escapeHtml(item.color)}` : ''}</div>
        ${bars}
        <div class="price">${hasPrice ? `${formatEGP(item.sellPrice)} جنيه` : 'بدون سعر'}</div>
        <div class="meta">${escapeHtml(item.sku)}</div>
      </div></div>`
  })).join('')

  if (size.id === 'a4') {
    return `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Arial;margin:0;padding:8mm;color:#111}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6mm}.label{border:1px solid #ccc;border-radius:2mm;padding:3mm;text-align:center;break-inside:avoid}.name{unicode-bidi:plaintext;font-weight:800;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta{font-size:9px;color:#444}.bars{margin:2mm 4mm}.bars svg{width:100%;height:11mm;display:block;background:#fff}.price{font-weight:800;font-size:13px}@media screen and (max-width:640px){body{padding:8px}.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.label{min-width:0;padding:8px 6px}.bars{margin:6px 2px}}@media print{@page{size:A4;margin:5mm}body{padding:0}}</style></head><body>${defs}<div class="grid">${labels}</div></body></html>`
  }

  // One label = one page, anchored to the page's top-left corner.
  // The label box is a hair smaller than the page in both directions: at
  // exactly the page size, browser/driver rounding overflows onto a second
  // page, which on a roll prints a blank label between every two labels
  // and splits content across stickers. The page box itself is LTR even
  // though the text is Arabic: in an RTL page a fixed-width block is flush
  // to the right edge, so on any driver paper wider than the label the
  // content was pushed to the far edge and cropped by the print head
  // (seen on the XP-233B: label content at the top-right of Chrome's
  // preview, then cut off at the sticker edge). Arabic lines stay RTL
  // inside the label via direction:rtl on the label itself.
  const normalized = normalizeLabelCalibration(calibration, labelSize)
  const cal = size.id === '35x25'
    ? { ...normalized, rotation: (normalized.rotation === 180 ? 180 : 0) as LabelCalibration['rotation'], widthMm: 35, heightMm: 25, offsetXMm: 0, offsetYMm: 0 }
    : normalized
  const compact = size.h <= 25
  const roomy = size.h >= 40
  const standard = !compact && !roomy
  const px = (base: number) => {
    const v = Math.round(base * cal.fontScale * 10) / 10
    return Number.isInteger(v) ? String(v) : String(v)
  }
  const mm = (v: number) => String(Math.round(v * 100) / 100)
  const swapped = cal.rotation === 90 || cal.rotation === 270
  const contentW = swapped ? cal.heightMm : cal.widthMm
  const contentH = swapped ? cal.widthMm : cal.heightMm
  // Layout note (2026-12-23): the label body used to be position:absolute with
  // translate(-50%,-50%) inside the page box. Chrome's paged layout dropped the
  // first label of a multi-label job that way — printing 20 labels produced a
  // blank first sticker and every label after it shifted by one. Plain flex
  // centring prints every label on its own page; only the offset/rotation/
  // scale transform stays.
  const padding = `${mm(cal.marginYMm)}mm ${mm(cal.marginXMm)}mm`
  const page = rollLabelPageMm(labelSize, calibration)
  return `<!doctype html><html dir="ltr" lang="ar"><head><meta charset="utf-8"><title>ملصق باركود</title><style>@page{size:${mm(page.w)}mm ${mm(page.h)}mm;margin:0}@page kayan-label{size:${mm(page.w)}mm ${mm(page.h)}mm;margin:0}html,body{margin:0;padding:0;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}@media print{html,body{width:${mm(page.w)}mm;max-width:${mm(page.w)}mm}}body{font-family:Arial;color:#111;direction:ltr}.label{direction:rtl;position:relative;display:flex;align-items:center;justify-content:center;page:kayan-label;width:calc(${mm(cal.widthMm)}mm - 0.4mm);height:calc(${mm(cal.heightMm)}mm - 0.4mm);margin:0 auto 0 0;box-sizing:border-box;overflow:hidden;break-inside:avoid;page-break-inside:avoid;break-after:page;page-break-after:always}.label-inner{flex:0 0 auto;width:calc(${mm(contentW)}mm - 0.4mm);height:calc(${mm(contentH)}mm - 0.4mm);transform:translate(${mm(cal.offsetXMm)}mm,${mm(cal.offsetYMm)}mm) rotate(${cal.rotation}deg) scale(${mm(cal.contentScale)});padding:${padding};box-sizing:border-box;text-align:center;display:flex;flex-direction:column;justify-content:center}.label:last-child{break-after:auto;page-break-after:auto}.test-frame{position:absolute;inset:0.6mm;border:0.35mm solid #000;border-radius:1.5mm;pointer-events:none}@media screen{body{background:#e5e7eb;padding:6mm 0;min-height:100dvh;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center}.label{background:#fff;margin:0 auto 4mm;border:1px solid #ccc}}.name{font-weight:800;font-size:${px(compact ? 8.5 : roomy ? 11 : 9)}px;unicode-bidi:plaintext;line-height:1.1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta{font-size:${px(roomy ? 7.5 : 7)}px;color:#333;line-height:1.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bars{margin:${standard ? '.3mm 1.5mm' : '.4mm 1mm'}}.bars svg{width:100%;height:${mm(cal.barcodeHeightMm)}mm;display:block;background:#fff}.price{font-weight:800;font-size:${px(compact ? 9.5 : roomy ? 12 : 10)}px;line-height:1.1}.code-price{display:flex;justify-content:center;align-items:baseline;gap:4mm;direction:ltr}.code{font-family:monospace;font-weight:700;font-size:${px(7)}px;white-space:nowrap}.name-row{display:flex;align-items:center;justify-content:center;gap:1.5mm;direction:rtl}.name-row .name{min-width:0}.size-badge{flex-shrink:0;border:0.35mm solid #111;border-radius:1mm;padding:0 1.2mm;font-weight:900;line-height:1.25}</style></head><body>${defs}${labels}</body></html>`
}
