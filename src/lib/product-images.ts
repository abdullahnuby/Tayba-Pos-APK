// Generic product images for the online storefront.
//
// Until a shop photographs its real products, a product without an image
// gets a clean generic category photo (bundled in public/store, restored
// from scripts/store-assets.json at build time) or, for kinds without a
// photo, a neutral illustration drawn in code. The generic image is
// presentation-only and always badged «صورة توضيحية»: it is never written
// to the product row, so the moment a real image URL is saved on the
// product it replaces the generic one everywhere automatically.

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

// White-minimal family (approved storefront concept 3) with muted rotations
// so a grid of generic illustrations does not look copy-pasted.
export const GENERIC_PALETTES: GenericImagePalette[] = [
  { bgFrom: '#faf9f7', bgTo: '#f1ede6', arch: '#e7e0d4', sun: '#d6c7a8', main: '#374151', soft: '#9ca3af', accent: '#c9a86a', ink: '#111827' },
  { bgFrom: '#faf7f2', bgTo: '#f3ece1', arch: '#e9dcc8', sun: '#d6c7a8', main: '#9a7b4f', soft: '#cbb493', accent: '#374151', ink: '#292524' },
  { bgFrom: '#f7f8f5', bgTo: '#ecefe8', arch: '#dde3d5', sun: '#d6c7a8', main: '#7d8c74', soft: '#b3bfa9', accent: '#c9a86a', ink: '#1c2420' },
  { bgFrom: '#faf6f3', bgTo: '#f2e8e0', arch: '#e8d8ca', sun: '#d6c7a8', main: '#b08968', soft: '#d3bda6', accent: '#374151', ink: '#292524' },
  { bgFrom: '#f6f8f9', bgTo: '#e9eef1', arch: '#d7e0e6', sun: '#d6c7a8', main: '#6b7f8e', soft: '#a9bcc7', accent: '#c9a86a', ink: '#111827' },
  { bgFrom: '#faf5f5', bgTo: '#f1e6e6', arch: '#e6d3d3', sun: '#d6c7a8', main: '#a26769', soft: '#c9a3a5', accent: '#374151', ink: '#292524' },
]

/** Bundled generic category photos; kinds absent here keep the illustration. */
const GENERIC_PHOTOS: Partial<Record<GenericImageKind, string>> = {
  pajamas: '/store/generic-pajamas.webp',
  bedding: '/store/generic-bedding.webp',
  pillow: '/store/generic-bedding.webp',
  blanket: '/store/generic-thermal.webp',
  towel: '/store/generic-towel.webp',
  kids: '/store/generic-kids.webp',
  baby: '/store/generic-kids.webp',
  basics: '/store/generic-basics.webp',
  tshirt: '/store/generic-men.webp',
  pants: '/store/generic-men.webp',
  shirt: '/store/generic-men.webp',
}

export function genericPhotoPath(kind: GenericImageKind): string | null {
  return GENERIC_PHOTOS[kind] ?? null
}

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
