// Generic product images for the online storefront.
//
// Until a shop photographs its real products, a product without an image
// gets a clean category illustration (drawn in code, no external photos,
// no licensing, no network weight) instead of an empty letter tile.
// The generic image is presentation-only: it is never written to the
// product row, so the moment a real image URL is saved on the product
// it replaces the illustration everywhere automatically.

export type GenericImageKind =
  | 'pajamas' | 'dress' | 'basics' | 'socks' | 'accessory'
  | 'kids' | 'baby' | 'tshirt' | 'pants'
  | 'bedding' | 'blanket' | 'towel' | 'pillow' | 'shirt'

export interface GenericImagePalette {
  bgFrom: string
  bgTo: string
  arch: string
  sun: string
  main: string
  soft: string
  accent: string
  ink: string
}

// Lavender-sunny family (the approved KAYAN style) with soft rotations so
// a grid of generic images does not look copy-pasted.
export const GENERIC_PALETTES: GenericImagePalette[] = [
  { bgFrom: '#f5f3ff', bgTo: '#ede9fe', arch: '#ddd6fe', sun: '#fbbf24', main: '#8b5cf6', soft: '#c4b5fd', accent: '#f59e0b', ink: '#4c1d95' },
  { bgFrom: '#fdf2f8', bgTo: '#fce7f3', arch: '#fbcfe8', sun: '#fbbf24', main: '#ec4899', soft: '#f9a8d4', accent: '#f59e0b', ink: '#831843' },
  { bgFrom: '#f0f9ff', bgTo: '#e0f2fe', arch: '#bae6fd', sun: '#fde68a', main: '#0ea5e9', soft: '#7dd3fc', accent: '#34d399', ink: '#0c4a6e' },
  { bgFrom: '#fffbeb', bgTo: '#fef3c7', arch: '#fde68a', sun: '#f59e0b', main: '#f59e0b', soft: '#fcd34d', accent: '#8b5cf6', ink: '#78350f' },
  { bgFrom: '#ecfdf5', bgTo: '#d1fae5', arch: '#a7f3d0', sun: '#fbbf24', main: '#10b981', soft: '#6ee7b7', accent: '#f472b6', ink: '#064e3b' },
  { bgFrom: '#faf5ff', bgTo: '#f3e8ff', arch: '#e9d5ff', sun: '#fcd34d', main: '#a855f7', soft: '#d8b4fe', accent: '#fb923c', ink: '#581c87' },
]

const KIND_LABELS: Record<GenericImageKind, string> = {
  pajamas: 'بيجامات',
  dress: 'عبايات وفساتين',
  basics: 'ملابس داخلية',
  socks: 'شرابات',
  accessory: 'إكسسوارات',
  kids: 'أطفال',
  baby: 'حديثي الولادة',
  tshirt: 'تيشيرتات',
  pants: 'بنطلونات',
  bedding: 'مفروشات',
  blanket: 'بطاطين',
  towel: 'فوط وبشاكير',
  pillow: 'مخدات وخداديات',
  shirt: 'ملابس',
}

/** Arabic-insensitive matching: ة/ه, ي/ى, إ/أ/ا and diacritics collapse. */
export function normalizeArabic(raw: string): string {
  return String(raw || '')
    .replace(/[ً-ٰٟ]/g, '')
    .replace(/[إأآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .trim()
    .toLowerCase()
}

// Ordered: the first matching garment wins, so specific pieces (socks,
// towels, baby) beat broad words (أطفال، مفروشات، ملابس) in the same text.
const KIND_RULES: [GenericImageKind, string[]][] = [
  ['baby', ['حديثي الولاده', 'حديث الولاده', 'بيبي', 'رضيع', 'سالوبيت', 'مواليد']],
  ['socks', ['شراب', 'جوارب', 'جورب']],
  ['towel', ['فوط', 'بشكير', 'منشفه']],
  ['pillow', ['مخد', 'خداد', 'وساده']],
  ['blanket', ['بطاني', 'بطاطين', 'لحاف', 'كوفرته', 'دفايه']],
  ['bedding', ['ملاي', 'طقم سرير', 'مفروشات', 'مفرش', 'مفارش', 'سرير']],
  ['pajamas', ['بيجام', 'بجام', 'ترينج بيتي']],
  ['dress', ['عباي', 'فستان', 'فساتين', 'جلابي', 'قميص نوم', 'روب']],
  ['accessory', ['اكسسوار', 'شنط', 'طرح', 'حجاب', 'شال', 'كاب', 'طاقيه', 'حزام']],
  ['pants', ['بنطلون', 'شورت', 'ليجن', 'برمودا']],
  ['tshirt', ['تيشيرت', 'تي شيرت', 'تيشرت']],
  ['basics', ['داخلي', 'لانجري', 'برا', 'اندر', 'فانله', 'كلسون', 'بوكسر', 'حماله']],
  ['kids', ['اطفال', 'ولادي', 'بناتي', 'صبياني']],
]

export function genericImageKind(name?: string | null, category?: string | null): GenericImageKind {
  // Product name is more specific than its category; check it first, then
  // fall back to the category so a plainly-named product still matches.
  for (const text of [name, category]) {
    const haystack = normalizeArabic(text || '')
    if (!haystack) continue
    for (const [kind, keywords] of KIND_RULES) {
      if (keywords.some(k => haystack.includes(normalizeArabic(k)))) return kind
    }
  }
  return 'shirt'
}

function hashCode(text: string): number {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0
  return hash
}

export interface GenericProductImage {
  kind: GenericImageKind
  label: string
  palette: GenericImagePalette
}

/** Deterministic per product: same product, same generic image, always. */
export function genericProductImage(product: {
  name?: string | null
  category?: string | null
}): GenericProductImage {
  const kind = genericImageKind(product.name, product.category)
  const seed = hashCode(`${normalizeArabic(product.category || '')}|${normalizeArabic(product.name || '')}`)
  return {
    kind,
    label: KIND_LABELS[kind],
    palette: GENERIC_PALETTES[seed % GENERIC_PALETTES.length],
  }
}

/** A saved image (URL or data URI) always wins over the generic one. */
export function hasRealImage(image?: string | null): boolean {
  return Boolean(String(image || '').trim())
}

/** What the admin may paste to replace the generic image later. */
export function isValidProductImage(value: unknown): value is string {
  const v = String(value || '').trim()
  if (!v || v.length > 2_000_000) return false
  if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(v)) return true
  try {
    const url = new URL(v)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}
