// Online storefront (per shop) shared logic: cart math, delivery fee,
// checkout validation and order-status flow. Pure functions so the public
// storefront, the admin panel and tests all agree; the server re-checks
// prices/stock from the database and never trusts these numbers.

/** Arabic-Indic (٠١٢) and Persian (۰۱۲) digits are the same digits, and
 *  a decimal comma («50,5») is a decimal point: phone identity and fee
 *  settings must read them as meant, not as garbage/zero (scenario3). */
export function toLatinDigits(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
}
export function parseSettingNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw !== 'string') return null
  const text = toLatinDigits(raw).trim()
  if (!/^\d+([.,]\d+)?$/.test(text)) return null
  const n = Number(text.replace(',', '.'))
  return Number.isFinite(n) ? n : null
}
const canonicalPhoneDigits = (raw: unknown) => {
  let d = toLatinDigits(raw).replace(/\D/g, '')
  if (d.startsWith('0020')) d = '0' + d.slice(4)
  else if (d.startsWith('20') && d.length === 12) d = '0' + d.slice(2)
  return d
}

export type OnlineOrderStatus =
  | 'new' | 'confirmed' | 'preparing' | 'ready' | 'shipped' | 'delivered' | 'cancelled' | 'returned'

export const ONLINE_ORDER_STATUS_LABELS: Record<OnlineOrderStatus, string> = {
  new: 'جديد',
  confirmed: 'تم التأكيد',
  preparing: 'بيتجهز',
  ready: 'جاهز',
  shipped: 'طلع للتوصيل',
  delivered: 'تم التنفيذ',
  cancelled: 'ملغي',
  returned: 'مرتجع',
}

/** Allowed next steps in the shop. Cancel is possible until delivery. */
export const ONLINE_ORDER_NEXT: Record<OnlineOrderStatus, OnlineOrderStatus[]> = {
  new: ['confirmed', 'cancelled'],
  confirmed: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['shipped', 'delivered', 'cancelled'],
  shipped: ['delivered', 'cancelled'],
  // «تم التنفيذ» can only come back as a return (restock + void the sale).
  delivered: ['returned'],
  cancelled: [],
  returned: [],
}

/** Next steps for one order: «طلع للتوصيل» (shipped) is delivery-only;
 *  a pickup order goes ready -> delivered at the counter. */
export function onlineOrderNextFor(
  status: OnlineOrderStatus, fulfillment: 'delivery' | 'pickup',
): OnlineOrderStatus[] {
  const next = ONLINE_ORDER_NEXT[status] || []
  return fulfillment === 'pickup' ? next.filter(n => n !== 'shipped') : next
}

export interface OnlineStoreSettings {
  enabled: boolean
  tagline: string
  deliveryFee: number
  freeDeliveryAbove: number // 0 = never free
  deliveryEnabled: boolean
  pickupEnabled: boolean
  whatsapp: string
  image: string
  domain: string
  // The shop's VAT rule: store orders are taxed like POS sales.
  vatEnabled: boolean
  vatRate: number
  vatInclusive: boolean
}

export const DEFAULT_ONLINE_STORE_SETTINGS: OnlineStoreSettings = {
  enabled: true,
  tagline: '',
  deliveryFee: 0,
  freeDeliveryAbove: 0,
  deliveryEnabled: true,
  pickupEnabled: true,
  whatsapp: '',
  image: '',
  domain: '',
  vatEnabled: false,
  vatRate: 0,
  vatInclusive: false,
}

const num = (v: unknown) => {
  const n = parseSettingNumber(v)
  return n !== null && n > 0 ? Math.round(n * 100) / 100 : 0
}
const bool = (v: unknown, fallback: boolean) =>
  v === undefined || v === null || v === ''
    ? fallback
    : v === true || String(v).trim().toLowerCase() === 'true'

/** Settings live in the per-org settings table as onlineStore* keys. */
export function parseOnlineStoreSettings(raw: Record<string, unknown> | null | undefined): OnlineStoreSettings {
  const s = raw ?? {}
  // Accepts both stored keys (onlineStoreEnabled…) and the parsed shape
  // the server returns (enabled, tagline, deliveryFee…).
  return {
    enabled: bool(s.onlineStoreEnabled ?? s.enabled, true),
    tagline: String(s.onlineStoreTagline ?? s.tagline ?? '').trim(),
    deliveryFee: num(s.onlineDeliveryFee ?? s.deliveryFee),
    freeDeliveryAbove: num(s.onlineFreeDeliveryAbove ?? s.freeDeliveryAbove),
    deliveryEnabled: bool(s.onlineDeliveryEnabled ?? s.deliveryEnabled, true),
    pickupEnabled: bool(s.onlinePickupEnabled ?? s.pickupEnabled, true),
    whatsapp: String(s.onlineWhatsapp ?? s.whatsapp ?? '').trim(),
    image: String(s.onlineStoreImage ?? s.image ?? '').trim(),
    domain: String(s.onlineStoreDomain ?? s.domain ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0],
    vatEnabled: bool(s.vatEnabled, false),
    vatRate: (() => { const r = parseSettingNumber(s.vatRate); return r !== null && r > 0 && r <= 100 ? r : 0 })(),
    vatInclusive: bool(s.vatInclusive, false),
  }
}

export interface CartLine { variantId: string; quantity: number; unitPrice: number }

export function cartSubtotal(lines: CartLine[]): number {
  return Math.round(lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0) * 100) / 100
}

export function deliveryFeeFor(
  subtotal: number,
  fulfillment: 'delivery' | 'pickup',
  settings: Pick<OnlineStoreSettings, 'deliveryFee' | 'freeDeliveryAbove'>,
): number {
  if (fulfillment === 'pickup' || subtotal <= 0) return 0
  if (settings.freeDeliveryAbove > 0 && subtotal >= settings.freeDeliveryAbove) return 0
  return settings.deliveryFee
}

/** True when delivery is chosen but no fee is configured yet (and the
 *  free-delivery threshold has not been reached): the fee is not free,
 *  it is calculated when the shop confirms the order. */
export function isDeliveryFeeUnknown(
  subtotal: number,
  fulfillment: 'delivery' | 'pickup',
  settings: Pick<OnlineStoreSettings, 'deliveryFee' | 'freeDeliveryAbove'>,
): boolean {
  if (fulfillment !== 'delivery' || subtotal <= 0) return false
  if (settings.deliveryFee > 0) return false
  return !(settings.freeDeliveryAbove > 0 && subtotal >= settings.freeDeliveryAbove)
}

export function cartTotals(lines: CartLine[], fulfillment: 'delivery' | 'pickup', settings: OnlineStoreSettings) {
  const subtotal = cartSubtotal(lines)
  const deliveryFee = deliveryFeeFor(subtotal, fulfillment, settings)
  // Same VAT rule as the server/POS: exclusive prices get tax added on
  // top, inclusive prices already contain it (extracted for display).
  const rate = settings.vatEnabled ? settings.vatRate : 0
  const taxAmount = rate > 0 && subtotal > 0
    ? Math.round((settings.vatInclusive
        ? subtotal - subtotal / (1 + rate / 100)
        : subtotal * rate / 100) * 100) / 100
    : 0
  const total = Math.round((subtotal + deliveryFee
    + (settings.vatInclusive ? 0 : taxAmount)) * 100) / 100
  return { subtotal, deliveryFee, taxAmount, total }
}

/** /shop/<slug> (and /store/<slug> alias) -> slug, else null. */
export function shopSlugFromPath(pathname: string): string | null {
  const m = pathname.match(/^\/(?:shop|store)\/([a-z0-9][a-z0-9-]{1,38}[a-z0-9])\/?$/i)
  return m ? m[1].toLowerCase() : null
}

export interface CheckoutInput {
  name: string
  phone: string
  fulfillment: 'delivery' | 'pickup'
  city?: string
  address?: string
  notes?: string
  pickupBranchKey?: string
  lines: CartLine[]
}

/** Returns an Arabic error message, or null when checkout may proceed. */
export function validateCheckout(input: CheckoutInput, settings: OnlineStoreSettings): string | null {
  if (!settings.enabled) return 'المتجر مقفول مؤقتًا'
  if (!input.lines.length) return 'السلة فاضية'
  if (input.lines.some(l => !l.variantId || !Number.isInteger(l.quantity) || l.quantity <= 0))
    return 'كمية غير صحيحة في السلة'
  if (!input.name.trim()) return 'اكتب اسمك'
  // Mirror the server limits: over-limit text is refused with a message,
  // never silently truncated (the address tail is the apartment/floor).
  if (input.name.trim().length > 120) return 'الاسم طويل زيادة — اختصره لـ120 حرف أو أقل'
  if (String(input.city ?? '').trim().length > 80) return 'المدينة طويل زيادة — اختصرها لـ80 حرف أو أقل'
  if (String(input.address ?? '').trim().length > 300) return 'العنوان طويل زيادة — اختصره لـ300 حرف أو أقل'
  if (String(input.notes ?? '').trim().length > 500) return 'الملاحظات طويل زيادة — اختصرها لـ500 حرف أو أقل'
  const digits = canonicalPhoneDigits(input.phone)
  if (!/^01[0125]\d{8}$/.test(digits)) return 'اكتب رقم موبايل مصري صحيح (01xxxxxxxxx)'
  if (input.fulfillment === 'delivery') {
    if (!settings.deliveryEnabled) return 'التوصيل غير متاح حاليًا، اختر الاستلام من المحل'
    if (!String(input.address ?? '').trim()) return 'اكتب عنوان التوصيل'
  } else if (!settings.pickupEnabled) {
    return 'الاستلام من المحل غير متاح حاليًا، اختر التوصيل'
  } else if (!input.pickupBranchKey) {
    // The server refuses pickup without its branch; mirror it here even
    // when the caller omitted the key entirely (scenario4).
    return 'اختر فرع الاستلام من المحل'
  }
  return null
}

/** wa.me link for an Egyptian/international number, or null. */
export function whatsappLink(raw: string, text?: string): string | null {
  let d = toLatinDigits(raw).replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2)
  // Egyptian mobile in local form; a landline (02…) or a short/fake
  // mobile must not become a dead wa.me link (scenario4).
  if (d.startsWith('0')) {
    if (!/^01[0125]\d{8}$/.test(d)) return null
    d = '20' + d.slice(1)
  }
  if (d.length < 11 || d.length > 15) return null
  if (d.startsWith('20') && !/^201[0125]\d{8}$/.test(d)) return null
  return `https://wa.me/${d}${text ? `?text=${encodeURIComponent(text)}` : ''}`
}

export interface OrderWhatsappLine { name: string; variant?: string; quantity: number; unitPrice: number }
export interface OrderWhatsappInput {
  orderNo: string
  total: number
  customerName: string
  customerPhone: string
  fulfillment: 'delivery' | 'pickup'
  city?: string
  address?: string
  notes?: string
  deliveryFeeUnknown?: boolean
  lines: OrderWhatsappLine[]
}

/** Full order details for the shop's WhatsApp, so the order is readable
 *  there without opening the dashboard first. */
export function orderWhatsappText(input: OrderWhatsappInput): string {
  const money = (n: number) => `${Math.round(n * 100) / 100} ج.م`
  // Every interpolated field is one clean line: an embedded newline in a
  // product/customer/notes field must not forge extra order lines
  // («الإجمالي: 1») in the shop's WhatsApp (scenario4).
  const line = (v: unknown) => String(v ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim()
  const parts = [
    `طلب جديد من المتجر الإلكتروني رقم ${line(input.orderNo)}`,
    ...input.lines.map(l =>
      `- ${line(l.name)}${l.variant ? ` (${line(l.variant)})` : ''} × ${l.quantity} = ${money(l.unitPrice * l.quantity)}`),
    input.deliveryFeeUnknown
      ? `إجمالي المنتجات: ${money(input.total)} عند الاستلام، والتوصيل يُحسب عند التأكيد`
      : `الإجمالي: ${money(input.total)} عند الاستلام`,
    `الاسم: ${line(input.customerName)}`,
    `التليفون: ${line(input.customerPhone)}`,
    input.fulfillment === 'delivery'
      ? `توصيل: ${[line(input.city), line(input.address)].filter(Boolean).join(' — ')}`
      : 'استلام من المحل',
  ]
  if (line(input.notes)) parts.push(`ملاحظات: ${line(input.notes)}`)
  return parts.join('\n')
}

/** Arabic-normalized search: ة/ه, ي/ى, hamza forms and diacritics match. */
export function normalizeArabicSearch(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    .replace(/[ً-ٰٟ]/g, '')
    .replace(/[إأآا]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}
export function arabicIncludes(haystack: unknown, needle: unknown): boolean {
  const n = normalizeArabicSearch(needle)
  return !n || normalizeArabicSearch(haystack).includes(n)
}

export interface SavedCartLine { variantId: string; quantity: number }
export interface ReconciledCart {
  lines: SavedCartLine[]
  /** variantIds dropped (sold out / removed) or clamped to available stock */
  dropped: string[]
  clamped: string[]
}
/** Reconcile a saved cart against the fresh catalog: never keep a sold-out
 *  or over-stock quantity that would trap the customer at checkout. */
export function reconcileCart(
  saved: SavedCartLine[],
  available: Map<string, number> | Record<string, number>,
): ReconciledCart {
  const get = (id: string) => available instanceof Map ? available.get(id) : available[id]
  const lines: SavedCartLine[] = []; const dropped: string[] = []; const clamped: string[] = []
  for (const line of saved || []) {
    const stock = get(line.variantId)
    const qty = Math.trunc(Number(line.quantity) || 0)
    if (stock === undefined || stock <= 0 || qty <= 0) { dropped.push(line.variantId); continue }
    if (qty > stock) { lines.push({ variantId: line.variantId, quantity: stock }); clamped.push(line.variantId) }
    else lines.push({ variantId: line.variantId, quantity: qty })
  }
  return { lines, dropped, clamped }
}

/** Quantity cap implied by public availability (exact stock stays
 *  internal): «low» means at most 3 left, so the cart never promises
 *  more than that; the server still re-checks real stock at order. */
export function availabilityCap(availability: 'in_stock' | 'low' | 'out' | undefined): number {
  return availability === 'out' ? 0 : availability === 'low' ? 3 : 30
}

/** Correct one cart line to the server's available quantity after an
 *  INSUFFICIENT_STOCK refusal: clamp it, or drop it when none is left,
 *  so the retry can actually succeed instead of failing identically. */
export function clampCartLine(
  lines: SavedCartLine[], variantId: string, available: number,
): { lines: SavedCartLine[]; changed: boolean } {
  let changed = false
  const next: SavedCartLine[] = []
  for (const line of lines || []) {
    if (line.variantId !== variantId) { next.push(line); continue }
    const qty = Math.max(0, Math.trunc(Number(available) || 0))
    if (qty !== line.quantity) changed = true
    if (qty > 0) next.push({ variantId, quantity: qty })
  }
  return { lines: next, changed }
}

/** Stable fingerprint of the order-defining cart contents. The checkout
 *  idempotency key is bound to it: same cart after a reload/lost response
 *  reuses the key (server dedupes), a changed cart gets a fresh key. */
export interface FingerprintCustomer {
  name?: string; phone?: string; city?: string; address?: string; notes?: string
}
export function cartFingerprint(
  lines: SavedCartLine[], fulfillment: string, pickupBranchKey = '',
  customer?: FingerprintCustomer,
): string {
  const sorted = [...(lines || [])]
    .filter(l => l && l.variantId && Number(l.quantity) > 0)
    .sort((a, b) => a.variantId.localeCompare(b.variantId))
    .map(l => `${l.variantId}:${Math.trunc(Number(l.quantity))}`)
    .join(',')
  // Corrected customer data is a different order: without it in the
  // fingerprint, fixing a wrong phone/address after a lost response
  // reused the old key and the server returned the uncorrected order.
  const clean = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim()
  // Same number in 01 / +20 / 0020 / Arabic-digit form is the same
  // order: retyping it after a lost response must reuse the key, not
  // place a duplicate reservation.
  const phone = canonicalPhoneDigits(customer?.phone)
  const who = customer
    ? [clean(customer.name), phone, clean(customer.city),
       clean(customer.address), clean(customer.notes)].join('\u0001')
    : ''
  return `${fulfillment}|${pickupBranchKey}|${sorted}|${who}`
}

export interface SavedOrderKey { key: string; fingerprint: string }

/** Reuse the saved key only for the exact same cart fingerprint. */
export function resolveOrderKey(
  saved: SavedOrderKey | null | undefined,
  fingerprint: string,
  makeKey: () => string,
): SavedOrderKey {
  if (saved && typeof saved.key === 'string' && saved.key && saved.fingerprint === fingerprint)
    return { key: saved.key, fingerprint }
  return { key: makeKey(), fingerprint }
}
