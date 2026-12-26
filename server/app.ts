// Cloud API router. Same /api/* surface the UI already calls, but every rule
// (auth, roles, stock, money) is enforced here on the server against Postgres.
// The client is never trusted for prices, totals, stock, or identity.
import type { Db } from './db.js'
import { createHash, randomInt, randomBytes, timingSafeEqual } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import {
  driveConfig, driveAuthUrl, hashState, exchangeCode, googleEmail,
  ensureKayanFolder, verifyDriveFolder, refreshAccessToken, encryptToken, decryptToken, revokeToken, runDriveBackup,
  driveAccessToken, listBackupFiles, downloadBackupFile, exportShopData, restoreShopBackup, RestoreError,
  verifyShopBackup, backupLimits, listSafetySnapshots, downloadSafetySnapshot,
} from './drive.js'
import {
  hashPin, verifyPin, hashSecret, verifySecret,
  validateStrongPassword, validateCashierPin,
  createSession, sessionCookie, clearCookie,
  userFromRequest, destroySession, MAX_FAILED_LOGINS, LOCK_MINUTES, needsRehash, DUMMY_SECRET_HASH,
  isNativeShellOrigin,
  type SessionUser,
} from './auth.js'
import { priceSaleReturn } from '../src/lib/return-pricing.js'
import { roundMoney, isExactCents, allocateCents, toCents } from '../src/lib/money.js'
import { parseArabicNumber } from '../src/lib/arabic-number.js'
import { translateOpsQuestion, isYesterday, productMatchScore } from '../src/lib/ops-agent-translator.js'

type Json = Record<string, any> | any[] | null
const json = (body: Json, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const err = (message: string, status = 400) => json({ error: message }, status)
// Throw inside a transaction so partial writes roll back instead of committing.
class HttpError extends Error { constructor(message: string, public status = 400, public extra: Record<string, any> = {}) { super(message) } }
function fail(message: string, status = 400): never { throw new HttpError(message, status) }

// Browser security headers for every HTML document this server returns.
// vercel.json carries the same values for static assets; a test pins the
// two copies together so they cannot drift. script-src stays 'self' (plus
// Google Picker, the one external script the Drive folder chooser loads):
// inline scripts were removed from print windows and the shop-slug shell
// instead of weakening this with 'unsafe-inline'. 'wasm-unsafe-eval' is
// required for sql.js (offline SQLite WASM) and does not permit JS eval.
// style-src keeps
// 'unsafe-inline' because React style attributes and print sheets need it.
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' https://apis.google.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://*.googleapis.com http://localhost:9123",
  "media-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'self' blob: data: https://docs.google.com https://drive.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  'upgrade-insecure-requests',
].join('; ')
export const PERMISSIONS_POLICY =
  'camera=(self), microphone=(self), geolocation=(), payment=(), usb=(self), serial=(), bluetooth=(), ' +
  'accelerometer=(), gyroscope=(), magnetometer=(), midi=(), display-capture=(), fullscreen=(self)'
export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Permissions-Policy': PERMISSIONS_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'Cross-Origin-Opener-Policy': 'same-origin',
}

// Per-route request-body caps (bytes). Before this, every non-backup route
// did an unbounded req.json(): a multi-hundred-MB JSON body on a public
// route (signup/login/shop order) was parsed in full before any auth or
// rate limit ran. Caps are sized from each route's real payload: auth and
// InstaPay proofs are tiny, a sale/purchase is a few hundred lines, the
// offline batch is 100 sales, product import is 2000 rows, and a product
// image data-URL may reach 2M chars. Backup restore keeps its own larger
// cap from backupLimits().
const KB = 1024
export function bodyLimitForPath(p: string, method: string): number {
  if (p === '/backups/restore' && method === 'POST') return backupLimits().maxBytes + 1024 * KB
  if (p === '/products/import') return 4 * 1024 * KB
  if (p === '/sync/sales-batch') return 4 * 1024 * KB
  if (/^\/products\/[0-9a-f-]{36}\/image$/i.test(p)) return 2560 * KB
  if (p === '/products' || /^\/products\/[0-9a-f-]{36}$/i.test(p)) return 2560 * KB
  if (p === '/client-errors') return 256 * KB
  if (p.startsWith('/auth/') || p === '/billing/instapay' || p === '/billing/checkout') return 16 * KB
  if (/^\/shop\/[a-z0-9-]+\/orders$/i.test(p)) return 64 * KB
  return 512 * KB
}
// Stream the body with a hard cap: declared Content-Length is checked
// first, then bytes are counted as they arrive (chunked bodies lie).
// Returns null when the cap is exceeded.
async function readBodyCapped(req: Request, cap: number): Promise<Buffer | null> {
  const declared = Number(req.headers.get('content-length') || 0)
  if (declared > cap) return null
  const reader = req.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > cap) { await reader.cancel().catch(() => undefined); return null }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}
// Client IP for rate limits. x-real-ip is set by the platform to the
// connecting client; x-forwarded-for's first entry is the fallback for
// other proxies. Hashed before storage (login_attempts keys), never logged.
export function clientIp(req: Request): string {
  const real = (req.headers.get('x-real-ip') || '').trim()
  if (real) return real
  const forwarded = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
  return forwarded || 'local'
}
// Timing-safe cron bearer check, fail-closed when CRON_SECRET is unset.
export function cronAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET || ''
  if (!secret) return false
  const given = Buffer.from(req.headers.get('authorization') || '')
  const expected = Buffer.from(`Bearer ${secret}`)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

// Half-up decimal rounding (src/lib/money): Math.round(v*100) ate a
// piastre on exactly-half amounts (1.005 -> 1.00) and rounded negatives
// toward +infinity, so charges and refunds disagreed.
export const money = (v: unknown) => roundMoney(Number(v || 0))
// Strict numeric input for stock/product fields: a negative or fractional
// quantity is a data-entry error to reject, never silently clamp/truncate
// (a mistyped -5 stocktake used to zero the shelf). Empty = caller default.
function strictInt(v: unknown, label: string, opts: { min?: number; fallback?: number } = {}): number {
  if (v == null || v === '') {
    if (opts.fallback !== undefined) return opts.fallback
    fail(`${label} مطلوب`)
  }
  // Booleans/arrays/objects coerce through Number() (true→1, [2]→2) and
  // used to move real stock; only a number or numeric string is a count.
  // Spreadsheet text (١٢٫٥ / 1,200.50) parses at face value; ambiguous
  // text still fails instead of being guessed.
  if (typeof v !== 'number' && typeof v !== 'string') fail(`${label} لازم يكون عددًا صحيحًا`)
  const n = parseArabicNumber(v)
  if (n === null || !Number.isFinite(n) || !Number.isInteger(n)) fail(`${label} لازم يكون عددًا صحيحًا`)
  if (opts.min !== undefined && n < opts.min) fail(`${label} لا يمكن أن يكون أقل من ${opts.min}`)
  return n
}
function strictPrice(v: unknown, label: string, fallback?: number): number {
  if (v == null || v === '') {
    if (fallback !== undefined) return fallback
    fail(`${label} مطلوب`)
  }
  if (typeof v !== 'number' && typeof v !== 'string') fail(`${label} لازم يكون رقمًا غير سالب`)
  const n = parseArabicNumber(v)
  if (n === null || !Number.isFinite(n) || n < 0) fail(`${label} لازم يكون رقمًا غير سالب`)
  return money(n)
}
// Transfer / purchase-return / stocktake quantities are pieces only.
// A dozen smuggled in as {quantity:1, unitFactor:12} used to move ONE
// piece silently; refuse it so the caller re-enters pieces explicitly.
function assertPieceOnly(it: any, label: string) {
  if (it.unitFactor != null && strictInt(it.unitFactor, label, { min: 1 }) !== 1)
    fail(`${label} بالقطعة فقط — حوّل الدستة لقطع قبل التنفيذ`)
  const unit = typeof it.unit === 'string' ? it.unit.trim().toLowerCase() : ''
  if (unit && !['piece', 'قطعة', 'قطعه'].includes(unit))
    fail(`${label} بالقطعة فقط — حوّل الدستة لقطع قبل التنفيذ`)
}
// One product-image rule everywhere (create / edit / image endpoint /
// import / public catalog): an https URL or an inline data image, nothing
// else — no http, no javascript:, no protocol-relative URLs.
export function validProductImage(raw: unknown): string | null {
  if (raw == null) return null
  const v = String(raw).trim()
  if (!v) return null
  if (v.length > 2_000_000) fail('حجم الصورة كبير جدًا', 413)
  const dataImg = v.match(/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i)
  if (dataImg) {
    // Prefix alone is not an image: decode the head and check magic bytes
    // so a renamed payload cannot ride in as a product photo.
    let head: Buffer
    try { head = Buffer.from(dataImg[2].slice(0, 64), 'base64') } catch { return fail('بيانات الصورة غير صالحة') }
    const kind = dataImg[1].toLowerCase()
    const okMagic =
      (kind === 'png' && head.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) ||
      ((kind === 'jpg' || kind === 'jpeg') && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) ||
      (kind === 'gif' && head.subarray(0, 4).toString('latin1') === 'GIF8') ||
      (kind === 'webp' && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP')
    if (!okMagic) fail('ملف الصورة غير صالح — ارفع صورة PNG أو JPG أو WebP حقيقية')
    return v
  }
  if (/^data:/i.test(v)) fail('رابط الصورة غير صحيح — الصق رابط صورة https أو امسحه للرجوع للصورة العامة')
  let url: URL
  try { url = new URL(v) } catch { return fail('رابط الصورة غير صحيح — الصق رابط صورة https أو امسحه للرجوع للصورة العامة') }
  if (url.protocol !== 'https:')
    fail('رابط الصورة لازم يكون https — الصق رابط صورة https أو امسحه للرجوع للصورة العامة')
  return v
}
const publicImage = (raw: unknown): string | null => {
  try { return validProductImage(raw) } catch { return null }
}
// Escape LIKE wildcards in user search text: a cashier searching "%" or
// "_" must match literally, not enumerate the customer/product base.
export const escapeLike = (v: string) => v.replace(/[\\%_]/g, c => '\\' + c)
function dateOnly(value: unknown): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  const text = String(value)
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10)
  const parsed = new Date(text)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10)
}
export function isValidDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  if (m < 1 || m > 12 || d < 1) return false
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)
  return d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]
}
// A supplied date must be a real calendar date: '2026-02-31' used to pass
// the regex and explode as a Postgres ::date 500, and garbage silently
// became today. Absent = caller fallback; present-but-invalid = 400.
function parseDateInput(raw: unknown, fallback: string | null, label = 'التاريخ'): string | null {
  if (raw == null || raw === '') return fallback
  if (!isValidDateOnly(raw)) fail(`${label} غير صالح — اكتبه بصيغة YYYY-MM-DD وتاريخ حقيقي`)
  return raw
}
const isUuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
const cairoDate = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date())

/** Invoice date input: a plain YYYY-MM-DD, or a full ISO timestamp (the
 *  edit dialog sends `new Date(editDate).toISOString()`), resolved to the
 *  Cairo calendar day. Anything else / impossible dates return null. */
export function parseInvoiceDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  const plain = text.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (plain) {
    const [y, m, d] = [Number(plain[1]), Number(plain[2]), Number(plain[3])]
    const check = new Date(Date.UTC(y, m - 1, d))
    return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d
      ? text : null
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.test(text)) {
    const parsed = new Date(text)
    if (Number.isNaN(parsed.getTime())) return null
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(parsed)
  }
  return null
}

// Real server pagination for every list that used to silently cap
// (products 500/1000, customers 1000, orders 200, returns 100...).
// Contract: ?page=&pageSize= -> { items, total, page, pageSize, hasMore }.
function pageParams(u: URL, defaultSize: number, maxSize = 1000) {
  const page = Math.max(1, Math.trunc(Number(u.searchParams.get('page')) || 1))
  const pageSize = Math.min(maxSize, Math.max(1, Math.trunc(Number(u.searchParams.get('pageSize')) || defaultSize)))
  return { page, pageSize, offset: (page - 1) * pageSize }
}
const pageMeta = (total: number, page: number, pageSize: number) =>
  ({ total, page, pageSize, hasMore: page * pageSize < total })

// Keyset (cursor) pagination for name-ordered lists: OFFSET walks and
// discards every skipped row, so deep pages of customers/products/shop get
// slower the further you go. A cursor is the last row's (name, id); the
// next page is an index range scan. Page/pageSize stays supported for the
// existing UI contract; when ?cursor= is present it wins over page.
export function encodeCursor(name: string, id: string): string {
  return Buffer.from(JSON.stringify([name, id]), 'utf8').toString('base64url')
}
export function decodeCursor(raw: string | null): [string, string] | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && isUuid(parsed[1]))
      return [parsed[0], parsed[1]]
  } catch { /* malformed cursor = first page */ }
  return null
}

// Public shop catalog cache. The storefront is the one unauthenticated read
// path that takes real traffic; without a cache every visitor re-runs the
// catalog + count + categories queries (10 rps, p95 11s at conc 100 in the
// 2026-12-23 load report). Entries live 30s and are keyed by a write
// version that any mutating request bumps, so a shop's own edits/sales show
// immediately on this instance and within 30s on others. Stock shown may
// lag that long; placing an order always re-checks real stock in its
// transaction, so a stale quantity can never oversell.
const SHOP_CACHE_TTL_MS = 30_000
let shopCacheVersion = 0
const shopCache = new Map<string, { at: number, body: string }>()
export function bumpShopCacheVersion() {
  shopCacheVersion++
  if (shopCache.size > 500) shopCache.clear()
}

// UI contract: camelCase aliases alongside snake_case columns, numbers as numbers.
const ALIASES: Record<string,string> = {
  branch_id:'branchId', warehouse_id:'warehouseId', from_warehouse_id:'fromWarehouseId', to_warehouse_id:'toWarehouseId', is_sellable:'isSellable', include_in_store:'includeInStore', allow_negative:'allowNegative', user_id:'userId', customer_id:'customerId', supplier_id:'supplierId',
  category_id:'categoryId', brand_id:'brandId', product_id:'productId', variant_id:'variantId',
  sale_id:'saleId', invoice_no:'invoiceNo', return_no:'returnNo', payment_method:'paymentMethod',
  refund_method:'refundMethod', opening_float:'openingFloat', closing_float:'closingFloat',
  expected_cash:'expectedCash', keep_float:'keepFloat', swept_amount:'sweptAmount', change_amount:'change', opened_at:'openedAt', closed_at:'closedAt',
  created_at:'createdAt', updated_at:'updatedAt', cost_price:'costPrice', sell_price:'sellPrice',
  min_quantity:'minQuantity', customer_name:'customerName', supplier_name:'supplierName',
  user_name:'userName', category_name:'categoryName', brand_name:'brandName',
  register_session_id:'registerSessionId', loyalty_points:'loyaltyPoints', phone_normalized:'phoneNormalized', marketing_consent:'marketingConsent', consent_at:'consentAt', consent_source:'consentSource', last_visit_at:'lastVisitAt', bought_alternative:'boughtAlternative',
  organization_id:'organizationId', from_branch_id:'fromBranchId', to_branch_id:'toBranchId', plan_code:'planCode', trial_ends_at:'trialEndsAt', current_period_end:'currentPeriodEnd',
  proof_reference:'proofReference', order_no:'orderNo', customer_phone:'customerPhone', delivery_fee:'deliveryFee', stock_reserved:'stockReserved', product_name:'productName', unit_price:'unitPrice', unit_cost:'unitCost', branch_name:'branchName', online_visible:'onlineVisible', sender_name:'senderName', sender_phone:'senderPhone', proof_note:'proofNote', submitted_at:'submittedAt', reviewed_at:'reviewedAt', review_note:'reviewNote', organization_name:'organizationName', organization_slug:'organizationSlug', shop_code:'shopCode', organization_shop_code:'organizationShopCode', delivered_at:'deliveredAt', due_date:'dueDate', supplier_invoice_no:'supplierInvoiceNo', returned_amount:'returnedAmount', tax_amount:'taxAmount', tax_rate:'taxRate', tax_inclusive:'taxInclusive', online_order_id:'onlineOrderId', reversed_at:'reversedAt', pickup_branch_id:'pickupBranchId', reservation_expires_at:'reservationExpiresAt', cancel_reason:'cancelReason', returned_at:'returnedAt', first_stocked_at:'firstStockedAt',
}
function aliasRow(row: any): any {
  if (!row || typeof row !== 'object') return row
  const out: any = { ...row }
  for (const [snake, camel] of Object.entries(ALIASES)) {
    if (snake in out && !(camel in out)) out[camel] = out[snake]
  }
  for (const k of ['subtotal','discount','total','paid','balance','openingFloat','closingFloat','expectedCash','difference','amount'])
    if (k in out) out[k] = Number(out[k] || 0)
  // legacy_date is the accounting/invoice date an admin set by editing;
  // it must win over created_at or the edit looks unsaved («تم ومش
  // بيتغير», 2026-12-24) while reports already use legacy_date.
  if (out.legacy_date) out.date = String(out.legacy_date).slice(0, 10)
  else if (!out.date && out.created_at) out.date = out.created_at
  return out
}
const aliasRows = (rows: any[]) => rows.map(aliasRow)


/** Arabic-Indic (٠١٢) and Persian (۰۱۲) digits are the same digits: every
 *  phone/fee entry point converts both, or one customer typed on a
 *  different keyboard becomes a second identity (scenario3). */
export function toLatinDigits(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
}
const phoneDigits = (raw: unknown) => toLatinDigits(raw).replace(/\D/g, '')
/** Canonical Egyptian form of a full number in any written format:
 *  01…, +20…, 0020… and bare 20… are one and the same customer. */
function canonicalEgyptianDigits(d: string): string {
  if (d.startsWith('0020')) return '0' + d.slice(4)
  if (d.startsWith('20') && d.length === 12) return '0' + d.slice(2)
  return d
}
/** Digits to match against phone_normalized when searching by phone:
 *  a pasted +20/0020/Arabic-digit number finds the local-format record,
 *  a partial number still matches as a substring. */
export function phoneSearchDigits(raw: unknown): string {
  return canonicalEgyptianDigits(phoneDigits(raw))
}
export function normalizePhone(raw: unknown): string | null {
  let d = phoneDigits(raw)
  if (!d) return null
  d = canonicalEgyptianDigits(d)
  if (d.length < 7 || d.length > 15) fail('رقم التليفون غير صحيح')
  return d
}
/** Strict Egyptian mobile for public store orders / WhatsApp segments:
 *  01[0125] + 8 digits. Landlines and short/fake numbers never reserve stock
 *  and never enter a WhatsApp queue. */
export function normalizeEgyptianMobile(raw: unknown): string | null {
  const d = canonicalEgyptianDigits(phoneDigits(raw))
  return /^01[0125]\d{8}$/.test(d) ? d : null
}
/** Strict settings number: Arabic/Persian digits and one decimal comma
 *  («50,5») count; thousands separators, signs, text and booleans do not.
 *  Null = not a number the shop meant (callers reject or fall back). */
export function parseSettingNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  if (typeof raw !== 'string') return null
  // Arabic decimal separator (٫) typed on an Arabic keyboard is a decimal
  // point, not garbage: «٠٫٠١» must read as 0.01 like «0,01» does.
  const text = toLatinDigits(raw).trim().replace(/٫/g, '.')
  if (!/^\d+([.,]\d+)?$/.test(text)) return null
  const n = Number(text.replace(',', '.'))
  return Number.isFinite(n) ? n : null
}
const csvCell = (v: unknown) => {
  // Spreadsheet formula injection: neutralize a leading = + - @ (and the
  // | / % DDE variants) even after leading spaces/tabs/CR, which Excel
  // strips before evaluating. Real numbers stay numbers.
  let t = String(v ?? '')
  if (typeof v !== 'number' && /^[\s\uFEFF]*[=+\-@|%]/.test(t)) t = "'" + t
  return '"' + t.replaceAll('"','""') + '"'
}


// Split / partial payments: allocations are the truth, sales.payment_method
// is only the primary (largest) method for legacy reports. Legacy clients
// send one method + tendered amount; cash may overpay (change), card and
// transfer may not exceed the bill, and any remainder needs a customer.
type SaleAllocation = { method: 'cash' | 'card' | 'transfer'; amount: number }
function normalizeSalePayments(body: any, total: number, isDraft: boolean) {
  const byMethod = new Map<string, number>()
  let tendered = 0
  if (Array.isArray(body.payments)) {
    for (const payment of body.payments) {
      if (!['cash', 'card', 'transfer'].includes(payment?.method)) fail('طريقة دفع غير صحيحة')
      // Boolean/array amounts coerce through Number() (true->1, [100]->100)
      // into real tender; only a number or numeric string is money.
      if (typeof payment.amount !== 'number' && typeof payment.amount !== 'string')
        fail('مبلغ دفع غير صحيح')
      if (!isExactCents(payment.amount)) fail('مبلغ دفع بكسور قرش غير مسموح — الدفع بقرش كامل')
      const amount = money(payment.amount)
      if (amount < 0) fail('مبلغ دفع غير صحيح')
      if (amount > 0) byMethod.set(payment.method, money((byMethod.get(payment.method) || 0) + amount))
    }
    tendered = money([...byMethod.values()].reduce((sum, value) => sum + value, 0))
    // Split payment: cash may overpay and the excess is the customer's
    // change (recorded in change_amount, never as a payment allocation).
    // Card/transfer still may not exceed the bill — no change comes back
    // from a card. The cash allocation is capped at what the bill keeps.
    const nonCashTendered = money([...byMethod.entries()]
      .filter(([method]) => method !== 'cash')
      .reduce((sum, [, amount]) => sum + amount, 0))
    if (nonCashTendered > total) fail('البطاقة/التحويل أكبر من إجمالي الفاتورة — الزيادة لا تُسجل باقيًا')
    const cashTendered = byMethod.get('cash') || 0
    const cashKept = money(Math.max(0, Math.min(cashTendered, total - nonCashTendered)))
    if (cashKept > 0) byMethod.set('cash', cashKept)
    else byMethod.delete('cash')
  } else if (body.paymentMethod !== 'credit') {
    // An unknown method used to silently become cash in the drawer.
    if (body.paymentMethod != null && body.paymentMethod !== ''
      && !['cash', 'card', 'transfer'].includes(body.paymentMethod))
      fail('طريقة دفع غير صحيحة')
    const method = ['cash', 'card', 'transfer'].includes(body.paymentMethod) ? body.paymentMethod : 'cash'
    if (body.paid != null && typeof body.paid !== 'number' && typeof body.paid !== 'string')
      fail('مبلغ دفع غير صحيح')
    if (body.paid != null && !isExactCents(body.paid)) fail('مبلغ دفع بكسور قرش غير مسموح — الدفع بقرش كامل')
    tendered = Math.max(0, money(body.paid))
    // Only cash can overpay (change back). Card/transfer over the bill is
    // not change — recording it invented a cash refund that never happened.
    if (method !== 'cash' && tendered > total)
      fail('البطاقة/التحويل أكبر من إجمالي الفاتورة — الزيادة لا تُسجل باقيًا')
    const kept = Math.min(tendered, total)
    if (kept > 0) byMethod.set(method, kept)
  }
  const allocations: SaleAllocation[] = [...byMethod.entries()]
    .map(([method, amount]) => ({ method: method as SaleAllocation['method'], amount }))
    .sort((a, b) => b.amount - a.amount)
  const paid = money(allocations.reduce((sum, allocation) => sum + allocation.amount, 0))
  const nonCash = money(allocations.filter(a => a.method !== 'cash').reduce((sum, a) => sum + a.amount, 0))
  if (nonCash > total) fail('البطاقة/التحويل أكبر من إجمالي الفاتورة')
  if (isDraft && paid > 0) fail('المسودة لا تسجل دفعة')
  return {
    allocations,
    paid,
    primary: allocations[0]?.method || (isDraft || total === 0 ? 'cash' : 'credit'),
    change: money(Math.max(0, tendered - paid)),
    receivable: money(Math.max(0, total - paid)),
    cash: allocations.find(a => a.method === 'cash')?.amount || 0,
  }
}
async function insertSalePayments(tx: Db, orgId: string, branchId: string, saleId: string, allocations: SaleAllocation[]) {
  for (const allocation of allocations) {
    await tx.query(
      `INSERT INTO sale_payments(organization_id, branch_id, sale_id, method, amount)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (sale_id, method) DO UPDATE SET amount = EXCLUDED.amount`,
      [orgId, branchId, saleId, allocation.method, allocation.amount])
  }
}
async function salePaymentsOf(tx: Db, saleId: string): Promise<SaleAllocation[]> {
  const rows = await tx.query(
    'SELECT method, amount FROM sale_payments WHERE sale_id = $1 ORDER BY amount DESC', [saleId])
  return rows.map((r: any) => ({ method: r.method, amount: money(r.amount) }))
}

/** Later customer settlements allocated to this invoice, by method — a
 *  credit invoice settled afterwards refunds by these methods, not off
 *  whatever other debt the customer still owes. */
async function laterPaymentsOf(tx: Db, saleId: string): Promise<SaleAllocation[]> {
  const rows = await tx.query(
    `SELECT cp.method, COALESCE(SUM(a.amount),0) AS amount
     FROM customer_payment_allocations a
     JOIN customer_payments cp ON cp.id = a.customer_payment_id
     WHERE a.sale_id = $1 AND cp.status = 'completed'
     GROUP BY cp.method ORDER BY amount DESC`, [saleId])
  return rows.map((r: any) => ({ method: r.method, amount: money(r.amount) }))
}

/** Portions earlier completed returns of this invoice actually paid out. */
async function priorRefundsOf(tx: Db, saleId: string) {
  const rows = await tx.query(
    `SELECT rr.method, COALESCE(SUM(rr.amount),0) AS amount
     FROM sale_return_refunds rr
     JOIN sale_returns sr ON sr.id = rr.sale_return_id
     WHERE sr.sale_id = $1 AND sr.status = 'completed'
     GROUP BY rr.method`, [saleId])
  return rows.map((r: any) => ({ method: r.method, amount: money(r.amount) }))
}

// Sale lines keep the unit they were sold in (piece / quarter / half /
// dozen + factor): a held dozen resumed later must reprice as a dozen
// (1000), not as 12 pieces at the piece price (1200). Migration 0017
// mirrors this for manual runs.
const saleItemUnitSchemaReady = new WeakMap<Db, Promise<void>>()
function ensureSaleItemUnitSchema(db: Db): Promise<void> {
  let ready = saleItemUnitSchemaReady.get(db)
  if (!ready) {
    ready = (async () => {
      await db.query(`ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT 'piece'`)
      await db.query(`ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS unit_factor integer NOT NULL DEFAULT 1`)
    })().catch((e) => { saleItemUnitSchemaReady.delete(db); throw e })
    saleItemUnitSchemaReady.set(db, ready)
  }
  return ready
}


// ---- warehouses (migration 0020) -------------------------------------------
// A branch contains one or more warehouses; each warehouse is independent
// in stock, capital, accounts, stocktake, movements and daily sales.
// warehouse_inventory is the source of truth per warehouse;
// branch_inventory is maintained in the same transaction as the branch
// aggregate so every existing branch-level read stays correct.
const warehouseSchemaReady = new WeakMap<Db, Promise<void>>()
function ensureWarehouseSchema(db: Db): Promise<void> {
  let ready = warehouseSchemaReady.get(db)
  if (!ready) {
    ready = (async () => {
      await db.tx(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('kayan-warehouses-0020'))`)
        const stmts = [
          `CREATE TABLE IF NOT EXISTS warehouses (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
            branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            name text NOT NULL, code text,
            is_sellable boolean NOT NULL DEFAULT true,
            include_in_store boolean NOT NULL DEFAULT true,
            priority integer NOT NULL DEFAULT 100,
            allow_negative boolean NOT NULL DEFAULT false,
            active boolean NOT NULL DEFAULT true,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now())`,
          `CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouses_branch_name ON warehouses(branch_id, lower(name)) WHERE active`,
          `CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouses_branch_code ON warehouses(branch_id, upper(code)) WHERE active AND code IS NOT NULL AND code <> ''`,
          `CREATE INDEX IF NOT EXISTS idx_warehouses_org_branch ON warehouses(organization_id, branch_id, priority, created_at)`,
          `CREATE TABLE IF NOT EXISTS warehouse_inventory (
            warehouse_id uuid NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
            variant_id uuid NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
            quantity integer NOT NULL DEFAULT 0,
            reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
            min_quantity integer CHECK (min_quantity IS NULL OR min_quantity >= 0),
            first_stocked_at timestamptz,
            updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (warehouse_id, variant_id))`,
          `CREATE INDEX IF NOT EXISTS idx_warehouse_inventory_variant ON warehouse_inventory(variant_id)`,
          `CREATE TABLE IF NOT EXISTS user_warehouses (
            organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
            user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            warehouse_id uuid NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
            created_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (user_id, warehouse_id))`,
          `CREATE TABLE IF NOT EXISTS warehouse_stocktake_sessions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
            branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            warehouse_id uuid NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
            status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','completed','cancelled')),
            notes text, created_by uuid REFERENCES users(id) ON DELETE SET NULL,
            created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz)`,
          `CREATE INDEX IF NOT EXISTS idx_wh_stocktake_warehouse ON warehouse_stocktake_sessions(warehouse_id, created_at DESC)`,
          `CREATE TABLE IF NOT EXISTS warehouse_stocktake_items (
            session_id uuid NOT NULL REFERENCES warehouse_stocktake_sessions(id) ON DELETE CASCADE,
            variant_id uuid NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
            expected_quantity integer NOT NULL DEFAULT 0,
            counted_quantity integer CHECK (counted_quantity IS NULL OR counted_quantity >= 0),
            reason text, PRIMARY KEY (session_id, variant_id))`,
          `ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT`,
          `ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT`,
          `ALTER TABLE sale_return_items ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT`,
          `ALTER TABLE purchase_return_items ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT`,
          `ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT`,
          `ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS unit_cost numeric(14,4)`,
          `ALTER TABLE online_order_allocations ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT`,
          `ALTER TABLE expenses ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE SET NULL`,
          `CREATE INDEX IF NOT EXISTS idx_sale_items_warehouse ON sale_items(warehouse_id)`,
          `CREATE INDEX IF NOT EXISTS idx_purchase_items_warehouse ON purchase_items(warehouse_id)`,
          `CREATE INDEX IF NOT EXISTS idx_stock_movements_warehouse ON stock_movements(warehouse_id, created_at DESC)`,
          `ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS from_warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT`,
          `ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS to_warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT`,
          `ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS shipped_at timestamptz`,
          `ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS received_at timestamptz`,
          `ALTER TABLE stock_transfer_items ADD COLUMN IF NOT EXISTS unit_cost numeric(14,4)`,
          `ALTER TABLE stock_transfer_items ADD COLUMN IF NOT EXISTS received_quantity integer CHECK (received_quantity IS NULL OR received_quantity >= 0)`,
          `ALTER TABLE stock_transfers DROP CONSTRAINT IF EXISTS stock_transfers_check`,
          `ALTER TABLE stock_transfers DROP CONSTRAINT IF EXISTS stock_transfers_status_check`,
          `ALTER TABLE stock_transfers ADD CONSTRAINT stock_transfers_status_check CHECK (status IN ('draft','approved','shipped','completed','cancelled'))`,
          `ALTER TABLE product_variants ALTER COLUMN cost_price TYPE numeric(14,4)`,
          `ALTER TABLE sale_items ALTER COLUMN unit_cost TYPE numeric(14,4)`,
          `ALTER TABLE purchase_items ALTER COLUMN unit_cost TYPE numeric(14,4)`,
          `ALTER TABLE online_order_items ALTER COLUMN unit_cost TYPE numeric(14,4)`,
          // Migration: each branch's current stock enters ONE warehouse
          // named after the branch; no quantity/value/invoice changes.
          `INSERT INTO warehouses(organization_id, branch_id, name, priority, is_sellable, include_in_store)
           SELECT b.organization_id, b.id, b.name, 10, true, true FROM branches b
           WHERE b.organization_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM warehouses w WHERE w.branch_id = b.id)`,
          `INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity, first_stocked_at)
           SELECT w.id, bi.variant_id, bi.quantity, bi.first_stocked_at
           FROM branch_inventory bi
           JOIN LATERAL (SELECT id FROM warehouses WHERE branch_id = bi.branch_id
             ORDER BY priority, created_at, id LIMIT 1) w ON true
           ON CONFLICT (warehouse_id, variant_id) DO NOTHING`,
          `UPDATE sale_items si SET warehouse_id = (
             SELECT w.id FROM warehouses w JOIN sales s ON s.branch_id = w.branch_id
             WHERE s.id = si.sale_id ORDER BY w.priority, w.created_at, w.id LIMIT 1)
           WHERE si.warehouse_id IS NULL`,
          `UPDATE purchase_items pi SET warehouse_id = (
             SELECT w.id FROM warehouses w JOIN purchases pu ON pu.branch_id = w.branch_id
             WHERE pu.id = pi.purchase_id ORDER BY w.priority, w.created_at, w.id LIMIT 1)
           WHERE pi.warehouse_id IS NULL`,
          `UPDATE sale_return_items sri SET warehouse_id = (
             SELECT w.id FROM warehouses w JOIN sale_returns sr ON sr.branch_id = w.branch_id
             WHERE sr.id = sri.sale_return_id ORDER BY w.priority, w.created_at, w.id LIMIT 1)
           WHERE sri.warehouse_id IS NULL`,
          `UPDATE purchase_return_items pri SET warehouse_id = (
             SELECT w.id FROM warehouses w
             JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
             JOIN purchases pu ON pu.id = pr.purchase_id
             WHERE w.branch_id = COALESCE(pr.branch_id, pu.branch_id)
             ORDER BY w.priority, w.created_at, w.id LIMIT 1)
           WHERE pri.warehouse_id IS NULL`,
          `UPDATE stock_movements sm SET warehouse_id = (
             SELECT id FROM warehouses WHERE branch_id = sm.branch_id
             ORDER BY priority, created_at, id LIMIT 1)
           WHERE sm.warehouse_id IS NULL`,
          `UPDATE online_order_allocations oa SET warehouse_id = (
             SELECT id FROM warehouses WHERE branch_id = oa.branch_id
             ORDER BY priority, created_at, id LIMIT 1)
           WHERE oa.warehouse_id IS NULL`,
          `UPDATE stock_transfers st SET
             from_warehouse_id = COALESCE(st.from_warehouse_id,
               (SELECT id FROM warehouses WHERE branch_id = st.from_branch_id ORDER BY priority, created_at, id LIMIT 1)),
             to_warehouse_id = COALESCE(st.to_warehouse_id,
               (SELECT id FROM warehouses WHERE branch_id = st.to_branch_id ORDER BY priority, created_at, id LIMIT 1))
           WHERE st.from_warehouse_id IS NULL OR st.to_warehouse_id IS NULL`,
        ]
        for (const s of stmts) await tx.query(s)
      })
    })().catch((e) => { warehouseSchemaReady.delete(db); throw e })
    warehouseSchemaReady.set(db, ready)
  }
  return ready
}

interface WarehouseRow {
  id: string; organization_id: string; branch_id: string; name: string
  code: string | null; is_sellable: boolean; include_in_store: boolean
  priority: number; allow_negative: boolean; active: boolean
}
export interface WarehouseActor { id: string; role: string }
// Warehouse permissions (user_warehouses): an admin is unrestricted.
// For anyone else, assignments are a restriction list — if the user has
// ANY warehouse assignments, they may only see/use those warehouses;
// with no assignments they keep the pre-permissions behaviour (every
// warehouse of branches they already have access to), so existing shops
// do not break until the owner actually assigns warehouses.
async function assignedWarehouseIds(tx: Db, actor?: WarehouseActor | null): Promise<Set<string> | null> {
  if (!actor || actor.role === 'admin') return null
  const rows = await tx.query(
    'SELECT warehouse_id FROM user_warehouses WHERE user_id = $1', [actor.id])
  if (!rows.length) return null
  return new Set(rows.map((r: any) => String(r.warehouse_id).toLowerCase()))
}
async function assertWarehouseAccess(tx: Db, actor: WarehouseActor | null | undefined,
    warehouseId: string): Promise<void> {
  const assigned = await assignedWarehouseIds(tx, actor)
  if (assigned && !assigned.has(String(warehouseId).toLowerCase()))
    fail('ليس لديك صلاحية على هذا المخزن', 403)
}
// Transfers touch two warehouses: viewing/approving needs either side,
// shipping needs the source, receiving needs the destination.
async function assertAnyWarehouseAccess(tx: Db, actor: WarehouseActor | null | undefined,
    warehouseIds: Array<string | null | undefined>): Promise<void> {
  const assigned = await assignedWarehouseIds(tx, actor)
  if (assigned && !warehouseIds.some((id) => id && assigned.has(String(id).toLowerCase())))
    fail('ليس لديك صلاحية على مخازن هذا التحويل', 403)
}
// The branch's first warehouse by priority (the migrated one until the
// owner splits stock). Creates it on the fly for a branch that somehow
// has none, so no stock write can ever land warehouse-less.
async function branchWarehouse(tx: Db, orgId: string, branchId: string,
    opts: { sellable?: boolean; store?: boolean; actor?: WarehouseActor | null } = {}): Promise<WarehouseRow> {
  const assigned = await assignedWarehouseIds(tx, opts.actor)
  const rows = await tx.query(
    `SELECT * FROM warehouses WHERE organization_id = $1 AND branch_id = $2 AND active
       ${opts.sellable ? 'AND is_sellable' : ''} ${opts.store ? 'AND include_in_store' : ''}
       ${assigned ? 'AND id = ANY($3::uuid[])' : ''}
     ORDER BY priority, created_at, id LIMIT 1`,
    assigned ? [orgId, branchId, [...assigned]] : [orgId, branchId])
  if (rows.length) return rows[0]
  if (assigned) fail('ليس لديك صلاحية على أي مخزن في هذا الفرع', 403)
  const branch = (await tx.query(
    'SELECT name FROM branches WHERE id = $1 AND organization_id = $2', [branchId, orgId]))[0]
  if (!branch) fail('الفرع غير موجود في متجرك', 404)
  const any = await tx.query(
    'SELECT * FROM warehouses WHERE organization_id = $1 AND branch_id = $2 ORDER BY priority, created_at, id LIMIT 1',
    [orgId, branchId])
  if (any.length) return any[0]
  return (await tx.query(
    `INSERT INTO warehouses(organization_id, branch_id, name, priority) VALUES ($1,$2,$3,10) RETURNING *`,
    [orgId, branchId, branch.name]))[0]
}
// Validate a client-supplied warehouse: must belong to this org+branch.
async function resolveWarehouse(tx: Db, orgId: string, branchId: string,
    warehouseId: unknown, opts: { sellable?: boolean; store?: boolean; actor?: WarehouseActor | null } = {}): Promise<WarehouseRow> {
  if (warehouseId == null || warehouseId === '')
    return branchWarehouse(tx, orgId, branchId, opts)
  if (!isUuid(warehouseId)) fail('المخزن غير موجود في متجرك', 404)
  const row = (await tx.query(
    'SELECT * FROM warehouses WHERE id = $1 AND organization_id = $2', [warehouseId, orgId]))[0]
  if (!row) fail('المخزن غير موجود في متجرك', 404)
  if (row.branch_id !== branchId) fail('المخزن تابع لفرع آخر — اختر مخزنًا من نفس الفرع', 409)
  if (!row.active) fail(`مخزن «${row.name}» موقوف — فعّله أولًا أو اختر مخزنًا آخر`, 409)
  if (opts.sellable && !row.is_sellable) fail(`مخزن «${row.name}» تخزين فقط ولا يبيع مباشرة`, 409)
  if (opts.store && !row.include_in_store) fail(`مخزن «${row.name}» غير داخل في المتجر الإلكتروني`, 409)
  await assertWarehouseAccess(tx, opts.actor, row.id)
  return row
}
// Legacy branch stock (pre-0020 rows, an old backup, a manual branch
// correction) can exist in branch_inventory without matching warehouse
// rows. The branch aggregate is then the truth for the difference: land
// it in the branch's first sellable/store warehouse (the migration rule)
// so sales, purchases and the storefront all see the same pieces.
// A missing branch row is the opposite case: warehouses are the truth
// and the aggregate row is rebuilt from them, never wiped.
async function reconcileLegacyBranchStock(tx: Db, branchId: string, variantId: string) {
  const [branchRow] = await tx.query(
    'SELECT quantity FROM branch_inventory WHERE branch_id = $1 AND variant_id = $2',
    [branchId, variantId])
  const [whSum] = await tx.query(
    `SELECT COALESCE(SUM(wi.quantity),0)::int AS qty FROM warehouse_inventory wi
     JOIN warehouses w ON w.id = wi.warehouse_id
     WHERE w.branch_id = $1 AND wi.variant_id = $2`, [branchId, variantId])
  const warehouseQty = Number(whSum?.qty || 0)
  if (!branchRow) {
    if (warehouseQty !== 0)
      await tx.query(
        `INSERT INTO branch_inventory(branch_id, variant_id, quantity, first_stocked_at)
         VALUES ($1,$2,$3,now()) ON CONFLICT (branch_id, variant_id) DO NOTHING`,
        [branchId, variantId, warehouseQty])
    return
  }
  const diff = Number(branchRow.quantity || 0) - warehouseQty
  if (diff === 0) return
  let [target] = await tx.query(
    `SELECT * FROM warehouses WHERE branch_id = $1
     ORDER BY active DESC, (is_sellable AND include_in_store) DESC,
       is_sellable DESC, priority, created_at, id LIMIT 1`, [branchId])
  if (!target) {
    const [branch] = await tx.query(
      'SELECT organization_id, name FROM branches WHERE id = $1', [branchId])
    if (!branch) return
    target = (await tx.query(
      `INSERT INTO warehouses(organization_id, branch_id, name, priority)
       VALUES ($1,$2,$3,10) RETURNING *`,
      [branch.organization_id, branchId, branch.name]))[0]
  }
  await tx.query(
    `INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity, first_stocked_at)
     VALUES ($1,$2,$3,now())
     ON CONFLICT (warehouse_id, variant_id) DO UPDATE SET
       quantity = warehouse_inventory.quantity + EXCLUDED.quantity,
       first_stocked_at = COALESCE(warehouse_inventory.first_stocked_at, now()),
       updated_at = now()`,
    [target.id, variantId, diff])
}
// One stock engine: every quantity change goes through here so the
// warehouse balance and the branch aggregate can never drift apart.
// delta<0 without allowNegative requires the warehouse itself to hold
// the pieces (another warehouse's stock never covers this one).
async function adjustWarehouseStock(tx: Db, args: {
  branchId: string; warehouseId: string; variantId: string; delta: number
  allowNegative?: boolean; reservedDelta?: number
}): Promise<number> {
  const { branchId, warehouseId, variantId, delta } = args
  await reconcileLegacyBranchStock(tx, branchId, variantId)
  if (delta === 0 && !args.reservedDelta) {
    // A zero opening quantity still creates both balance rows, so the
    // variant has a stock row everywhere later code expects one.
    await tx.query(
      `INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity)
       VALUES ($1,$2,0) ON CONFLICT (warehouse_id, variant_id) DO NOTHING`,
      [warehouseId, variantId])
    await tx.query(
      `INSERT INTO branch_inventory(branch_id, variant_id, quantity)
       VALUES ($1,$2,0) ON CONFLICT (branch_id, variant_id) DO NOTHING`,
      [branchId, variantId])
    const cur = (await tx.query(
      'SELECT quantity FROM warehouse_inventory WHERE warehouse_id = $1 AND variant_id = $2',
      [warehouseId, variantId]))[0]
    return Number(cur?.quantity || 0)
  }
  let rows: any[]
  if (delta < 0 && !args.allowNegative) {
    rows = await tx.query(
      `UPDATE warehouse_inventory SET quantity = quantity + $3,
         reserved = GREATEST(0, reserved + $4), updated_at = now()
       WHERE warehouse_id = $1 AND variant_id = $2 AND quantity >= $5
       RETURNING quantity`,
      [warehouseId, variantId, delta, args.reservedDelta || 0, -delta])
    if (!rows.length) fail('المخزون لا يكفي في هذا المخزن', 409)
  } else {
    rows = await tx.query(
      `INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity, reserved, first_stocked_at)
       VALUES ($1,$2,$3,GREATEST(0,$4),now())
       ON CONFLICT (warehouse_id, variant_id) DO UPDATE SET
         quantity = warehouse_inventory.quantity + EXCLUDED.quantity,
         reserved = GREATEST(0, warehouse_inventory.reserved + $4),
         first_stocked_at = COALESCE(warehouse_inventory.first_stocked_at, now()),
         updated_at = now()
       RETURNING quantity`,
      [warehouseId, variantId, delta, args.reservedDelta || 0])
  }
  await tx.query(
    `INSERT INTO branch_inventory(branch_id, variant_id, quantity, first_stocked_at)
     VALUES ($1,$2,$3,now())
     ON CONFLICT (branch_id, variant_id) DO UPDATE SET
       quantity = branch_inventory.quantity + EXCLUDED.quantity,
       first_stocked_at = COALESCE(branch_inventory.first_stocked_at, now()),
       updated_at = now()`,
    [branchId, variantId, delta])
  return Number(rows[0].quantity)
}
// Deduct a sale/store line from the branch's warehouses by priority,
// splitting across warehouses when needed. An explicit warehouse is
// honoured exactly (no silent fallback to another warehouse).
async function allocateWarehouseStock(tx: Db, args: {
  orgId: string; branchId: string; variantId: string; qty: number
  warehouseId?: unknown; sellable?: boolean; store?: boolean
  allowNegative?: boolean; sku?: string; reserved?: boolean
  actor?: WarehouseActor | null
}): Promise<Array<{ warehouseId: string; warehouseName: string; qty: number }>> {
  const { orgId, branchId, variantId, qty } = args
  if (args.warehouseId != null && args.warehouseId !== '') {
    const wh = await resolveWarehouse(tx, orgId, branchId, args.warehouseId,
      { sellable: args.sellable, store: args.store, actor: args.actor })
    try {
      await adjustWarehouseStock(tx, { branchId, warehouseId: wh.id, variantId,
        delta: -qty, allowNegative: args.allowNegative || wh.allow_negative,
        reservedDelta: args.reserved ? qty : 0 })
    } catch (e: any) {
      if (e instanceof HttpError && e.status === 409)
        fail(`المخزون لا يكفي للصنف ${args.sku || ''} في مخزن «${wh.name}»`, 409)
      throw e
    }
    return [{ warehouseId: wh.id, warehouseName: wh.name, qty }]
  }
  await reconcileLegacyBranchStock(tx, branchId, variantId)
  const assigned = await assignedWarehouseIds(tx, args.actor)
  const warehouses = await tx.query(
    `SELECT w.* FROM warehouses w
     WHERE w.organization_id = $1 AND w.branch_id = $2 AND w.active
       ${args.sellable ? 'AND w.is_sellable' : ''} ${args.store ? 'AND w.include_in_store' : ''}
       ${assigned ? 'AND w.id = ANY($3::uuid[])' : ''}
     ORDER BY w.priority, w.created_at, w.id`,
    assigned ? [orgId, branchId, [...assigned]] : [orgId, branchId])
  if (!warehouses.length) {
    const wh = await branchWarehouse(tx, orgId, branchId, { actor: args.actor })
    warehouses.push(wh)
  }
  // Lock every candidate row in priority order before deciding, so two
  // concurrent sales cannot both promise the same pieces.
  const balances = new Map<string, number>()
  for (const wh of warehouses) {
    const row = (await tx.query(
      `SELECT quantity FROM warehouse_inventory
       WHERE warehouse_id = $1 AND variant_id = $2 FOR UPDATE`, [wh.id, variantId]))[0]
    balances.set(wh.id, Number(row?.quantity || 0))
  }
  const available = warehouses.reduce((s: number, wh: any) =>
    s + Math.max(0, balances.get(wh.id) || 0), 0)
  if (available < qty && !args.allowNegative
      && !warehouses.some((wh: any) => wh.allow_negative))
    fail(`المخزون لا يكفي للصنف ${args.sku || ''}`, 409)
  const out: Array<{ warehouseId: string; warehouseName: string; qty: number }> = []
  let remaining = qty
  for (const wh of warehouses) {
    if (remaining <= 0) break
    const take = Math.min(remaining, Math.max(0, balances.get(wh.id) || 0))
    if (take <= 0) continue
    await adjustWarehouseStock(tx, { branchId, warehouseId: wh.id, variantId,
      delta: -take, reservedDelta: args.reserved ? take : 0 })
    out.push({ warehouseId: wh.id, warehouseName: wh.name, qty: take })
    remaining -= take
  }
  if (remaining > 0) {
    // Manager-approved negative (offline override / allow_negative
    // warehouse): the shortfall lands on the first warehouse so the
    // debt is visible in exactly one warehouse's accounts.
    const wh = warehouses.find((w: any) => w.allow_negative) || warehouses[0]
    await adjustWarehouseStock(tx, { branchId, warehouseId: wh.id, variantId,
      delta: -remaining, allowNegative: true,
      reservedDelta: args.reserved ? remaining : 0 })
    const existing = out.find((o) => o.warehouseId === wh.id)
    if (existing) existing.qty += remaining
    else out.push({ warehouseId: wh.id, warehouseName: wh.name, qty: remaining })
  }
  return out
}
async function stockMovement(tx: Db, args: {
  orgId: string; branchId: string; warehouseId: string | null; variantId: string
  type: string; quantity: number; referenceType?: string | null
  referenceId?: string | null; userId?: string | null; unitCost?: number | null
}) {
  await tx.query(
    `INSERT INTO stock_movements(organization_id, branch_id, warehouse_id, variant_id, type, quantity, reference_type, reference_id, user_id, unit_cost)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [args.orgId, args.branchId, args.warehouseId, args.variantId, args.type,
     args.quantity, args.referenceType || null, args.referenceId || null,
     args.userId || null, args.unitCost ?? null])
}
// Split a line total across warehouse allocations in exact cents.
function splitLineTotal(total: number, parts: Array<{ qty: number }>, qty: number): number[] {
  const cents = Math.round(total * 100)
  let assigned = 0
  return parts.map((part, i) => {
    if (i === parts.length - 1) return (cents - assigned) / 100
    const share = Math.round(cents * part.qty / qty)
    assigned += share
    return share / 100
  })
}
const cost4 = (v: unknown) => Math.round(Number(v || 0) * 10000) / 10000


const ONLINE_SALE_GUARD =
  'دي فاتورة طلب متجر إلكتروني — الإلغاء والتعديل والمرتجع يتم من طلب المتجر نفسه عشان المخزون والفلوس ما يتضاعفوش'

async function nextInvoiceNo(db: Db, branchId: string, branchCode: string, type: string, prefix: string) {
  // Shop-configured prefixes (invoicePrefix/purchasePrefix/returnPrefix)
  // actually name the documents; hardcoded S/P/R only as defaults.
  const prefixKey = type === 'sale' ? 'invoicePrefix'
    : type === 'purchase' ? 'purchasePrefix'
    : type.includes('return') ? 'returnPrefix' : null
  if (prefixKey) {
    const [row] = await db.query(
      `SELECT s.value FROM settings s JOIN branches b ON b.organization_id = s.organization_id
       WHERE b.id = $1 AND s.key = $2`, [branchId, prefixKey]).catch(() => [null])
    const configured = String(row?.value || '').trim().replace(/[^A-Za-z0-9-]/g, '').slice(0, 8)
    if (configured) prefix = configured
  }
  const rows = await db.query<{ current_value: number }>(
    `INSERT INTO document_sequences(branch_id, document_type, date_key, current_value)
     VALUES ($1, $2, $3, 1)
     ON CONFLICT (branch_id, document_type, date_key)
     DO UPDATE SET current_value = document_sequences.current_value + 1
     RETURNING current_value`,
    [branchId, type, cairoDate()],
  )
  const seq = String(rows[0].current_value).padStart(4, '0')
  return `${prefix}-${branchCode}-${cairoDate().replaceAll('-', '')}-${seq}`
}

async function audit(db: Db, user: SessionUser, action: string, entity: string, entityId: string | null, after: any) {
  await db.query(
    'INSERT INTO audit_logs(organization_id, branch_id, user_id, action, entity, entity_id, after_json) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [(user as any).organization_id || null, user.branch_id, user.id, action, entity, entityId, after ? JSON.stringify(after) : null],
  )
}

// Security events (login/PIN/role/credential) land in the same audit log the
// owner already reads. Never store secrets, PINs, or raw IPs here. Best
// effort: an audit failure must not break login or a sale.
async function auditEvent(db: Db, orgId: string | null, userId: string | null,
    branchId: string | null, action: string, entityId: string | null, after: any) {
  await db.query(
    'INSERT INTO audit_logs(organization_id, branch_id, user_id, action, entity, entity_id, after_json) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [orgId, branchId, userId, action, 'security', entityId, after ? JSON.stringify(after) : null],
  ).catch(() => undefined)
}

// Atomic attempt reservation: the counter is incremented in ONE upsert
// BEFORE the secret is checked, so N parallel guesses cannot all read
// "not locked yet" and slip past the limit. Returns true when this attempt
// may proceed to verification; false when the key is (now) locked. A
// successful verification clears the key (clearAttempts).
async function reserveAttempt(db: Db, key: string, max: number, lockMinutes: number): Promise<boolean> {
  const attemptKey = createHash('sha256').update(key).digest('hex')
  const rows = await db.query(
    `INSERT INTO login_attempts(attempt_key, failed_count, locked_until)
     VALUES ($1, 1, NULL)
     ON CONFLICT (attempt_key) DO UPDATE SET
       failed_count = CASE
         WHEN login_attempts.locked_until > now() THEN login_attempts.failed_count
         WHEN login_attempts.failed_count + 1 > $2 THEN 0
         ELSE login_attempts.failed_count + 1 END,
       locked_until = CASE
         WHEN login_attempts.locked_until > now() THEN login_attempts.locked_until
         WHEN login_attempts.failed_count + 1 > $2
           THEN now() + ($3 || ' minutes')::interval
         ELSE login_attempts.locked_until END,
       updated_at = now()
     RETURNING (locked_until IS NOT NULL AND locked_until > now()) AS locked`,
    [attemptKey, max, String(lockMinutes)])
  return !rows[0]?.locked
}
async function clearAttempts(db: Db, key: string) {
  const attemptKey = createHash('sha256').update(key).digest('hex')
  await db.query('DELETE FROM login_attempts WHERE attempt_key = $1', [attemptKey])
    .catch(() => undefined)
}
// Give one reservation back after a SUCCESSFUL login: the per-IP login cap
// bounds parallel/failing attempts (scrypt cost, guessing) without locking
// a whole shop behind one NAT address at shift change, when dozens of
// legitimate logins succeed in minutes.
async function refundAttempt(db: Db, key: string) {
  const attemptKey = createHash('sha256').update(key).digest('hex')
  await db.query(
    'UPDATE login_attempts SET failed_count = GREATEST(failed_count - 1, 0) WHERE attempt_key = $1',
    [attemptKey]).catch(() => undefined)
}

// Operational-PIN check with guessing lockout, shared by shift open/close
// and manager discount approval. One counter per target user across all
// purposes, so switching screens does not multiply the guesses. MUST be
// called outside any transaction that later throws, or the counter
// increment would roll back with it.
async function verifyOperationalPin(db: Db, target: { id: string; pin_hash: string; organization_id?: string },
    pin: string, purpose: string, actor: SessionUser): Promise<void> {
  const key = `pin:${target.id}`
  if (!(await reserveAttempt(db, key, MAX_FAILED_LOGINS, LOCK_MINUTES))) {
    await auditEvent(db, target.organization_id || (actor as any).organization_id || null,
      actor.id, actor.branch_id, 'pin_locked', target.id, { purpose })
    fail('محاولات PIN كثيرة، الحساب مقفل مؤقتًا — حاول بعد قليل', 429)
  }
  if (!(await verifyPin(pin, target.pin_hash))) {
    await auditEvent(db, target.organization_id || (actor as any).organization_id || null,
      actor.id, actor.branch_id, 'pin_failed', target.id, { purpose })
    fail('PIN غير صحيح', 403)
  }
  await clearAttempts(db, key)
}

function ean13CheckDigit(first12: string) {
  const sum = first12.split('').reduce((acc, d, i) => acc + Number(d) * (i % 2 ? 3 : 1), 0)
  return String((10 - (sum % 10)) % 10)
}
async function internalBarcode(db: Db, organizationId: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const body12 = '200' + String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, '0')
    const code = body12 + ean13CheckDigit(body12)
    const rows = await db.query('SELECT id FROM product_variants WHERE organization_id = $1 AND barcode = $2 LIMIT 1', [organizationId, code])
    if (!rows.length) return code
  }
  return fail('تعذر توليد باركود داخلي فريد')
}

export function canonicalBarcode(raw: unknown): string {
  let v = String(raw ?? '').trim()
    .replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
  if (/^[\d\s-]+$/.test(v)) v = v.replace(/\D/g, '')
  else v = v.replace(/\s+/g, '').toUpperCase()
  // UPC-A (12) and EAN-13 with leading zero are the same code: store one form.
  if (/^\d{12}$/.test(v)) v = '0' + v
  return v
}
// A factory barcode may be shared by sizes/colors of the SAME product
// (scan then asks for the size). Sharing across different products is a
// conflict and names the other product instead of failing opaquely.
// Serialize barcode ownership checks per shop+code for the whole
// transaction: without it two concurrent product creates can both pass
// assertBarcodeShareable (no DB unique index since shared factory codes)
// and the same code ends up on two different products.
async function lockBarcode(tx: Db, orgId: string, barcode: string) {
  if (!barcode) return
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
    [orgId + ':barcode:' + barcode])
}
async function assertBarcodeShareable(tx: Db, orgId: string, barcode: string,
    productId: string | null) {
  if (!barcode) return
  await lockBarcode(tx, orgId, barcode)
  const rows = await tx.query(
    `SELECT v.product_id, pr.name AS product_name, v.size, v.color
     FROM product_variants v JOIN products pr ON pr.id = v.product_id
     WHERE v.organization_id = $1 AND v.barcode = $2`, [orgId, barcode])
  const other = rows.find((r: any) => r.product_id !== productId)
  if (other) fail(
    `الباركود ${barcode} مستخدم بالفعل لمنتج «${other.product_name}»${other.size ? ` مقاس ${other.size}` : ''} — الكود المشترك مسموح لمقاسات نفس المنتج بس`, 409)
}

let barcodeSchemaReady: Promise<void> | null = null
function ensureSharedBarcodeSchema(db: Db): Promise<void> {
  // One-time, idempotent: factory barcodes shared across sizes of one
  // product need the per-org unique index gone (migration 0016 mirrors
  // this for manual runs). Existing codes are canonicalized in place.
  barcodeSchemaReady ??= (async () => {
    await db.query('DROP INDEX IF EXISTS uq_variants_org_barcode')
    await db.query(`CREATE INDEX IF NOT EXISTS idx_variants_org_barcode
      ON product_variants(organization_id, barcode) WHERE barcode IS NOT NULL`)
    await db.query(`UPDATE product_variants SET barcode =
      CASE WHEN translate(barcode,'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789') ~ '^[0-9 -]+$'
        THEN regexp_replace(translate(barcode,'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789'),'[^0-9]','','g')
        ELSE upper(regexp_replace(barcode,'\\s+','','g')) END
      WHERE barcode IS NOT NULL AND barcode <> '' AND barcode NOT LIKE '\\_\\_tmp\\_%'`)
    await db.query(`UPDATE product_variants SET barcode = '0' || barcode
      WHERE barcode ~ '^[0-9]{12}$'`)
  })().catch((e) => { barcodeSchemaReady = null; throw e })
  return barcodeSchemaReady
}

// ---- shop codes -----------------------------------------------------------
// Random and unguessable: one letter from the shop name (or its Latin slug),
// a hyphen, then 6 random symbols from an unambiguous alphabet (no 0/O, 1/I),
// e.g. T-8F3K7Q. Generated once at shop creation, stable afterwards, unique
// in the database. Separate from the public store slug (/shop/<slug>).
const SHOP_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export function shopCodePrefix(organizationName: string, slug?: string): string {
  const fromName = organizationName.replace(/[^A-Za-z]/g, '')
  if (fromName) return fromName[0].toUpperCase()
  if (slug && slug !== 'default' && !slug.startsWith('store-')) {
    const fromSlug = slug.replace(/[^A-Za-z]/g, '')
    if (fromSlug) return fromSlug[0].toUpperCase()
  }
  if (slug === 'default') return 'T' // Tayba
  return 'K'
}
export function generateShopCode(prefix: string): string {
  let out = prefix + '-'
  for (let i = 0; i < 6; i++) out += SHOP_CODE_ALPHABET[randomInt(SHOP_CODE_ALPHABET.length)]
  return out
}
export function normalizeShopCode(raw: unknown): string {
  const v = String(raw || '').trim().toUpperCase().replace(/\s+/g, '')
  const bare = v.match(/^([A-Z])([A-Z2-9]{6})$/)
  return bare ? `${bare[1]}-${bare[2]}` : v
}

// ---- multi-tenant layer ---------------------------------------------------
// Every authenticated request resolves the user's organization + subscription
// first; all entity queries below are scoped by organization_id, and any
// branch/entity id coming from the client is verified to belong to that org.
interface Tenant {
  organization_id: string; organization_name: string; slug: string; shop_code: string; org_status: string
  plan_code: string; plan_name: string; sub_status: string
  trial_ends_at: any; current_period_start: any; current_period_end: any
  max_branches: number; max_users: number; max_products: number | null
  monthly_price_egp: any; features: any
  effective_status: string; writable: boolean; days_left: number | null
}
async function loadTenant(db: Db, userId: string): Promise<Tenant | null> {
  const row = (await db.query(
    `SELECT o.id AS organization_id, o.name AS organization_name, o.slug, o.shop_code, o.status AS org_status,
       s.plan_code, pl.name AS plan_name, s.status AS sub_status,
       s.trial_ends_at, s.current_period_start, s.current_period_end,
       pl.max_branches, pl.max_users, pl.max_products, pl.monthly_price_egp, pl.features
     FROM users u
     JOIN organizations o ON o.id = u.organization_id
     LEFT JOIN subscriptions s ON s.organization_id = o.id
     LEFT JOIN subscription_plans pl ON pl.code = s.plan_code
     WHERE u.id = $1`, [userId]))[0]
  if (!row) return null
  const now = Date.now()
  const trialEnd = row.trial_ends_at ? new Date(row.trial_ends_at).getTime() : null
  const periodEnd = row.current_period_end ? new Date(row.current_period_end).getTime() : null
  let effective = row.sub_status || 'expired'
  if (effective === 'trial' && trialEnd !== null && trialEnd <= now) effective = 'expired'
  if ((effective === 'active' || effective === 'cancelled') && periodEnd !== null && periodEnd <= now)
    effective = 'expired'
  const end = effective === 'trial' ? trialEnd : periodEnd
  return {
    ...row,
    max_branches: Number(row.max_branches ?? 1), max_users: Number(row.max_users ?? 1),
    max_products: row.max_products == null ? null : Number(row.max_products),
    features: row.features || {},
    effective_status: effective,
    writable: row.org_status === 'active' && ['trial', 'active'].includes(effective),
    days_left: end === null ? null : Math.max(0, Math.ceil((end - now) / 86400000)),
  }
}
// The shop code is a login secret: only admin/manager viewers get it.
// Cashiers type it at login; the API never hands it back to them.
const tenantSummary = (t: Tenant, includeShopCode = false) => ({
  organization: { id: t.organization_id, name: t.organization_name, slug: t.slug,
    ...(includeShopCode ? { shopCode: t.shop_code } : {}), status: t.org_status },
  subscription: {
    planCode: t.plan_code, planName: t.plan_name, status: t.effective_status,
    trialEndsAt: t.trial_ends_at, currentPeriodStart: t.current_period_start,
    currentPeriodEnd: t.current_period_end, daysLeft: t.days_left, writable: t.writable,
    limits: { maxBranches: t.max_branches, maxUsers: t.max_users, maxProducts: t.max_products },
    features: t.features, monthlyPriceEgp: Number(t.monthly_price_egp || 0),
  },
})
async function assertPlanLimit(db: Db, t: Tenant, kind: 'branches' | 'users' | 'products') {
  const table = kind === 'branches' ? 'branches' : kind === 'users' ? 'users' : 'products'
  const limit = kind === 'branches' ? t.max_branches : kind === 'users' ? t.max_users : t.max_products
  if (limit === null) return
  // Serialize count+insert per org/kind: two concurrent creates both used
  // to read n = limit-1 outside any lock and both insert past the plan.
  // Callers MUST invoke this inside db.tx so the xact lock covers insert.
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',
    [t.organization_id + ':plan-limit:' + kind])
  const activeFilter = kind === 'products' ? '' : ' AND active'
  const [row] = await db.query(
    `SELECT COUNT(*)::int AS n FROM ${table} WHERE organization_id = $1${activeFilter}`,
    [t.organization_id])
  if (Number(row.n) >= limit)
    throw new HttpError(
      `وصلت لحد الخطة الحالية (${kind === 'branches' ? 'الفروع' : kind === 'users' ? 'المستخدمين' : 'المنتجات'}: ${limit}). رقِّ الخطة للمتابعة.`,
      403, { code: 'PLAN_LIMIT', kind, limit, planCode: t.plan_code })
}
function assertFeature(t: Tenant, feature: string, label: string) {
  if (!t.features?.[feature])
    throw new HttpError(`ميزة ${label} غير متاحة في خطة ${t.plan_name || t.plan_code} الحالية.`,
      403, { code: 'PLAN_FEATURE', feature, planCode: t.plan_code })
}
async function resolveBranch(db: Db, user: SessionUser, organizationId: string, requested: unknown): Promise<string | null> {
  if (isUuid(requested)) {
    const branch = (await db.query(
      'SELECT id FROM branches WHERE id = $1 AND organization_id = $2 AND active',
      [requested, organizationId]))[0]
    if (!branch) fail('الفرع غير موجود في متجرك', 404)
    // The primary branch is not an implicit grant: revoking user_branches
    // must revoke it too, or the cashier keeps operating there.
    if (user.role === 'cashier') {
      const access = await db.query(
        'SELECT 1 FROM user_branches WHERE user_id = $1 AND branch_id = $2', [user.id, requested])
      if (!access.length) fail('ليس لديك صلاحية على هذا الفرع', 403)
    }
    return requested as string
  }
  if (!user.branch_id) return null
  // A disabled home branch must not silently accept writes just because
  // no branch was explicitly requested.
  const own = (await db.query(
    `SELECT id FROM branches WHERE id = $1 AND organization_id = $2 AND active
       AND ($3 <> 'cashier' OR EXISTS (
         SELECT 1 FROM user_branches ub WHERE ub.user_id = $4 AND ub.branch_id = branches.id))`,
    [user.branch_id, organizationId, user.role, user.id]))[0]
  return own ? user.branch_id : null
}
async function createTenant(db: Db, input: {
  organizationName: string; slug?: string; username: string; pin: string; password: string; name: string
  storeAddress?: string | null; storePhone?: string | null; planCode: string; trialDays?: number; platformAdmin?: boolean
}) {
  let slug = String(input.slug || '').trim().toLowerCase()
  if (slug && !/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slug))
    fail('كود المتجر (slug) يجب أن يكون حروفًا إنجليزية صغيرة وأرقامًا وشرطات')
  if (!slug) {
    const ascii = input.organizationName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    slug = ascii.length >= 3 ? ascii.slice(0, 40) : `store-${Math.random().toString(36).slice(2, 8)}`
  }
  // Make the slug unique instead of failing a signup on a derived collision;
  // an explicitly requested slug that is taken is a real conflict.
  for (let attempt = 0; ; attempt++) {
    const candidate = attempt === 0 ? slug : `${slug}-${attempt + 1}`
    const taken = await db.query('SELECT 1 FROM organizations WHERE slug = $1', [candidate])
    if (!taken.length) { slug = candidate; break }
    if (input.slug) fail('كود المتجر مستخدم بالفعل، اختر كودًا آخر', 409)
    if (attempt > 20) fail('تعذر إنشاء كود متجر فريد', 409)
  }
  // Random shop code, unique in DB; ON CONFLICT DO NOTHING + retry keeps
  // the surrounding transaction alive if a generated code ever collides.
  const prefix = shopCodePrefix(input.organizationName, input.slug ? slug : undefined)
  let org: any = null
  for (let attempt = 0; attempt < 20 && !org; attempt++) {
    org = (await db.query(
      `INSERT INTO organizations(name, slug, shop_code) VALUES ($1,$2,$3)
       ON CONFLICT (shop_code) DO NOTHING
       RETURNING id, name, slug, shop_code, status`,
      [input.organizationName, slug, generateShopCode(prefix)]))[0] || null
  }
  if (!org) fail('تعذر توليد كود محل فريد، حاول مرة أخرى', 409)
  org = { ...org, shopCode: org.shop_code }
  const isTrial = input.planCode !== 'legacy'
  await db.query(
    `INSERT INTO subscriptions(organization_id, plan_code, status, trial_ends_at, current_period_start)
     VALUES ($1,$2,$3, CASE WHEN $3 = 'trial' THEN now() + ($4 || ' days')::interval END, now())`,
    [org.id, input.planCode, isTrial ? 'trial' : 'active', String(input.trialDays ?? 14)])
  await db.query('INSERT INTO organization_onboarding(organization_id) VALUES ($1)', [org.id])
  const branch = (await db.query(
    `INSERT INTO branches(organization_id, code, name, address, phone) VALUES ($1,'MAIN',$2,$3,$4) RETURNING id`,
    [org.id, input.organizationName, input.storeAddress || null, input.storePhone || null]))[0]
  await db.query(
    `INSERT INTO warehouses(organization_id, branch_id, name, priority) VALUES ($1,$2,$3,10)`,
    [org.id, branch.id, input.organizationName])
  const user = (await db.query(
    `INSERT INTO users(organization_id, username, pin_hash, password_hash, name, role, branch_id, platform_admin)
     VALUES ($1,$2,$3,$4,$5,'admin',$6,$7) RETURNING id, username, name, role, branch_id, organization_id, platform_admin`,
    [org.id, input.username, await hashPin(input.pin), await hashSecret(input.password), input.name, branch.id, Boolean(input.platformAdmin)]))[0]
  await db.query(
    'INSERT INTO user_branches(organization_id, user_id, branch_id) VALUES ($1,$2,$3)',
    [org.id, user.id, branch.id])
  await db.query(
    `INSERT INTO settings(organization_id, key, value) VALUES ($1,'storeName',$2),($1,'currency','EGP')
     ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [org.id, input.organizationName])
  return { organization: org, branch, user }
}

const SENSITIVE_KEY = /(pin|password|passwd|secret|token|api[_-]?key|authorization|credential|phone|email|address|customer|balance)/i
function sanitizeClientText(text: unknown, maxLen = 500): string {
  let out = String(text ?? '')
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [redacted]')
  out = out.replace(/\b(password|passwd|pin|token|secret|api[_-]?key|authorization)\b\s*[:=]\s*\S+/gi, '$1=[redacted]')
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
  out = out.replace(/\+?\d[\d\s-]{6,}\d/g, '[number]')
  out = out.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/g, '$1?[redacted]')
  out = out.replace(/([?&](?:token|key|secret|pin|password)=)[^&\s]*/gi, '$1[redacted]')
  return out.length > maxLen ? out.slice(0, maxLen) + '…' : out
}
function sanitizeClientContext(context: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  if (!context || typeof context !== 'object' || Array.isArray(context)) return out
  for (const [key, value] of Object.entries(context as Record<string, unknown>).slice(0, 20)) {
    if (SENSITIVE_KEY.test(key) || key.length > 64) continue
    if (typeof value === 'string') out[key] = sanitizeClientText(value, 200)
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value
  }
  return out
}

// ---- online storefront (per shop, /shop/<slug>) --------------------------
// Public catalog + orders. Prices/stock always come from the database.
// Placing an order reserves stock immediately (deducted in the same
// transaction, allocations recorded per branch) so POS and web can never
// sell the same piece; cancelling returns the exact allocations.
const ONLINE_ORDER_NEXT: Record<string, string[]> = {
  new: ['confirmed', 'cancelled'],
  confirmed: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['shipped', 'delivered', 'cancelled'],
  shipped: ['delivered', 'cancelled'],
  // Delivered can come back as a return (restock + void linked sale);
  // «تم التنفيذ» itself stays terminal for every other move.
  delivered: ['returned'], cancelled: [], returned: [],
}
/** Unconfirmed reservations hold stock for this long, then auto-cancel. */
export const ONLINE_RESERVATION_HOURS = 48
export const ONLINE_ORDER_RATE = {
  perPhonePerHour: 3, perIpPerHour: 10, activePerPhone: 3,
  maxPiecesPerOrder: 60, maxPiecesPerVariant: 30,
}
export function normalizeShopDomain(raw: unknown): string {
  let d = String(raw || '').trim().toLowerCase()
  d = d.replace(/^https?:\/\//, '').split('/')[0].split(':')[0].replace(/\.$/, '')
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d) ? d : ''
}
const escapeHtml = (v: unknown) => String(v ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;')

async function onlineStoreSettings(db: Db, orgId: string) {
  const rows = await db.query(
    `SELECT key, value FROM settings WHERE organization_id = $1
       AND (key LIKE 'online%' OR key IN ('vatEnabled','vatRate','vatInclusive'))`, [orgId])
  const raw: Record<string, string> = {}
  for (const r of rows) raw[r.key] = r.value
  const bool = (v: any, fallback: boolean) =>
    v === undefined || v === '' ? fallback : String(v).trim().toLowerCase() === 'true'
  // A fee typed with Arabic digits or a decimal comma («٥٠» / «50,5») is
  // still a fee: reading it as 0 turned it into «calculated on confirm».
  const num = (v: any) => {
    const n = parseSettingNumber(v)
    return n !== null && n > 0 ? money(n) : 0
  }
  const vatRate = parseSettingNumber(raw.vatRate) ?? NaN
  return {
    enabled: bool(raw.onlineStoreEnabled, true),
    tagline: String(raw.onlineStoreTagline || '').trim(),
    deliveryFee: num(raw.onlineDeliveryFee),
    freeDeliveryAbove: num(raw.onlineFreeDeliveryAbove),
    deliveryEnabled: bool(raw.onlineDeliveryEnabled, true),
    pickupEnabled: bool(raw.onlinePickupEnabled, true),
    whatsapp: String(raw.onlineWhatsapp || '').trim(),
    image: String(raw.onlineStoreImage || '').trim(),
    domain: normalizeShopDomain(raw.onlineStoreDomain),
    // The shop's VAT rule applies to store orders exactly like POS sales;
    // the storefront needs it to show the same total the server charges.
    vatEnabled: bool(raw.vatEnabled, false),
    vatRate: Number.isFinite(vatRate) && vatRate > 0 && vatRate <= 100 ? vatRate : 0,
    vatInclusive: bool(raw.vatInclusive, false),
  }
}
const onlineOrderTaxSchemaReady = new WeakMap<Db, Promise<void>>()
function ensureOnlineOrderTaxSchema(db: Db): Promise<void> {
  // One-time per database, idempotent (migration 0017 mirrors this for
  // manual runs): orders snapshot their VAT so delivery records the tax.
  let ready = onlineOrderTaxSchemaReady.get(db)
  if (!ready) {
    ready = (async () => {
      await db.query('ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_rate numeric')
      await db.query('ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_amount numeric NOT NULL DEFAULT 0')
      await db.query('ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_inclusive boolean NOT NULL DEFAULT false')
    })().catch((e) => { onlineOrderTaxSchemaReady.delete(db); throw e })
    onlineOrderTaxSchemaReady.set(db, ready)
  }
  return ready
}
const expenseIdempotencySchemaReady = new WeakMap<Db, Promise<void>>()
function ensureExpenseIdempotencySchema(db: Db): Promise<void> {
  // One-time per database, idempotent (migration 0019 mirrors this for
  // manual runs): expenses carry a client idempotency key so a
  // double-submit / lost-response retry cannot post the expense twice.
  let ready = expenseIdempotencySchemaReady.get(db)
  if (!ready) {
    ready = (async () => {
      await db.query('ALTER TABLE expenses ADD COLUMN IF NOT EXISTS idempotency_key text')
      await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_expenses_org_idempotency
        ON expenses(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL`)
    })().catch((e) => { expenseIdempotencySchemaReady.delete(db); throw e })
    expenseIdempotencySchemaReady.set(db, ready)
  }
  return ready
}
async function publicShop(db: Db, slug: string) {
  const org = (await db.query(
    `SELECT o.id, o.name, o.slug, o.status,
       s.status AS sub_status, s.trial_ends_at, s.current_period_end
     FROM organizations o LEFT JOIN subscriptions s ON s.organization_id = o.id
     WHERE o.slug = $1`, [slug]))[0]
  if (!org) fail('المتجر غير موجود', 404)
  const now = Date.now()
  const subOk = !org.sub_status || ['trial', 'active'].includes(org.sub_status)
    && (!org.trial_ends_at || org.sub_status !== 'trial' || new Date(org.trial_ends_at).getTime() > now)
    && (!org.current_period_end || new Date(org.current_period_end).getTime() > now)
  const settings = await onlineStoreSettings(db, org.id)
  const shopSettings = await db.query(
    `SELECT key, value FROM settings WHERE organization_id = $1
       AND key IN ('storeName','storePhone','storeAddress','currency')`, [org.id])
  const meta: Record<string, string> = {}
  for (const r of shopSettings) meta[r.key] = r.value
  const branches = await db.query(
    'SELECT id, name, address, phone FROM branches WHERE organization_id = $1 AND active ORDER BY code', [org.id])
  return {
    org, settings, branches,
    open: org.status === 'active' && subOk && settings.enabled,
    store: {
      name: meta.storeName || org.name, slug: org.slug,
      phone: meta.storePhone || branches[0]?.phone || null,
      address: meta.storeAddress || branches[0]?.address || null,
      currency: meta.currency || 'EGP',
      image: settings.image || null, domain: settings.domain || null,
    },
  }
}
// Opaque pickup-branch handle for the public storefront: guests pick a
// branch by name without the payload exposing raw branch ids.
export function pickupBranchKey(orgId: string, branchId: string): string {
  return createHash('sha256').update(`pickup:${orgId}:${branchId}`).digest('hex').slice(0, 24)
}
// Guest-facing order response: whitelist only what the buyer needs to
// confirm their order — no internal ids, allocations, costs, IP hash or
// idempotency key (the admin order view keeps the full shape).
function publicOnlineOrderJson(full: any) {
  if (!full) return full
  return {
    orderNo: full.orderNo ?? full.order_no, status: full.status,
    fulfillment: full.fulfillment,
    customerName: full.customerName ?? full.customer_name,
    customerPhone: full.customerPhone ?? full.customer_phone,
    city: full.city ?? null, address: full.address ?? null, notes: full.notes ?? null,
    subtotal: full.subtotal, deliveryFee: full.deliveryFee, total: full.total,
    taxRate: Number(full.taxRate ?? full.tax_rate ?? 0),
    taxAmount: money(full.taxAmount ?? full.tax_amount ?? 0),
    taxInclusive: Boolean(full.taxInclusive ?? full.tax_inclusive),
    pickupBranchName: full.pickupBranchName ?? null,
    reservationExpiresAt: full.reservationExpiresAt ?? null,
    createdAt: full.createdAt ?? full.created_at,
    items: (full.items || []).map((i: any) => ({
      productName: i.productName, size: i.size, color: i.color,
      quantity: i.quantity, unitPrice: i.unitPrice, total: i.total,
    })),
  }
}
function onlineOrderJson(row: any, items: any[] = [], allocations: any[] = []) {
  return {
    ...aliasRow(row),
    subtotal: money(row.subtotal), deliveryFee: money(row.delivery_fee), total: money(row.total),
    taxRate: Number(row.tax_rate || 0), taxAmount: money(row.tax_amount || 0),
    taxInclusive: Boolean(row.tax_inclusive),
    stockReserved: Boolean(row.stock_reserved),
    saleId: row.sale_id || null, saleInvoiceNo: row.sale_invoice_no || null,
    pickupBranchId: row.pickup_branch_id || null,
    pickupBranchName: row.pickup_branch_name || null,
    reservationExpiresAt: row.reservation_expires_at || null,
    cancelReason: row.cancel_reason || null, returnedAt: row.returned_at || null,
    allocations: allocations.map((a: any) => ({
      branchId: a.branch_id, branchName: a.branch_name,
      warehouseId: a.warehouse_id || null, warehouseName: a.warehouse_name || null,
      variantId: a.variant_id, productName: a.product_name, quantity: Number(a.quantity),
    })),
    items: items.map((i: any) => ({
      id: i.id, variantId: i.variant_id, productName: i.product_name,
      size: i.size, color: i.color, quantity: Number(i.quantity),
      unitPrice: money(i.unit_price), total: money(i.total),
    })),
  }
}
async function onlineOrderWithItems(db: Db, orderId: string) {
  const row = (await db.query(
    `SELECT o.*, b.name AS branch_name, pb.name AS pickup_branch_name,
       s.invoice_no AS sale_invoice_no
     FROM online_orders o
     LEFT JOIN branches b ON b.id = o.branch_id
     LEFT JOIN branches pb ON pb.id = o.pickup_branch_id
     LEFT JOIN sales s ON s.id = o.sale_id
     WHERE o.id = $1`, [orderId]))[0]
  if (!row) return null
  const items = await db.query(
    'SELECT * FROM online_order_items WHERE order_id = $1 ORDER BY product_name, size, color', [orderId])
  const allocations = await db.query(
    `SELECT a.branch_id, br.name AS branch_name, a.warehouse_id,
       w.name AS warehouse_name, a.variant_id,
       i.product_name, a.quantity
     FROM online_order_allocations a
     JOIN branches br ON br.id = a.branch_id
     LEFT JOIN warehouses w ON w.id = a.warehouse_id
     JOIN online_order_items i ON i.id = a.order_item_id
     WHERE a.order_id = $1 ORDER BY br.name, i.product_name`, [orderId])
  return onlineOrderJson(row, items, allocations)
}

/** Return every reserved piece to the branch it came from. */
async function restockOnlineOrder(tx: Db, order: any, userId: string | null, movementType: string) {
  const allocations = await tx.query(
    'SELECT * FROM online_order_allocations WHERE order_id = $1', [order.id])
  for (const a of allocations) {
    // The reservation returns to the exact warehouse it came from.
    const wh = a.warehouse_id
      ? { id: a.warehouse_id }
      : await branchWarehouse(tx, order.organization_id, a.branch_id)
    await adjustWarehouseStock(tx, { branchId: a.branch_id, warehouseId: wh.id,
      variantId: a.variant_id, delta: Number(a.quantity),
      reservedDelta: -Number(a.quantity) })
    await stockMovement(tx, { orgId: order.organization_id, branchId: a.branch_id,
      warehouseId: wh.id, variantId: a.variant_id, type: movementType,
      quantity: Number(a.quantity), referenceType: 'online_order',
      referenceId: order.id, userId })
  }
}

/** Item 17: unconfirmed reservations expire — stock comes back on its own
 *  instead of being held forever by a fake/abandoned order. Swept by cron
 *  (/cron/expire-reservations, piggybacked on the Drive-backup cron) and
 *  on the order-placement write path — never on catalog/admin reads, where
 *  it used to tax every visitor for someone else's abandoned cart. Each
 *  order expires in its own locked transaction. */
async function expireStaleOnlineOrders(db: Db, orgId: string): Promise<number> {
  const stale = await db.query(
    `SELECT id FROM online_orders
      WHERE organization_id = $1 AND status = 'new' AND stock_reserved
        AND reservation_expires_at IS NOT NULL AND reservation_expires_at < now()
      ORDER BY reservation_expires_at LIMIT 50`, [orgId])
  let expired = 0
  for (const { id } of stale) {
    const done = await db.tx(async (tx) => {
      const order = (await tx.query(
        'SELECT * FROM online_orders WHERE id = $1 FOR UPDATE', [id]))[0]
      if (!order || order.status !== 'new' || !order.stock_reserved
        || !order.reservation_expires_at
        || new Date(order.reservation_expires_at).getTime() >= Date.now()) return false
      await restockOnlineOrder(tx, order, null, 'ONLINE_ORDER_CANCEL')
      await tx.query(
        `UPDATE online_orders SET status = 'cancelled', stock_reserved = false,
           cancel_reason = 'انتهت مدة الحجز من غير تأكيد', updated_at = now()
         WHERE id = $1`, [id])
      return true
    })
    if (done) expired++
  }
  return expired
}

/** Cron sweep across every shop with a stale reservation. */
async function expireAllStaleOnlineOrders(db: Db): Promise<{ shops: number, expired: number }> {
  const orgs = await db.query(
    `SELECT DISTINCT organization_id FROM online_orders
      WHERE status = 'new' AND stock_reserved
        AND reservation_expires_at IS NOT NULL AND reservation_expires_at < now()
      LIMIT 200`)
  let expired = 0
  for (const row of orgs) expired += await expireStaleOnlineOrders(db, row.organization_id)
  return { shops: orgs.length, expired }
}

/** «تم التنفيذ» records a real sale exactly once — revenue, COGS (profit)
 *  and cash all land in the books, with NO second stock deduction (stock
 *  was already reserved at order time). Delivery fee rides in total above
 *  subtotal (delivery_fee column) so PnL counts it as income. Unified from
 *  the accounts + store-customers fixes: online source/fee columns, pickup
 *  branch, treasury entry, and a cash sale_payments allocation so payment
 *  reports see it. Idempotent via sale_id / online_order_id / key. */
async function recordOnlineOrderSale(tx: Db, order: any, user: SessionUser) {
  const existing = (await tx.query(
    `SELECT * FROM sales WHERE online_order_id = $1 OR id = $2
       OR idempotency_key = $3 LIMIT 1`,
    [order.id, order.sale_id || null, `online-order:${order.id}`]))[0]
  if (existing) {
    if (!order.sale_id)
      await tx.query('UPDATE online_orders SET sale_id = $2, updated_at = now() WHERE id = $1',
        [order.id, existing.id])
    return existing
  }
  const orgId = order.organization_id
  const allocBranch = (await tx.query(
    'SELECT branch_id FROM online_order_allocations WHERE order_id = $1 ORDER BY quantity DESC LIMIT 1',
    [order.id]))[0]?.branch_id
  const branchId = order.pickup_branch_id || order.branch_id || allocBranch
    || (await tx.query(
      `SELECT id FROM branches WHERE organization_id = $1 AND active ORDER BY code LIMIT 1`,
      [orgId]))[0]?.id
  if (!branchId) fail('طلب المتجر مش مربوط بفرع، اربطه بفرع الأول', 409)
  const branch = (await tx.query(
    'SELECT code FROM branches WHERE id = $1 AND organization_id = $2', [branchId, orgId]))[0]
  if (!branch) fail('فرع طلب المتجر غير موجود', 409)
  const session = (await tx.query(
    `SELECT id FROM register_sessions
      WHERE user_id = $1 AND branch_id = $2 AND status = 'open'
      ORDER BY opened_at DESC LIMIT 1`, [user.id, branchId]))[0]
  const invoiceNo = await nextInvoiceNo(tx, branchId, branch.code || 'MAIN', 'online_sale', 'ONL')
  const fee = money(order.delivery_fee)
  const sale = (await tx.query(
    `INSERT INTO sales(organization_id, branch_id, invoice_no, user_id, customer_id,
       register_session_id, subtotal, discount, tax_rate, tax_amount, tax_inclusive,
       total, paid, change_amount, payment_method, notes, idempotency_key, status,
       legacy_date, source, delivery_fee, online_order_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$14,$15,$16,$8,$8,0,'cash',$9,$10,'completed',$11,'online',$12,$13)
     RETURNING *`,
    [orgId, branchId, invoiceNo, user.id, order.customer_id || null,
     session?.id || null, money(order.subtotal), money(order.total),
     `طلب متجر إلكتروني ${order.order_no}${fee > 0 ? ` (شامل توصيل ${fee})` : ''}`,
     `online-order:${order.id}`, cairoDate(), fee, order.id,
     Number(order.tax_rate || 0), money(order.tax_amount || 0),
     Boolean(order.tax_inclusive)]))[0]
  const items = await tx.query(
    'SELECT * FROM online_order_items WHERE order_id = $1', [order.id])
  for (const i of items) {
    // Sale lines inherit the exact warehouse allocations reserved at
    // order time, so each warehouse's daily sales/capital stay true.
    const allocs = await tx.query(
      'SELECT * FROM online_order_allocations WHERE order_item_id = $1 ORDER BY quantity DESC',
      [i.id])
    if (!allocs.length) {
      const wh = await branchWarehouse(tx, orgId, branchId)
      await tx.query(
        `INSERT INTO sale_items(sale_id, variant_id, warehouse_id, quantity, unit_price, unit_cost, total)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [sale.id, i.variant_id, wh.id, Number(i.quantity), money(i.unit_price),
         cost4(i.unit_cost), money(i.total)])
      continue
    }
    const shares = splitLineTotal(money(i.total),
      allocs.map((a: any) => ({ qty: Number(a.quantity) })), Number(i.quantity))
    for (let idx = 0; idx < allocs.length; idx++) {
      const a = allocs[idx]
      const whId = a.warehouse_id
        || (await branchWarehouse(tx, orgId, a.branch_id)).id
      await tx.query(
        `INSERT INTO sale_items(sale_id, variant_id, warehouse_id, quantity, unit_price, unit_cost, total)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [sale.id, i.variant_id, whId, Number(a.quantity), money(i.unit_price),
         cost4(i.unit_cost), shares[idx]])
      // Reservation is fulfilled: clear the reserved counter (quantity
      // was already deducted when the order was placed).
      await tx.query(
        `UPDATE warehouse_inventory SET reserved = GREATEST(0, reserved - $3), updated_at = now()
         WHERE warehouse_id = $1 AND variant_id = $2`,
        [whId, i.variant_id, Number(a.quantity)])
    }
  }
  if (money(order.total) > 0)
    await insertSalePayments(tx, orgId, branchId, sale.id,
      [{ method: 'cash', amount: money(order.total) }])
  await treasuryEntry(tx, {
    orgId, branchId, sessionId: session?.id || null, userId: user.id,
    type: 'ONLINE_ORDER', refType: 'online_order', refId: order.id,
    amountIn: money(order.total),
    note: `تحصيل طلب متجر ${order.order_no} عند الاستلام — فاتورة ${invoiceNo}`,
  })
  await tx.query('UPDATE online_orders SET sale_id = $2, updated_at = now() WHERE id = $1',
    [order.id, sale.id])
  return sale
}

/** Undo a delivered order: void its linked sale and take the cash back out.
 *  Stock restock is the caller's job (allocations). */
async function voidOnlineOrderSale(tx: Db, order: any, user: SessionUser) {
  if (!order.sale_id) return
  const sale = (await tx.query(
    `UPDATE sales SET status = 'voided', void_reason = $2
      WHERE id = $1 AND status = 'completed' RETURNING *`,
    [order.sale_id, `مرتجع طلب متجر ${order.order_no}`]))[0]
  if (!sale) return
  const session = (await tx.query(
    `SELECT id FROM register_sessions
      WHERE user_id = $1 AND branch_id = $2 AND status = 'open'
      ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`, [user.id, sale.branch_id]))[0]
  await tx.query(
    `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id,
       entry_type, reference_type, reference_id, amount_out, note, account)
     VALUES ($1,$2,$3,$4,'SALE_RETURN','online_order',$5,$6,$7,$8)`,
    [order.organization_id, sale.branch_id, session?.id || sale.register_session_id || null,
     user.id, order.id, money(sale.total), `رد قيمة مرتجع طلب متجر ${order.order_no}`,
     (session?.id || sale.register_session_id) ? 'drawer' : 'treasury'])
}


// ---- shop share preview + custom domain -----------------------------------
// WhatsApp/Facebook crawlers read the static HTML only (no JS), so the SPA
// shell title "KAYAN" is what used to show when a shop link was sent. The
// /shop/<slug> route (and a shop's own domain root) is therefore served by
// this function: same app shell, but title/OG tags built from the shop's
// own name, tagline and image, plus the slug injected for the client.
async function fetchShell(origin: string): Promise<string | null> {
  try {
    const r = await fetch(`${origin}/index.html`, { headers: { accept: 'text/html' }, signal: AbortSignal.timeout(2500) })
    if (!r.ok) return null
    const text = await r.text()
    return text.includes('id="root"') ? text : null
  } catch { return null }
}
const FALLBACK_SHELL = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>KAYAN — كيان | Retail System</title></head>
<body><div id="root"></div></body></html>`

export async function shopShareHtml(db: Db, slug: string, origin: string, canonical: string): Promise<Response> {
  let shop: Awaited<ReturnType<typeof publicShop>> | null = null
  try { shop = await publicShop(db, slug) } catch { shop = null }
  const name = shop?.store.name || 'متجر إلكتروني'
  const title = shop ? `${name} — متجر إلكتروني` : 'المتجر غير موجود'
  const description = shop
    ? (shop.settings.tagline || `اطلب من ${name} أونلاين والدفع عند الاستلام${shop.store.address ? ` · ${shop.store.address}` : ''}`)
    : 'الرابط ده مش مربوط بمتجر شغال حاليًا.'
  let image = shop?.settings.image && /^https:\/\//i.test(shop.settings.image) ? shop.settings.image : ''
  if (!image && shop) {
    const [row] = await db.query(
      `SELECT image FROM products WHERE organization_id = $1 AND online_visible
         AND image LIKE 'https://%' ORDER BY updated_at DESC LIMIT 1`, [shop.org.id])
    image = row?.image || ''
  }
  if (!image) image = `${origin}/icons/icon-512.png`
  const tags = [
    `<meta name="description" content="${escapeHtml(description)}" />`,
    `<link rel="canonical" href="${escapeHtml(canonical)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${escapeHtml(name)}" />`,
    `<meta property="og:title" content="${escapeHtml(title)}" />`,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
    `<meta property="og:url" content="${escapeHtml(canonical)}" />`,
    `<meta property="og:image" content="${escapeHtml(image)}" />`,
    `<meta property="og:locale" content="ar_EG" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escapeHtml(title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(image)}" />`,
    `<meta name="apple-mobile-web-app-title" content="${escapeHtml(name)}" />`,
    // Meta tag, not an inline script: CSP script-src 'self' would block the
    // script, and the client reads this meta instead (App.tsx).
    shop ? `<meta name="kayan-shop-slug" content="${escapeHtml(shop.store.slug)}" />` : '',
  ].join('\n    ')
  let html = (await fetchShell(origin)) || FALLBACK_SHELL
  html = html
    .replace(/<title>[^<]*<\/title>/i, `<title>${escapeHtml(title)}</title>`)
    .replace(/<meta name="description"[^>]*>/i, '')
    .replace(/<meta (?:property="og:[^"]*"|name="twitter:[^"]*"|name="apple-mobile-web-app-title")[^>]*>/gi, '')
    .replace(/<link rel="canonical"[^>]*>/i, '')
    .replace('</head>', `    ${tags}\n  </head>`)
  return new Response(html, {
    status: shop ? 200 : 404,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
      ...SECURITY_HEADERS,
    },
  })
}
async function shopSlugForHost(db: Db, host: string): Promise<string | null> {
  const domain = normalizeShopDomain(host)
  if (!domain) return null
  const bare = domain.replace(/^www\./, '')
  const rows = await db.query(
    `SELECT o.slug, s.value AS domain FROM settings s
     JOIN organizations o ON o.id = s.organization_id
     WHERE s.key = 'onlineStoreDomain' AND s.value <> ''`)
  const hit = rows.find((r: any) => normalizeShopDomain(r.domain).replace(/^www\./, '') === bare)
  return hit?.slug || null
}


// ---- accounts helpers (items 11-16) --------------------------------------
// Tax settings are the shop's own: vatEnabled / vatRate / vatInclusive.
// Inclusive prices already contain the tax (extract it for reporting);
// exclusive prices get it added on top. Either way tax_amount is stored
// on the document instead of being forced to zero in the cloud.
async function taxSettings(db: Db, orgId: string) {
  const rows = await db.query(
    `SELECT key, value FROM settings WHERE organization_id = $1
       AND key IN ('vatEnabled','vatRate','vatInclusive')`, [orgId])
  const raw: Record<string, string> = {}
  for (const r of rows) raw[r.key] = r.value
  const rate = Number(raw.vatRate)
  return {
    enabled: String(raw.vatEnabled) === 'true',
    rate: Number.isFinite(rate) && rate > 0 && rate <= 100 ? rate : 0,
    inclusive: String(raw.vatInclusive) === 'true',
  }
}
export const MAX_REPORT_PERIOD_DAYS = 366
export function assertValidPeriod(from: string, to: string, maxDays = MAX_REPORT_PERIOD_DAYS) {
  if (!isValidDateOnly(from) || !isValidDateOnly(to)) fail('تاريخ الفترة غير صالح')
  if (from > to) fail('تاريخ بداية الفترة بعد تاريخ نهايتها — راجع الفترة')
  // Daily-trend reports generate one row per day: an unbounded period
  // (0001..9999) is a self-inflicted DoS, not a report.
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1
  if (days > maxDays)
    fail(`فترة التقرير أطول من الحد الأقصى (${maxDays} يوم) — قسّمها على فترات أصغر`)
}
export function normalizeArabicText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    .replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[إأآا]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .toLowerCase().replace(/\s+/g, ' ').trim()
}
// SQL twin of normalizeArabicText for search columns, so «بيجامه» finds
// «بيجامة» and «حريمى» finds «حريمي» in catalog/orders/customers alike.
// The query side is normalized in JS and LIKE-escaped: a bare «%»/«_»
// search matches literally instead of enumerating everything (scenario4).
const arabicSearchSql = (col: string) =>
  `lower(translate(regexp_replace(COALESCE(${col},''), '[\u064B-\u0652\u0640]', '', 'g'),`
  + ` 'إأآةىؤئ٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', 'اااهيوي01234567890123456789'))`
const arabicLikePattern = (raw: unknown) => {
  const q = normalizeArabicText(raw)
  return q ? '%' + escapeLike(q) + '%' : ''
}
export function addMonthsClamped(base: Date, months: number): Date {
  const d = new Date(base)
  const day = d.getDate()
  d.setDate(1)
  d.setMonth(d.getMonth() + months)
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
  d.setDate(Math.min(day, lastDay))
  return d
}
function computeTax(net: number, rate: number, inclusive: boolean) {
  if (!(rate > 0) || net <= 0) return { taxAmount: 0, total: money(net) }
  if (inclusive) return { taxAmount: money(net - net / (1 + rate / 100)), total: money(net) }
  const taxAmount = money(net * rate / 100)
  return { taxAmount, total: money(net + taxAmount) }
}

// Allocate a supplier payment to open purchase invoices, oldest due first
// (a preferred invoice, when given, is settled first). purchases.paid is
// maintained from allocations so "remaining" and due alerts stay truthful
// after an independent payment — the payment is no longer free-floating.
async function allocateSupplierPayment(tx: Db, orgId: string, supplierId: string,
    paymentId: string, amount: number, preferredPurchaseId?: string | null) {
  let remaining = money(amount)
  const allocations: Array<{ purchaseId: string; invoiceNo: string; amount: number }> = []
  if (remaining <= 0) return allocations
  const open = await tx.query(
    `SELECT id, invoice_no, total, paid, COALESCE(returned_amount,0) AS returned_amount
     FROM purchases
     WHERE supplier_id = $1 AND organization_id = $2 AND status = 'completed'
       AND total - COALESCE(returned_amount,0) - paid > 0.005
     ORDER BY (id = $3) DESC, due_date NULLS LAST, created_at
     FOR UPDATE`, [supplierId, orgId, preferredPurchaseId || null])
  for (const inv of open) {
    if (remaining <= 0) break
    const room = money(Number(inv.total) - Number(inv.returned_amount) - Number(inv.paid))
    if (room <= 0) continue
    const take = money(Math.min(remaining, room))
    await tx.query(
      `INSERT INTO supplier_payment_allocations(organization_id, supplier_payment_id, purchase_id, amount)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (supplier_payment_id, purchase_id)
       DO UPDATE SET amount = supplier_payment_allocations.amount + EXCLUDED.amount`,
      [orgId, paymentId, inv.id, take])
    await tx.query('UPDATE purchases SET paid = paid + $2 WHERE id = $1', [inv.id, take])
    allocations.push({ purchaseId: inv.id, invoiceNo: inv.invoice_no, amount: take })
    remaining = money(remaining - take)
  }
  return allocations
}

// Allocate a customer payment to open sales, oldest first (a preferred
// sale, when given, settles first). sales.paid stays the initial tender;
// allocations carry later settlements so voiding a sale knows exactly
// what was collected toward it and what is still owed — the old
// free-floating payment left a trapped negative balance on void.
async function allocateCustomerPayment(tx: Db, orgId: string, customerId: string,
    paymentId: string, amount: number, preferredSaleId?: string | null) {
  let remaining = money(amount)
  const allocations: Array<{ saleId: string; invoiceNo: string; amount: number }> = []
  if (remaining <= 0) return allocations
  const open = await tx.query(
    `SELECT s.id, s.invoice_no, s.total, s.paid,
       COALESCE((SELECT SUM(a.amount) FROM customer_payment_allocations a
                 JOIN customer_payments cp ON cp.id = a.customer_payment_id
                 WHERE a.sale_id = s.id AND cp.status = 'completed'),0) AS allocated,
       COALESCE((SELECT SUM(sr.total) FROM sale_returns sr
                 WHERE sr.sale_id = s.id AND sr.status = 'completed'),0) AS returned
     FROM sales s
     WHERE s.customer_id = $1 AND s.organization_id = $2 AND s.status = 'completed'
     ORDER BY (s.id = $3) DESC, s.created_at
     FOR UPDATE OF s`, [customerId, orgId, preferredSaleId || null])
  for (const inv of open) {
    if (remaining <= 0) break
    const room = money(Number(inv.total) - Number(inv.returned || 0) - Number(inv.paid || 0) - Number(inv.allocated || 0))
    if (room <= 0) continue
    const take = money(Math.min(remaining, room))
    await tx.query(
      `INSERT INTO customer_payment_allocations(organization_id, customer_payment_id, sale_id, amount)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (customer_payment_id, sale_id)
       DO UPDATE SET amount = customer_payment_allocations.amount + EXCLUDED.amount`,
      [orgId, paymentId, inv.id, take])
    allocations.push({ saleId: inv.id, invoiceNo: inv.invoice_no, amount: take })
    remaining = money(remaining - take)
  }
  return allocations
}

// Cash-out guard: spending more than the drawer/treasury actually holds
// used to sail through and leave a negative treasury with no warning.
// Cashiers never reach these endpoints (manager-only); a manager/admin
// gets a clear 409 with the available balance and must explicitly
// confirm the overdraft, which is then audited with the shortfall.
async function assertCashAvailable(tx: Db, e: {
  orgId: string; branchId: string; sessionId?: string | null
  amount: number; confirmOverdraft?: unknown
}): Promise<{ available: number; overdraft: number }> {
  let available: number
  if (e.sessionId) {
    const [row] = await tx.query(
      `SELECT rs.opening_float + COALESCE((SELECT SUM(cl.amount_in - cl.amount_out)
              FROM cash_ledger cl WHERE cl.register_session_id = rs.id),0) AS available
       FROM register_sessions rs WHERE rs.id = $1 FOR UPDATE`, [e.sessionId])
    available = money(row?.available || 0)
  } else {
    // Serialize treasury spends per branch so two concurrent payouts
    // cannot both pass against the same balance.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
      [e.orgId + ':treasury:' + e.branchId])
    const [row] = await tx.query(
      `SELECT COALESCE(SUM(amount_in - amount_out),0) AS available
       FROM cash_ledger
       WHERE organization_id = $1 AND branch_id = $2 AND account <> 'drawer'`,
      [e.orgId, e.branchId])
    available = money(row?.available || 0)
  }
  const overdraft = money(Math.max(0, e.amount - available))
  if (overdraft > 0 && e.confirmOverdraft !== true) {
    throw new HttpError(
      `المبلغ أكبر من رصيد ${e.sessionId ? 'الدرج' : 'الخزنة'} المتاح (${available}) — الصرف هيخلي الرصيد سالب بمقدار ${overdraft}. أكّد الصرف رغم كده لو ده مقصود.`,
      409, { code: 'CASH_OVERDRAFT_CONFIRM', available, amount: e.amount, overdraft })
  }
  return { available, overdraft }
}

// Reverse the weighted-average cost effect of removing purchased units
// (purchase void / partial purchase return). Stock must already be
// decremented. Clamped at zero: fungible units sold in between can make
// the exact reversal unknowable, never negative.
async function reverseAverageCost(tx: Db, orgId: string, variantId: string,
    qtyRemoved: number, effectiveUnitCost: number,
    removedValue = qtyRemoved * effectiveUnitCost) {
  if (qtyRemoved <= 0) return
  const [row] = await tx.query(
    `SELECT v.cost_price,
       COALESCE((SELECT SUM(bi.quantity) FROM branch_inventory bi
                 JOIN branches br ON br.id = bi.branch_id
                 WHERE bi.variant_id = v.id AND br.organization_id = $2),0) AS qty_after
     FROM product_variants v WHERE v.id = $1 AND v.organization_id = $2 FOR UPDATE`,
    [variantId, orgId])
  if (!row) return
  const qtyAfter = Number(row.qty_after || 0)
  const current = Number(row.cost_price || 0)
  if (qtyAfter <= 0) return // keep last known cost for the next purchase
  // removedValue is the exact value leaving (aggregated across duplicate
  // lines by the caller): reversing line-by-line rounded the average
  // mid-way and drifted the restored cost by a piastre per piece.
  const next = Math.max(0, cost4(((qtyAfter + qtyRemoved) * current
    - removedValue) / qtyAfter))
  await tx.query('UPDATE product_variants SET cost_price = $2, updated_at = now() WHERE id = $1',
    [variantId, next])
}


// Drawer sweep on shift close (migration 0021): the seller chooses to
// leave small change (فكة) in the drawer as next shift's float or sweep
// everything to the treasury. keep_float/swept_amount are stored on the
// session; the sweep posts a drawer-out + treasury-in pair tied to the
// session so session net (and expected-cash recomputation) is unchanged
// while drawer/treasury balances move by exactly the swept amount.
const drawerSweepSchemaReady = new WeakMap<Db, Promise<void>>()
function ensureDrawerSweepSchema(db: Db): Promise<void> {
  let ready = drawerSweepSchemaReady.get(db)
  if (!ready) {
    ready = (async () => {
      await db.query(`ALTER TABLE register_sessions ADD COLUMN IF NOT EXISTS keep_float numeric(12,2)`)
      await db.query(`ALTER TABLE register_sessions ADD COLUMN IF NOT EXISTS swept_amount numeric(12,2)`)
    })().catch((e) => { drawerSweepSchemaReady.delete(db); throw e })
    drawerSweepSchemaReady.set(db, ready)
  }
  return ready
}

// keepFloat absent = legacy client that never asked: no sweep, exactly
// the old behaviour. Present (even 0) = explicit choice: sweep the rest.
function parseKeepFloat(body: any, closing: number): { keep: number | null; swept: number } {
  if (body.keepFloat == null) return { keep: null, swept: 0 }
  if (typeof body.keepFloat !== 'number' && typeof body.keepFloat !== 'string')
    fail('مبلغ الفكة الباقية غير صالح')
  if (!isExactCents(body.keepFloat))
    fail('الفكة الباقية بكسور قرش غير مسموحة — بقرش كامل')
  const keep = money(body.keepFloat)
  if (keep < 0) fail('الفكة الباقية لا يمكن أن تكون سالبة')
  if (keep > closing)
    fail(`الفكة الباقية (${keep}) أكبر من النقد الفعلي في الدرج (${closing})`)
  return { keep, swept: money(closing - keep) }
}

async function postDrawerSweep(tx: Db, e: {
  orgId: string; branchId: string; sessionId: string; userId: string
  swept: number; keep: number
}) {
  if (e.swept <= 0) return
  const note = e.keep > 0
    ? `ترحيل درج لخزينة عند قفل الوردية — باقي فكة ${e.keep}`
    : 'ترحيل درج لخزينة عند قفل الوردية — الدرج فاضي'
  await tx.query(
    `INSERT INTO cash_ledger(organization_id,branch_id,register_session_id,user_id,entry_type,reference_type,reference_id,amount_in,amount_out,note,account)
     VALUES ($1,$2,$3,$4,'DRAWER_SWEEP','register_session',$3,0,$5,$6,'drawer'),
            ($1,$2,$3,$4,'DRAWER_SWEEP','register_session',$3,$5,0,$6,'treasury')`,
    [e.orgId, e.branchId, e.sessionId, e.userId, e.swept, note])
}

// cash_ledger is the treasury ledger. A row tied to a register session is
// a drawer movement (counts in shift settlement); a row without one is a
// treasury/safe movement. General expenses and owner cash therefore move
// real cash without corrupting the open shift's expected drawer total
// unless they were actually paid from that drawer.
async function treasuryEntry(tx: Db, e: {
  orgId: string; branchId: string | null; sessionId?: string | null; userId: string
  type: string; refType: string; refId: string | null
  amountIn?: number; amountOut?: number; note?: string | null; createdAt?: string | null
}) {
  await tx.query(
    `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id,
       entry_type, reference_type, reference_id, amount_in, amount_out, note, account, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, COALESCE($12::timestamptz, now()))`,
    [e.orgId, e.branchId, e.sessionId || null, e.userId, e.type, e.refType, e.refId,
     money(e.amountIn || 0), money(e.amountOut || 0), e.note || null,
     e.sessionId ? 'drawer' : 'treasury', e.createdAt || null])
}

const recurringPauseSchemaReady = new WeakMap<Db, Promise<void>>()
function ensureRecurringPauseSchema(db: Db): Promise<void> {
  // One-time per database, idempotent (migration 0022 mirrors this):
  // paused_from_period/paused_through_period record the months a recurring
  // expense was switched off, so resuming never backfills them while
  // months missed while active still post (P2-14). Generation only reads
  // them via SELECT *, so it needs no ensure of its own.
  let ready = recurringPauseSchemaReady.get(db)
  if (!ready) {
    ready = (async () => {
      await db.query('ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS paused_from_period text')
      await db.query('ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS paused_through_period text')
    })().catch((e) => { recurringPauseSchemaReady.delete(db); throw e })
    recurringPauseSchemaReady.set(db, ready)
  }
  return ready
}

// Post every due recurring (fixed) expense up to today. Called lazily
// before finance reads so net profit is never optimistic while waiting
// for someone to press «ترحيل المستحق»; the button still works and is
// idempotent per period.
async function generateDueRecurring(tx: Db, orgId: string, branchId: string, userId: string,
    opts: { confirmOverdraft?: boolean; explicit?: boolean } = {}) {
  const today = cairoDate(), period = today.slice(0, 7), day = Number(today.slice(8, 10))
  const due = await tx.query(
    'SELECT * FROM recurring_expenses WHERE branch_id = $1 AND active FOR UPDATE', [branchId])
  let created = 0, deferred = 0
  const addMonths = (ym: string, n: number) => {
    const [y, m] = ym.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7)
  }
  for (const r of due) {
    const startDate = isValidDateOnly(String(r.start_date || '').slice(0, 10))
      ? String(r.start_date).slice(0, 10) : null
    const endDate = isValidDateOnly(String(r.end_date || '').slice(0, 10))
      ? String(r.end_date).slice(0, 10) : null
    const createdPeriod = r.created_at
      ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' })
          .format(new Date(r.created_at)).slice(0, 7) : ''
    const startPeriod = startDate ? startDate.slice(0, 7)
      : (/^\d{4}-\d{2}$/.test(createdPeriod) ? createdPeriod : period)
    if (startPeriod > period) continue
    if (startDate && startDate > today) continue
    const lastGenerated = r.last_generated_period
      ? String(r.last_generated_period).slice(0, 7) : null
    if (lastGenerated && lastGenerated >= period) continue
    const dueDay = Math.min(28, Math.max(1, Number(r.day_of_month || 1)))
    // First generation anchors at the creation month: a definition created
    // today with a start date years ago must not backfill years of rent
    // in one lazy read. Once it has generated, months missed while the
    // app was unused ARE due — they post oldest-first (capped per run,
    // resuming next call) instead of being silently skipped for good.
    // Anchor the first generation at the creation month, not the start
    // date: months before the definition existed never backfill, months
    // since creation do (even if the first due day had not arrived yet
    // when it was created).
    const firstPeriod = /^\d{4}-\d{2}$/.test(createdPeriod)
        && createdPeriod >= startPeriod && createdPeriod < period
      ? createdPeriod : period
    const periods: string[] = []
    for (let p = lastGenerated ? addMonths(lastGenerated, 1) : firstPeriod;
         p <= period && periods.length < 36; p = addMonths(p, 1)) {
      if (p >= startPeriod) periods.push(p)
    }
    const pausedFrom = /^\d{4}-\d{2}$/.test(String(r.paused_from_period || ''))
      ? String(r.paused_from_period) : null
    const pausedThrough = /^\d{4}-\d{2}$/.test(String(r.paused_through_period || ''))
      ? String(r.paused_through_period) : null
    for (const p of periods) {
      // Months the definition was switched off never post, however long
      // the pause lasted; advance past them so later months are not held
      // behind the pause. Months before the pause (missed while active,
      // or cash-deferred) still post first, in order.
      if (pausedFrom && pausedThrough && p >= pausedFrom && p <= pausedThrough) {
        await tx.query('UPDATE recurring_expenses SET last_generated_period = $2, updated_at = now() WHERE id = $1',
          [r.id, p])
        continue
      }
      // First period: never post dated before the start date. Starting on
      // the 20th with day_of_month=1 posts on the 20th, not backdated to
      // the 1st; starting on the 20th with day 28 still waits for the 28th.
      let date = `${p}-${String(dueDay).padStart(2, '0')}`
      if (startDate && startPeriod === p && date < startDate) date = startDate
      if (endDate && date > endDate) {
        // Ended before this period's due date: nothing posts for this or
        // any later period (end_date used to be ignored, rent kept posting).
        await tx.query('UPDATE recurring_expenses SET last_generated_period = $2, updated_at = now() WHERE id = $1',
          [r.id, period])
        break
      }
      if (date > today) break // not due yet this month; retry next read
      // Deleting the generated expense keeps last_generated_period, so it
      // never re-posts. Deleting + recreating the definition orphans the
      // old expense (FK SET NULL) — match that orphan by its generated
      // identity so recreation cannot double-post the same month.
      const exists = await tx.query(
        `SELECT 1 FROM expenses WHERE period_month = $2 AND branch_id = $3
           AND (recurring_expense_id = $1
             OR (recurring_expense_id IS NULL AND expense_type = 'fixed'
                 AND category = $4 AND amount = $5 AND note = $6))
         LIMIT 1`,
        [r.id, p, branchId, r.category, money(r.amount), r.note || r.name])
      if (!exists.length) {
        const paymentMethod = ['cash', 'card', 'transfer'].includes(r.payment_method)
          ? r.payment_method : 'cash'
        if (paymentMethod === 'cash' && !opts.confirmOverdraft) {
          const guard = await assertCashAvailable(tx, { orgId, branchId,
            amount: money(r.amount), confirmOverdraft: false }).catch((e: any) => e)
          if (guard instanceof HttpError && guard.status === 409) {
            if (opts.explicit) throw guard
            deferred++ // lazy read: never drive treasury negative silently
            break // keep order: later months wait behind this one
          }
          if (guard instanceof Error) throw guard
        }
        const exp = (await tx.query(
          `INSERT INTO expenses(organization_id,branch_id,category,amount,note,user_id,legacy_date,expense_type,recurring_expense_id,period_month,payment_method,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'fixed',$8,$9,$10,($7::text::date+time '12:00') AT TIME ZONE 'Africa/Cairo')
           RETURNING id`,
          [orgId, branchId, r.category, money(r.amount), r.note || r.name, userId, date, r.id, p, paymentMethod]))[0]
        if (paymentMethod === 'cash') await treasuryEntry(tx, {
          orgId, branchId, userId, type: 'EXPENSE', refType: 'expense', refId: exp.id,
          amountOut: money(r.amount), note: `مصروف ثابت — ${r.name || r.category}`,
          createdAt: `${date}T12:00:00`,
        })
        created++
      }
      await tx.query('UPDATE recurring_expenses SET last_generated_period = $2, updated_at = now() WHERE id = $1',
        [r.id, p])
    }
  }
  return { created, deferred }
}

// Official supplier statement: purchase invoices, purchase returns and
// payments (including reversals) with a running balance that ends exactly
// at suppliers.balance — any legacy opening difference is shown openly as
// «رصيد افتتاحي» instead of silently disagreeing.
async function supplierStatement(db: Db, orgId: string, supplierId: string) {
  const supplier = (await db.query(
    'SELECT * FROM suppliers WHERE id = $1 AND organization_id = $2', [supplierId, orgId]))[0]
  if (!supplier) fail('المورد غير موجود في متجرك', 404)
  const purchases = await db.query(
    `SELECT * FROM purchases WHERE supplier_id = $1 AND organization_id = $2
       AND status = 'completed' ORDER BY created_at`, [supplierId, orgId])
  const returns = await db.query(
    `SELECT pr.*, pu.invoice_no FROM purchase_returns pr
     JOIN purchases pu ON pu.id = pr.purchase_id
     WHERE pr.supplier_id = $1 AND pr.organization_id = $2 AND pr.status = 'completed'
     ORDER BY pr.created_at`, [supplierId, orgId])
  const payments = await db.query(
    `SELECT sp.*, (SELECT string_agg(pu.invoice_no, '، ' ORDER BY a.created_at)
                    FROM supplier_payment_allocations a
                    JOIN purchases pu ON pu.id = a.purchase_id
                    WHERE a.supplier_payment_id = sp.id) AS allocated_invoices
     FROM supplier_payments sp
     WHERE sp.supplier_id = $1 AND sp.organization_id = $2 ORDER BY sp.created_at`,
    [supplierId, orgId])
  const dayOf = (v: any) => v ? new Date(v).toISOString().slice(0, 10) : ''
  type Entry = { date: string; at: string; type: string; label: string; invoiceNo?: string | null
    supplierInvoiceNo?: string | null; dueDate?: string | null; debit: number; credit: number }
  const raw: Entry[] = []
  for (const pu of purchases) raw.push({
    date: dayOf(pu.legacy_date || pu.created_at), at: String(pu.created_at),
    type: 'purchase', label: `فاتورة شراء ${pu.invoice_no}`,
    invoiceNo: pu.invoice_no, supplierInvoiceNo: pu.supplier_invoice_no || null,
    dueDate: dateOnly(pu.due_date),
    debit: money(pu.total), credit: 0,
  })
  for (const r of returns) {
    raw.push({
      date: dayOf(r.legacy_date || r.created_at), at: String(r.created_at),
      type: 'purchase_return', label: `مرتجع شراء ${r.return_no} — فاتورة ${r.invoice_no}`,
      invoiceNo: r.invoice_no, debit: 0, credit: money(r.total),
    })
    if (Number(r.refund_amount || 0) > 0) raw.push({
      date: dayOf(r.legacy_date || r.created_at), at: String(r.created_at),
      type: 'purchase_return_refund',
      label: `رد ${r.refund_method === 'cash' ? 'نقدي' : r.refund_method === 'card' ? 'بطاقة' : 'تحويل'} من المورد — مرتجع ${r.return_no}`,
      invoiceNo: r.invoice_no, debit: money(r.refund_amount), credit: 0,
    })
  }
  for (const pay of payments) {
    const method = pay.method === 'cash' ? 'نقدي' : pay.method === 'card' ? 'بطاقة' : 'تحويل'
    raw.push({
      date: dayOf(pay.legacy_date || pay.created_at), at: String(pay.created_at),
      type: 'payment',
      label: `دفعة ${method}${pay.allocated_invoices ? ` — فاتورة ${pay.allocated_invoices}` : ''}`,
      invoiceNo: pay.allocated_invoices || null, debit: 0, credit: money(pay.amount),
    })
    if (pay.status === 'reversed') raw.push({
      date: dayOf(pay.reversed_at || pay.created_at), at: String(pay.reversed_at || pay.created_at),
      type: 'payment_reversal',
      label: `عكس دفعة ${method}${pay.reversal_reason ? ` — ${pay.reversal_reason}` : ''}`,
      invoiceNo: pay.allocated_invoices || null, debit: money(pay.amount), credit: 0,
    })
  }
  raw.sort((a, b) => a.at.localeCompare(b.at) || b.debit - a.debit)
  const entriesNet = money(raw.reduce((s, e) => s + e.debit - e.credit, 0))
  const opening = money(Number(supplier.balance || 0) - entriesNet)
  if (Math.abs(opening) > 0.005) raw.unshift({
    date: raw[0]?.date || cairoDate(), at: '', type: 'opening', label: 'رصيد افتتاحي',
    debit: opening > 0 ? opening : 0, credit: opening < 0 ? -opening : 0,
  })
  let balance = 0
  const entries = raw.map(e => {
    balance = money(balance + e.debit - e.credit)
    const { at, ...rest } = e
    return { ...rest, balance }
  })
  const today = cairoDate()
  const openInvoices = purchases
    .map((pu: any) => {
      const remaining = money(Number(pu.total) - Number(pu.returned_amount || 0) - Number(pu.paid || 0))
      const dueDate = dateOnly(pu.due_date)
      const dueInDays = dueDate
        ? Math.round((new Date(`${dueDate}T12:00:00Z`).getTime()
            - new Date(`${today}T12:00:00Z`).getTime()) / 86400000)
        : null
      return { id: pu.id, invoiceNo: pu.invoice_no, supplierInvoiceNo: pu.supplier_invoice_no || null,
        date: dayOf(pu.legacy_date || pu.created_at), dueDate, total: money(pu.total),
        paid: money(pu.paid), returned: money(pu.returned_amount || 0), remaining,
        overdue: dueInDays != null && dueInDays < 0, dueInDays }
    })
    .filter((i: any) => i.remaining > 0.005)
  return {
    supplier: { id: supplier.id, name: supplier.name, balance: money(supplier.balance) },
    entries, openInvoices,
    totalPurchases: money(purchases.reduce((s: number, pu: any) => s + Number(pu.total || 0), 0)),
    totalReturns: money(returns.reduce((s: number, r: any) => s + Number(r.total || 0), 0)),
    totalPaid: money(payments.filter((pay: any) => pay.status !== 'reversed')
      .reduce((s: number, pay: any) => s + Number(pay.amount || 0), 0)),
    balance: money(supplier.balance),
  }
}

// Returns landing in a period where the variant/category had no sale
// (sale last month, return this month) still move PnL profit — the
// best-selling/category/top lists are built from in-period sales, so
// without these negative rows the same report disagreed with itself
// (scenario5). The local reports already create the entry from returns.
async function returnOnlyVariants(db: Db, branchId: string, from: string, to: string) {
  return db.query(
    `SELECT v.id, pr.name, v.sku, (-SUM(sri.quantity))::int AS qty,
       -SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)) AS revenue,
       -SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END) - sri.quantity*si.unit_cost) AS profit
     FROM sale_return_items sri
     JOIN sale_returns sr ON sr.id=sri.sale_return_id
     JOIN sale_items si ON si.id=sri.sale_item_id
     JOIN sales os ON os.id=sr.sale_id
     JOIN product_variants v ON v.id=sri.variant_id
     JOIN products pr ON pr.id=v.product_id
     WHERE sr.branch_id=$1 AND sr.status='completed'
       AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
       AND NOT EXISTS (SELECT 1 FROM sale_items si3 JOIN sales s3 ON s3.id=si3.sale_id
         WHERE si3.variant_id=v.id AND s3.branch_id=$1 AND s3.status='completed'
           AND COALESCE(s3.legacy_date::date,(s3.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date)
     GROUP BY v.id, pr.name, v.sku`, [branchId, from, to])
}
async function returnOnlyCategories(db: Db, branchId: string, from: string, to: string) {
  return db.query(
    `SELECT COALESCE(c.name,'بدون تصنيف') AS name,
       -SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)) AS value
     FROM sale_return_items sri
     JOIN sale_returns sr ON sr.id=sri.sale_return_id
     JOIN sales os ON os.id=sr.sale_id
     JOIN product_variants v ON v.id=sri.variant_id
     JOIN products pr ON pr.id=v.product_id
     LEFT JOIN categories c ON c.id=pr.category_id
     WHERE sr.branch_id=$1 AND sr.status='completed'
       AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
       AND NOT EXISTS (SELECT 1 FROM sale_items si3 JOIN sales s3 ON s3.id=si3.sale_id
         JOIN product_variants v3 ON v3.id=si3.variant_id
         JOIN products pr3 ON pr3.id=v3.product_id
         WHERE pr3.category_id IS NOT DISTINCT FROM pr.category_id
           AND s3.branch_id=$1 AND s3.status='completed'
           AND COALESCE(s3.legacy_date::date,(s3.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date)
     GROUP BY c.name`, [branchId, from, to])
}

// ---- KAYAN operations agent (layered, Abdullah 2026-12-25) -----------------
// Layer 0 tools (SQL, shop/branch isolated) + layer 1 deterministic ops
// engine (alerts/reorder/follow-up drafts) + layer 2 customer follow-up.
// Layer 3 translator lives in src/lib/ops-agent-translator.ts (rules first;
// a small on-device model is only a translator, never the decision maker).
// Layer 5: manager-only, read-only answers, every ask/follow-up audited,
// WhatsApp messages are drafts the owner sends himself — never auto-sent.
const opsWaLink = (phone: unknown, message: string) => {
  const d = canonicalEgyptianDigits(phoneDigits(phone))
  if (!/^01[0125]\d{8}$/.test(d)) return null
  return `https://wa.me/20${d.slice(1)}?text=${encodeURIComponent(message)}`
}
const opsDozens = (qty: number) => {
  const q = Math.trunc(Number(qty) || 0)
  const d = Math.floor(Math.abs(q) / 12), r = Math.abs(q) % 12
  const sign = q < 0 ? '-' : ''
  if (!d) return `${sign}${r} قطعة`
  return r ? `${sign}${d} دستة و${r} قطعة` : `${sign}${d} دستة`
}
async function opsVariantIntel(db: Db, branchId: string) {
  const rows = await db.query(`SELECT v.id variant_id,pr.name,v.sku,v.size,v.color,bi.quantity,
      v.min_quantity,v.cost_price,v.sell_price,
      (COALESCE(SUM(si.quantity) FILTER(WHERE s.created_at>=now()-interval '30 days'),0)
       - COALESCE((SELECT SUM(sri.quantity) FROM sale_return_items sri
           JOIN sale_returns sr ON sr.id=sri.sale_return_id
           WHERE sri.variant_id=v.id AND sr.branch_id=$1 AND sr.status='completed'
             AND sr.created_at>=now()-interval '30 days'),0))::int sold30,
      MAX(s.created_at) last_sale_at, bi.first_stocked_at, v.created_at variant_created_at,
      (SELECT sp.name FROM purchase_items pi JOIN purchases pu ON pu.id=pi.purchase_id
        JOIN suppliers sp ON sp.id=pu.supplier_id
        WHERE pi.variant_id=v.id AND pu.status='completed'
        ORDER BY pu.created_at DESC LIMIT 1) supplier_name,
      (SELECT pu.supplier_id FROM purchase_items pi JOIN purchases pu ON pu.id=pi.purchase_id
        WHERE pi.variant_id=v.id AND pu.status='completed'
        ORDER BY pu.created_at DESC LIMIT 1) supplier_id
    FROM branch_inventory bi
    JOIN product_variants v ON v.id=bi.variant_id
    JOIN products pr ON pr.id=v.product_id
    LEFT JOIN sale_items si ON si.variant_id=v.id
    LEFT JOIN sales s ON s.id=si.sale_id AND s.branch_id=$1 AND s.status='completed'
    WHERE bi.branch_id=$1
    GROUP BY v.id,pr.name,bi.quantity,bi.first_stocked_at`, [branchId])
  return rows.map((r: any) => {
    const qty = Number(r.quantity || 0), sold30 = Number(r.sold30 || 0)
    const daily = sold30 / 30
    const stockedAt = r.first_stocked_at || r.variant_created_at || null
    const stockAgeDays = stockedAt
      ? Math.floor((Date.now() - new Date(stockedAt).getTime()) / 86400000) : null
    return {
      variantId: r.variant_id, name: r.name, sku: r.sku, size: r.size, color: r.color,
      quantity: qty, minQuantity: Number(r.min_quantity || 0),
      costPrice: Number(r.cost_price || 0), sellPrice: Number(r.sell_price || 0),
      sold30, lastSaleAt: r.last_sale_at, stockedAt, stockAgeDays,
      coverageDays: daily > 0 ? Math.floor(qty / daily) : null,
      suggestedQty: Math.max(0, Math.ceil(daily * 30 + Number(r.min_quantity || 0) - qty)),
      supplierId: r.supplier_id, supplierName: r.supplier_name,
      tiedValue: money(qty * Number(r.cost_price || 0)),
    }
  })
}
async function opsFollowups(db: Db, orgId: string, branchId: string, branchName: string) {
  const intel = await opsVariantIntel(db, branchId)
  const inStock = intel.filter((x) => x.quantity > 0)
  // Recently contacted (layer 5 audit) so nobody gets spammed twice.
  const recent = await db.query(
    `SELECT after_json, created_at FROM audit_logs
     WHERE organization_id=$1 AND action='ops_followup'
       AND created_at>=now()-interval '7 days' ORDER BY created_at DESC LIMIT 500`, [orgId])
  const contacted = new Map<string, string>()
  for (const r of recent) {
    try {
      const a = typeof r.after_json === 'string' ? JSON.parse(r.after_json) : r.after_json
      if (a?.refKey && !contacted.has(a.refKey)) contacted.set(a.refKey, r.created_at)
    } catch { /* ignore malformed legacy rows */ }
  }
  const mark = (refKey: string) => contacted.get(refKey) || null

  // 2a. «عميل سأل» and the item is now in stock -> notify list.
  const asked = await db.query(
    `SELECT id,query,size,color,customer_name,customer_phone,created_at
     FROM customer_requests
     WHERE branch_id=$1 AND status='open' AND customer_phone IS NOT NULL
       AND created_at>=now()-interval '90 days'
     ORDER BY created_at DESC LIMIT 500`, [branchId])
  const arrived: any[] = []
  for (const r of asked) {
    const match = inStock
      .map((x) => ({ x, score: productMatchScore(String(r.query || ''), x.name) }))
      .filter((m) => m.score >= 0.5)
      .sort((a, b) => b.score - a.score)[0]
    if (!match) continue
    const refKey = `arrived:${r.id}`
    const msg = `أهلًا ${r.customer_name || ''}، الصنف اللي سألت عنه (${r.query}${r.size ? ' مقاس ' + r.size : ''}${r.color ? ' ' + r.color : ''}) وصل عندنا في ${branchName}. تحب نحجزهولك؟`
    arrived.push({
      kind: 'arrived', refKey, requestId: r.id, name: r.customer_name, phone: r.customer_phone,
      query: r.query, size: r.size, color: r.color, askedAt: r.created_at,
      matchedProduct: match.x.name, stock: match.x.quantity,
      message: msg, whatsapp: opsWaLink(r.customer_phone, msg), contactedAt: mark(refKey),
    })
  }

  // 2b. Customer debt reminders (polite draft, owner sends).
  const debtors = await db.query(
    `SELECT id,name,phone,balance FROM customers
     WHERE organization_id=$1 AND balance>0 AND phone IS NOT NULL
     ORDER BY balance DESC LIMIT 50`, [orgId])
  const debt = debtors.map((r: any) => {
    const refKey = `debt:${r.id}`
    const msg = `أهلًا ${r.name}، بنفكرك إن باقي حسابك عندنا في ${branchName} ${money(r.balance)} جنيه. لو حابب تسدد أو تراجع الحساب، إحنا موجودين. شكرًا ليك.`
    return {
      kind: 'debt', refKey, customerId: r.id, name: r.name, phone: r.phone,
      balance: money(r.balance), message: msg,
      whatsapp: opsWaLink(r.phone, msg), contactedAt: mark(refKey),
    }
  }).filter((x: any) => x.whatsapp)

  // 2c. Absent customers who agreed to offers (45+ days, consent only).
  const absentRows = await db.query(
    `SELECT c.id,c.name,c.phone,MAX(s.created_at) last_sale_at,COUNT(s.id)::int visits
     FROM customers c
     LEFT JOIN sales s ON s.customer_id=c.id AND s.status='completed'
     WHERE c.organization_id=$1 AND c.marketing_consent=true AND c.phone IS NOT NULL
     GROUP BY c.id
     HAVING MAX(s.created_at) IS NULL OR MAX(s.created_at)<now()-interval '45 days'
     ORDER BY MAX(s.created_at) NULLS FIRST LIMIT 50`, [orgId])
  const absent = absentRows.map((r: any) => {
    const refKey = `absent:${r.id}`
    const msg = `أهلًا ${r.name}، وحشتنا في ${branchName}. عندنا تشكيلة جديدة، تحب نبعتلك الجديد؟`
    return {
      kind: 'absent', refKey, customerId: r.id, name: r.name, phone: r.phone,
      lastSaleAt: r.last_sale_at, visits: Number(r.visits || 0), message: msg,
      whatsapp: opsWaLink(r.phone, msg), contactedAt: mark(refKey),
    }
  }).filter((x: any) => x.whatsapp)

  // 2d. Pending online-store orders needing follow-up.
  const orders = await db.query(
    `SELECT id,order_no,status,customer_name,customer_phone,total,created_at
     FROM online_orders
     WHERE organization_id=$1 AND status IN ('new','confirmed','preparing','ready')
       AND (COALESCE(pickup_branch_id, branch_id) IS NULL
            OR COALESCE(pickup_branch_id, branch_id) = $2)
     ORDER BY created_at ASC LIMIT 50`, [orgId, branchId])
  const storeOrders = orders.map((r: any) => {
    const refKey = `order:${r.id}`
    const msg = `أهلًا ${r.customer_name}، طلبك رقم ${r.order_no} من ${branchName} إجماليه ${money(r.total)} جنيه وبيتجهز. هنأكد معاك قبل التوصيل.`
    return {
      kind: 'order', refKey, orderId: r.id, orderNo: r.order_no, status: r.status,
      name: r.customer_name, phone: r.customer_phone, total: money(r.total),
      createdAt: r.created_at, message: msg,
      whatsapp: opsWaLink(r.customer_phone, msg), contactedAt: mark(refKey),
    }
  })
  return { arrived, debt, absent, storeOrders }
}
async function opsOverview(db: Db, orgId: string, branchId: string, stagnantDays = 60) {
  const branchRow = (await db.query('SELECT name FROM branches WHERE id=$1', [branchId]))[0]
  const branchName = branchRow?.name || 'المحل'
  const intel = await opsVariantIntel(db, branchId)
  const low = intel.filter((x) => x.quantity <= x.minQuantity
    || (x.coverageDays !== null && x.coverageDays <= 7))
    // Zero-stock fast sellers first, then shortest coverage.
    .sort((a, b) => (a.quantity <= 0 ? 0 : 1) - (b.quantity <= 0 ? 0 : 1)
      || b.sold30 - a.sold30 || (a.coverageDays ?? 999) - (b.coverageDays ?? 999))
  const stagnant = intel.filter((x) => x.quantity > 0 && x.stockAgeDays !== null
    && x.stockAgeDays >= stagnantDays
    && (!x.lastSaleAt || Date.now() - new Date(x.lastSaleAt).getTime() >= stagnantDays * 86400000))
    .sort((a, b) => b.tiedValue - a.tiedValue)
  const stagnantIds = new Set(stagnant.map((x) => x.variantId))
  const reorder = intel.filter((x) => x.suggestedQty > 0 && x.supplierId
      && !stagnantIds.has(x.variantId))
    .sort((a, b) => (a.quantity <= 0 ? 0 : 1) - (b.quantity <= 0 ? 0 : 1)
      || b.sold30 - a.sold30 || b.suggestedQty - a.suggestedQty).slice(0, 30)
    .map((x) => ({ ...x, suggestedDozens: Math.ceil(x.suggestedQty / 12),
      suggestedLabel: opsDozens(Math.ceil(x.suggestedQty / 12) * 12) }))
  const salesRows = await db.query(
    `SELECT
       COALESCE(SUM(total) FILTER(WHERE (created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date),0) today_total,
       COUNT(*) FILTER(WHERE (created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date)::int today_count,
       COALESCE(SUM(total) FILTER(WHERE (created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date-1),0) yesterday_total,
       COUNT(*) FILTER(WHERE (created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date-1)::int yesterday_count
     FROM sales WHERE branch_id=$1 AND status='completed'`, [branchId])
  const returnsRows = await db.query(
    `SELECT
       COALESCE(SUM(total) FILTER(WHERE (created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date),0) today_returns,
       COALESCE(SUM(total) FILTER(WHERE (created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date-1),0) yesterday_returns
     FROM sale_returns WHERE branch_id=$1 AND status='completed'`, [branchId])
  const shifts = await db.query(
    `SELECT rs.id,rs.opened_at,u.name user_name FROM register_sessions rs
     JOIN users u ON u.id=rs.user_id
     WHERE rs.branch_id=$1 AND rs.status='open' ORDER BY rs.opened_at`, [branchId])
  const dues = await db.query(
    `SELECT COALESCE(SUM(balance) FILTER(WHERE balance>0),0) customer_debt,
            COUNT(*) FILTER(WHERE balance>0)::int debtors
     FROM customers WHERE organization_id=$1`, [orgId])
  const supDues = await db.query(
    `SELECT COALESCE(SUM(balance) FILTER(WHERE balance>0),0) supplier_dues,
            COUNT(*) FILTER(WHERE balance>0)::int suppliers
     FROM suppliers WHERE organization_id=$1`, [orgId])
  const todayExtra = (await db.query(
    `SELECT
       (SELECT COALESCE(SUM(amount),0) FROM expenses WHERE branch_id=$1
          AND (created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date) expenses_today,
       (SELECT COALESCE(SUM(sp.amount),0) FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id
          WHERE s.branch_id=$1 AND s.status='completed' AND sp.method='cash'
          AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date) cash_today,
       (SELECT COALESCE(SUM(sp.amount),0) FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id
          WHERE s.branch_id=$1 AND s.status='completed' AND sp.method='card'
          AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date) card_today`, [branchId]))[0]
  const topToday = (await db.query(
    `SELECT pr.name,SUM(si.quantity)::int qty FROM sale_items si
     JOIN sales s ON s.id=si.sale_id JOIN product_variants v ON v.id=si.variant_id
     JOIN products pr ON pr.id=v.product_id
     WHERE s.branch_id=$1 AND s.status='completed'
       AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date
     GROUP BY pr.id,pr.name ORDER BY qty DESC LIMIT 1`, [branchId]))[0]
  // Error review (layer 1): sales below cost and unusually large discounts
  // in the last 7 Cairo days are flagged for the owner, never auto-fixed.
  const anomalies = (await db.query(
    `SELECT
       (SELECT COUNT(*)::int FROM sale_items si JOIN sales s ON s.id=si.sale_id
          WHERE s.branch_id=$1 AND s.status='completed' AND si.unit_cost>0 AND si.unit_price<si.unit_cost
          AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date>(now() AT TIME ZONE 'Africa/Cairo')::date-7) below_cost,
       (SELECT COUNT(*)::int FROM sales
          WHERE branch_id=$1 AND status='completed' AND subtotal>0 AND discount>subtotal*0.25
          AND (created_at AT TIME ZONE 'Africa/Cairo')::date>(now() AT TIME ZONE 'Africa/Cairo')::date-7) big_discount`, [branchId]))[0]
  const followups = await opsFollowups(db, orgId, branchId, branchName)
  const alerts: any[] = []
  if (followups.storeOrders.length)
    alerts.push({ level: 'high', title: `${followups.storeOrders.length} طلب متجر منتظر`,
      detail: 'طلبات لسه ما اتسلمتش — تابعها من متابعة العملاء', section: 'store-orders' })
  if (followups.arrived.length)
    alerts.push({ level: 'high', title: `${followups.arrived.length} عميل سأل والصنف وصل`,
      detail: 'رسائل واتساب جاهزة، الإرسال بموافقتك', section: 'ops-agent' })
  if (low.length)
    alerts.push({ level: 'medium', title: `${low.length} صنف قرب يخلص`,
      detail: low.slice(0, 3).map((x) => `${x.name} (${x.quantity})`).join('، '), section: 'products' })
  if (stagnant.length)
    alerts.push({ level: 'medium', title: `${stagnant.length} صنف واقف من ${stagnantDays} يوم+`,
      detail: `رأس مال محبوس ${money(stagnant.reduce((s, x) => s + x.tiedValue, 0))} جنيه — ما تجيبش منه تاني`,
      section: 'products' })
  const negative = intel.filter((x) => x.quantity < 0)
  if (negative.length)
    alerts.push({ level: 'high', title: `${negative.length} صنف مخزونه بالسالب`,
      detail: negative.slice(0, 3).map((x) => `${x.name} (${x.quantity})`).join('، ')
        + ' — راجع الجرد قبل ما تبيع منه', section: 'products' })
  if (Number(anomalies?.below_cost || 0) > 0)
    alerts.push({ level: 'high', title: `${anomalies.below_cost} بند اتباع تحت التكلفة آخر 7 أيام`,
      detail: 'راجع الأسعار أو تكلفة الشراء المسجلة قبل ما تتكرر', section: 'sales' })
  if (Number(anomalies?.big_discount || 0) > 0)
    alerts.push({ level: 'medium', title: `${anomalies.big_discount} فاتورة بخصم أكبر من 25% آخر 7 أيام`,
      detail: 'اتأكد إن الخصم كان مقصود ومعتمد', section: 'sales' })
  const staleShift = shifts.find((s: any) =>
    Date.now() - new Date(s.opened_at).getTime() > 16 * 3600000)
  if (staleShift)
    alerts.push({ level: 'high', title: 'وردية مفتوحة من أكتر من 16 ساعة',
      detail: `${staleShift.user_name} — راجع الدرج واقفلها`, section: 'register' })
  return {
    branchName,
    sales: {
      todayTotal: money(Number(salesRows[0]?.today_total || 0) - Number(returnsRows[0]?.today_returns || 0)),
      todayCount: Number(salesRows[0]?.today_count || 0),
      yesterdayTotal: money(Number(salesRows[0]?.yesterday_total || 0) - Number(returnsRows[0]?.yesterday_returns || 0)),
      yesterdayCount: Number(salesRows[0]?.yesterday_count || 0),
    },
    alerts,
    stagnantDays, negativeStock: negative.length,
    lowStock: low.slice(0, 20), lowStockTotal: low.length,
    stagnant: stagnant.slice(0, 20), stagnantTotal: stagnant.length,
    stagnantTiedValue: money(stagnant.reduce((s, x) => s + x.tiedValue, 0)),
    reorder,
    openShifts: shifts.map((s: any) => ({ id: s.id, openedAt: s.opened_at, userName: s.user_name })),
    today: {
      expenses: money(todayExtra?.expenses_today), cash: money(todayExtra?.cash_today),
      card: money(todayExtra?.card_today),
      topProduct: topToday ? { name: String(topToday.name), qty: Number(topToday.qty) } : null,
      comparisonPct: (() => { const y = Number(salesRows[0]?.yesterday_total || 0) - Number(returnsRows[0]?.yesterday_returns || 0)
        const t = Number(salesRows[0]?.today_total || 0) - Number(returnsRows[0]?.today_returns || 0)
        return y > 0 ? Math.round((t - y) / y * 1000) / 10 : null })(),
    },
    anomalies: { belowCost: Number(anomalies?.below_cost || 0), bigDiscount: Number(anomalies?.big_discount || 0) },
    customerDebt: money(dues[0]?.customer_debt), debtors: Number(dues[0]?.debtors || 0),
    supplierDues: money(supDues[0]?.supplier_dues), supplierCount: Number(supDues[0]?.suppliers || 0),
    followups,
  }
}

async function handleRequestInner(db: Db, req: Request): Promise<Response> {
  const u = new URL(req.url)
  const p = u.pathname.replace(/^\/api/, '') || '/'
  const method = req.method.toUpperCase()
  // CSRF defense in depth on top of SameSite=Lax: browsers always send
  // Origin on mutating fetch/form requests, so a cross-origin Origin on a
  // write is never our own UI (the POS and every shop storefront are
  // same-origin; there is no cross-origin API client). Requests without an
  // Origin header (curl, platform cron, native shells) still pass — the
  // session cookie itself remains the credential.
  // Native Capacitor shell (bundled APK): exact-origin CORS with
  // credentials so the APK talks to the SAME production database as the
  // web app instead of a separate on-device database. No other
  // cross-origin client is allowed.
  const requestOrigin = req.headers.get('origin')
  const nativeShell = isNativeShellOrigin(requestOrigin)
  const corsHeaders: Record<string, string> = nativeShell ? {
    'Access-Control-Allow-Origin': requestOrigin!,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  } : {}
  if (method === 'OPTIONS') {
    return nativeShell
      ? new Response(null, { status: 204, headers: corsHeaders })
      : err('طلب من مصدر غير مسموح', 403)
  }
  if (!['GET', 'HEAD'].includes(method)) {
    const origin = requestOrigin
    if (origin && !nativeShell) {
      let originHost = ''
      try { originHost = new URL(origin).host } catch { /* malformed Origin */ }
      const forwardedHost = (req.headers.get('x-forwarded-host') || '').split(',')[0].trim()
      if (!originHost || (originHost !== u.host && originHost !== forwardedHost))
        return err('طلب من مصدر غير مسموح', 403)
    }
  }
  // Every mutating route reads its body through a per-route streaming cap
  // (bodyLimitForPath) instead of an unbounded req.json().
  let body: any = {}
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const raw = await readBodyCapped(req, bodyLimitForPath(p, method))
    if (raw === null)
      return err(p === '/backups/restore'
        ? 'حجم النسخة أكبر من الحد المسموح — الاستعادة مرفوضة'
        : 'حجم الطلب أكبر من الحد المسموح لهذا المسار', 413)
    if (p === '/backups/restore' && method === 'POST' && !raw.length)
      return err('ارفع ملف نسخة كاملة صالح')
    if (raw.length) {
      try { body = JSON.parse(raw.toString('utf8')) } catch { body = {} }
      if (!body || typeof body !== 'object') body = {}
    }
  }
  let logOrgId: string | null = null
  let logUserId: string | null = null

  try {
    await ensureWarehouseSchema(db)
    // ---- public ---------------------------------------------------------
    if (p === '/health' && method === 'GET') {
      await db.query('SELECT 1')
      return json({ ok: true })
    }


    // ---- per-shop Google Drive backup: OAuth callback + daily cron -------
    if (p === '/drive/callback' && method === 'GET') {
      const back = (status: string) => new Response(null, {
        status: 302, headers: { Location: `${u.origin}/?drive=${status}` } })
      const { config } = driveConfig()
      const code = u.searchParams.get('code') || ''
      const state = u.searchParams.get('state') || ''
      if (!config || !code || !state) return back('error')
      const stateRow = (await db.query(
        `DELETE FROM drive_oauth_states WHERE state_hash = $1 AND expires_at > now()
         RETURNING organization_id, user_id`, [hashState(state)]))[0]
      if (!stateRow) return back('error')
      try {
        const tokens = await exchangeCode(config, code)
        const email = await googleEmail(tokens.access_token)
        const folderId = await ensureKayanFolder(tokens.access_token)
        const existing = (await db.query(
          'SELECT refresh_token_encrypted FROM drive_connections WHERE organization_id = $1',
          [stateRow.organization_id]))[0]
        const encrypted = tokens.refresh_token
          ? encryptToken(tokens.refresh_token, config.encryptionKey)
          : existing?.refresh_token_encrypted
        if (!encrypted) return back('error')
        await db.query(
          `INSERT INTO drive_connections(organization_id, google_email, refresh_token_encrypted, folder_id, connected_by)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (organization_id) DO UPDATE SET google_email = EXCLUDED.google_email,
             refresh_token_encrypted = EXCLUDED.refresh_token_encrypted, folder_id = EXCLUDED.folder_id,
             connected_by = EXCLUDED.connected_by, connected_at = now(), updated_at = now()`,
          [stateRow.organization_id, email, encrypted, folderId, stateRow.user_id])
        return back('connected')
      } catch { return back('error') }
    }
    if (p === '/cron/expire-reservations' && method === 'GET') {
      if (!cronAuthorized(req)) return err('غير مصرح', 401)
      // Housekeeping rides the cron: expired sessions and stale login
      // attempt rows must not accumulate forever.
      await db.query(`DELETE FROM sessions WHERE expires_at < now() - interval '7 days'`).catch(() => undefined)
      await db.query(`DELETE FROM login_attempts WHERE updated_at < now() - interval '30 days' AND (locked_until IS NULL OR locked_until < now())`).catch(() => undefined)
      return json({ ok: true, ...(await expireAllStaleOnlineOrders(db)) })
    }
    if (p === '/cron/drive-backups' && method === 'GET') {
      if (!cronAuthorized(req)) return err('غير مصرح', 401)
      // Piggyback: reservation expiry rides this cron too, so it still runs
      // on plans where the dedicated hourly cron slot is unavailable.
      await expireAllStaleOnlineOrders(db).catch(() => undefined)
      const { config, missing } = driveConfig()
      if (!config) return json({ ok: false, configured: false, missing })
      // Due when: never backed up, last success was before today (Cairo),
      // or the last attempt failed at least 2 hours ago — a failed backup
      // is retried the same day instead of waiting for tomorrow.
      const due = await db.query(
        `SELECT dc.organization_id FROM drive_connections dc
         WHERE NOT EXISTS (
           SELECT 1 FROM backup_records br
           WHERE br.organization_id = dc.organization_id
             AND br.storage_provider = 'google_drive' AND br.status = 'completed'
             AND (br.completed_at AT TIME ZONE 'Africa/Cairo')::date
                 >= (now() AT TIME ZONE 'Africa/Cairo')::date)
           AND (dc.last_backup_at IS NULL
             OR dc.last_backup_status = 'completed'
             OR dc.last_backup_at < now() - interval '2 hours')`)
      const results: any[] = []
      for (const row of due) {
        try { results.push({ organizationId: row.organization_id, ...(await runDriveBackup(db, config, row.organization_id, 'scheduled')) }) }
        catch (e) { results.push({ organizationId: row.organization_id, ok: false, error: e instanceof Error ? e.message : 'failed' }) }
      }
      return json({ ok: true, due: due.length, results })
    }

    // ---- shop page shell with per-shop share preview ----------------------
    // vercel.json rewrites /shop/<slug> and /store/<slug> here, and the site
    // root here too so a shop's own domain opens its storefront while the
    // KAYAN domains keep opening the POS shell unchanged.
    const shopPageMatch = p.match(/^\/shop-page\/([a-z0-9][a-z0-9-]{1,38}[a-z0-9])$/i)
    if (shopPageMatch && method === 'GET') {
      const slug = shopPageMatch[1].toLowerCase()
      let canonical = `${u.origin}/shop/${slug}`
      try {
        const shop = await publicShop(db, slug)
        if (shop.settings.domain) canonical = `https://${shop.settings.domain}/`
      } catch { /* 404 preview below */ }
      return shopShareHtml(db, slug, u.origin, canonical)
    }
    if (p === '/shop-home' && method === 'GET') {
      const slug = await shopSlugForHost(db, u.hostname)
      if (slug) return shopShareHtml(db, slug, u.origin, `${u.origin}/`)
      const shell = (await fetchShell(u.origin)) || FALLBACK_SHELL
      return new Response(shell, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
          ...SECURITY_HEADERS,
        },
      })
    }

    // ---- public online storefront: /api/shop/<slug> ---------------------
    const shopMatch = p.match(/^\/shop\/([a-z0-9][a-z0-9-]{1,38}[a-z0-9])$/i)
    if (shopMatch && method === 'GET') {
      const slug = shopMatch[1].toLowerCase()
      const q = (u.searchParams.get('q') || '').trim()
      const category = (u.searchParams.get('category') || '').trim()
      const { page, pageSize, offset } = pageParams(u, 60, 500)
      const cursor = decodeCursor(u.searchParams.get('cursor'))
      const cacheKey = [shopCacheVersion, slug, q, category, pageSize,
        cursor ? `c:${cursor[0]}|${cursor[1]}` : `p:${page}`].join('\n')
      const hit = shopCache.get(cacheKey)
      if (hit && Date.now() - hit.at < SHOP_CACHE_TTL_MS)
        return new Response(hit.body, { headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=120',
          'X-Catalog-Cache': 'hit',
        } })
      const shop = await publicShop(db, slug)
      const cacheHeaders = {
        'Cache-Control': 'public, max-age=0, s-maxage=30, stale-while-revalidate=120',
        'X-Catalog-Cache': 'miss',
      }
      if (!shop.open) return json({ store: shop.store, settings: shop.settings, open: false, categories: [], products: [], branches: [] }, 200, cacheHeaders)
      // Legacy branch-only stock must show (or hide) correctly here too.
      await db.tx(async (tx) => {
        const mismatched = await tx.query(
          `SELECT bi.branch_id, bi.variant_id FROM branch_inventory bi
           JOIN branches br ON br.id = bi.branch_id AND br.organization_id = $1
           WHERE bi.quantity <> COALESCE((
             SELECT SUM(wi.quantity) FROM warehouse_inventory wi
             JOIN warehouses w ON w.id = wi.warehouse_id
             WHERE w.branch_id = bi.branch_id AND wi.variant_id = bi.variant_id), 0)`,
          [shop.org.id])
        for (const m of mismatched)
          await reconcileLegacyBranchStock(tx, m.branch_id, m.variant_id)
      })
      // Sold-out products stay in the catalog with quantity 0 so the
      // storefront can label them «نفذت»; ordering still checks real
      // stock below and refuses anything unavailable. Stock is one grouped
      // aggregate over branch_inventory, not a lateral per variant.
      const rows = await db.query(
        `SELECT pr.id, pr.name, pr.description, pr.image, pr.gender, pr.season, pr.material,
           c.name AS category_name, b.name AS brand_name,
           COALESCE(json_agg(json_build_object(
             'id', v.id, 'size', v.size, 'color', v.color,
             'price', v.sell_price / GREATEST(COALESCE(v.sale_unit_factor,1),1), 'qty', GREATEST(COALESCE(stock.qty, 0), 0)
           ) ORDER BY v.size, v.color) FILTER (WHERE v.id IS NOT NULL), '[]') AS variants
         FROM products pr
         JOIN categories c ON c.id = pr.category_id
         LEFT JOIN brands b ON b.id = pr.brand_id
         LEFT JOIN product_variants v ON v.product_id = pr.id AND v.sell_price > 0
           AND ROUND(v.sell_price / GREATEST(COALESCE(v.sale_unit_factor,1),1), 2) > 0
         LEFT JOIN (
           SELECT wi.variant_id, SUM(wi.quantity)::int AS qty
           FROM warehouse_inventory wi
           JOIN warehouses w ON w.id = wi.warehouse_id AND w.active AND w.include_in_store
             AND w.organization_id = $1
           JOIN branches br ON br.id = w.branch_id AND br.active
           GROUP BY wi.variant_id
         ) stock ON stock.variant_id = v.id
         WHERE pr.organization_id = $1 AND pr.online_visible
           -- Priceless products are filtered BEFORE the LIMIT: filtering
           -- after it let them eat page slots and hide priced products.
           AND EXISTS (SELECT 1 FROM product_variants pv
                        WHERE pv.product_id = pr.id AND pv.sell_price > 0
                          AND ROUND(pv.sell_price / GREATEST(COALESCE(pv.sale_unit_factor,1),1), 2) > 0)
           AND ($2 = '' OR ${arabicSearchSql('pr.name')} LIKE $2 ESCAPE '\\'
                OR ${arabicSearchSql('c.name')} LIKE $2 ESCAPE '\\')
           AND ($3 = '' OR ${arabicSearchSql('c.name')} = $3)
           AND ($6::text IS NULL OR (pr.name, pr.id) > ($6, $7::uuid))
         GROUP BY pr.id, c.name, b.name
         ORDER BY pr.name, pr.id LIMIT $4 OFFSET $5`,
        [shop.org.id, arabicLikePattern(q), normalizeArabicText(category), pageSize, cursor ? 0 : offset,
         cursor ? cursor[0] : null, cursor ? cursor[1] : null])
      const [shopCount] = await db.query(
        `SELECT COUNT(*)::int AS total FROM products pr
         JOIN categories c ON c.id = pr.category_id
         WHERE pr.organization_id = $1 AND pr.online_visible
           AND EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = pr.id AND v.sell_price > 0
                         AND ROUND(v.sell_price / GREATEST(COALESCE(v.sale_unit_factor,1),1), 2) > 0)
           AND ($2 = '' OR ${arabicSearchSql('pr.name')} LIKE $2 ESCAPE '\\'
                OR ${arabicSearchSql('c.name')} LIKE $2 ESCAPE '\\')
           AND ($3 = '' OR ${arabicSearchSql('c.name')} = $3)`,
        [shop.org.id, arabicLikePattern(q), normalizeArabicText(category)])
      const shopCategories = await db.query(
        `SELECT DISTINCT c.name FROM products pr JOIN categories c ON c.id = pr.category_id
         WHERE pr.organization_id = $1 AND pr.online_visible
           AND EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = pr.id AND v.sell_price > 0
                         AND ROUND(v.sell_price / GREATEST(COALESCE(v.sale_unit_factor,1),1), 2) > 0)
         ORDER BY c.name`, [shop.org.id])
      const products = rows
        .map((r: any) => ({
          id: r.id, name: r.name, description: r.description, image: publicImage(r.image),
          gender: r.gender, season: r.season, material: r.material,
          category: r.category_name, brand: r.brand_name,
          // Availability only — exact stock counts are internal data.
          variants: (r.variants || []).map((v: any) => ({
            id: v.id, size: v.size, color: v.color,
            price: money(v.price),
            inStock: Number(v.qty || 0) > 0,
            availability: Number(v.qty || 0) <= 0 ? 'out'
              : Number(v.qty || 0) <= 3 ? 'low' : 'in_stock',
          })),
        }))
        .filter((pr: any) => pr.variants.length > 0)
      const categories = shopCategories.map((r: any) => r.name)
      const last = rows[rows.length - 1]
      const body = JSON.stringify({
        store: shop.store, settings: shop.settings, open: true, categories, products,
        branches: shop.branches.map((b: any) => ({ key: pickupBranchKey(shop.org.id, b.id), name: b.name, address: b.address || null })),
        ...pageMeta(Number(shopCount.total || 0), page, pageSize),
        nextCursor: rows.length === pageSize && last ? encodeCursor(last.name, last.id) : null,
      })
      shopCache.set(cacheKey, { at: Date.now(), body })
      return new Response(body, { headers: { 'Content-Type': 'application/json', ...cacheHeaders } })
    }

    const shopOrderMatch = p.match(/^\/shop\/([a-z0-9][a-z0-9-]{1,38}[a-z0-9])\/orders$/i)
    if (shopOrderMatch && method === 'POST') {
      const shop = await publicShop(db, shopOrderMatch[1].toLowerCase())
      if (!shop.open) fail('المتجر مقفول مؤقتًا', 403)
      const orgId = shop.org.id
      const settings = shop.settings
      if (String(body.website || '').trim()) fail('تعذر إرسال الطلب، حاول تاني')
      // One clean line per identity field: embedded newlines/control or
      // bidi-override characters forge extra lines in the WhatsApp/admin
      // order text. Over-limit text is refused, never silently truncated
      // (the cut tail of an address is the apartment/floor).
      const cleanField = (raw: unknown, label: string, max: number) => {
        const text = String(raw ?? '')
          .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, ' ')
          .replace(/\s+/g, ' ').trim()
        if (text.length > max) fail(`${label} طويل زيادة — اختصره لـ${max} حرف أو أقل`)
        return text || null
      }
      const customerName = cleanField(body.customerName || body.name, 'الاسم', 120) || ''
      const phoneNormalized = normalizeEgyptianMobile(body.customerPhone || body.phone)
      // Canonical or refused: 'PICKUP' used to fall through to delivery
      // (fee + address demanded), and any garbage silently meant delivery.
      const fulfillmentRaw = String(body.fulfillment ?? 'delivery').trim().toLowerCase()
      if (fulfillmentRaw !== 'delivery' && fulfillmentRaw !== 'pickup')
        fail('طريقة استلام غير صحيحة')
      const fulfillment = fulfillmentRaw
      const pickupBranchId = fulfillment === 'pickup'
        ? (shop.branches.find((b: any) =>
            pickupBranchKey(orgId, b.id) === String(body.pickupBranchKey || '')
            || (isUuid(body.pickupBranchId) && b.id === body.pickupBranchId))?.id ?? null)
        : null
      // Pickup must name its branch: without one the order reserved from
      // any branch and the buyer had no idea where to collect it.
      if (fulfillment === 'pickup' && !pickupBranchId)
        fail('اختر فرع الاستلام من المحل')
      const ip = String(req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || '')
        .split(',')[0].trim()
      const ipHash = ip
        ? createHash('sha256').update(`${orgId}|${ip}`).digest('hex') : null
      // A pickup order carries no delivery address: the form keeps the
      // typed address when the buyer switches delivery -> pickup, and
      // storing it polluted the order and the new customer's address.
      const city = fulfillment === 'pickup' ? null : cleanField(body.city, 'المدينة', 80)
      const address = fulfillment === 'pickup' ? null : cleanField(body.address, 'العنوان', 300)
      const notes = cleanField(body.notes, 'الملاحظات', 500)
      const idempotencyKey = String(body.idempotencyKey || '').trim() || null
      if (idempotencyKey && idempotencyKey.length > 128) fail('مفتاح الطلب غير صحيح')
      if (!customerName) fail('اكتب اسمك')
      if (!phoneNormalized) fail('اكتب رقم موبايل مصري صحيح (01xxxxxxxxx)')
      if (fulfillment === 'delivery' && !settings.deliveryEnabled)
        fail('التوصيل غير متاح حاليًا، اختر الاستلام من المحل')
      if (fulfillment === 'pickup' && !settings.pickupEnabled)
        fail('الاستلام من المحل غير متاح حاليًا، اختر التوصيل')
      if (fulfillment === 'delivery' && !address) fail('اكتب عنوان التوصيل')
      const itemsIn = Array.isArray(body.items) ? body.items : []
      if (!itemsIn.length || itemsIn.length > 50) fail('السلة فاضية أو كبيرة زيادة')
      const merged = new Map<string, number>()
      // The price the buyer saw in the cart. It never SETS the price
      // (the database does); it only guards against a silent change
      // between cart and checkout — see PRICE_CHANGED below.
      const expectedPrices = new Map<string, number>()
      for (const it of itemsIn) {
        const qty = Math.trunc(Number(it?.quantity))
        if (!isUuid(it?.variantId) || typeof it?.quantity !== 'number'
          || !Number.isInteger(it.quantity) || !Number.isFinite(qty) || qty <= 0
          || qty > ONLINE_ORDER_RATE.maxPiecesPerVariant)
          fail('كمية غير صحيحة في السلة')
        if (it?.expectedUnitPrice !== undefined) {
          const expected = parseSettingNumber(it.expectedUnitPrice)
          if (expected === null) fail('سعر غير صحيح في السلة')
          const prior = expectedPrices.get(it.variantId)
          if (prior !== undefined && money(prior) !== money(expected))
            fail('أسعار مختلفة لنفس الصنف في السلة — حدّث الصفحة وحاول تاني', 409)
          expectedPrices.set(it.variantId, expected)
        }
        merged.set(it.variantId, (merged.get(it.variantId) ?? 0) + qty)
      }
      const expectedTotal = body.expectedTotal === undefined
        ? null : parseSettingNumber(body.expectedTotal)
      if (body.expectedTotal !== undefined && expectedTotal === null)
        fail('إجمالي غير صحيح في السلة')
      // The per-variant cap applies AFTER merging: repeating one variant
      // in several lines must not bypass it (20 + 20 of the same piece).
      for (const qty of merged.values())
        if (qty > ONLINE_ORDER_RATE.maxPiecesPerVariant)
          fail(`الصنف الواحد بحد أقصى ${ONLINE_ORDER_RATE.maxPiecesPerVariant} قطعة في الطلب — كلمنا واتساب لطلب أكبر`)
      const totalPieces = [...merged.values()].reduce((a, b) => a + b, 0)
      if (totalPieces > ONLINE_ORDER_RATE.maxPiecesPerOrder)
        fail(`الطلب الواحد بحد أقصى ${ONLINE_ORDER_RATE.maxPiecesPerOrder} قطعة — كلمنا واتساب لطلب أكبر`)
      await ensureOnlineOrderTaxSchema(db)
      await expireStaleOnlineOrders(db, orgId)
      return await db.tx(async (tx) => {
        if (idempotencyKey) {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
            [orgId + ':online-order:' + idempotencyKey])
          const prev = (await tx.query(
            'SELECT * FROM online_orders WHERE organization_id = $1 AND idempotency_key = $2',
            [orgId, idempotencyKey]))[0]
          if (prev && ['cancelled', 'returned'].includes(prev.status))
            throw new HttpError('الطلب السابق بنفس المفتاح اتلغى — ابعت طلبًا جديدًا', 409,
              { code: 'ORDER_CANCELLED', status: prev.status })
          if (prev) {
            // The key dedupes ONE order: reuse with a different buyer or
            // cart must never hand back the first buyer's name/address/
            // phone as a «duplicate» (scenario4). Exact replay still does.
            const prevItems = await tx.query(
              'SELECT variant_id, quantity FROM online_order_items WHERE order_id = $1', [prev.id])
            const sameItems = prevItems.length === merged.size && prevItems.every((i: any) =>
              merged.get(i.variant_id) === Number(i.quantity))
            const sameOrder = sameItems
              && prev.customer_phone_normalized === phoneNormalized
              && prev.customer_name === customerName
              && prev.fulfillment === fulfillment
              && (prev.city || null) === city && (prev.address || null) === address
              && (prev.notes || null) === notes
              && (prev.pickup_branch_id || null) === pickupBranchId
            if (!sameOrder)
              throw new HttpError('مفتاح الطلب مستخدم لطلب مختلف — ابعت طلبًا جديدًا', 409,
                { code: 'IDEMPOTENCY_MISMATCH' })
            return json({ ...publicOnlineOrderJson(await onlineOrderWithItems(tx, prev.id)), duplicate: true })
          }
        }
        // Item 17: fake orders must not be able to reserve the whole shop.
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
          [orgId + ':online-rate:' + phoneNormalized])
        if (ipHash) await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
          [orgId + ':online-rate-ip:' + ipHash])
        const [rate] = await tx.query(
          `SELECT
             COUNT(*) FILTER (WHERE customer_phone_normalized = $2
               AND created_at >= now() - interval '1 hour')::int AS phone_hour,
             COUNT(*) FILTER (WHERE $3::text IS NOT NULL AND order_ip_hash = $3
               AND created_at >= now() - interval '1 hour')::int AS ip_hour,
             COUNT(*) FILTER (WHERE customer_phone_normalized = $2
               AND status IN ('new','confirmed','preparing','ready','shipped'))::int AS phone_active
           FROM online_orders WHERE organization_id = $1`,
          [orgId, phoneNormalized, ipHash])
        if (Number(rate.phone_hour) >= ONLINE_ORDER_RATE.perPhonePerHour
          || Number(rate.ip_hour) >= ONLINE_ORDER_RATE.perIpPerHour)
          fail('طلبات كتير في وقت قصير — استنى شوية وحاول تاني، أو كلمنا واتساب', 429)
        if (Number(rate.phone_active) >= ONLINE_ORDER_RATE.activePerPhone)
          fail('عندك طلبات لسه ما اتأكدتش — المحل هيتواصل معاك لتأكيدها الأول', 429)
        // Pricing pass first (prices always from DB): the buyer's expected
        // price/total is checked BEFORE any stock moves, so a price or
        // delivery-fee change during the cart is a clean refusal with the
        // current figures — never a silent higher charge, never a
        // half-reserved order. No coupon/discount field exists or is read.
        let subtotal = 0
        const lines: any[] = []
        for (const [variantId, qty] of [...merged.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          const v = (await tx.query(
            `SELECT v.*, pr.name AS product_name FROM product_variants v
             JOIN products pr ON pr.id = v.product_id
             WHERE v.id = $1 AND v.organization_id = $2 AND pr.online_visible AND v.sell_price > 0`,
            [variantId, orgId]))[0]
          if (!v) fail('صنف غير متاح في المتجر', 404)
          const unitPrice = money(Number(v.sell_price) / Math.max(1, Math.trunc(Number(v.sale_unit_factor) || 1)))
          // A dozen priced at a piastre rounds the piece to 0.00: that is
          // a priceless variant, not a free order with free delivery.
          if (unitPrice <= 0) fail('صنف غير متاح في المتجر', 404)
          const lineTotal = money(unitPrice * qty)
          subtotal = money(subtotal + lineTotal)
          lines.push({
            variantId, qty, unitPrice, unitCost: money(v.cost_price), total: lineTotal,
            productName: v.product_name, size: v.size, color: v.color, allocations: [],
          })
        }
        const deliveryFee = fulfillment === 'pickup' || subtotal <= 0
          || (settings.freeDeliveryAbove > 0 && subtotal >= settings.freeDeliveryAbove)
          ? 0 : settings.deliveryFee
        // Store orders follow the shop's VAT rule like POS sales:
        // exclusive prices get tax added, inclusive prices extract it.
        // The snapshot rides on the order so delivery records this tax
        // even if the setting changes in between.
        const tax = computeTax(subtotal, settings.vatEnabled ? settings.vatRate : 0,
          settings.vatInclusive)
        const total = money(tax.total + deliveryFee)
        const priceMoved = lines.some(l => {
          const expected = expectedPrices.get(l.variantId)
          return expected !== undefined && money(expected) !== l.unitPrice
        }) || (expectedTotal !== null && money(expectedTotal) !== total)
        if (priceMoved)
          throw new HttpError(
            'الأسعار أو رسوم التوصيل اتغيرت وانت بتطلب — راجع الإجمالي الجديد وأكّد الطلب تاني',
            409, {
              code: 'PRICE_CHANGED', subtotal, deliveryFee,
              taxAmount: tax.taxAmount, total,
              items: lines.map(l => ({
                variantId: l.variantId, quantity: l.qty,
                unitPrice: l.unitPrice, total: l.total,
              })),
            })
        // Reserve stock branch by branch (largest pile first).
        for (const line of lines) {
          const { variantId, qty } = line
          // Pickup orders reserve ONLY from the pickup branch: reserving
          // elsewhere promised stock at a branch that does not have it.
          // Only warehouses included in the online store can reserve.
          const legacyBranches = await tx.query(
            `SELECT bi.branch_id FROM branch_inventory bi
             JOIN branches br ON br.id = bi.branch_id AND br.organization_id = $2
             WHERE bi.variant_id = $1 AND ($3::uuid IS NULL OR bi.branch_id = $3)`,
            [variantId, orgId, pickupBranchId])
          for (const b of legacyBranches)
            await reconcileLegacyBranchStock(tx, b.branch_id, variantId)
          const piles = await tx.query(
            `SELECT w.branch_id, w.id AS warehouse_id, wi.quantity
             FROM warehouse_inventory wi
             JOIN warehouses w ON w.id = wi.warehouse_id AND w.active AND w.include_in_store
               AND w.organization_id = $2
             JOIN branches br ON br.id = w.branch_id AND br.active AND br.organization_id = $2
             WHERE wi.variant_id = $1 AND wi.quantity > 0
               AND ($3::uuid IS NULL OR w.branch_id = $3)
             ORDER BY (w.branch_id = $3) DESC, w.priority, wi.quantity DESC, br.code
             FOR UPDATE OF wi`,
            [variantId, orgId, pickupBranchId])
          const available = piles.reduce((sum: number, r: any) => sum + Number(r.quantity), 0)
          // The error carries the exact correction (variant + available)
          // so the cart can clamp itself instead of trapping the buyer
          // retrying the same over-stock quantity.
          if (available < qty)
            throw new HttpError(pickupBranchId
              ? (available <= 0
                  ? `الصنف ${line.productName} مش متوفر في فرع الاستلام المختار — اختر فرعًا تاني أو التوصيل`
                  : `المخزون في فرع الاستلام لا يكفي للصنف ${line.productName} بالكمية دي — قلّل الكمية أو اختر التوصيل`)
              : (available <= 0
                  ? `الصنف ${line.productName} نفذت كميته ومش متاح للطلب`
                  : `المخزون لا يكفي للصنف ${line.productName} بالكمية دي — قلّل الكمية أو كلمنا واتساب`),
              409, { code: 'INSUFFICIENT_STOCK', variantId, requested: qty, available })
          let remaining = qty
          for (const pile of piles) {
            if (remaining <= 0) break
            const take = Math.min(remaining, Number(pile.quantity))
            await adjustWarehouseStock(tx, { branchId: pile.branch_id,
              warehouseId: pile.warehouse_id, variantId, delta: -take,
              reservedDelta: take })
            line.allocations.push({ branchId: pile.branch_id,
              warehouseId: pile.warehouse_id, quantity: take })
            remaining -= take
          }
        }
        // Customer joins the shop's customer base (same phone = same customer).
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [orgId + ':' + phoneNormalized])
        let customer = (await tx.query(
          'SELECT id FROM customers WHERE organization_id = $1 AND phone_normalized = $2',
          [orgId, phoneNormalized]))[0]
        if (!customer) {
          customer = (await tx.query(
            `INSERT INTO customers(organization_id, name, phone, phone_normalized, address, source)
             VALUES ($1,$2,$3,$3,$4,'online_store') RETURNING id`,
            [orgId, customerName, phoneNormalized,
             [city, address].filter(Boolean).join('، ') || null]))[0]
        }
        const seq = (await tx.query(
          `INSERT INTO online_order_sequences(organization_id, date_key, current_value)
           VALUES ($1, $2, 1)
           ON CONFLICT (organization_id, date_key)
           DO UPDATE SET current_value = online_order_sequences.current_value + 1
           RETURNING current_value`, [orgId, cairoDate()]))[0]
        const orderNo = `WEB-${cairoDate().replaceAll('-', '')}-${String(seq.current_value).padStart(4, '0')}`
        const fulfillmentBranch = pickupBranchId
          || lines[0]?.allocations[0]?.branchId || shop.branches[0]?.id || null
        const order = (await tx.query(
          `INSERT INTO online_orders(organization_id, branch_id, pickup_branch_id, customer_id, order_no, fulfillment,
             payment_method, customer_name, customer_phone, customer_phone_normalized, city, address, notes,
             subtotal, delivery_fee, total, idempotency_key, order_ip_hash, reservation_expires_at,
             tax_rate, tax_amount, tax_inclusive)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$14,$15,$16,$17,
             now() + ($18 || ' hours')::interval, $19, $20, $21) RETURNING *`,
          [orgId, fulfillmentBranch, pickupBranchId, customer.id, orderNo, fulfillment,
           fulfillment === 'pickup' ? 'pickup' : 'cod', customerName, phoneNormalized,
           city, address, notes, subtotal, deliveryFee, total, idempotencyKey, ipHash,
           String(ONLINE_RESERVATION_HOURS),
           settings.vatEnabled ? settings.vatRate : 0, tax.taxAmount,
           settings.vatInclusive]))[0]
        for (const l of lines) {
          const item = (await tx.query(
            `INSERT INTO online_order_items(order_id, variant_id, product_name, size, color, quantity, unit_price, unit_cost, total)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [order.id, l.variantId, l.productName, l.size, l.color, l.qty, l.unitPrice, l.unitCost, l.total]))[0]
          for (const a of l.allocations) {
            await tx.query(
              `INSERT INTO online_order_allocations(order_id, order_item_id, branch_id, warehouse_id, variant_id, quantity)
               VALUES ($1,$2,$3,$4,$5,$6)`,
              [order.id, item.id, a.branchId, a.warehouseId, l.variantId, a.quantity])
            await stockMovement(tx, { orgId, branchId: a.branchId,
              warehouseId: a.warehouseId, variantId: l.variantId,
              type: 'ONLINE_ORDER', quantity: -a.quantity,
              referenceType: 'online_order', referenceId: order.id,
              unitCost: l.unitCost })
          }
        }
        return json(publicOnlineOrderJson(await onlineOrderWithItems(tx, order.id)), 201)
      })
    }

    if (p === '/auth/setup' && method === 'GET') {
      const existing = await db.query('SELECT 1 FROM users LIMIT 1')
      return json({ needsSetup: existing.length === 0 })
    }

    if (p === '/auth/setup' && method === 'POST') {
      const username = String(body.username || '').trim().toLowerCase()
      const pin = String(body.pin || '')
      const password = String(body.password || '')
      const name = String(body.name || '').trim()
      const storeName = String(body.storeName || '').trim()
      const pwErr = validateStrongPassword(password, username)
      const pinErr = validateCashierPin(pin)
      if (!username || !name || !storeName || pwErr || pinErr)
        return err(pwErr || pinErr || 'اسم المستخدم والاسم واسم المحل وكلمة مرور قوية وPIN تشغيلي 6 أرقام مطلوبة')
      // IP cap before the two scrypt hashes in createTenant: first-run
      // setup is a one-time action, never a burst.
      if (!(await reserveAttempt(db, `setup:${clientIp(req)}`, 5, 60)))
        fail('محاولات كثيرة، حاول بعد قليل', 429)
      return await db.tx(async (tx) => {
        // Serialize first-run setup: two concurrent requests on an empty
        // DB must not both pass the no-users check and both become
        // platform admins.
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext('kayan-first-setup'))`)
        const existing = await tx.query('SELECT 1 FROM users LIMIT 1')
        if (existing.length) fail('النظام مُهيأ بالفعل', 409)
        // First-run owner install: grandfathered legacy plan, no trial expiry.
        const { organization, user } = await createTenant(tx, {
          organizationName: storeName, slug: body.slug, username, pin, password, name,
          storeAddress: body.storeAddress, storePhone: body.storePhone, planCode: 'legacy', platformAdmin: true,
        })
        const token = await createSession(tx, user.id)
        return json({ ok: true, user, organization }, 201, { 'Set-Cookie': sessionCookie(token, req) })
      })
    }

    if (p === '/auth/signup' && method === 'POST') {
      // Self-serve new tenant: organization + 14-day trial + main branch + admin.
      const organizationName = String(body.organizationName || body.storeName || '').trim()
      const username = String(body.username || '').trim().toLowerCase()
      const pin = String(body.pin || '')
      const password = String(body.password || '')
      const name = String(body.name || '').trim()
      const planCode = ['trial', 'basic', 'growth'].includes(body.planCode) ? body.planCode : 'trial'
      const pwErr = validateStrongPassword(password, username)
      const pinErr = validateCashierPin(pin)
      if (!organizationName || !username || !name || !/^[a-z0-9._-]{3,40}$/.test(username) || pwErr || pinErr)
        return err(pwErr || pinErr || 'اسم المتجر واسم مستخدم (حروف إنجليزية/أرقام) والاسم وكلمة مرور قوية وPIN تشغيلي 6 أرقام مطلوبة')
      // IP cap on shop creation: each signup costs two scrypt hashes and a
      // tenant, so unbounded signups are both a CPU DoS and trial-farm
      // spam. 10/hour/IP is far above a reseller onboarding real shops;
      // successes are NOT refunded — creating shops is the limited action.
      if (!(await reserveAttempt(db, `signup:${clientIp(req)}`, 10, 60)))
        fail('إنشاء محلات كتير من نفس الشبكة في وقت قصير — استنى شوية وحاول تاني', 429)
      return await db.tx(async (tx) => {
        const { organization, user } = await createTenant(tx, {
          organizationName, slug: body.slug, username, pin, password, name,
          storeAddress: body.storeAddress, storePhone: body.storePhone, planCode, trialDays: 14,
        })
        const token = await createSession(tx, user.id)
        const tenant = await loadTenant(tx, user.id)
        return json({ ok: true, user, organization, subscription: tenant ? tenantSummary(tenant).subscription : null },
          201, { 'Set-Cookie': sessionCookie(token, req) })
      })
    }

    if (p === '/auth/login' && method === 'POST') {
      // Store-bound login: random shop code + username + secret. The public
      // store slug (/shop/<slug>) is NOT accepted here: it is printed on
      // every storefront link, so accepting it would hand attackers the
      // first factor for free. Only the unguessable shop code counts.
      const username = String(body.username || '').trim().toLowerCase()
      const secret = String(body.password || body.pin || '')
      const shopCode = normalizeShopCode(body.shopCode || body.organizationShopCode || '')
      if (!shopCode)
        throw new HttpError('أدخل كود المحل للدخول', 400, { code: 'SHOP_CODE_REQUIRED' })
      if (!username || !secret) fail('بيانات الدخول غير صحيحة', 401)
      const ip = clientIp(req)
      // Reserve attempts atomically BEFORE verifying: parallel guesses
      // serialize on the counter rows instead of all passing a stale
      // "not locked" read. Two keys: per-IP overall (bounds scrypt cost
      // and guessing across many usernames/shops from one address;
      // refunded on success so a busy shop NAT is not locked out) and
      // per IP+shop+username as before.
      const ipWideKey = `login-ip:${ip}`
      if (!(await reserveAttempt(db, ipWideKey, 30, LOCK_MINUTES)))
        fail('محاولات كثيرة، حاول بعد قليل', 429)
      const ipKey = `login:${ip}|${shopCode}|${username}`
      if (!(await reserveAttempt(db, ipKey, 10, LOCK_MINUTES)))
        fail('محاولات كثيرة، حاول بعد قليل', 429)
      const row = (await db.query(
        `SELECT u.*, o.slug AS organization_slug, o.shop_code AS organization_shop_code, o.name AS organization_name
         FROM users u JOIN organizations o ON o.id = u.organization_id
         WHERE lower(u.username) = $1 AND u.active
           AND upper(o.shop_code) = $2`,
        [username, shopCode]))[0]
      let locked = false
      if (row) {
        // Same atomic reservation on the account counter: increment first,
        // verify after. Once the increment sets locked_until, later
        // parallel attempts update zero rows and never reach verification.
        const reserved = await db.query(
          `UPDATE users SET
             failed_logins = CASE WHEN failed_logins + 1 > $2 THEN 0 ELSE failed_logins + 1 END,
             lock_count = CASE WHEN failed_logins + 1 > $2 THEN lock_count + 1 ELSE lock_count END,
             locked_until = CASE WHEN failed_logins + 1 > $2
               THEN now() + (($3 * power(2, LEAST(lock_count, 4))) || ' minutes')::interval
               ELSE locked_until END
           WHERE id = $1 AND (locked_until IS NULL OR locked_until <= now())
           RETURNING (locked_until IS NOT NULL AND locked_until > now()) AS locked`,
          [row.id, MAX_FAILED_LOGINS, LOCK_MINUTES])
        locked = !reserved.length || Boolean(reserved[0].locked)
      }
      // Admins/managers: strong password once set; legacy PIN only until the
      // forced upgrade. Cashiers: PIN (6 digits after upgrade). Unknown
      // user/shop still pays a scrypt verify so timing does not enumerate.
      const stored = row
        ? (row.role === 'cashier' || !row.password_hash ? row.pin_hash : row.password_hash)
        : DUMMY_SECRET_HASH
      // Always run the verify — including unknown user/shop and locked
      // accounts. The old `Boolean(row) && !locked && verify(...)`
      // short-circuited, so unknown usernames answered instantly and
      // timing enumerated real accounts despite the dummy hash.
      const verified = await verifySecret(secret, stored)
      const ok = Boolean(row) && !locked && verified
      if (!ok) {
        await auditEvent(db, row?.organization_id || null, row?.id || null,
          row?.branch_id || null, locked ? 'login_locked' : 'login_failed',
          row?.id || null, { username })
        fail(locked ? 'الحساب مقفل مؤقتًا بسبب محاولات كثيرة، حاول بعد قليل' : 'بيانات الدخول غير صحيحة',
          locked ? 429 : 401)
      }
      await db.query('UPDATE users SET failed_logins = 0, lock_count = 0, locked_until = NULL WHERE id = $1', [row.id])
      await clearAttempts(db, ipKey)
      await refundAttempt(db, ipWideKey)
      // Opportunistic scrypt upgrade for legacy-format hashes.
      if (needsRehash(stored)) {
        const col = row.role === 'cashier' || !row.password_hash ? 'pin_hash' : 'password_hash'
        await db.query(`UPDATE users SET ${col} = $2 WHERE id = $1`, [row.id, await hashSecret(secret)])
          .catch(() => undefined)
      }
      await auditEvent(db, row.organization_id, row.id, row.branch_id, 'login', row.id, { username })
      const token = await createSession(db, row.id)
      const seesShopCode = row.role === 'admin' || row.role === 'manager'
      const user = { id: row.id, username: row.username, name: row.name, role: row.role, branch_id: row.branch_id,
        organization_id: row.organization_id, organizationSlug: row.organization_slug,
        ...(seesShopCode ? { organizationShopCode: row.organization_shop_code, shopCode: row.organization_shop_code } : {}),
        organizationName: row.organization_name,
        mustChangeCredential: Boolean(row.must_change_password || row.must_change_pin) }
      return json({ ok: true, user }, 200, { 'Set-Cookie': sessionCookie(token, req) })
    }

    // ---- authenticated --------------------------------------------------
    const authed = await userFromRequest(db, req)
    if (!authed) return err('غير مصرح', 401)
    const tenant = await loadTenant(db, authed.id)
    if (!tenant) return err('حسابك غير مرتبط بمتجر', 403)
    const orgId = tenant.organization_id
    logOrgId = orgId; logUserId = authed.id
    const user: SessionUser = { ...authed, organization_id: orgId } as SessionUser
    const isManager = user.role === 'admin' || user.role === 'manager'
    // Expired trial/subscription: reads and billing stay open, writes stop.
    // Closing an already-open shift is wind-down, not new business: the
    // drawer must be reconcilable the day the subscription lapses.
    const shiftClose = (p === '/register-sessions' && method === 'PATCH') ||
      (method === 'POST' && /^\/register-sessions\/[0-9a-f-]{36}\/close$/i.test(p))
    // Security/order wind-down is not new business either: cancelling a
    // store order placed before expiry (restock, COD never charged),
    // deactivating a user, revoking a branch grant, and revoking my
    // other sessions must stay possible while expired — otherwise a
    // compromised cashier keeps read access until the owner renews.
    // Confirming/delivering the order, re-granting, and every other
    // write stay locked.
    const windDown = shiftClose ||
      (method === 'PATCH' && /^\/online-orders\/[0-9a-f-]{36}$/i.test(p) &&
        body.status === 'cancelled') ||
      (method === 'DELETE' && /^\/users\/[0-9a-f-]{36}$/i.test(p)) ||
      (method === 'POST' && /^\/users\/[0-9a-f-]{36}\/branches$/i.test(p) &&
        body.grant === false) ||
      (method === 'POST' && p === '/auth/sessions/revoke-others')
    if (!tenant.writable && method !== 'GET' && !windDown &&
        !['/auth/logout', '/auth/change-credential', '/billing/checkout', '/billing/instapay', '/onboarding', '/client-errors'].includes(p) && !p.startsWith('/admin/subscription-payments'))
      throw new HttpError(
        tenant.org_status !== 'active'
          ? 'حساب المتجر موقوف. تواصل مع الدعم.'
          : 'انتهت فترة التجربة/الاشتراك. البيانات متاحة للقراءة، وفعّل الاشتراك لاستئناف البيع والتعديل.',
        402, { code: 'SUBSCRIPTION_INACTIVE', ...tenantSummary(tenant, isManager) })
    await ensureSaleItemUnitSchema(db)
    const requestedBranch = isUuid(body.branchId) ? body.branchId
      : isUuid(u.searchParams.get('branchId')) ? u.searchParams.get('branchId') : null
    const branchId = await resolveBranch(db, user, orgId, requestedBranch)
    const needBranch = () => (branchId ? null : err('المستخدم غير مرتبط بفرع', 400))

    if (p === '/auth/me' && method === 'GET')
      return json({ user, ...tenantSummary(tenant, isManager) })
    if (p === '/auth/logout' && method === 'POST') {
      await destroySession(db, req)
      return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(req) })
    }
    // Session management: see own sessions, revoke every other device.
    if (p === '/auth/sessions' && method === 'GET') {
      const m = (req.headers.get('cookie') || '').match(/tayba_session=([a-f0-9]{64})/)
      const currentHash = m ? createHash('sha256').update(m[1]).digest('hex') : ''
      const rows = await db.query(
        `SELECT created_at, expires_at, (token_hash = $2) AS current
         FROM sessions WHERE user_id = $1 AND expires_at > now()
         ORDER BY created_at DESC LIMIT 50`, [user.id, currentHash])
      return json({ items: rows.map((r: any) => ({
        createdAt: r.created_at, idleExpiresAt: r.expires_at, current: Boolean(r.current) })) })
    }
    if (p === '/auth/sessions/revoke-others' && method === 'POST') {
      const m = (req.headers.get('cookie') || '').match(/tayba_session=([a-f0-9]{64})/)
      const currentHash = m ? createHash('sha256').update(m[1]).digest('hex') : ''
      const rows = await db.query(
        'DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2 RETURNING token_hash',
        [user.id, currentHash])
      await auditEvent(db, orgId, user.id, user.branch_id, 'sessions_revoked', user.id,
        { revoked: rows.length })
      return json({ ok: true, revoked: rows.length })
    }
    if (p === '/auth/change-credential' && method === 'POST') {
      const me = (await db.query('SELECT * FROM users WHERE id = $1 AND organization_id = $2', [user.id, orgId]))[0]
      if (!me) fail('المستخدم غير موجود', 404)
      const current = String(body.currentSecret || body.currentPin || '')
      // Guessing the current secret through a stolen session locks like
      // every other PIN check; PIN-based accounts share the operational
      // PIN counter so purposes cannot be rotated to multiply guesses.
      const credKey = me.role === 'cashier' || !me.password_hash ? `pin:${me.id}` : `cred:${me.id}`
      if (!(await reserveAttempt(db, credKey, MAX_FAILED_LOGINS, LOCK_MINUTES))) {
        await auditEvent(db, orgId, user.id, user.branch_id, 'credential_change_locked', me.id, {})
        fail('محاولات كثيرة، حاول بعد قليل', 429)
      }
      const currentOk = me.role === 'cashier'
        ? await verifyPin(current, me.pin_hash)
        : me.password_hash ? await verifySecret(current, me.password_hash) : await verifyPin(current, me.pin_hash)
      if (!currentOk) {
        await auditEvent(db, orgId, user.id, user.branch_id, 'credential_change_failed', me.id, {})
        fail('بيانات الدخول الحالية غير صحيحة', 403)
      }
      await clearAttempts(db, credKey)
      // A manager proving the current password and setting a new PIN also
      // clears the operational-PIN lock, or the fresh PIN stays unusable.
      await clearAttempts(db, `pin:${me.id}`)
      const newPin = String(body.newPin || '')
      const pinErr = validateCashierPin(newPin)
      if (pinErr) fail(pinErr)
      if (me.role === 'cashier') {
        if (await verifyPin(newPin, me.pin_hash)) fail('اختر PIN جديد مختلف عن الحالي')
        await db.query(
          `UPDATE users SET pin_hash = $2, must_change_pin = false,
             credential_version = credential_version + 1,
             failed_logins = 0, lock_count = 0, locked_until = NULL
           WHERE id = $1 AND organization_id = $3`,
          [user.id, await hashPin(newPin), orgId])
      } else {
        const newPassword = String(body.newPassword || '')
        const pwErr = validateStrongPassword(newPassword, me.username)
        if (pwErr) fail(pwErr)
        if (me.password_hash && await verifySecret(newPassword, me.password_hash))
          fail('اختر كلمة مرور جديدة مختلفة عن الحالية')
        // The forced upgrade exists because the old PIN is the only thing
        // that opened the account; keeping it defeats the whole upgrade.
        if (me.pin_hash && await verifyPin(newPin, me.pin_hash))
          fail('اختر PIN جديد مختلف عن الحالي')
        await db.query(
          `UPDATE users SET password_hash = $2, pin_hash = $3,
             must_change_password = false, must_change_pin = false,
             credential_version = credential_version + 1,
             failed_logins = 0, lock_count = 0, locked_until = NULL
           WHERE id = $1 AND organization_id = $4`,
          [user.id, await hashSecret(newPassword), await hashPin(newPin), orgId])
      }
      // Every other session dies; this device gets a fresh bound session.
      await db.query('DELETE FROM sessions WHERE user_id = $1', [user.id])
      await auditEvent(db, orgId, user.id, user.branch_id, 'credential_changed', me.id, { role: me.role })
      const token = await createSession(db, user.id)
      return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token, req) })
    }
    // Restricted session until the credential upgrade is done: the old PIN
    // gets Abdullah in, but nothing in the shop is reachable before that.
    if ((authed as any).mustChangeCredential &&
        !['/auth/me', '/auth/logout', '/auth/change-credential'].includes(p))
      throw new HttpError('لازم تحدّث بيانات الدخول أولًا', 403, { code: 'MUST_CHANGE_CREDENTIAL' })

    if (p === '/branches' && method === 'GET') {
      const rows = user.role === 'cashier'
        ? await db.query(
            `SELECT b.* FROM branches b WHERE b.organization_id = $1 AND b.active
               AND EXISTS (SELECT 1 FROM user_branches ub WHERE ub.user_id = $2 AND ub.branch_id = b.id)
             ORDER BY b.code`, [orgId, user.id])
        : await db.query(
            'SELECT * FROM branches WHERE organization_id = $1 AND active ORDER BY code', [orgId])
      return json(rows)
    }
    if (p === '/branches' && method === 'POST') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const code = String(body.code || '').trim().toUpperCase()
      const name = String(body.name || '').trim()
      if (!/^[A-Z0-9]{2,8}$/.test(code) || !name) fail('كود الفرع (حروف/أرقام) واسم الفرع مطلوبان')
      return await db.tx(async (tx) => {
        await assertPlanLimit(tx, tenant, 'branches')
        const rows = await tx.query(
          'INSERT INTO branches(organization_id, code, name, address, phone) VALUES ($1,$2,$3,$4,$5) RETURNING *',
          [orgId, code, name, body.address || null, body.phone || null])
        await tx.query(
          'INSERT INTO user_branches(organization_id, user_id, branch_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [orgId, user.id, rows[0].id])
        await tx.query(
          'INSERT INTO warehouses(organization_id, branch_id, name, priority) VALUES ($1,$2,$3,10)',
          [orgId, rows[0].id, name])
        await audit(tx, user, 'create', 'branch', rows[0].id, { code, name })
        return json(rows[0], 201)
      })
    }
    const branchMatch = p.match(/^\/branches\/([0-9a-f-]{36})$/i)
    if (branchMatch && method === 'PATCH') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      // active:0/null used to slip past the strict ===false guards below
      // (open shift, last branch) while Boolean() still deactivated.
      if (body.active !== undefined && typeof body.active !== 'boolean')
        fail('قيمة active لازم تكون true أو false')
      return await db.tx(async (tx) => {
        // Same advisory lock as create: reactivation counts against the
        // plan exactly like a new branch, and last-branch deactivation
        // cannot race a concurrent deactivation of the other branch.
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
          [orgId + ':plan-limit:branches'])
        const current = (await tx.query(
          'SELECT * FROM branches WHERE id = $1 AND organization_id = $2 FOR UPDATE',
          [branchMatch[1], orgId]))[0]
        if (!current) fail('الفرع غير موجود في متجرك', 404)
        if (body.active === true && !current.active)
          await assertPlanLimit(tx, tenant, 'branches')
        if (body.active === false && current.active) {
          const [count] = await tx.query(
            'SELECT COUNT(*)::int AS n FROM branches WHERE organization_id = $1 AND active', [orgId])
          if (Number(count.n) <= 1) fail('لا يمكن تعطيل الفرع الوحيد للمتجر', 409)
          const open = await tx.query(
            `SELECT 1 FROM register_sessions WHERE branch_id = $1 AND status = 'open' LIMIT 1`, [branchMatch[1]])
          if (open.length) fail('فيه وردية مفتوحة في الفرع؛ اقفلها أولًا', 409)
          // A buyer was promised collection at this branch: deactivating
          // it under a live pickup order strands the order (scenario5).
          const pickup = await tx.query(
            `SELECT 1 FROM online_orders WHERE pickup_branch_id = $1
               AND status IN ('new','confirmed','preparing','ready','shipped') LIMIT 1`,
            [branchMatch[1]])
          if (pickup.length)
            fail('فيه طلبات استلام من المتجر لسه مفتوحة في الفرع؛ سلّمها أو الغيها الأول', 409)
        }
        const sets: string[] = []; const vals: any[] = []
        for (const f of ['name', 'address', 'phone']) if (body[f] !== undefined) {
          if (body[f] !== null && typeof body[f] === 'object') fail('بيانات الفرع غير صحيحة')
          if (f === 'name' && !String(body[f] ?? '').trim()) fail('اسم الفرع مطلوب')
          vals.push(body[f] || null); sets.push(`${f} = $${vals.length}`)
        }
        if (body.active !== undefined) { vals.push(Boolean(body.active)); sets.push(`active = $${vals.length}`) }
        if (!sets.length) fail('لا توجد تعديلات')
        vals.push(branchMatch[1], orgId)
        const rows = await tx.query(
          `UPDATE branches SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND organization_id = $${vals.length} RETURNING *`, vals)
        return json(rows[0])
      })
    }

    // ---- warehouses ------------------------------------------------------
    // Each warehouse is independent: stock, capital, accounts, stocktake,
    // movements and daily sales. The drawer stays branch-level; every
    // pound of sales knows which warehouse's goods it came from.
    const warehouseJson = (r: any) => ({
      ...aliasRow(r),
      branchName: r.branch_name ?? null,
      isSellable: Boolean(r.is_sellable), includeInStore: Boolean(r.include_in_store),
      allowNegative: Boolean(r.allow_negative), active: Boolean(r.active),
      priority: Number(r.priority || 0),
      variantsCount: Number(r.variants_count || 0),
      pieces: Number(r.pieces || 0), reserved: Number(r.reserved || 0),
      ...(isManager ? {
        costValue: money(r.cost_value), sellValue: money(r.sell_value),
        todaySales: money(r.today_sales), todayProfit: money(r.today_profit),
      } : {}),
      lastStocktakeAt: r.last_stocktake_at || null,
    })
    const WAREHOUSE_STATS = `
      (SELECT COUNT(*)::int FROM warehouse_inventory wi
        WHERE wi.warehouse_id = w.id AND wi.quantity <> 0) AS variants_count,
      COALESCE((SELECT SUM(wi.quantity) FROM warehouse_inventory wi
        WHERE wi.warehouse_id = w.id), 0)::int AS pieces,
      COALESCE((SELECT SUM(wi.reserved) FROM warehouse_inventory wi
        WHERE wi.warehouse_id = w.id), 0)::int AS reserved,
      COALESCE((SELECT SUM(wi.quantity * v.cost_price) FROM warehouse_inventory wi
        JOIN product_variants v ON v.id = wi.variant_id
        WHERE wi.warehouse_id = w.id), 0) AS cost_value,
      COALESCE((SELECT SUM(wi.quantity * v.sell_price) FROM warehouse_inventory wi
        JOIN product_variants v ON v.id = wi.variant_id
        WHERE wi.warehouse_id = w.id), 0) AS sell_value,
      COALESCE((SELECT SUM(si.total * (1 - CASE WHEN s.subtotal > 0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END) / s.subtotal ELSE 0 END))
        FROM sale_items si JOIN sales s ON s.id = si.sale_id
        WHERE si.warehouse_id = w.id AND s.status = 'completed'
          AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date)
            = (now() AT TIME ZONE 'Africa/Cairo')::date), 0)
      - COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total > 0 THEN (os.total - COALESCE(os.tax_amount,0)) / os.total ELSE 0 END)) FROM sale_return_items sri
        JOIN sale_returns sr ON sr.id = sri.sale_return_id JOIN sales os ON os.id = sr.sale_id
        WHERE sri.warehouse_id = w.id AND sr.status = 'completed'
          AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date)
            = (now() AT TIME ZONE 'Africa/Cairo')::date), 0) AS today_sales,
      COALESCE((SELECT SUM(si.total * (1 - CASE WHEN s.subtotal > 0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END) / s.subtotal ELSE 0 END)
          - si.quantity * si.unit_cost)
        FROM sale_items si JOIN sales s ON s.id = si.sale_id
        WHERE si.warehouse_id = w.id AND s.status = 'completed'
          AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date)
            = (now() AT TIME ZONE 'Africa/Cairo')::date), 0)
      - COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total > 0 THEN (os.total - COALESCE(os.tax_amount,0)) / os.total ELSE 0 END)
            - sri.quantity * si2.unit_cost)
          FROM sale_return_items sri
          JOIN sale_returns sr ON sr.id = sri.sale_return_id
          JOIN sale_items si2 ON si2.id = sri.sale_item_id
          JOIN sales os ON os.id = sr.sale_id
          WHERE sri.warehouse_id = w.id AND sr.status = 'completed'
            AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date)
              = (now() AT TIME ZONE 'Africa/Cairo')::date), 0) AS today_profit,
      (SELECT MAX(completed_at) FROM warehouse_stocktake_sessions st
        WHERE st.warehouse_id = w.id AND st.status = 'completed') AS last_stocktake_at`
    if (p === '/warehouses' && method === 'GET') {
      const all = u.searchParams.get('all') === '1'
      const targetBranch = u.searchParams.get('branchId') || branchId
      if (!all && !targetBranch) return err('المستخدم غير مرتبط بفرع', 400)
      if (targetBranch && !isUuid(targetBranch)) fail('الفرع غير موجود في متجرك', 404)
      const assignedWh = await assignedWarehouseIds(db, user)
      const rows = await db.query(
        `SELECT w.*, b.name AS branch_name, ${WAREHOUSE_STATS}
         FROM warehouses w JOIN branches b ON b.id = w.branch_id
         WHERE w.organization_id = $1 AND ($3 OR w.branch_id = $2)
           AND ($4::uuid[] IS NULL OR w.id = ANY($4::uuid[]))
         ORDER BY b.code, w.priority, w.created_at, w.id`,
        [orgId, targetBranch, all, assignedWh ? [...assignedWh] : null])
      const items = rows.map(warehouseJson)
      return json({ items, total: items.length,
        totals: isManager ? {
          pieces: items.reduce((a: number, x: any) => a + x.pieces, 0),
          costValue: money(items.reduce((a: number, x: any) => a + (x.costValue || 0), 0)),
          sellValue: money(items.reduce((a: number, x: any) => a + (x.sellValue || 0), 0)),
          todaySales: money(items.reduce((a: number, x: any) => a + (x.todaySales || 0), 0)),
        } : null })
    }
    if (p === '/warehouses' && method === 'POST') {
      if (!isManager) fail('إضافة المخازن للمدير فقط', 403)
      const targetBranch = isUuid(body.branchId) ? body.branchId : branchId
      if (!targetBranch) fail('اختر الفرع أولًا')
      const name = String(body.name || '').trim().slice(0, 80)
      if (!name) fail('اسم المخزن مطلوب')
      const code = body.code ? String(body.code).trim().toUpperCase().slice(0, 16) : null
      const priority = body.priority == null ? 100
        : strictInt(body.priority, 'أولوية المخزن', { min: 0 })
      return await db.tx(async (tx) => {
        const branch = (await tx.query(
          'SELECT id, active FROM branches WHERE id = $1 AND organization_id = $2',
          [targetBranch, orgId]))[0]
        if (!branch) fail('الفرع غير موجود في متجرك', 404)
        if (user.role !== 'admin' && targetBranch !== user.branch_id) {
          const access = await tx.query(
            'SELECT 1 FROM user_branches WHERE user_id = $1 AND branch_id = $2',
            [user.id, targetBranch])
          if (!access.length) fail('ليس لديك صلاحية على هذا الفرع', 403)
        }
        const dup = await tx.query(
          'SELECT 1 FROM warehouses WHERE branch_id = $1 AND lower(name) = lower($2) AND active',
          [targetBranch, name])
        if (dup.length) fail(`فيه مخزن بنفس الاسم «${name}» في الفرع ده`, 409)
        const row = (await tx.query(
          `INSERT INTO warehouses(organization_id, branch_id, name, code, is_sellable,
             include_in_store, priority, allow_negative)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [orgId, targetBranch, name, code, body.isSellable !== false,
           body.includeInStore !== false, priority, body.allowNegative === true]))[0]
        await audit(tx, user, 'create', 'warehouse', row.id, { name, branchId: targetBranch })
        const full = (await tx.query(
          `SELECT w.*, b.name AS branch_name, ${WAREHOUSE_STATS}
           FROM warehouses w JOIN branches b ON b.id = w.branch_id WHERE w.id = $1`,
          [row.id]))[0]
        return json(warehouseJson(full), 201)
      })
    }
    const warehouseMatch = p.match(/^\/warehouses\/([0-9a-f-]{36})$/i)
    if (warehouseMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return await db.tx(async (tx) => {
        const wh = (await tx.query(
          'SELECT * FROM warehouses WHERE id = $1 AND organization_id = $2 FOR UPDATE',
          [warehouseMatch[1], orgId]))[0]
        if (!wh) fail('المخزن غير موجود في متجرك', 404)
        await assertWarehouseAccess(tx, user, wh.id)
        if (method === 'DELETE') {
          const [refs] = await tx.query(
            `SELECT
               (SELECT COALESCE(SUM(ABS(quantity)),0)::int FROM warehouse_inventory WHERE warehouse_id = $1) AS stock,
               (SELECT COUNT(*)::int FROM stock_movements WHERE warehouse_id = $1) AS movements,
               (SELECT COUNT(*)::int FROM sale_items WHERE warehouse_id = $1)
               + (SELECT COUNT(*)::int FROM purchase_items WHERE warehouse_id = $1) AS lines`,
            [wh.id])
          if (Number(refs.stock) > 0)
            fail('لا يمكن حذف مخزن فيه بضاعة — حوّل بضاعته لمخزن تاني الأول', 409)
          if (Number(refs.movements) > 0 || Number(refs.lines) > 0)
            fail('لا يمكن حذف مخزن له تاريخ (حركات/فواتير) — عطّله بدل الحذف عشان الحسابات تفضل سليمة', 409)
          const [activeCount] = await tx.query(
            'SELECT COUNT(*)::int AS n FROM warehouses WHERE branch_id = $1 AND active', [wh.branch_id])
          if (wh.active && Number(activeCount.n) <= 1)
            fail('لا يمكن حذف المخزن الوحيد للفرع', 409)
          await tx.query('DELETE FROM warehouse_stocktake_items WHERE session_id IN (SELECT id FROM warehouse_stocktake_sessions WHERE warehouse_id = $1)', [wh.id])
          await tx.query('DELETE FROM warehouse_stocktake_sessions WHERE warehouse_id = $1', [wh.id])
          await tx.query('DELETE FROM warehouse_inventory WHERE warehouse_id = $1', [wh.id])
          await tx.query('DELETE FROM warehouses WHERE id = $1', [wh.id])
          await audit(tx, user, 'delete', 'warehouse', wh.id, { name: wh.name })
          return json({ ok: true })
        }
        const sets: string[] = []; const vals: any[] = []
        if (body.name !== undefined) {
          const name = String(body.name || '').trim().slice(0, 80)
          if (!name) fail('اسم المخزن مطلوب')
          const dup = await tx.query(
            'SELECT 1 FROM warehouses WHERE branch_id = $1 AND lower(name) = lower($2) AND active AND id <> $3',
            [wh.branch_id, name, wh.id])
          if (dup.length) fail(`فيه مخزن بنفس الاسم «${name}» في الفرع ده`, 409)
          vals.push(name); sets.push(`name = $${vals.length}`)
        }
        if (body.code !== undefined) {
          vals.push(body.code ? String(body.code).trim().toUpperCase().slice(0, 16) : null)
          sets.push(`code = $${vals.length}`)
        }
        for (const [key, col] of [['isSellable', 'is_sellable'],
            ['includeInStore', 'include_in_store'], ['allowNegative', 'allow_negative']] as const) {
          if (body[key] !== undefined) {
            if (typeof body[key] !== 'boolean') fail(`قيمة ${key} لازم تكون true أو false`)
            vals.push(body[key]); sets.push(`${col} = $${vals.length}`)
          }
        }
        if (body.priority !== undefined) {
          vals.push(strictInt(body.priority, 'أولوية المخزن', { min: 0 }))
          sets.push(`priority = $${vals.length}`)
        }
        if (body.active !== undefined) {
          if (typeof body.active !== 'boolean') fail('قيمة active لازم تكون true أو false')
          if (body.active === false && wh.active) {
            const [stock] = await tx.query(
              `SELECT COALESCE(SUM(ABS(quantity)),0)::int AS pieces,
                      COALESCE(SUM(reserved),0)::int AS reserved
               FROM warehouse_inventory WHERE warehouse_id = $1`, [wh.id])
            if (Number(stock.pieces) > 0)
              fail('لا يمكن تعطيل مخزن فيه بضاعة — حوّل بضاعته لمخزن تاني الأول', 409)
            if (Number(stock.reserved) > 0)
              fail('فيه حجوزات متجر على المخزن ده — استنى تنفيذها أو إلغاءها الأول', 409)
            const [activeCount] = await tx.query(
              'SELECT COUNT(*)::int AS n FROM warehouses WHERE branch_id = $1 AND active', [wh.branch_id])
            if (Number(activeCount.n) <= 1)
              fail('لا يمكن تعطيل المخزن الوحيد للفرع', 409)
          }
          vals.push(body.active); sets.push(`active = $${vals.length}`)
        }
        if (!sets.length) fail('لا توجد تعديلات')
        vals.push(wh.id)
        const rows = await tx.query(
          `UPDATE warehouses SET ${sets.join(', ')}, updated_at = now()
           WHERE id = $${vals.length} RETURNING *`, vals)
        await audit(tx, user, 'update', 'warehouse', wh.id, { name: rows[0].name })
        const full = (await tx.query(
          `SELECT w.*, b.name AS branch_name, ${WAREHOUSE_STATS}
           FROM warehouses w JOIN branches b ON b.id = w.branch_id WHERE w.id = $1`,
          [wh.id]))[0]
        return json(warehouseJson(full))
      })
    }
    const warehouseDetailMatch = p.match(/^\/warehouses\/([0-9a-f-]{36})\/(inventory|movements|sales|stocktakes|users|min-quantity)$/i)
    const loadWarehouseOr404 = async (id: string) => {
      const row = (await db.query(
        `SELECT w.*, b.name AS branch_name, ${WAREHOUSE_STATS}
         FROM warehouses w JOIN branches b ON b.id = w.branch_id
         WHERE w.id = $1 AND w.organization_id = $2`, [id, orgId]))[0]
      if (!row) fail('المخزن غير موجود في متجرك', 404)
      await assertWarehouseAccess(db, user, row.id)
      return row
    }
    if (warehouseMatch && method === 'GET') {
      if (!isManager) fail('حسابات المخزن للمدير فقط', 403)
      const wh = await loadWarehouseOr404(warehouseMatch[1])
      const fromRaw = u.searchParams.get('from'), toRaw = u.searchParams.get('to')
      const from = fromRaw ? parseDateInput(fromRaw, null, 'تاريخ بداية الفترة')! : cairoDate()
      const to = toRaw ? parseDateInput(toRaw, null, 'تاريخ نهاية الفترة')! : cairoDate()
      if (from > to) fail('تاريخ بداية الفترة بعد تاريخ نهايتها — راجع الفترة')
      const [accounts] = await db.query(
        `SELECT
           COALESCE((SELECT SUM(pi.total - pi.discount_amount) FROM purchase_items pi
             JOIN purchases pu ON pu.id = pi.purchase_id
             WHERE pi.warehouse_id = $1 AND pu.status = 'completed'
               AND (pu.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date), 0) AS purchases,
           COALESCE((SELECT SUM(pri.total) FROM purchase_return_items pri
             JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
             WHERE pri.warehouse_id = $1 AND pr.status = 'completed'
               AND (pr.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date), 0) AS purchase_returns,
           COALESCE((SELECT SUM(si.total * (1 - CASE WHEN s.subtotal > 0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END) / s.subtotal ELSE 0 END))
             FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $2::date AND $3::date), 0) AS sales_revenue,
           COALESCE((SELECT SUM(si.quantity * si.unit_cost)
             FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $2::date AND $3::date), 0) AS sales_cogs,
           COALESCE((SELECT SUM(si.quantity) FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $2::date AND $3::date), 0)::int AS sales_pieces,
           COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total > 0 THEN (os.total - COALESCE(os.tax_amount,0)) / os.total ELSE 0 END)) FROM sale_return_items sri
             JOIN sale_returns sr ON sr.id = sri.sale_return_id JOIN sales os ON os.id = sr.sale_id
             WHERE sri.warehouse_id = $1 AND sr.status = 'completed'
               AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $2::date AND $3::date), 0) AS sale_returns,
           COALESCE((SELECT SUM(sri.quantity * si.unit_cost) FROM sale_return_items sri
             JOIN sale_returns sr ON sr.id = sri.sale_return_id
             JOIN sale_items si ON si.id = sri.sale_item_id
             WHERE sri.warehouse_id = $1 AND sr.status = 'completed'
               AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $2::date AND $3::date), 0) AS sale_returns_cogs,
           COALESCE((SELECT SUM(COALESCE(i.received_quantity, i.quantity) * COALESCE(i.unit_cost, v.cost_price))
             FROM stock_transfer_items i JOIN stock_transfers t ON t.id = i.transfer_id
             JOIN product_variants v ON v.id = i.variant_id
             WHERE t.to_warehouse_id = $1 AND t.status = 'completed'
               AND COALESCE(t.completed_at, t.created_at) >= ($2::date::timestamp AT TIME ZONE 'Africa/Cairo')
               AND COALESCE(t.completed_at, t.created_at) < (($3::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')), 0) AS transfers_in,
           COALESCE((SELECT SUM(i.quantity * COALESCE(i.unit_cost, v.cost_price))
             FROM stock_transfer_items i JOIN stock_transfers t ON t.id = i.transfer_id
             JOIN product_variants v ON v.id = i.variant_id
             WHERE t.from_warehouse_id = $1 AND t.status = 'completed'
               AND COALESCE(t.completed_at, t.created_at) >= ($2::date::timestamp AT TIME ZONE 'Africa/Cairo')
               AND COALESCE(t.completed_at, t.created_at) < (($3::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo')), 0) AS transfers_out,
           COALESCE((SELECT SUM(sm.quantity * COALESCE(sm.unit_cost, v.cost_price))
             FROM stock_movements sm JOIN product_variants v ON v.id = sm.variant_id
             WHERE sm.warehouse_id = $1 AND sm.type = 'ADJUSTMENT'
               AND (sm.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date), 0) AS stocktake_diff_value,
           COALESCE((SELECT SUM(amount) FROM expenses
             WHERE warehouse_id = $1
               AND COALESCE(legacy_date::date, (created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $2::date AND $3::date), 0) AS expenses,
           COALESCE((SELECT SUM(sm.quantity * COALESCE(sm.unit_cost, v.cost_price))
             FROM stock_movements sm JOIN product_variants v ON v.id = sm.variant_id
             WHERE sm.warehouse_id = $1
               AND (sm.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $2::date AND $3::date), 0) AS period_stock_change_value`,
        [wh.id, from, to])
      const daily = await db.query(
        `SELECT d::date AS day,
           COALESCE((SELECT SUM(si.total * (1 - CASE WHEN s.subtotal > 0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END) / s.subtotal ELSE 0 END))
             FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date), 0)
           - COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total > 0 THEN (os.total - COALESCE(os.tax_amount,0)) / os.total ELSE 0 END)) FROM sale_return_items sri
             JOIN sale_returns sr ON sr.id = sri.sale_return_id JOIN sales os ON os.id = sr.sale_id
             WHERE sri.warehouse_id = $1 AND sr.status = 'completed'
               AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date), 0) AS sales,
           COALESCE((SELECT SUM(si.quantity) FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date), 0)::int AS pieces
         FROM generate_series($2::date, $3::date, interval '1 day') d
         ORDER BY d DESC LIMIT 62`,
        [wh.id, from, to])
      const revenue = money(Number(accounts.sales_revenue) - Number(accounts.sale_returns))
      const cogs = money(Number(accounts.sales_cogs) - Number(accounts.sale_returns_cogs))
      const currentCapital = money(wh.cost_value)
      return json({
        warehouse: warehouseJson(wh), from, to,
        accounts: {
          currentCapital, sellValue: money(wh.sell_value),
          openingCapital: money(currentCapital - Number(accounts.period_stock_change_value)),
          purchases: money(accounts.purchases),
          purchaseReturns: money(accounts.purchase_returns),
          salesRevenue: revenue, salesCogs: cogs,
          grossProfit: money(revenue - cogs),
          salesPieces: Number(accounts.sales_pieces || 0),
          saleReturns: money(accounts.sale_returns),
          transfersIn: money(accounts.transfers_in),
          transfersOut: money(accounts.transfers_out),
          stocktakeDiffValue: money(accounts.stocktake_diff_value),
          expenses: money(accounts.expenses),
          netProfit: money(revenue - cogs - Number(accounts.expenses)),
        },
        dailySales: daily.map((r: any) => ({
          date: dateOnly(r.day), sales: money(r.sales), pieces: Number(r.pieces || 0) })),
      })
    }
    if (warehouseDetailMatch && warehouseDetailMatch[2] === 'inventory' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const wh = await loadWarehouseOr404(warehouseDetailMatch[1])
      const q = (u.searchParams.get('q') || '').trim()
      const { page, pageSize, offset } = pageParams(u, 200)
      const [countRow] = await db.query(
        `SELECT COUNT(*)::int AS total FROM warehouse_inventory wi
         JOIN product_variants v ON v.id = wi.variant_id
         JOIN products pr ON pr.id = v.product_id
         WHERE wi.warehouse_id = $1 AND pr.organization_id = $4
           AND ($2 = '' OR pr.name ILIKE '%' || $2 || '%' OR v.sku ILIKE '%' || $2 || '%'
                OR v.barcode = $3)`,
        [wh.id, escapeLike(q), canonicalBarcode(q), orgId])
      const rows = await db.query(
        `SELECT wi.quantity, wi.reserved, wi.min_quantity, wi.first_stocked_at,
           v.id AS variant_id, v.sku, v.barcode, v.size, v.color,
           v.cost_price, v.sell_price, v.min_quantity AS variant_min,
           pr.name AS product_name,
           (SELECT MAX(COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date))
            FROM sale_items si JOIN sales s ON s.id = si.sale_id
            WHERE si.warehouse_id = $1 AND si.variant_id = v.id AND s.status = 'completed') AS last_sale_at,
           COALESCE((SELECT SUM(wi2.quantity) FROM warehouse_inventory wi2
             JOIN warehouses w2 ON w2.id = wi2.warehouse_id
             WHERE wi2.variant_id = v.id AND w2.branch_id = $4 AND w2.id <> $1 AND w2.active), 0)::int AS other_warehouses_qty
         FROM warehouse_inventory wi
         JOIN product_variants v ON v.id = wi.variant_id
         JOIN products pr ON pr.id = v.product_id
         WHERE wi.warehouse_id = $1 AND pr.organization_id = $7
           AND ($2 = '' OR pr.name ILIKE '%' || $2 || '%' OR v.sku ILIKE '%' || $2 || '%'
                OR v.barcode = $3)
         ORDER BY pr.name, v.sku LIMIT $5 OFFSET $6`,
        [wh.id, escapeLike(q), canonicalBarcode(q), wh.branch_id, pageSize, offset, orgId])
      return json({ warehouse: warehouseJson(wh),
        items: rows.map((r: any) => ({
          variantId: r.variant_id, productName: r.product_name, sku: r.sku,
          barcode: r.barcode, size: r.size, color: r.color,
          quantity: Number(r.quantity), reserved: Number(r.reserved || 0),
          minQuantity: r.min_quantity == null ? Number(r.variant_min || 0) : Number(r.min_quantity),
          costPrice: cost4(r.cost_price), sellPrice: money(r.sell_price),
          costValue: money(Number(r.quantity) * Number(r.cost_price)),
          lastSaleAt: r.last_sale_at ? dateOnly(r.last_sale_at) : null,
          otherWarehousesQty: Number(r.other_warehouses_qty || 0),
        })), ...pageMeta(Number(countRow.total || 0), page, pageSize) })
    }
    if (warehouseDetailMatch && warehouseDetailMatch[2] === 'movements' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const wh = await loadWarehouseOr404(warehouseDetailMatch[1])
      const { page, pageSize, offset } = pageParams(u, 200)
      const [countRow] = await db.query(
        'SELECT COUNT(*)::int AS total FROM stock_movements WHERE warehouse_id = $1', [wh.id])
      const rows = await db.query(
        `SELECT sm.*, v.sku, v.size, v.color, pr.name AS product_name, usr.name AS user_name
         FROM stock_movements sm
         JOIN product_variants v ON v.id = sm.variant_id
         JOIN products pr ON pr.id = v.product_id
         LEFT JOIN users usr ON usr.id = sm.user_id
         WHERE sm.warehouse_id = $1 AND pr.organization_id = $4
         ORDER BY sm.created_at DESC LIMIT $2 OFFSET $3`,
        [wh.id, pageSize, offset, orgId])
      return json({ warehouse: warehouseJson(wh),
        items: rows.map((r: any) => ({ ...aliasRow(r),
          quantity: Number(r.quantity), unitCost: r.unit_cost == null ? null : cost4(r.unit_cost),
          productName: r.product_name, sku: r.sku, size: r.size, color: r.color,
          userName: r.user_name || null })),
        ...pageMeta(Number(countRow.total || 0), page, pageSize) })
    }
    if (warehouseDetailMatch && warehouseDetailMatch[2] === 'sales' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const wh = await loadWarehouseOr404(warehouseDetailMatch[1])
      const fromRaw = u.searchParams.get('from'), toRaw = u.searchParams.get('to')
      const from = fromRaw ? parseDateInput(fromRaw, null, 'تاريخ بداية الفترة')! : cairoDate()
      const to = toRaw ? parseDateInput(toRaw, null, 'تاريخ نهاية الفترة')! : cairoDate()
      if (from > to) fail('تاريخ بداية الفترة بعد تاريخ نهايتها — راجع الفترة')
      const rows = await db.query(
        `SELECT d::date AS day,
           COALESCE((SELECT SUM(si.total * (1 - CASE WHEN s.subtotal > 0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END) / s.subtotal ELSE 0 END))
             FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date), 0) AS gross,
           COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total > 0 THEN (os.total - COALESCE(os.tax_amount,0)) / os.total ELSE 0 END)) FROM sale_return_items sri
             JOIN sale_returns sr ON sr.id = sri.sale_return_id JOIN sales os ON os.id = sr.sale_id
             WHERE sri.warehouse_id = $1 AND sr.status = 'completed'
               AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date), 0) AS returns,
           COALESCE((SELECT SUM(si.quantity * si.unit_cost)
             FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date), 0)
           - COALESCE((SELECT SUM(sri.quantity * si2.unit_cost)
               FROM sale_return_items sri
               JOIN sale_returns sr ON sr.id = sri.sale_return_id
               JOIN sale_items si2 ON si2.id = sri.sale_item_id
               WHERE sri.warehouse_id = $1 AND sr.status = 'completed'
                 AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date), 0) AS cogs,
           COALESCE((SELECT SUM(si.quantity) FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date), 0)::int AS pieces,
           (SELECT COUNT(DISTINCT s.id)::int FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = $1 AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date) AS invoices
         FROM generate_series($2::date, $3::date, interval '1 day') d ORDER BY d DESC LIMIT 366`,
        [wh.id, from, to])
      const items = rows.map((r: any) => ({
        date: dateOnly(r.day), grossSales: money(r.gross), returns: money(r.returns),
        netSales: money(Number(r.gross) - Number(r.returns)),
        cogs: money(r.cogs), profit: money(Number(r.gross) - Number(r.returns) - Number(r.cogs)),
        pieces: Number(r.pieces || 0), invoices: Number(r.invoices || 0) }))
      return json({ warehouse: warehouseJson(wh), from, to, items,
        totals: { netSales: money(items.reduce((a: number, x: any) => a + x.netSales, 0)),
          profit: money(items.reduce((a: number, x: any) => a + x.profit, 0)),
          pieces: items.reduce((a: number, x: any) => a + x.pieces, 0) } })
    }
    if (warehouseDetailMatch && warehouseDetailMatch[2] === 'stocktakes' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const wh = await loadWarehouseOr404(warehouseDetailMatch[1])
      const rows = await db.query(
        `SELECT st.*, usr.name AS user_name,
           (SELECT COUNT(*)::int FROM warehouse_stocktake_items i WHERE i.session_id = st.id) AS items_count,
           (SELECT COUNT(*)::int FROM warehouse_stocktake_items i
             WHERE i.session_id = st.id AND i.counted_quantity IS NOT NULL) AS counted_count,
           (SELECT COALESCE(SUM(i.counted_quantity - i.expected_quantity),0)::int
             FROM warehouse_stocktake_items i
             WHERE i.session_id = st.id AND i.counted_quantity IS NOT NULL) AS difference
         FROM warehouse_stocktake_sessions st
         LEFT JOIN users usr ON usr.id = st.created_by
         WHERE st.warehouse_id = $1 ORDER BY st.created_at DESC LIMIT 100`, [wh.id])
      return json({ warehouse: warehouseJson(wh),
        items: rows.map((r: any) => ({ ...aliasRow(r), userName: r.user_name || null,
          itemsCount: r.items_count, countedCount: r.counted_count,
          difference: Number(r.difference || 0) })), total: rows.length })
    }
    if (warehouseDetailMatch && warehouseDetailMatch[2] === 'stocktakes' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const wh = await loadWarehouseOr404(warehouseDetailMatch[1])
      return await db.tx(async (tx) => {
        const session = (await tx.query(
          `INSERT INTO warehouse_stocktake_sessions(organization_id, branch_id, warehouse_id, status, notes, created_by)
           VALUES ($1,$2,$3,'draft',$4,$5) RETURNING *`,
          [orgId, wh.branch_id, wh.id,
           typeof body.notes === 'string' ? body.notes.slice(0, 500) : null, user.id]))[0]
        await tx.query(
          `INSERT INTO warehouse_stocktake_items(session_id, variant_id, expected_quantity)
           SELECT $1, wi.variant_id, wi.quantity FROM warehouse_inventory wi
           JOIN product_variants v ON v.id = wi.variant_id AND v.organization_id = $3
           WHERE wi.warehouse_id = $2`,
          [session.id, wh.id, orgId])
        await audit(tx, user, 'create', 'warehouse_stocktake', session.id, { warehouseId: wh.id })
        return json({ ...aliasRow(session), warehouseId: wh.id }, 201)
      })
    }
    if (warehouseDetailMatch && warehouseDetailMatch[2] === 'min-quantity' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const wh = await loadWarehouseOr404(warehouseDetailMatch[1])
      if (!isUuid(body.variantId)) fail('صنف غير صالح')
      const minQuantity = body.minQuantity == null ? null
        : strictInt(body.minQuantity, 'حد التنبيه', { min: 0 })
      // Variant ids are public (storefront payload): without this check a
      // manager could plant another shop's variant in this warehouse and
      // then read its name/SKU/barcode/cost back through inventory, and
      // the foreign row later broke the victim shop's backup restore.
      const owned = await db.query(
        'SELECT 1 FROM product_variants WHERE id = $1 AND organization_id = $2',
        [body.variantId, orgId])
      if (!owned.length) fail('صنف غير موجود في متجرك', 404)
      await db.query(
        `INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity, min_quantity)
         VALUES ($1,$2,0,$3)
         ON CONFLICT (warehouse_id, variant_id) DO UPDATE SET min_quantity = $3, updated_at = now()`,
        [wh.id, body.variantId, minQuantity])
      return json({ ok: true, warehouseId: wh.id, variantId: body.variantId, minQuantity })
    }
    if (warehouseDetailMatch && warehouseDetailMatch[2] === 'users' && method === 'GET') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const wh = await loadWarehouseOr404(warehouseDetailMatch[1])
      const rows = await db.query(
        `SELECT u.id, u.name, u.username, u.role,
           EXISTS (SELECT 1 FROM user_warehouses uw
             WHERE uw.user_id = u.id AND uw.warehouse_id = $2) AS assigned
         FROM users u WHERE u.organization_id = $1 AND u.active ORDER BY u.name`,
        [orgId, wh.id])
      return json({ warehouse: warehouseJson(wh), items: rows })
    }
    if (warehouseDetailMatch && warehouseDetailMatch[2] === 'users' && method === 'PUT') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const wh = await loadWarehouseOr404(warehouseDetailMatch[1])
      const userIds = Array.isArray(body.userIds) ? body.userIds : []
      if (userIds.some((id: any) => !isUuid(id))) fail('مستخدم غير صالح')
      return await db.tx(async (tx) => {
        await tx.query('DELETE FROM user_warehouses WHERE warehouse_id = $1', [wh.id])
        for (const uid of userIds) {
          const ok = await tx.query(
            'SELECT 1 FROM users WHERE id = $1 AND organization_id = $2', [uid, orgId])
          if (!ok.length) fail('مستخدم غير موجود في متجرك', 404)
          await tx.query(
            `INSERT INTO user_warehouses(organization_id, user_id, warehouse_id)
             VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [orgId, uid, wh.id])
        }
        await audit(tx, user, 'update', 'warehouse_users', wh.id, { count: userIds.length })
        return json({ ok: true, warehouseId: wh.id, userIds })
      })
    }
    const stocktakeMatch = p.match(/^\/warehouse-stocktakes\/([0-9a-f-]{36})(?:\/(items|complete|cancel))?$/i)
    if (stocktakeMatch && method === 'GET' && !stocktakeMatch[2]) {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const session = (await db.query(
        `SELECT st.*, w.name AS warehouse_name FROM warehouse_stocktake_sessions st
         JOIN warehouses w ON w.id = st.warehouse_id
         WHERE st.id = $1 AND st.organization_id = $2`, [stocktakeMatch[1], orgId]))[0]
      if (!session) fail('جلسة الجرد غير موجودة', 404)
      await assertWarehouseAccess(db, user, session.warehouse_id)
      const items = await db.query(
        `SELECT i.*, v.sku, v.barcode, v.size, v.color, pr.name AS product_name
         FROM warehouse_stocktake_items i
         JOIN product_variants v ON v.id = i.variant_id
         JOIN products pr ON pr.id = v.product_id
         WHERE i.session_id = $1 ORDER BY pr.name, v.sku`, [session.id])
      return json({ ...aliasRow(session), warehouseName: session.warehouse_name,
        items: items.map((r: any) => ({ variantId: r.variant_id, productName: r.product_name,
          sku: r.sku, barcode: r.barcode, size: r.size, color: r.color,
          expectedQuantity: Number(r.expected_quantity),
          countedQuantity: r.counted_quantity == null ? null : Number(r.counted_quantity),
          reason: r.reason || null })) })
    }
    if (stocktakeMatch && stocktakeMatch[2] === 'items' && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('لا توجد بنود عدّ')
      return await db.tx(async (tx) => {
        const session = (await tx.query(
          'SELECT * FROM warehouse_stocktake_sessions WHERE id = $1 AND organization_id = $2 FOR UPDATE',
          [stocktakeMatch[1], orgId]))[0]
        if (!session) fail('جلسة الجرد غير موجودة', 404)
        await assertWarehouseAccess(tx, user, session.warehouse_id)
        if (session.status !== 'draft') fail('جلسة الجرد مقفولة', 409)
        // Lock inventory rows in variant order, like completion, so a
        // concurrent sale/purchase serializes against the count snapshot
        // below instead of racing it.
        const ordered = [...items].sort((a: any, b: any) =>
          String(a?.variantId || '').localeCompare(String(b?.variantId || '')))
        for (const raw of ordered) {
          const it = raw && typeof raw === 'object' ? raw : {}
          if (!isUuid(it.variantId)) fail('صنف غير صالح')
          const counted = it.countedQuantity == null ? null
            : strictInt(it.countedQuantity, 'الكمية المعدودة', { min: 0 })
          const owned = await tx.query(
            'SELECT 1 FROM product_variants WHERE id = $1 AND organization_id = $2',
            [it.variantId, orgId])
          if (!owned.length) fail('صنف غير موجود في متجرك', 404)
          await tx.query(
            `SELECT quantity FROM warehouse_inventory
             WHERE warehouse_id = $1 AND variant_id = $2 FOR UPDATE`,
            [session.warehouse_id, it.variantId])
          // expected_quantity is the book quantity AT COUNT TIME, not the
          // session-opening snapshot: opening 100, selling 7, then counting
          // 93 must settle 0, not 93-100=-7 on top of the sale (86).
          // Refresh it only when the counted value actually changes — the
          // UI re-saves the same counts right before completing, and that
          // re-save must not absorb sales made after the real count. A
          // changed count is a recount against the book quantity then.
          await tx.query(
            `INSERT INTO warehouse_stocktake_items(session_id, variant_id, expected_quantity, counted_quantity, reason)
             VALUES ($1,$2,COALESCE((SELECT quantity FROM warehouse_inventory
               WHERE warehouse_id = $4 AND variant_id = $2),0),$3,$5)
             ON CONFLICT (session_id, variant_id) DO UPDATE SET
               expected_quantity = CASE
                 WHEN warehouse_stocktake_items.counted_quantity
                      IS DISTINCT FROM EXCLUDED.counted_quantity
                 THEN EXCLUDED.expected_quantity
                 ELSE warehouse_stocktake_items.expected_quantity END,
               counted_quantity = EXCLUDED.counted_quantity, reason = EXCLUDED.reason`,
            [session.id, it.variantId, counted, session.warehouse_id,
             typeof it.reason === 'string' ? it.reason.slice(0, 300) : null])
        }
        return json({ ok: true, saved: items.length })
      })
    }
    if (stocktakeMatch && (stocktakeMatch[2] === 'complete' || stocktakeMatch[2] === 'cancel')
        && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return await db.tx(async (tx) => {
        const session = (await tx.query(
          'SELECT * FROM warehouse_stocktake_sessions WHERE id = $1 AND organization_id = $2 FOR UPDATE',
          [stocktakeMatch[1], orgId]))[0]
        if (!session) fail('جلسة الجرد غير موجودة', 404)
        await assertWarehouseAccess(tx, user, session.warehouse_id)
        if (session.status !== 'draft') fail('جلسة الجرد مقفولة', 409)
        if (stocktakeMatch[2] === 'cancel') {
          await tx.query(
            "UPDATE warehouse_stocktake_sessions SET status = 'cancelled' WHERE id = $1",
            [session.id])
          return json({ ok: true, status: 'cancelled' })
        }
        const items = await tx.query(
          `SELECT i.*, v.cost_price FROM warehouse_stocktake_items i
           JOIN product_variants v ON v.id = i.variant_id AND v.organization_id = $2
           WHERE i.session_id = $1 AND i.counted_quantity IS NOT NULL
           ORDER BY i.variant_id FOR UPDATE OF i`, [session.id, orgId])
        if (!items.length) fail('لا توجد أصناف معدودة لاعتمادها')
        const results: any[] = []
        for (const i of items) {
          const cur = (await tx.query(
            'SELECT quantity FROM warehouse_inventory WHERE warehouse_id = $1 AND variant_id = $2 FOR UPDATE',
            [session.warehouse_id, i.variant_id]))[0]
          const before = Number(cur?.quantity || 0)
          const actual = Number(i.counted_quantity)
          // Settle the COUNT shortage (counted - book quantity at count
          // time; the items PATCH refreshes expected_quantity then), not
          // counted - current and not counted - opening snapshot: pieces
          // sold/received before the count are already in both numbers,
          // and pieces moved between counting and approval stay moved.
          // Counted 92 of book 100, then 7 sold, approves to 85; opening
          // 100, 7 sold, counted 93 approves to 93, not 86.
          const difference = actual - Number(i.expected_quantity || 0)
          if (difference !== 0) {
            await adjustWarehouseStock(tx, { branchId: session.branch_id,
              warehouseId: session.warehouse_id, variantId: i.variant_id,
              delta: difference, allowNegative: true })
            await stockMovement(tx, { orgId, branchId: session.branch_id,
              warehouseId: session.warehouse_id, variantId: i.variant_id,
              type: 'ADJUSTMENT', quantity: difference,
              referenceType: 'stocktake', referenceId: session.id,
              userId: user.id, unitCost: cost4(i.cost_price) })
          }
          results.push({ variantId: i.variant_id, before, actual,
            expected: Number(i.expected_quantity || 0), difference,
            after: before + difference })
        }
        await tx.query(
          `UPDATE warehouse_stocktake_sessions SET status = 'completed', completed_at = now()
           WHERE id = $1`, [session.id])
        await audit(tx, user, 'complete', 'warehouse_stocktake', session.id,
          { warehouseId: session.warehouse_id, counted: items.length })
        return json({ ok: true, status: 'completed', counted: items.length, items: results })
      })
    }
    if (p === '/warehouses/alerts' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const assignedWh = await assignedWarehouseIds(db, user)
      const low = await db.query(
        `SELECT w.id AS warehouse_id, w.name AS warehouse_name, v.id AS variant_id,
           v.sku, v.size, v.color, pr.name AS product_name, wi.quantity,
           COALESCE(wi.min_quantity, v.min_quantity) AS min_quantity,
           COALESCE((SELECT SUM(wi2.quantity) FROM warehouse_inventory wi2
             JOIN warehouses w2 ON w2.id = wi2.warehouse_id
             WHERE wi2.variant_id = v.id AND w2.branch_id = $2 AND w2.id <> w.id AND w2.active), 0)::int AS elsewhere_qty,
           (SELECT w3.name FROM warehouse_inventory wi3
             JOIN warehouses w3 ON w3.id = wi3.warehouse_id
             WHERE wi3.variant_id = v.id AND w3.branch_id = $2 AND w3.id <> w.id
               AND w3.active AND wi3.quantity > 0
             ORDER BY wi3.quantity DESC LIMIT 1) AS elsewhere_name
         FROM warehouse_inventory wi
         JOIN warehouses w ON w.id = wi.warehouse_id AND w.active
         JOIN product_variants v ON v.id = wi.variant_id
         JOIN products pr ON pr.id = v.product_id
         WHERE w.organization_id = $1 AND w.branch_id = $2
           AND ($3::uuid[] IS NULL OR w.id = ANY($3::uuid[]))
           AND wi.quantity <= COALESCE(wi.min_quantity, v.min_quantity)
         ORDER BY wi.quantity, pr.name LIMIT 200`,
        [orgId, branchId, assignedWh ? [...assignedWh] : null])
      const pending = await db.query(
        `SELECT t.id, t.status, t.created_at, fw.name AS from_warehouse_name,
           tw.name AS to_warehouse_name,
           (SELECT COALESCE(SUM(quantity),0)::int FROM stock_transfer_items i WHERE i.transfer_id = t.id) AS pieces
         FROM stock_transfers t
         LEFT JOIN warehouses fw ON fw.id = t.from_warehouse_id
         LEFT JOIN warehouses tw ON tw.id = t.to_warehouse_id
         WHERE t.organization_id = $1 AND t.status IN ('draft','approved','shipped')
           AND (t.from_branch_id = $2 OR t.to_branch_id = $2)
           AND ($3::uuid[] IS NULL OR t.from_warehouse_id = ANY($3::uuid[])
                OR t.to_warehouse_id = ANY($3::uuid[]))
         ORDER BY t.created_at LIMIT 100`,
        [orgId, branchId, assignedWh ? [...assignedWh] : null])
      const stale = await db.query(
        `SELECT w.id, w.name,
           (SELECT MAX(completed_at) FROM warehouse_stocktake_sessions st
             WHERE st.warehouse_id = w.id AND st.status = 'completed') AS last_stocktake_at
         FROM warehouses w
         WHERE w.organization_id = $1 AND w.branch_id = $2 AND w.active
           AND ($3::uuid[] IS NULL OR w.id = ANY($3::uuid[]))
           AND NOT EXISTS (SELECT 1 FROM warehouse_stocktake_sessions st
             WHERE st.warehouse_id = w.id AND st.status = 'completed'
               AND st.completed_at >= now() - interval '30 days')`,
        [orgId, branchId, assignedWh ? [...assignedWh] : null])
      return json({
        lowStock: low.map((r: any) => ({ warehouseId: r.warehouse_id,
          warehouseName: r.warehouse_name, variantId: r.variant_id,
          productName: r.product_name, sku: r.sku, size: r.size, color: r.color,
          quantity: Number(r.quantity), minQuantity: Number(r.min_quantity || 0),
          elsewhereQty: Number(r.elsewhere_qty || 0), elsewhereName: r.elsewhere_name || null })),
        pendingTransfers: pending.map((r: any) => ({ id: r.id, status: r.status,
          createdAt: r.created_at, fromWarehouseName: r.from_warehouse_name,
          toWarehouseName: r.to_warehouse_name, pieces: Number(r.pieces || 0) })),
        staleStocktakes: stale.map((r: any) => ({ warehouseId: r.id, warehouseName: r.name,
          lastStocktakeAt: r.last_stocktake_at || null })),
      })
    }
    if (p === '/reports/warehouses' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const fromRaw = u.searchParams.get('from'), toRaw = u.searchParams.get('to')
      const from = fromRaw ? parseDateInput(fromRaw, null, 'تاريخ بداية الفترة')! : cairoDate()
      const to = toRaw ? parseDateInput(toRaw, null, 'تاريخ نهاية الفترة')! : cairoDate()
      if (from > to) fail('تاريخ بداية الفترة بعد تاريخ نهايتها — راجع الفترة')
      const assignedWh = await assignedWarehouseIds(db, user)
      const rows = await db.query(
        `SELECT w.id, w.name, w.branch_id, w.is_sellable, w.include_in_store, w.active,
           COALESCE((SELECT SUM(wi.quantity) FROM warehouse_inventory wi
             WHERE wi.warehouse_id = w.id), 0)::int AS pieces,
           COALESCE((SELECT SUM(wi.quantity * v.cost_price) FROM warehouse_inventory wi
             JOIN product_variants v ON v.id = wi.variant_id
             WHERE wi.warehouse_id = w.id), 0) AS cost_value,
           COALESCE((SELECT SUM(si.total * (1 - CASE WHEN s.subtotal > 0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END) / s.subtotal ELSE 0 END))
             FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = w.id AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $3::date AND $4::date), 0)
           - COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total > 0 THEN (os.total - COALESCE(os.tax_amount,0)) / os.total ELSE 0 END)) FROM sale_return_items sri
             JOIN sale_returns sr ON sr.id = sri.sale_return_id JOIN sales os ON os.id = sr.sale_id
             WHERE sri.warehouse_id = w.id AND sr.status = 'completed'
               AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $3::date AND $4::date), 0) AS net_sales,
           COALESCE((SELECT SUM(si.total * (1 - CASE WHEN s.subtotal > 0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END) / s.subtotal ELSE 0 END)
               - si.quantity * si.unit_cost)
             FROM sale_items si JOIN sales s ON s.id = si.sale_id
             WHERE si.warehouse_id = w.id AND s.status = 'completed'
               AND COALESCE(s.legacy_date::date, (s.created_at AT TIME ZONE 'Africa/Cairo')::date)
                 BETWEEN $3::date AND $4::date), 0)
           - COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total > 0 THEN (os.total - COALESCE(os.tax_amount,0)) / os.total ELSE 0 END)
                 - sri.quantity * si2.unit_cost)
               FROM sale_return_items sri
               JOIN sale_returns sr ON sr.id = sri.sale_return_id
               JOIN sale_items si2 ON si2.id = sri.sale_item_id
               JOIN sales os ON os.id = sr.sale_id
               WHERE sri.warehouse_id = w.id AND sr.status = 'completed'
                 AND COALESCE(sr.legacy_date::date, (sr.created_at AT TIME ZONE 'Africa/Cairo')::date)
                   BETWEEN $3::date AND $4::date), 0) AS gross_profit,
           COALESCE((SELECT SUM(pi.total - pi.discount_amount) FROM purchase_items pi
             JOIN purchases pu ON pu.id = pi.purchase_id
             WHERE pi.warehouse_id = w.id AND pu.status = 'completed'
               AND (pu.created_at AT TIME ZONE 'Africa/Cairo')::date BETWEEN $3::date AND $4::date), 0) AS purchases
         FROM warehouses w
         WHERE w.organization_id = $1 AND w.branch_id = $2
           AND ($5::uuid[] IS NULL OR w.id = ANY($5::uuid[]))
         ORDER BY w.priority, w.created_at`,
        [orgId, branchId, from, to, assignedWh ? [...assignedWh] : null])
      const warehouses = rows.map((r: any) => ({ id: r.id, name: r.name,
        branchId: r.branch_id, isSellable: Boolean(r.is_sellable),
        includeInStore: Boolean(r.include_in_store), active: Boolean(r.active),
        pieces: Number(r.pieces || 0), costValue: money(r.cost_value),
        netSales: money(r.net_sales), grossProfit: money(r.gross_profit),
        purchases: money(r.purchases) }))
      const [branchTotals] = await db.query(
        `SELECT
           COALESCE((SELECT SUM(total) FROM sales WHERE branch_id = $1 AND status = 'completed'
             AND COALESCE(legacy_date::date, (created_at AT TIME ZONE 'Africa/Cairo')::date)
               BETWEEN $2::date AND $3::date), 0) AS gross,
           COALESCE((SELECT SUM(total) FROM sale_returns WHERE branch_id = $1 AND status = 'completed'
             AND COALESCE(legacy_date::date, (created_at AT TIME ZONE 'Africa/Cairo')::date)
               BETWEEN $2::date AND $3::date), 0) AS returns`,
        [branchId, from, to])
      return json({ from, to, branchId, warehouses,
        totals: { pieces: warehouses.reduce((a: number, x: any) => a + x.pieces, 0),
          costValue: money(warehouses.reduce((a: number, x: any) => a + x.costValue, 0)),
          netSales: money(warehouses.reduce((a: number, x: any) => a + x.netSales, 0)),
          grossProfit: money(warehouses.reduce((a: number, x: any) => a + x.grossProfit, 0)),
          purchases: money(warehouses.reduce((a: number, x: any) => a + x.purchases, 0)) },
        branchNetSales: money(Number(branchTotals.gross) - Number(branchTotals.returns)) })
    }

    if (p === '/users' && method === 'GET') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      return json(await db.query(
        `SELECT u.id, u.username, u.name, u.role, u.branch_id, u.active, u.created_at,
           (u.pin_hash IS NOT NULL) AS "hasPin", (u.password_hash IS NOT NULL) AS "hasPassword", u.must_change_password AS "mustChangePassword", u.must_change_pin AS "mustChangePin",
           COALESCE((SELECT json_agg(ub.branch_id) FROM user_branches ub WHERE ub.user_id = u.id), '[]') AS "branchIds"
         FROM users u WHERE u.organization_id = $1 ORDER BY u.created_at`, [orgId]))
    }
    if (p === '/users' && method === 'POST') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const username = String(body.username || '').trim().toLowerCase()
      const pin = String(body.pin || '')
      const password = String(body.password || '')
      const name = String(body.name || '').trim()
      // An explicitly sent invalid role/branchId must not silently become
      // cashier / the admin's home branch: the account that gets created
      // is then not the account the admin asked for (PATCH already 400s).
      if (body.role !== undefined && !['admin', 'manager', 'cashier'].includes(body.role))
        fail('دور غير صالح')
      const role = body.role || 'cashier'
      const pinErr = validateCashierPin(pin)
      const pwErr = role === 'cashier' ? null : validateStrongPassword(password, username)
      if (!username || !name || pinErr || pwErr)
        fail(pwErr || pinErr || 'اسم المستخدم والاسم مطلوبان')
      let targetBranch: string | null
      if (body.branchId !== undefined && body.branchId !== null) {
        if (!isUuid(body.branchId)) fail('الفرع غير صالح')
        const ok = await db.query(
          'SELECT 1 FROM branches WHERE id = $1 AND organization_id = $2 AND active', [body.branchId, orgId])
        if (!ok.length) fail('الفرع غير موجود أو معطّل في متجرك', 404)
        targetBranch = body.branchId
      } else {
        // No branch chosen (the users UI sends none): the admin's home
        // branch when it is active, else the first active branch — a
        // disabled home branch must not block hiring a cashier, and a
        // branchless cashier can never open a shift anywhere.
        const rows = await db.query(
          `SELECT id FROM branches WHERE organization_id = $1 AND active
           ORDER BY (id = $2) DESC, code LIMIT 1`, [orgId, user.branch_id])
        targetBranch = rows[0]?.id || null
      }
      // Hash before the tx: scrypt inside would hold the plan-limit
      // advisory lock (and a pool connection) for its whole duration.
      const pinHash = await hashPin(pin)
      const passwordHash = role === 'cashier' ? null : await hashSecret(password)
      return await db.tx(async (tx) => {
        await assertPlanLimit(tx, tenant, 'users')
        const rows = await tx.query(
          `INSERT INTO users(organization_id, username, pin_hash, password_hash, name, role, branch_id, must_change_pin, must_change_password)
           VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8) RETURNING id, username, name, role, branch_id, active, organization_id`,
          [orgId, username, pinHash, passwordHash, name, role, targetBranch, role !== 'cashier'])
        if (targetBranch) await tx.query(
          'INSERT INTO user_branches(organization_id, user_id, branch_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [orgId, rows[0].id, targetBranch])
        await auditEvent(tx, orgId, user.id, user.branch_id, 'user_created', rows[0].id,
          { username, role })
        return json(rows[0], 201)
      })
    }

    // ---- catalog --------------------------------------------------------
    if ((p === '/categories' || p === '/brands') && method === 'GET')
      return json(await db.query(
        `SELECT * FROM ${p.slice(1)} WHERE organization_id = $1 ORDER BY name`, [orgId]))
    if ((p === '/categories' || p === '/brands') && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const name = String(body.name || '').trim()
      if (!name) fail('الاسم مطلوب')
      const rows = await db.query(
        `INSERT INTO ${p.slice(1)}(organization_id, name) VALUES ($1,$2)
         ON CONFLICT (organization_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING *`, [orgId, name])
      return json(rows[0], 201)
    }

    if (p === '/products' && method === 'GET') {
      const q = (u.searchParams.get('q') || u.searchParams.get('search') || '').trim()
      const { page, pageSize, offset } = pageParams(u, 500)
      const cursor = decodeCursor(u.searchParams.get('cursor'))
      // fields=light is the POS grid contract: only what the till renders
      // (no description/gender/season/material, no variant unit/pack
      // metadata, no snake_case duplicates). The full shape stays for the
      // products/purchases/stocktake screens that edit those fields.
      const light = u.searchParams.get('fields') === 'light'
      const warehouseFilter = u.searchParams.get('warehouseId') || ''
      if (warehouseFilter && !isUuid(warehouseFilter)) fail('المخزن غير موجود في متجرك', 404)
      if (warehouseFilter) {
        const wh = await db.query(
          'SELECT 1 FROM warehouses WHERE id = $1 AND organization_id = $2 AND branch_id = $3',
          [warehouseFilter, orgId, branchId])
        if (!wh.length) fail('المخزن غير موجود في هذا الفرع', 404)
        await assertWarehouseAccess(db, user, warehouseFilter)
      }
      // Restricted users (warehouse assignments) must not learn stock in
      // warehouses they cannot access through aggregate quantities or the
      // per-warehouse breakdown. Null = unrestricted/back-compat.
      const assignedWh = await assignedWarehouseIds(db, user)
      const qLike = escapeLike(q)
      const qBarcode = canonicalBarcode(q)
      const [countRow] = await db.query(
        `SELECT COUNT(*)::int AS total FROM products pr
         WHERE pr.organization_id = $2
           AND ($1 = '' OR pr.name ILIKE '%' || $3 || '%' ESCAPE '\'
                OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = pr.id
                           AND (v.sku ILIKE '%' || $3 || '%' ESCAPE '\' OR v.barcode = $1)))`,
        [qBarcode, orgId, qLike])
      const variantJson = light
        ? `json_build_object(
             'id', v.id, 'sku', v.sku, 'barcode', v.barcode, 'size', v.size, 'color', v.color,
             'sellPrice', v.sell_price,
             'saleUnit', v.sale_unit, 'saleUnitFactor', v.sale_unit_factor,
             'quarterDozenPrice', v.quarter_dozen_price,
             'halfDozenPrice', v.half_dozen_price, 'dozenPrice', v.dozen_price,
             'quantity', CASE WHEN $9::uuid IS NOT NULL
               THEN COALESCE((SELECT wi.quantity FROM warehouse_inventory wi
                 WHERE wi.warehouse_id = $9 AND wi.variant_id = v.id), 0)
               ELSE COALESCE((SELECT SUM(wi.quantity) FROM warehouse_inventory wi
                 JOIN warehouses w ON w.id = wi.warehouse_id
                 WHERE wi.variant_id = v.id AND w.branch_id = $1
                   AND w.active AND w.is_sellable
                   AND ($10::uuid[] IS NULL OR w.id = ANY($10::uuid[]))), 0) END)`
        : `json_build_object(
             'id', v.id, 'sku', v.sku, 'barcode', v.barcode, 'size', v.size, 'color', v.color,
             'costPrice', v.cost_price, 'sellPrice', v.sell_price, 'minQuantity', v.min_quantity,
             'reorderQty', COALESCE(v.reorder_qty,10), 'material', v.material, 'baseUnit', v.base_unit, 'purchaseUnit', v.purchase_unit,
             'purchaseUnitFactor', v.purchase_unit_factor, 'saleUnit', v.sale_unit,
             'saleUnitFactor', v.sale_unit_factor, 'quarterDozenPrice', v.quarter_dozen_price,
             'halfDozenPrice', v.half_dozen_price, 'dozenPrice', v.dozen_price,
             'quantity', CASE WHEN $9::uuid IS NOT NULL
               THEN COALESCE((SELECT wi.quantity FROM warehouse_inventory wi
                 WHERE wi.warehouse_id = $9 AND wi.variant_id = v.id), 0)
               WHEN $10::uuid[] IS NULL THEN COALESCE(bi.quantity, 0)
               ELSE COALESCE((SELECT SUM(wi.quantity) FROM warehouse_inventory wi
                 JOIN warehouses w ON w.id = wi.warehouse_id
                 WHERE wi.variant_id = v.id AND w.branch_id = $1 AND w.active
                   AND w.id = ANY($10::uuid[])), 0) END,
             'branchQuantity', CASE WHEN $10::uuid[] IS NULL THEN COALESCE(bi.quantity, 0)
               ELSE COALESCE((SELECT SUM(wi.quantity) FROM warehouse_inventory wi
                 JOIN warehouses w ON w.id = wi.warehouse_id
                 WHERE wi.variant_id = v.id AND w.branch_id = $1 AND w.active
                   AND w.id = ANY($10::uuid[])), 0) END,
             'warehouseStock', COALESCE((SELECT json_agg(json_build_object(
                 'warehouseId', w.id, 'warehouseName', w.name, 'quantity', wi.quantity,
                 'reserved', wi.reserved) ORDER BY w.priority, w.created_at)
               FROM warehouse_inventory wi JOIN warehouses w ON w.id = wi.warehouse_id
               WHERE wi.variant_id = v.id AND w.branch_id = $1 AND w.active
                 AND ($10::uuid[] IS NULL OR w.id = ANY($10::uuid[]))), '[]'::json))`
      const productCols = light
        ? 'pr.id, pr.name, pr.image, pr.category_id, pr.brand_id, pr.online_visible'
        : `pr.id, pr.name, pr.description, pr.category_id, pr.brand_id, pr.gender,
           pr.season, pr.material, pr.image, pr.online_visible, pr.created_at, pr.updated_at`
      const rows = await db.query(
        `SELECT ${productCols}, c.name AS category_name, b.name AS brand_name,
           COALESCE(json_agg(${variantJson} ORDER BY v.sku)
             FILTER (WHERE v.id IS NOT NULL), '[]') AS variants
         FROM products pr
         JOIN categories c ON c.id = pr.category_id
         LEFT JOIN brands b ON b.id = pr.brand_id
         LEFT JOIN product_variants v ON v.product_id = pr.id
           AND ($2 = '' OR pr.name ILIKE '%' || $8 || '%' ESCAPE '\'
                OR v.sku ILIKE '%' || $8 || '%' ESCAPE '\' OR v.barcode = $2)
         LEFT JOIN branch_inventory bi ON bi.variant_id = v.id AND bi.branch_id = $1
         WHERE pr.organization_id = $4
           AND ($2 = '' OR pr.name ILIKE '%' || $8 || '%' ESCAPE '\'
                OR EXISTS (SELECT 1 FROM product_variants vm WHERE vm.product_id = pr.id
                           AND (vm.sku ILIKE '%' || $8 || '%' ESCAPE '\' OR vm.barcode = $2)))
           AND ($6::text IS NULL OR (pr.name, pr.id) > ($6, $7::uuid))
         GROUP BY pr.id, c.name, b.name
         ORDER BY pr.name, pr.id LIMIT $3 OFFSET $5`,
        [branchId, qBarcode, pageSize, orgId, cursor ? 0 : offset,
         cursor ? cursor[0] : null, cursor ? cursor[1] : null, qLike,
         warehouseFilter || null, assignedWh ? [...assignedWh] : null],
      )
      const items = rows.map((r: any) => ({
        id: r.id, name: r.name,
        ...(light ? {} : {
          description: r.description ?? null, gender: r.gender ?? null,
          season: r.season ?? null, material: r.material ?? null,
          createdAt: r.created_at, updatedAt: r.updated_at,
        }),
        image: r.image ?? null,
        categoryId: r.category_id, brandId: r.brand_id ?? null,
        categoryName: r.category_name, brandName: r.brand_name ?? null,
        onlineVisible: r.online_visible !== false,
        category: { id: r.category_id, name: r.category_name },
        brand: r.brand_id ? { id: r.brand_id, name: r.brand_name } : null,
        variants: (r.variants || []).map((v: any) => {
          const { costPrice: _cost, ...rest } = v
          return {
          ...rest,
          // Cost is manager-only data; cashiers sell by sellPrice alone.
          ...(!light && isManager ? { costPrice: Number(v.costPrice || 0) } : {}),
          sellPrice: Number(v.sellPrice || 0),
          quarterDozenPrice: v.quarterDozenPrice == null ? null : Number(v.quarterDozenPrice),
          halfDozenPrice: v.halfDozenPrice == null ? null : Number(v.halfDozenPrice),
          dozenPrice: v.dozenPrice == null ? null : Number(v.dozenPrice),
          ...(light ? {} : { minQuantity: Number(v.minQuantity || 0), material: v.material ?? null }),
          quantity: Number(v.quantity || 0),
          product: { id: r.id, name: r.name },
          }
        }),
      }))
      const last = rows[rows.length - 1]
      return json({ items, ...pageMeta(Number(countRow.total || 0), page, pageSize),
        nextCursor: rows.length === pageSize && last ? encodeCursor(last.name, last.id) : null })
    }

    if (p === '/products' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const name = String(body.name || '').trim()
      if (!name || !isUuid(body.categoryId)) fail('اسم المنتج والتصنيف مطلوبان')
      const variants = Array.isArray(body.variants) ? body.variants : []
      if (!variants.length) fail('أضف صنفًا واحدًا على الأقل (مقاس/لون)')
      await ensureSharedBarcodeSchema(db)
      return await db.tx(async (tx) => {
        await assertPlanLimit(tx, tenant, 'products')
        const cat = await tx.query(
          'SELECT 1 FROM categories WHERE id = $1 AND organization_id = $2', [body.categoryId, orgId])
        if (!cat.length) fail('التصنيف غير موجود في متجرك', 404)
        if (isUuid(body.brandId)) {
          const brand = await tx.query(
            'SELECT 1 FROM brands WHERE id = $1 AND organization_id = $2', [body.brandId, orgId])
          if (!brand.length) fail('الماركة غير موجودة في متجرك', 404)
        }
        const product = (await tx.query(
          `INSERT INTO products(organization_id, name, description, category_id, brand_id, gender, season, material, image, online_visible)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [orgId, name, body.description || null, body.categoryId, isUuid(body.brandId) ? body.brandId : null,
           body.gender || null, body.season || null, body.material || null, validProductImage(body.image),
           // New products stay off the online store until reviewed and
           // explicitly published (onlineVisible: true).
           body.onlineVisible === true],
        ))[0]
        const out = []
        for (const v of variants) {
          const sku = String(v.sku || '').trim() ||
            `TAYBA-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`
          const barcode = canonicalBarcode(v.barcode) || await internalBarcode(tx, orgId)
          await assertBarcodeShareable(tx, orgId, barcode, product.id)
          const variant = (await tx.query(
            `INSERT INTO product_variants(organization_id, product_id, sku, barcode, size, color, material, cost_price, sell_price, min_quantity, reorder_qty,
               base_unit, purchase_unit, purchase_unit_factor, sale_unit, sale_unit_factor,
               quarter_dozen_price, half_dozen_price, dozen_price)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
            [orgId, product.id, sku, barcode, v.size || null, v.color || null, v.material || null,
             strictPrice(v.costPrice, 'سعر التكلفة', 0), strictPrice(v.sellPrice, 'سعر البيع', 0),
             strictInt(v.minQuantity, 'حد التنبيه', { min: 0, fallback: 5 }),
             strictInt(v.reorderQty, 'كمية إعادة الطلب', { min: 0, fallback: 10 }),
             v.baseUnit || 'piece', v.purchaseUnit || 'piece',
             strictInt(v.purchaseUnitFactor, 'معامل الشراء', { min: 1, fallback: 1 }),
             v.saleUnit || 'piece', strictInt(v.saleUnitFactor, 'معامل البيع', { min: 1, fallback: 1 }),
             v.quarterDozenPrice == null || v.quarterDozenPrice === '' ? null : strictPrice(v.quarterDozenPrice, 'سعر ربع الدستة'),
             v.halfDozenPrice == null || v.halfDozenPrice === '' ? null : strictPrice(v.halfDozenPrice, 'سعر نصف الدستة'),
             v.dozenPrice == null || v.dozenPrice === '' ? null : strictPrice(v.dozenPrice, 'سعر الدستة')],
          ))[0]
          const qty = strictInt(v.quantity, 'الكمية الافتتاحية', { min: 0, fallback: 0 })
          const wh = await resolveWarehouse(tx, orgId, branchId!,
            v.warehouseId ?? body.warehouseId, { actor: user })
          await adjustWarehouseStock(tx, { branchId: branchId!, warehouseId: wh.id,
            variantId: variant.id, delta: qty })
          if (qty > 0) await stockMovement(tx, { orgId, branchId: branchId!,
            warehouseId: wh.id, variantId: variant.id, type: 'OPENING_STOCK',
            quantity: qty, referenceType: 'product', userId: user.id,
            unitCost: cost4(variant.cost_price) })
          out.push({ ...variant, quantity: qty, warehouseId: wh.id })
        }
        await audit(tx, user, 'create', 'product', product.id, { name })
        return json({ ...product, variants: out }, 201)
      })
    }

    // ---- parties --------------------------------------------------------
    if (p === '/customers/export.csv' && method === 'GET') {
      if (!isManager) fail('تصدير العملاء للمدير فقط', 403)
      const consent = u.searchParams.get('consent') || ''
      if (!['', 'yes', 'no'].includes(consent)) fail('فلتر موافقة العروض غير صحيح')
      const inactiveRaw = u.searchParams.get('inactiveDays')
      const minSpendRaw = u.searchParams.get('minSpend')
      const inactiveDays = inactiveRaw === null || inactiveRaw === '' ? 0 : Number(inactiveRaw)
      const minSpend = minSpendRaw === null || minSpendRaw === '' ? 0 : Number(minSpendRaw)
      if (!Number.isFinite(inactiveDays) || inactiveDays < 0
        || !Number.isFinite(minSpend) || minSpend < 0)
        fail('فلاتر التصدير غير صحيحة')
      const rows = await db.query(
        `SELECT c.name,c.phone,c.marketing_consent,c.consent_at,c.balance,
           (COUNT(s.id) + COALESCE(MAX(oo.cnt),0))::int AS sales_count,
           COALESCE(SUM(s.total),0) + COALESCE(MAX(oo.total),0) AS total_purchases,
           GREATEST(MAX(s.created_at), MAX(oo.last_at)) AS last_visit_at
         FROM customers c
         LEFT JOIN sales s ON s.customer_id=c.id AND s.status='completed'
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS cnt, COALESCE(SUM(total),0) AS total,
                  MAX(COALESCE(delivered_at, created_at)) AS last_at
           FROM online_orders
           WHERE customer_id=c.id AND status='delivered' AND sale_id IS NULL
         ) oo ON true
         WHERE c.organization_id=$4
         GROUP BY c.id
         HAVING ($1='' OR c.marketing_consent=($1='yes'))
           AND COALESCE(SUM(s.total),0) + COALESCE(MAX(oo.total),0) >= $2
           AND ($3=0 OR ((COUNT(s.id) + COALESCE(MAX(oo.cnt),0)) > 0
                AND GREATEST(MAX(s.created_at), MAX(oo.last_at))
                    < now()-($3||' days')::interval))
         ORDER BY last_visit_at DESC NULLS LAST,c.name`, [consent,minSpend,Math.trunc(inactiveDays),orgId])
      const lines=[['الاسم','رقم التليفون','موافقة العروض','تاريخ الموافقة','عدد الفواتير','إجمالي الإنفاق','آخر زيارة','الرصيد'].map(csvCell).join(',')]
      for(const r of rows) lines.push([r.name,r.phone||'',r.marketing_consent?'نعم':'لا',r.consent_at||'',r.sales_count,r.total_purchases,r.last_visit_at||'',r.balance].map(csvCell).join(','))
      return new Response('\uFEFF'+lines.join('\n'),{headers:{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="kayan-customers.csv"'}})
    }
    const customerHistoryMatch=p.match(/^\/customers\/([0-9a-f-]{36})\/history$/i)
    if(customerHistoryMatch&&method==='GET'){
      if(!isManager) fail('سجل العميل الكامل للمدير فقط',403)
      const customer=(await db.query('SELECT * FROM customers WHERE id=$1 AND organization_id=$2',[customerHistoryMatch[1],orgId]))[0]
      if(!customer) fail('العميل غير موجود',404)
      const sales=await db.query(`SELECT s.id,s.invoice_no,s.total,s.paid,s.discount,s.payment_method,s.status,s.created_at,
        COALESCE(json_agg(json_build_object('name',pr.name,'size',v.size,'color',v.color,'quantity',si.quantity,'total',si.total)) FILTER(WHERE si.id IS NOT NULL),'[]') items
        FROM sales s LEFT JOIN sale_items si ON si.sale_id=s.id LEFT JOIN product_variants v ON v.id=si.variant_id LEFT JOIN products pr ON pr.id=v.product_id
        WHERE s.customer_id=$1 GROUP BY s.id ORDER BY s.created_at DESC LIMIT 200`,[customer.id])
      const [summary]=await db.query(
        `SELECT
           (SELECT COUNT(*)::int FROM sales WHERE customer_id=$1 AND status='completed')
             + (SELECT COUNT(*)::int FROM online_orders WHERE customer_id=$1 AND status='delivered' AND sale_id IS NULL) AS sales_count,
           (SELECT COALESCE(SUM(total),0) FROM sales WHERE customer_id=$1 AND status='completed')
             + (SELECT COALESCE(SUM(total),0) FROM online_orders WHERE customer_id=$1 AND status='delivered' AND sale_id IS NULL) AS total_purchases,
           GREATEST(
             (SELECT MAX(created_at) FROM sales WHERE customer_id=$1 AND status='completed'),
             (SELECT MAX(COALESCE(delivered_at,created_at)) FROM online_orders WHERE customer_id=$1 AND status='delivered' AND sale_id IS NULL)
           ) AS last_visit_at`,[customer.id])
      return json({customer:{...aliasRow(customer),balance:Number(customer.balance||0)},summary:{salesCount:Number(summary.sales_count||0),totalPurchases:Number(summary.total_purchases||0),lastVisitAt:summary.last_visit_at},sales:aliasRows(sales)})
    }
    if ((p === '/customers' || p === '/suppliers') && method === 'GET') {
      const q = (u.searchParams.get('q') || '').trim()
      const isCust = p === '/customers'
      if (!isCust && !isManager) fail('بيانات الموردين للمدير فقط', 403)
      if (isCust && !isManager) {
        // Cashier customer lookup for POS/credit only: a real search term,
        // a short list, and only the fields the till needs. No bulk pull
        // of the customer base, no address/notes/consent/spend history.
        if (q.length < 2) return json([])
        const rows = await db.query(
          `SELECT id, name, phone, balance FROM customers
           WHERE organization_id = $2
             AND (${arabicSearchSql('name')} LIKE $1 ESCAPE '\\'
                  OR ($3 <> '' AND COALESCE(phone_normalized,'') LIKE '%' || $3 || '%'))
           ORDER BY name LIMIT 20`, [arabicLikePattern(q), orgId, phoneSearchDigits(q)])
        return json(rows.map((r: any) => ({
          id: r.id, name: r.name, phone: r.phone || null, balance: Number(r.balance || 0) })))
      }
      const consent=u.searchParams.get('consent')||''
      const inactiveRaw=Number(u.searchParams.get('inactiveDays')||0)
      const inactiveDays=Number.isFinite(inactiveRaw)?Math.min(3650,Math.max(0,Math.trunc(inactiveRaw))):0
      const minSpendRaw=Number(u.searchParams.get('minSpend')||0)
      const minSpend=Number.isFinite(minSpendRaw)?Math.max(0,minSpendRaw):0
      const sort=u.searchParams.get('sort')||'name'
      const order=sort==='lastVisit'?'last_visit_at DESC NULLS LAST, c.name, c.id'
        :sort==='totalSpend'?'total_purchases DESC, c.name, c.id':'c.name, c.id'
      const cursor = sort === 'name' ? decodeCursor(u.searchParams.get('cursor')) : null
      const paged = u.searchParams.has('page') || u.searchParams.has('pageSize') || cursor !== null
      const { page, pageSize, offset } = pageParams(u, isCust ? 1000 : 500)
      // Grouped aggregate JOINs, one pass per source table. This replaced
      // 6+ correlated subqueries per customer (plus a second full set in
      // the count query), which collapsed at concurrency 10-25 in the
      // 2026-12-23 load report. Delivered online orders count toward
      // spend/last-visit: new ones via their linked sale, legacy ones
      // (sale_id IS NULL) directly.
      const custAgg = `
        LEFT JOIN (
          SELECT customer_id, COUNT(*)::int AS cnt, COALESCE(SUM(total),0) AS total,
                 MAX(created_at) AS last_at
          FROM sales WHERE organization_id = $5 AND status = 'completed'
            AND customer_id IS NOT NULL GROUP BY customer_id
        ) sa ON sa.customer_id = c.id
        LEFT JOIN (
          SELECT customer_id, COUNT(*)::int AS cnt, COALESCE(SUM(total),0) AS total,
                 MAX(COALESCE(delivered_at, created_at)) AS last_at
          FROM online_orders WHERE organization_id = $5 AND status = 'delivered'
            AND sale_id IS NULL AND customer_id IS NOT NULL GROUP BY customer_id
        ) oa ON oa.customer_id = c.id
        LEFT JOIN (
          SELECT customer_id, COALESCE(SUM(amount),0) AS total
          FROM customer_payments WHERE organization_id = $5 AND status = 'completed' GROUP BY customer_id
        ) pa ON pa.customer_id = c.id`
      const custWhere = `
        c.organization_id = $5
        -- A name-only search has no digits: without the <> '' guard the
        -- phone clause became LIKE '%%' and returned every customer.
        -- $8 is the phone in canonical local digits, so +20 / 0020 /
        -- Arabic-digit searches find the same customer (scenario3).
        AND ($1 = '' OR ${arabicSearchSql('c.name')} LIKE $1 ESCAPE '\\'
             OR ($8 <> '' AND COALESCE(c.phone_normalized,'')
                     LIKE '%' || $8 || '%'))
        AND ($2='' OR c.marketing_consent=($2='yes'))
        AND COALESCE(sa.total,0) + COALESCE(oa.total,0) >= $3
        AND ($4=0 OR (COALESCE(sa.cnt,0) + COALESCE(oa.cnt,0) > 0
             AND GREATEST(sa.last_at, oa.last_at) < now()-($4||' days')::interval))
        AND ($6::text IS NULL OR (c.name, c.id) > ($6, $7::uuid))`
      const suppAgg = `
        LEFT JOIN (
          SELECT supplier_id, COUNT(*)::int AS cnt, COALESCE(SUM(total),0) AS total,
                 COALESCE(SUM(GREATEST(total-COALESCE(returned_amount,0)-paid,0)),0) AS open_remaining,
                 MIN(due_date) FILTER (WHERE due_date IS NOT NULL
                   AND total-COALESCE(returned_amount,0)-paid > 0.005) AS next_due_date,
                 COUNT(*) FILTER (WHERE due_date IS NOT NULL
                   AND due_date < (now() AT TIME ZONE 'Africa/Cairo')::date
                   AND total-COALESCE(returned_amount,0)-paid > 0.005)::int AS overdue_count
          FROM purchases WHERE organization_id = $2 AND status = 'completed' GROUP BY supplier_id
        ) pu ON pu.supplier_id = sp.id
        LEFT JOIN (
          SELECT supplier_id, COALESCE(SUM(amount),0) AS total
          FROM supplier_payments WHERE organization_id = $2 AND status = 'completed' GROUP BY supplier_id
        ) pay ON pay.supplier_id = sp.id`
      const suppWhere = `
        sp.organization_id = $2
        AND ($1 = '' OR sp.name ILIKE '%' || $1 || '%' ESCAPE '\\' OR COALESCE(sp.phone,'') ILIKE '%' || $1 || '%' ESCAPE '\\')
        AND ($3::text IS NULL OR (sp.name, sp.id) > ($3, $4::uuid))`
      const rows = await db.query(
        isCust
          ? `SELECT c.*,
               COALESCE(sa.cnt,0) + COALESCE(oa.cnt,0) AS sales_count,
               COALESCE(sa.total,0) + COALESCE(oa.total,0) AS total_purchases,
               COALESCE(pa.total,0) AS total_paid,
               GREATEST(sa.last_at, oa.last_at) AS last_visit_at,
               COUNT(*) OVER ()::int AS total_count
             FROM customers c ${custAgg}
             WHERE ${custWhere}
             ORDER BY ${order} LIMIT ${pageSize} OFFSET ${cursor ? 0 : offset}`
          : `SELECT sp.*,
               COALESCE(pu.cnt,0) AS purchases_count,
               COALESCE(pu.total,0) AS total_purchases,
               COALESCE(pay.total,0) AS total_paid,
               COALESCE(pu.open_remaining,0) AS open_remaining,
               pu.next_due_date, COALESCE(pu.overdue_count,0) AS overdue_count,
               COUNT(*) OVER ()::int AS total_count
             FROM suppliers sp ${suppAgg}
             WHERE ${suppWhere}
             ORDER BY sp.name, sp.id LIMIT ${pageSize} OFFSET ${cursor ? 0 : offset}`,
        isCust ? [arabicLikePattern(q), consent, minSpend, inactiveDays, orgId,
                  cursor ? cursor[0] : null, cursor ? cursor[1] : null,
                  phoneSearchDigits(q)]
               : [escapeLike(q), orgId, cursor ? cursor[0] : null, cursor ? cursor[1] : null])
      // Window count rides the page query; only an empty deep page needs a
      // separate count to report the real total.
      let total = rows.length ? Number(rows[0].total_count || 0) : 0
      // With a cursor the window count is only the remaining rows, so the
      // envelope total needs the grouped count query.
      if (cursor || (!rows.length && offset > 0)) {
        const [countRow] = await db.query(
          isCust
            ? `SELECT COUNT(*)::int AS total FROM customers c ${custAgg} WHERE ${custWhere}`
            : `SELECT COUNT(*)::int AS total FROM suppliers sp ${suppAgg} WHERE ${suppWhere}`,
          isCust ? [arabicLikePattern(q), consent, minSpend, inactiveDays, orgId, null, null, phoneSearchDigits(q)]
                 : [escapeLike(q), orgId, null, null])
        total = Number(countRow?.total || 0)
      }
      const partyItems = rows.map((r: any) => {
        const { total_count: _tc, ...rest } = r
        return { ...aliasRow(rest),
        balance: Number(r.balance || 0), totalPurchases: Number(r.total_purchases || 0), totalPaid: Number(r.total_paid || 0),
        openRemaining: Number(r.open_remaining || 0),
        nextDueDate: dateOnly(r.next_due_date),
        overdueCount: Number(r.overdue_count || 0),
        lastVisitAt:r.last_visit_at||null, marketingConsent:Boolean(r.marketing_consent),
        _count: isCust ? { sales: Number(r.sales_count || 0) } : { purchases: Number(r.purchases_count || 0) } }
      })
      const lastRow = rows[rows.length - 1]
      const nextCursor = sort === 'name' && rows.length === pageSize && lastRow
        ? encodeCursor(lastRow.name, lastRow.id) : null
      // Bare array stays for legacy callers; paged callers get the envelope
      // with the real total so nothing beyond the cap is silently hidden.
      return paged
        ? json({ items: partyItems, ...pageMeta(total, page, pageSize), nextCursor })
        : json(partyItems, 200, { 'X-Total-Count': String(total), 'X-Page': String(page), 'X-Page-Size': String(pageSize) })
    }
    if ((p === '/customers' || p === '/suppliers') && method === 'POST') {
      if (p === '/suppliers' && !isManager) fail('صلاحية غير كافية', 403)
      const name = String(body.name || '').trim()
      if (!name) fail('الاسم مطلوب')
      if(p==='/customers'){
        const phoneNormalized=normalizePhone(body.phone)
        return await db.tx(async(tx)=>{
          if(phoneNormalized){
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[orgId + ':' + phoneNormalized])
            const existing=(await tx.query('SELECT * FROM customers WHERE organization_id=$1 AND phone_normalized=$2',[orgId,phoneNormalized]))[0]
            if(existing){
              let row=existing
              // Only a manager may flip an existing customer's consent;
              // a cashier re-typing the phone must not change it.
              if(isManager&&body.marketingConsent===true&&!existing.marketing_consent){
                row=(await tx.query(`UPDATE customers SET marketing_consent=true,consent_at=now(),consent_source=$2,updated_at=now() WHERE id=$1 RETURNING *`,[existing.id,String(body.consentSource||'pos')]))[0]
              }
              return json(isManager
                ? {...aliasRow(row),balance:Number(row.balance||0),marketingConsent:Boolean(row.marketing_consent),duplicate:true}
                : {id:row.id,name:row.name,phone:row.phone||null,balance:Number(row.balance||0),duplicate:true},200)
            }
          }
          const consent=body.marketingConsent===true
          const rows=await tx.query(`INSERT INTO customers(organization_id,name,phone,phone_normalized,address,notes,marketing_consent,consent_at,consent_source,source)
            VALUES($1,$2,$3,$4,$5,$6,$7,CASE WHEN $7 THEN now() END,$8,$9) RETURNING *`,
            [orgId,name,phoneNormalized||body.phone||null,phoneNormalized,body.address||null,body.notes||null,consent,consent?String(body.consentSource||'pos'):null,String(body.source||'pos')])
          await audit(tx,user,'create','customer',rows[0].id,{name,phone:phoneNormalized,marketingConsent:consent})
          return json({...aliasRow(rows[0]),balance:0,marketingConsent:consent,duplicate:false},201)
        })
      }
      // Same phone = same supplier, like customers: re-creating from an
      // exported sheet used to split one supplier's balance/statement
      // across two rows (scenario5). Stored phones may be raw legacy
      // formats, so compare normalized in JS under a per-phone lock.
      const phoneNormalized = body.phone ? normalizePhone(body.phone) : null
      return await db.tx(async (tx) => {
        if (phoneNormalized) {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
            [orgId + ':supplier:' + phoneNormalized])
          const existing = await tx.query(
            `SELECT * FROM suppliers WHERE organization_id=$1 AND phone IS NOT NULL`, [orgId])
          const dup = existing.find((r: any) => {
            try { return normalizePhone(r.phone) === phoneNormalized } catch { return false }
          })
          if (dup) return json({ ...aliasRow(dup), balance: Number(dup.balance || 0), duplicate: true }, 200)
        }
        const rows = await tx.query(
          `INSERT INTO suppliers(organization_id, name, phone, address, notes) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
          [orgId, name, phoneNormalized || body.phone || null, body.address || null, body.notes || null])
        return json({ ...aliasRow(rows[0]), balance: Number(rows[0].balance || 0), duplicate: false }, 201)
      })
    }

    // ---- customer requests + practical intelligence --------------------
    if(p==='/customer-requests'&&method==='POST'){
      const bad=needBranch();if(bad)return bad
      // One clean line per field, over-limit refused (never stored raw or
      // silently cut): these texts land in the notify/WhatsApp list.
      const cleanAsked=(raw:unknown,label:string,max:number)=>{
        const text=String(raw??'').replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g,' ')
          .replace(/\s+/g,' ').trim()
        if(text.length>max)fail(`${label} طويل زيادة — اختصره لـ${max} حرف أو أقل`)
        return text||null
      }
      const query=cleanAsked(body.query,'اسم الصنف',200);if(!query)fail('اكتب الصنف اللي العميل سأل عنه')
      const askedSize=cleanAsked(body.size,'المقاس',60)
      const askedColor=cleanAsked(body.color,'اللون',60)
      // Item 20: keep who to notify when the item arrives.
      let customerName=cleanAsked(body.customerName,'اسم العميل',120)
      let customerPhone: string|null=null
      if(String(body.customerPhone||'').trim()){
        customerPhone=normalizeEgyptianMobile(body.customerPhone)
        if(!customerPhone)fail('رقم موبايل العميل غير صحيح (01xxxxxxxxx)')
      }
      // A typed-but-garbage customerId used to silently unlink the
      // request from the customer it was meant to notify (scenario5).
      if(body.customerId!==undefined&&body.customerId!==null&&String(body.customerId).trim()!==''
        &&!isUuid(body.customerId))fail('العميل المختار غير صحيح')
      if(isUuid(body.customerId)){
        const cust=(await db.query('SELECT name,phone FROM customers WHERE id=$1 AND organization_id=$2',[body.customerId,orgId]))[0]
        if(!cust)fail('العميل غير موجود في متجرك',404)
        const custPhone=normalizeEgyptianMobile(cust.phone)
        // A linked customer + a different typed phone would notify the
        // wrong person under this customer's name (scenario4).
        if(customerPhone&&custPhone&&customerPhone!==custPhone)
          fail('رقم الموبايل لا يطابق رقم العميل المختار — صحّح الرقم أو اختر عميلًا تاني')
        customerName=customerName||cust.name
        customerPhone=customerPhone||custPhone
      }
      const rows=await db.query(`INSERT INTO customer_requests(organization_id,branch_id,user_id,customer_id,customer_name,customer_phone,query,size,color,bought_alternative)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [orgId,branchId,user.id,isUuid(body.customerId)?body.customerId:null,customerName,customerPhone,
         query,askedSize,askedColor,body.boughtAlternative===true])
      return json(aliasRow(rows[0]),201)
    }
    if(p==='/customer-requests'&&method==='GET'){
      const bad=needBranch();if(bad)return bad
      const daysRaw=Number(u.searchParams.get('days')||0)
      const days=Number.isFinite(daysRaw)?Math.min(3650,Math.max(0,Math.trunc(daysRaw))):0
      const rows=await db.query(
        `SELECT id,query,size,color,bought_alternative,customer_name,customer_phone,created_at
         FROM customer_requests
         WHERE branch_id=$1 AND status='open'
           AND ($2=0 OR created_at>=now()-($2||' days')::interval)
         ORDER BY created_at DESC LIMIT 2000`, [branchId,days])
      // Group on normalized text so «بيجامة  XL» / «بيجامه xl» / أرقام عربية
      // do not fragment one demand into many counters.
      const groups=new Map<string,any>()
      for(const r of rows){
        const query=normalizeArabicText(r.query), size=normalizeArabicText(r.size)||null, color=normalizeArabicText(r.color)||null
        const key=`${query}|${size||''}|${color||''}`
        let g=groups.get(key)
        if(!g){g={query:String(r.query||'').trim(),size:r.size||null,color:r.color||null,requests:0,boughtAlternativeCount:0,lastAskedAt:r.created_at,firstAskedAt:r.created_at,ids:[],customers:[],seenWho:new Set()};groups.set(key,g)}
        g.requests++; if(r.bought_alternative)g.boughtAlternativeCount++
        if(r.created_at>g.lastAskedAt)g.lastAskedAt=r.created_at
        if(r.created_at<g.firstAskedAt)g.firstAskedAt=r.created_at
        g.ids.push(r.id)
        // Aggregated phone numbers are manager data: a cashier records
        // requests, only a manager pulls the notify list. The same
        // customer asking again is demand signal, not another notify
        // entry: one entry per phone (latest ask, rows are newest first).
        if(isManager&&(r.customer_name||r.customer_phone)){
          const who=r.customer_phone||`name:${normalizeArabicText(r.customer_name)}`
          if(!g.seenWho.has(who)){g.seenWho.add(who)
            g.customers.push({name:r.customer_name,phone:r.customer_phone,askedAt:r.created_at})}
        }
      }
      const items=[...groups.values()].map(({seenWho,...g}:any)=>g)
        .sort((a,b)=>b.requests-a.requests||String(b.lastAskedAt).localeCompare(String(a.lastAskedAt))).slice(0,100)
      return json({items})
    }
    // Close a whole group at once («اتجاب» / «تجاهل») from the dashboard.
    if(p==='/customer-requests/close'&&method==='POST'){
      if(!isManager)fail('صلاحية غير كافية',403)
      const status=['fulfilled','dismissed'].includes(body.status)?body.status:fail('حالة غير صحيحة')
      const ids=(Array.isArray(body.ids)?body.ids:[]).filter(isUuid).slice(0,500)
      if(!ids.length)fail('مفيش طلبات للإقفال')
      const rows=await db.query(
        `UPDATE customer_requests SET status=$2,closed_at=now(),closed_by=$3,updated_at=now()
          WHERE id=ANY($1::uuid[]) AND organization_id=$4 AND status='open' RETURNING id`,
        [ids,status,user.id,orgId])
      await audit(db,user,'customer_request_close','customer_request',null,{status,closed:rows.length})
      return json({ok:true,closed:rows.length,status})
    }
    const requestMatch=p.match(/^\/customer-requests\/([0-9a-f-]{36})$/i)
    if(requestMatch&&method==='PATCH'){
      if(!isManager)fail('صلاحية غير كافية',403)
      const status=['open','fulfilled','dismissed'].includes(body.status)?body.status:fail('حالة غير صحيحة')
      const rows=await db.query(
        `UPDATE customer_requests SET status=$2::text,updated_at=now(),
           closed_at=CASE WHEN $2::text='open' THEN NULL ELSE now() END,
           closed_by=CASE WHEN $2::text='open' THEN NULL ELSE $4::uuid END
         WHERE id=$1::uuid AND organization_id=$3::uuid RETURNING *`,
        [requestMatch[1],status,orgId,user.id])
      if(!rows.length)fail('غير موجود',404);return json(aliasRow(rows[0]))
    }
    // ---- operations agent: layered assistant (manager-only) -------------
    if(p==='/ops-agent/overview'&&method==='GET'){
      if(!isManager)fail('مساعد التشغيل للمدير فقط',403)
      const bad=needBranch();if(bad)return bad
      return json(await opsOverview(db,orgId,branchId!))
    }
    if(p==='/ops-agent/followup-log'&&method==='POST'){
      if(!isManager)fail('صلاحية غير كافية',403)
      const bad=needBranch();if(bad)return bad
      const kind=String(body.kind||'')
      if(!['arrived','debt','absent','order'].includes(kind))fail('نوع متابعة غير صحيح')
      const refKey=String(body.refKey||'').slice(0,120)
      if(!refKey)fail('مرجع المتابعة مطلوب')
      // The owner pressed send himself (WhatsApp draft); we only record it
      // so the same customer is not reminded again inside the cooldown.
      // Rapid double-taps / re-logging inside 7 days are one follow-up.
      const dup=await db.query(
        `SELECT 1 FROM audit_logs WHERE organization_id=$1 AND action='ops_followup'
          AND after_json->>'refKey'=$2 AND created_at>=now()-interval '7 days' LIMIT 1`,
        [orgId,refKey])
      if(dup.length)return json({ok:true,duplicate:true})
      await db.query(
        'INSERT INTO audit_logs(organization_id,branch_id,user_id,action,entity,entity_id,after_json) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [orgId,branchId,user.id,'ops_followup','ops_agent',null,
         JSON.stringify({kind,refKey,phone:body.phone?String(body.phone).slice(0,20):null})])
      return json({ok:true})
    }
    if(p==='/ops-agent/ask'&&method==='POST'){
      if(!isManager)fail('مساعد التشغيل للمدير فقط',403)
      const bad=needBranch();if(bad)return bad
      const question=String(body.question||'').replace(/\s+/g,' ').trim().slice(0,500)
      if(!question)fail('اكتب سؤالك')
      const recentAsks=await db.query(
        `SELECT COUNT(*)::int c FROM audit_logs WHERE organization_id=$1 AND user_id=$2
          AND action='ops_ask' AND created_at>=now()-interval '1 minute'`,[orgId,user.id])
      if(Number(recentAsks[0]?.c||0)>=240)fail('أسئلة كتير ورا بعض — استنى دقيقة وكمل',429)
      const t=translateOpsQuestion(question)
      const yesterday=isYesterday(question)
      const rowsOut:any[]=[]
      let answer=''
      let clarification:string|null=null
      const branchRow=(await db.query('SELECT name FROM branches WHERE id=$1',[branchId]))[0]
      const branchName=branchRow?.name||'المحل'
      const matchProduct=async()=>{
        const products=await db.query(
          `SELECT pr.id,pr.name,
             COALESCE(string_agg(DISTINCT COALESCE(v.sku,'')||' '||COALESCE(v.barcode,'')||' '
               ||COALESCE(v.size,'')||' '||COALESCE(v.color,''),' '),'') variants_text
           FROM products pr LEFT JOIN product_variants v ON v.product_id=pr.id
           WHERE pr.organization_id=$1 GROUP BY pr.id,pr.name ORDER BY pr.name LIMIT 2000`,[orgId])
        const digits=question.replace(/[^0-9]/g,'')
        const scored=products.map((p:any)=>{
          let score=productMatchScore(question,p.name)
          // Barcode / SKU spoken or typed matches its variant's product.
          if(digits.length>=4&&String(p.variants_text||'').replace(/[^0-9]/g,' ').split(' ').includes(digits))
            score=Math.max(score,2)
          else if(score>0&&productMatchScore(question,`${p.name} ${p.variants_text||''}`)>score)
            score=Math.min(1.5,score+0.2)
          return {p,score}
        }).filter((x:any)=>x.score>=0.5).sort((a:any,b:any)=>b.score-a.score)
        return scored
      }
      const winDays=Math.min(365,Math.max(1,Math.trunc(t.days)||1))
      const winC=(col:string)=>yesterday
        ? `(${col} AT TIME ZONE 'Africa/Cairo')::date=(now() AT TIME ZONE 'Africa/Cairo')::date-1`
        : `(${col} AT TIME ZONE 'Africa/Cairo')::date>(now() AT TIME ZONE 'Africa/Cairo')::date-${winDays} AND (${col} AT TIME ZONE 'Africa/Cairo')::date<=(now() AT TIME ZONE 'Africa/Cairo')::date`
      const periodLabel=yesterday?'امبارح':winDays===1?'النهارده':`آخر ${winDays} يوم`
      if(t.confidence<0.5){
        clarification='مش متأكد قصدك إيه. جرّب: «بيعنا كام النهارده؟» أو «إيه الواقف؟» أو «دخل كام دستة من البراه وبالتواريخ؟» أو «مين عليه دين؟»'
        answer=clarification
      } else if(t.tool==='sales_summary'){
        const dayExpr=`(created_at AT TIME ZONE 'Africa/Cairo')::date`
        const win=yesterday
          ? `${dayExpr}=(now() AT TIME ZONE 'Africa/Cairo')::date-1`
          : `${dayExpr}>(now() AT TIME ZONE 'Africa/Cairo')::date-($2||' days')::interval
             AND ${dayExpr}<=(now() AT TIME ZONE 'Africa/Cairo')::date`
        const r=(await db.query(
          `SELECT COALESCE(SUM(total),0) total,COUNT(*)::int cnt,
                  COALESCE(SUM(total-paid),0) credit
           FROM sales WHERE branch_id=$1 AND status='completed' AND ${win}`,
          yesterday?[branchId]:[branchId,String(t.days)]))[0]
        const ret=(await db.query(
          `SELECT COALESCE(SUM(total),0) total,COUNT(*)::int cnt
           FROM sale_returns WHERE branch_id=$1 AND status='completed' AND ${win}`,
          yesterday?[branchId]:[branchId,String(t.days)]))[0]
        r.total=money(Number(r.total||0)-Number(ret.total||0))
        r.returns=money(ret.total);r.returnCount=Number(ret.cnt||0)
        const label=yesterday?'امبارح':t.days===1?'النهارده':`آخر ${t.days} يوم`
        answer=`مبيعات ${label}: ${money(r.total)} جنيه في ${Number(r.cnt)} فاتورة${money(r.credit)>0?`، منها ${money(r.credit)} جنيه آجل`:''}.`
        rowsOut.push({label:'إجمالي المبيعات (بعد المرتجعات)',value:`${money(r.total)} جنيه`},
          {label:'عدد الفواتير',value:String(Number(r.cnt))},
          {label:'مرتجعات الفترة',value:`${money(r.returns)} جنيه (${r.returnCount})`},
          {label:'آجل',value:`${money(r.credit)} جنيه`})
      } else if(t.tool==='warehouse_sales'){
        const r=await db.query(
          `SELECT COALESCE(w.name,'من غير مخزن') name,
                  COALESCE(SUM(si.total),0) total,COALESCE(SUM(si.quantity),0)::int qty,
                  COUNT(DISTINCT s.id)::int invoices
           FROM sale_items si JOIN sales s ON s.id=si.sale_id
           LEFT JOIN warehouses w ON w.id=si.warehouse_id
           WHERE s.branch_id=$1 AND s.status='completed'
             AND (s.created_at AT TIME ZONE 'Africa/Cairo')::date
                 >(now() AT TIME ZONE 'Africa/Cairo')::date-($2||' days')::interval
           GROUP BY w.name ORDER BY total DESC`,[branchId,String(t.days)])
        // «مبيعات مخزن الرجالي» answers that warehouse, not all of them.
        const named=r.filter((x:any)=>productMatchScore(question,String(x.name||''))>=1
          && !/كل المخازن|المخازن كلها/.test(question))
        const shown=named.length?named:[...r]
        answer=shown.length?`مبيعات ${named.length?shown[0].name:'المخازن'} آخر ${t.days} يوم:`:'مفيش مبيعات مسجلة على مخازن في الفترة دي.'
        r.length=0;r.push(...shown)
        for(const x of r)rowsOut.push({label:x.name,
          value:`${money(x.total)} جنيه`,
          detail:`${Number(x.qty)} قطعة · ${Number(x.invoices)} فاتورة`})
      } else if(t.tool==='product_movement'||t.tool==='product_stock'){
        const scored=await matchProduct()
        if(!scored.length){
          clarification='مش لاقي الصنف ده في بيانات المحل. اكتب اسمه زي ما هو مسجل عندك.'
          answer=clarification
        } else if(scored.length>1&&scored[0].score-scored[1].score<0.2){
          clarification=`قصدك أنهي واحد؟ ${scored.slice(0,4).map((x:any)=>`«${x.p.name}»`).join(' ولا ')}`
          answer=clarification
        } else {
          const prod=scored[0].p
          if(t.tool==='product_stock'){
            const r=await db.query(
              `SELECT v.size,v.color,bi.quantity FROM branch_inventory bi
               JOIN product_variants v ON v.id=bi.variant_id
               WHERE bi.branch_id=$1 AND v.product_id=$2 ORDER BY v.size,v.color`,
              [branchId,prod.id])
            const total=r.reduce((s:any,x:any)=>s+Number(x.quantity||0),0)
            answer=`«${prod.name}» فاضل منه ${total} قطعة (${opsDozens(total)}) في ${branchName}.`
            for(const x of r)rowsOut.push({
              label:[x.size,x.color].filter(Boolean).join(' / ')||'مقاس واحد',
              value:`${Number(x.quantity)} قطعة`,detail:opsDozens(Number(x.quantity))})
          } else {
            const moves=await db.query(
              `SELECT sm.type,sm.quantity,sm.created_at FROM stock_movements sm
               JOIN product_variants v ON v.id=sm.variant_id
               WHERE sm.branch_id=$1 AND v.product_id=$2
               ORDER BY sm.created_at ASC LIMIT 500`,[branchId,prod.id])
            const typeLabel:Record<string,string>={OPENING_STOCK:'رصيد افتتاحي',
              PURCHASE:'فاتورة شراء',SALE:'بيع',SALE_RETURN:'مرتجع بيع',
              PURCHASE_RETURN:'مرتجع شراء',ADJUSTMENT:'تسوية جرد',
              TRANSFER_IN:'تحويل داخل',TRANSFER_OUT:'تحويل خارج'}
            let inQty=0,outQty=0
            const byDay=new Map<string,any>()
            for(const m of moves){
              const q=Number(m.quantity||0)
              if(q>0)inQty+=q;else outQty+=-q
              const day=String(m.created_at).slice(0,10)
              const key=`${day}|${m.type}`
              const g=byDay.get(key)||{day,type:m.type,qty:0}
              g.qty+=q;byDay.set(key,g)
            }
            answer=`«${prod.name}» دخل ${inQty} قطعة (${opsDozens(inQty)}) وخرج ${outQty} قطعة (${opsDozens(outQty)}) من أول ما اتسجل.`
            for(const g of [...byDay.values()].sort((a,b)=>a.day.localeCompare(b.day)))
              rowsOut.push({label:g.day,value:typeLabel[g.type]||g.type,
                detail:`${g.qty>0?'+':''}${g.qty} قطعة (${opsDozens(g.qty)})`})
          }
        }
      } else if(t.tool==='low_stock'||t.tool==='stagnant'||t.tool==='reorder'){
        const ov=await opsOverview(db,orgId,branchId!,
          t.tool==='stagnant'&&t.explicitDays?t.days:60)
        if(t.tool==='low_stock'){
          answer=ov.lowStockTotal?`${ov.lowStockTotal} صنف قرب يخلص أو نفد:`:'المخزون تمام، مفيش صنف قرب يخلص.'
          for(const x of ov.lowStock)rowsOut.push({label:x.name,
            value:`${x.quantity} قطعة`,
            detail:x.coverageDays!==null?`يكفي حوالي ${x.coverageDays} يوم على معدل بيعه`:'تحت حد التنبيه'})
        }else if(t.tool==='stagnant'){
          answer=ov.stagnantTotal
            ?`${ov.stagnantTotal} صنف واقف من ${ov.stagnantDays} يوم أو أكتر، حابس ${ov.stagnantTiedValue} جنيه. دول ما تجيبش منهم تاني.`
            :`مفيش واقف من ${ov.stagnantDays} يوم أو أكتر.`
          for(const x of ov.stagnant)rowsOut.push({label:x.name,
            value:`${x.quantity} قطعة`,detail:`محبوس ${x.tiedValue} جنيه`})
        }else{
          answer=ov.reorder.length?'قائمة إعادة الشراء المقترحة بالدستة (على معدل البيع والمخزون):'
            :'مفيش إعادة شراء مقترحة دلوقتي.'
          for(const x of ov.reorder)rowsOut.push({label:x.name,
            value:x.suggestedLabel,
            detail:`مخزون ${x.quantity} · باع ${x.sold30} آخر 30 يوم${x.supplierName?' · '+x.supplierName:''}`})
        }
      } else if(t.tool==='requested'){
        const ov=await opsOverview(db,orgId,branchId!)
        answer=ov.followups.arrived.length
          ?`${ov.followups.arrived.length} عميل سأل عن صنف ووصل فعلًا — رسائلهم جاهزة في متابعة العملاء.`
          :'مفيش عميل سأل عن صنف وصل لسه، أو الطلبات المفتوحة من غير رقم موبايل.'
        for(const x of ov.followups.arrived)rowsOut.push({label:x.name||x.phone,
          value:x.query,detail:`وصل: ${x.matchedProduct} (مخزون ${x.stock})`})
      } else if(t.tool==='customer_debt'){
        const debtors=await db.query(
          `SELECT name,phone,balance FROM customers
           WHERE organization_id=$1 AND balance>0 ORDER BY balance DESC LIMIT 30`,[orgId])
        const totalDebt=debtors.reduce((sum:any,x:any)=>sum+money(x.balance),0)
        answer=`ديون العملاء ${money(totalDebt)} جنيه على ${debtors.length} عميل.`
        for(const x of debtors)rowsOut.push({label:x.name,
          value:`${money(x.balance)} جنيه`,detail:x.phone||'من غير رقم موبايل'})
      } else if(t.tool==='supplier_dues'){
        const r=await db.query(
          `SELECT name,phone,balance FROM suppliers
           WHERE organization_id=$1 AND balance>0 ORDER BY balance DESC LIMIT 30`,[orgId])
        const total=r.reduce((s:any,x:any)=>s+money(x.balance),0)
        answer=`علينا للموردين ${money(total)} جنيه لـ${r.length} مورد.`
        for(const x of r)rowsOut.push({label:x.name,value:`${money(x.balance)} جنيه`,detail:x.phone||''})
      } else if(t.tool==='store_orders'){
        const ov=await opsOverview(db,orgId,branchId!)
        answer=ov.followups.storeOrders.length
          ?`${ov.followups.storeOrders.length} طلب متجر لسه ما اتسلمش:`:'مفيش طلبات متجر منتظرة.'
        for(const x of ov.followups.storeOrders)rowsOut.push({label:`طلب ${x.orderNo}`,
          value:`${x.total} جنيه`,detail:`${x.name} · ${x.status}`})
      } else if(t.tool==='absent_customers'){
        const ov=await opsOverview(db,orgId,branchId!)
        answer=ov.followups.absent.length
          ?`${ov.followups.absent.length} عميل غايب من 45 يوم أو أكتر وموافق على العروض:`
          :'مفيش عملاء غايبين موافقين على العروض (لازم موافقة العميل الأول).'
        for(const x of ov.followups.absent)rowsOut.push({label:x.name,
          value:x.lastSaleAt?`آخر زيارة ${String(x.lastSaleAt).slice(0,10)}`:'ما اشتراش لسه',
          detail:x.phone})
      } else if(t.tool==='open_shifts'){
        const ov=await opsOverview(db,orgId,branchId!)
        answer=ov.openShifts.length?`${ov.openShifts.length} وردية مفتوحة دلوقتي:`:'مفيش ورديات مفتوحة.'
        for(const x of ov.openShifts)rowsOut.push({label:x.userName,
          value:'مفتوحة',detail:`من ${String(x.openedAt).slice(0,16).replace('T',' ')}`})
      } else if(t.tool==='expenses'){
        const rows=await db.query(`SELECT category,COALESCE(SUM(amount),0) total,COUNT(*)::int n
          FROM expenses WHERE branch_id=$1 AND ${winC('created_at')}
          GROUP BY category ORDER BY total DESC`,[branchId])
        const total=rows.reduce((a:number,r:any)=>a+money(r.total),0)
        const n=rows.reduce((a:number,r:any)=>a+Number(r.n),0)
        answer=`مصروفات ${periodLabel}: ${money(total)} جنيه في ${n} مصروف.`
        for(const r of rows)rowsOut.push({label:String(r.category),value:`${money(r.total)} جنيه`,detail:`${r.n} مرة`})
      } else if(t.tool==='profit'){
        const g=(await db.query(`SELECT COALESCE(SUM(si.quantity*(si.unit_price-si.unit_cost)),0) gross,
            COALESCE(SUM(si.total),0) revenue
          FROM sale_items si JOIN sales s ON s.id=si.sale_id
          WHERE s.branch_id=$1 AND s.status='completed' AND ${winC('s.created_at')}`,[branchId]))[0]
        const r=(await db.query(`SELECT COALESCE(SUM(ri.quantity*(ri.unit_price-COALESCE(si.unit_cost,0))),0) gross,
            COALESCE(SUM(ri.total),0) revenue
          FROM sale_return_items ri JOIN sale_returns rt ON rt.id=ri.sale_return_id
          LEFT JOIN sale_items si ON si.id=ri.sale_item_id
          WHERE rt.branch_id=$1 AND rt.status='completed' AND ${winC('rt.created_at')}`,[branchId]))[0]
        const e=(await db.query(`SELECT COALESCE(SUM(amount),0) total FROM expenses
          WHERE branch_id=$1 AND ${winC('created_at')}`,[branchId]))[0]
        const revenue=money(g.revenue)-money(r.revenue)
        const gross=money(g.gross)-money(r.gross)
        const exp=money(e.total)
        const margin=revenue>0?Math.round(gross/revenue*1000)/10:0
        answer=`مكسب ${periodLabel}: إجمالي ${money(gross)} جنيه بهامش ${margin}% على مبيعات صافية ${money(revenue)} جنيه، وبعد مصروفات ${money(exp)} جنيه الصافي التقريبي ${money(gross-exp)} جنيه.`
        rowsOut.push({label:'مبيعات صافية',value:`${money(revenue)} جنيه`},
          {label:'مكسب إجمالي',value:`${money(gross)} جنيه`},
          {label:'هامش الربح',value:`${margin}%`},
          {label:'مصروفات',value:`${money(exp)} جنيه`},
          {label:'صافي تقريبي',value:`${money(gross-exp)} جنيه`})
      } else if(t.tool==='top_products'){
        const rows=await db.query(`SELECT pr.name,COALESCE(SUM(x.qty),0)::int qty,COALESCE(SUM(x.revenue),0) revenue FROM (
            SELECT si.variant_id,si.quantity qty,si.total revenue FROM sale_items si JOIN sales s ON s.id=si.sale_id
            WHERE s.branch_id=$1 AND s.status='completed' AND ${winC('s.created_at')}
            UNION ALL
            SELECT ri.variant_id,-ri.quantity,-ri.total FROM sale_return_items ri JOIN sale_returns rt ON rt.id=ri.sale_return_id
            WHERE rt.branch_id=$1 AND rt.status='completed' AND ${winC('rt.created_at')}
          ) x JOIN product_variants v ON v.id=x.variant_id JOIN products pr ON pr.id=v.product_id
          GROUP BY pr.id,pr.name HAVING SUM(x.qty)>0 ORDER BY qty DESC,revenue DESC LIMIT 10`,[branchId])
        answer=rows.length?`الأكثر مبيعًا ${periodLabel}: «${rows[0].name}» باع ${rows[0].qty} قطعة (${opsDozens(Number(rows[0].qty))}) بـ${money(rows[0].revenue)} جنيه.`:`مفيش مبيعات ${periodLabel}.`
        for(const r of rows)rowsOut.push({label:String(r.name),value:`${r.qty} قطعة · ${money(r.revenue)} جنيه`,detail:opsDozens(Number(r.qty))})
      } else if(t.tool==='payment_split'){
        const rows=await db.query(`SELECT sp.method,COALESCE(SUM(sp.amount),0) total,COUNT(DISTINCT sp.sale_id)::int n
          FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id
          WHERE s.branch_id=$1 AND s.status='completed' AND ${winC('s.created_at')}
          GROUP BY sp.method ORDER BY total DESC`,[branchId])
        const mLabel=(m:string)=>m==='cash'?'كاش':m==='card'?'فيزا/كارت':'تحويل'
        const total=rows.reduce((a:number,r:any)=>a+money(r.total),0)
        answer=rows.length?`تحصيل ${periodLabel} ${money(total)} جنيه: ${rows.map((r:any)=>`${mLabel(r.method)} ${money(r.total)}`).join('، ')}.`:`مفيش تحصيل مسجل ${periodLabel}.`
        for(const r of rows)rowsOut.push({label:mLabel(r.method),value:`${money(r.total)} جنيه`,detail:`${r.n} فاتورة`})
      } else if(t.tool==='returns_summary'){
        const trow=(await db.query(`SELECT COUNT(*)::int n,COALESCE(SUM(total),0) total FROM sale_returns
          WHERE branch_id=$1 AND status='completed' AND ${winC('created_at')}`,[branchId]))[0]
        const rows=await db.query(`SELECT pr.name,SUM(ri.quantity)::int qty FROM sale_return_items ri
          JOIN sale_returns rt ON rt.id=ri.sale_return_id
          JOIN product_variants v ON v.id=ri.variant_id JOIN products pr ON pr.id=v.product_id
          WHERE rt.branch_id=$1 AND rt.status='completed' AND ${winC('rt.created_at')}
          GROUP BY pr.id,pr.name ORDER BY qty DESC LIMIT 10`,[branchId])
        answer=Number(trow.n)?`مرتجعات ${periodLabel}: ${trow.n} مرتجع بـ${money(trow.total)} جنيه.`:`مفيش مرتجعات ${periodLabel}.`
        for(const r of rows)rowsOut.push({label:String(r.name),value:`رجع ${r.qty} قطعة`,detail:opsDozens(Number(r.qty))})
      } else if(t.tool==='product_sales'){
        const scored=await matchProduct()
        if(!scored.length){
          clarification='مش لاقي الصنف ده في بيانات المحل. اكتب اسمه زي ما هو مسجل عندك.'
          answer=clarification
        } else if(scored.length>1&&scored[0].score-scored[1].score<0.2){
          clarification=`قصدك أنهي واحد؟ ${scored.slice(0,4).map((x:any)=>`«${x.p.name}»`).join(' ولا ')}`
          answer=clarification
        } else {
          const prod=scored[0].p
          const trow=(await db.query(`SELECT COALESCE(SUM(x.qty),0)::int qty,COALESCE(SUM(x.revenue),0) revenue,
              COUNT(DISTINCT x.sale_id)::int invoices FROM (
              SELECT si.quantity qty,si.total revenue,s.id sale_id FROM sale_items si
              JOIN sales s ON s.id=si.sale_id JOIN product_variants v ON v.id=si.variant_id
              WHERE s.branch_id=$1 AND s.status='completed' AND v.product_id=$2 AND ${winC('s.created_at')}
              UNION ALL
              SELECT -ri.quantity,-ri.total,rt.sale_id FROM sale_return_items ri
              JOIN sale_returns rt ON rt.id=ri.sale_return_id JOIN product_variants v ON v.id=ri.variant_id
              WHERE rt.branch_id=$1 AND rt.status='completed' AND v.product_id=$2 AND ${winC('rt.created_at')}
            ) x`,[branchId,prod.id]))[0]
          answer=`«${prod.name}» باع ${periodLabel} ${trow.qty} قطعة (${opsDozens(Number(trow.qty))}) بـ${money(trow.revenue)} جنيه في ${trow.invoices} فاتورة، صافي بعد المرتجعات.`
          rowsOut.push({label:'قطع مباعة صافي',value:String(trow.qty)},
            {label:'بالدستة',value:opsDozens(Number(trow.qty))},
            {label:'إيراد صافي',value:`${money(trow.revenue)} جنيه`},
            {label:'عدد الفواتير',value:String(trow.invoices)})
        }
      } else {
        const ov=await opsOverview(db,orgId,branchId!)
        answer=`النهارده بعت ${ov.sales.todayTotal} جنيه في ${ov.sales.todayCount} فاتورة (امبارح ${ov.sales.yesterdayTotal} جنيه). ${ov.alerts.length?ov.alerts.map((a:any)=>a.title).join('، ')+'.':'مفيش تنبيهات تشغيل دلوقتي.'}`
        for(const a of ov.alerts)rowsOut.push({label:a.title,value:'',detail:a.detail})
      }
      await db.query(
        'INSERT INTO audit_logs(organization_id,branch_id,user_id,action,entity,entity_id,after_json) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [orgId,branchId,user.id,'ops_ask','ops_agent',null,
         JSON.stringify({tool:t.tool,confidence:t.confidence,question:question.slice(0,200)})])
        .catch(()=>undefined)
      return json({tool:t.tool,confidence:t.confidence,answer,rows:rowsOut,
        clarification,source:'بيانات كيان — محسوبة من جداول المحل، مش من نموذج'})
    }
    if(p==='/intelligence'&&method==='GET'){
      if(!isManager)fail('ذكاء المحل للمدير فقط',403)
      const bad=needBranch();if(bad)return bad
      const stagnantRaw=Number(u.searchParams.get('stagnantDays')||60)
      const stagnantDays=Number.isFinite(stagnantRaw)?Math.min(365,Math.max(7,Math.trunc(stagnantRaw))):60
      const branchRow=(await db.query('SELECT name FROM branches WHERE id=$1',[branchId]))[0]
      // Requested counter = last 90 days only, with who to notify + close ids.
      const requestedRows=await db.query(
        `SELECT id,query,size,color,customer_name,customer_phone,created_at
         FROM customer_requests
         WHERE branch_id=$1 AND status='open'
           AND created_at>=now()-interval '90 days'
         ORDER BY created_at DESC LIMIT 2000`,[branchId])
      const requestedMap=new Map<string,any>()
      for(const r of requestedRows){
        const query=normalizeArabicText(r.query),size=normalizeArabicText(r.size||''),color=normalizeArabicText(r.color||'')
        const key=`${query}|${size}|${color}`
        const g=requestedMap.get(key)||{query:String(r.query||'').trim(),size:r.size||null,color:r.color||null,requests:0,last_asked_at:r.created_at,ids:[],customers:[],seenWho:new Set()}
        g.requests++;g.ids.push(r.id)
        if(new Date(r.created_at)>new Date(g.last_asked_at))g.last_asked_at=r.created_at
        if(r.customer_name||r.customer_phone){
          const who=r.customer_phone||`name:${normalizeArabicText(r.customer_name)}`
          if(!g.seenWho.has(who)){g.seenWho.add(who)
            g.customers.push({name:r.customer_name,phone:r.customer_phone,askedAt:r.created_at})}
        }
        requestedMap.set(key,g)
      }
      const requested=[...requestedMap.values()].sort((a,b)=>b.requests-a.requests||new Date(b.last_asked_at).getTime()-new Date(a.last_asked_at).getTime()).slice(0,20)
      const variants=await db.query(`SELECT v.id variant_id,pr.name,v.sku,v.size,v.color,bi.quantity,v.min_quantity,v.reorder_qty,v.cost_price,
        (COALESCE(SUM(si.quantity) FILTER(WHERE s.created_at>=now()-interval '30 days'),0)
       - COALESCE((SELECT SUM(sri.quantity) FROM sale_return_items sri
           JOIN sale_returns sr ON sr.id=sri.sale_return_id
           WHERE sri.variant_id=v.id AND sr.branch_id=$1 AND sr.status='completed'
             AND sr.created_at>=now()-interval '30 days'),0))::int sold30,
        COALESCE(SUM(si.quantity) FILTER(WHERE s.created_at>=now()-interval '90 days'),0)::int sold90,
        MAX(s.created_at) last_sale_at,
        bi.first_stocked_at,
        (SELECT MIN(sm.created_at) FROM stock_movements sm
          WHERE sm.branch_id=$1 AND sm.variant_id=v.id AND sm.quantity>0) first_movement_at,
        v.created_at variant_created_at,
        (SELECT MAX(COALESCE(oo.delivered_at,oo.created_at)) FROM online_order_allocations oa
          JOIN online_orders oo ON oo.id=oa.order_id
          WHERE oa.branch_id=$1 AND oa.variant_id=v.id AND oo.status='delivered' AND oo.sale_id IS NULL) last_online_sale_at,
        (SELECT sp.name FROM purchase_items pi JOIN purchases pu ON pu.id=pi.purchase_id JOIN suppliers sp ON sp.id=pu.supplier_id WHERE pi.variant_id=v.id AND pu.status='completed' ORDER BY pu.created_at DESC LIMIT 1) supplier_name,
        (SELECT pu.supplier_id FROM purchase_items pi JOIN purchases pu ON pu.id=pi.purchase_id WHERE pi.variant_id=v.id AND pu.status='completed' ORDER BY pu.created_at DESC LIMIT 1) supplier_id
        FROM branch_inventory bi JOIN product_variants v ON v.id=bi.variant_id JOIN products pr ON pr.id=v.product_id
        LEFT JOIN sale_items si ON si.variant_id=v.id LEFT JOIN sales s ON s.id=si.sale_id AND s.branch_id=$1 AND s.status='completed'
        WHERE bi.branch_id=$1 GROUP BY v.id,pr.name,bi.quantity,bi.first_stocked_at`,[branchId])
      const mapped=variants.map((r:any)=>{
        const qty=Number(r.quantity||0),sold30=Number(r.sold30||0),daily=sold30/30,
          coverage=daily>0?Math.floor(qty/daily):null,
          suggested=Math.max(0,Math.ceil(daily*30+Number(r.min_quantity||0)-qty))
        const lastSaleAt=[r.last_sale_at,r.last_online_sale_at].filter(Boolean)
          .sort().at(-1)||null
        // When this stock first arrived here — a new item gets its full
        // stagnant window before it can be called «واقف».
        const stockedAt=r.first_stocked_at||r.first_movement_at||r.variant_created_at||null
        const stockAgeDays=stockedAt
          ? Math.floor((Date.now()-new Date(stockedAt).getTime())/86400000) : null
        return{variantId:r.variant_id,name:r.name,sku:r.sku,size:r.size,color:r.color,quantity:qty,
          minQuantity:Number(r.min_quantity||0),reorderQty:Number(r.reorder_qty||0),
          costPrice:Number(r.cost_price||0),sold30,sold90:Number(r.sold90||0),lastSaleAt,
          stockedAt,stockAgeDays,coverageDays:coverage,suggestedQty:suggested,
          supplierId:r.supplier_id,supplierName:r.supplier_name,tiedValue:qty*Number(r.cost_price||0)}})
      const stagnantAll=mapped.filter(x=>x.quantity>0
        && x.stockAgeDays!==null && x.stockAgeDays>=stagnantDays
        && (!x.lastSaleAt||Date.now()-new Date(x.lastSaleAt).getTime()>=stagnantDays*86400000))
        .sort((a,b)=>b.tiedValue-a.tiedValue)
      const stagnant=stagnantAll.slice(0,50)
      const lowCoverageAll=mapped.filter(x=>x.quantity<=x.minQuantity||(x.coverageDays!==null&&x.coverageDays<=7)).sort((a,b)=>(a.coverageDays??999)-(b.coverageDays??999))
      const lowCoverage=lowCoverageAll.slice(0,50)
      const reorder=mapped.filter(x=>x.suggestedQty>0&&x.supplierId).sort((a,b)=>b.suggestedQty-a.suggestedQty).slice(0,100)
      const bySupplier=Object.values(reorder.reduce((acc:any,x:any)=>{acc[x.supplierId]??={supplierId:x.supplierId,supplierName:x.supplierName,items:[],estimatedCost:0};acc[x.supplierId].items.push(x);acc[x.supplierId].estimatedCost+=x.suggestedQty*x.costPrice;return acc},{}))
      return json({stagnantDays,branchId,branchName:branchRow?.name||null,
        requested:requested.map(({seenWho,...r}:any)=>({...r,requests:Number(r.requests),lastAskedAt:r.last_asked_at,ids:r.ids||[],customers:r.customers||[]})),
        stagnant,stagnantTotal:stagnantAll.length,
        lowCoverage,lowCoverageTotal:lowCoverageAll.length,reorder,bySupplier})
    }
    if(p==='/intelligence/reorder-draft'&&method==='POST'){
      if(!isManager)fail('صلاحية غير كافية',403)
      const bad=needBranch();if(bad)return bad
      const supplierId=body.supplierId;const items=Array.isArray(body.items)?body.items:[]
      if(!isUuid(supplierId)||!items.length)fail('اختر موردًا وأصنافًا للمسودة')
      // A mistyped quantity/cost is an entry error, never clamped to 1 or
      // coerced through Number() (true→1, [3]→3, -3→1) into a real draft.
      const requested=items.map((raw:any)=>{
        const item=raw&&typeof raw==='object'?raw:{}
        if(!isUuid(item.variantId))fail('صنف غير صالح')
        return{variantId:String(item.variantId).toLowerCase(),
          qty:strictInt(item.quantity,'كمية إعادة الطلب',{min:1}),
          cost:item.unitCost==null?null:strictPrice(item.unitCost,'تكلفة إعادة الطلب')}
      })
      const draftKey=typeof body.idempotencyKey==='string'&&body.idempotencyKey
        ?body.idempotencyKey.slice(0,128):null
      return await db.tx(async(tx)=>{
        const sup=await tx.query('SELECT 1 FROM suppliers WHERE id=$1 AND organization_id=$2',[supplierId,orgId]);if(!sup.length)fail('المورد غير موجود في متجرك',404)
        let total=0;const lines:any[]=[]
        for(const item of requested){const v=(await tx.query('SELECT id,cost_price FROM product_variants WHERE id=$1 AND organization_id=$2',[item.variantId,orgId]))[0];if(!v)fail('صنف غير موجود في متجرك',404);const cost=item.cost??money(v.cost_price);total=money(total+item.qty*cost);lines.push({variantId:v.id,qty:item.qty,cost,costProvided:item.cost!=null})}
        if(draftKey){
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[orgId+':reorder-draft:'+branchId+':'+draftKey])
          const prev=(await tx.query('SELECT * FROM purchases WHERE branch_id=$1 AND idempotency_key=$2',[branchId,draftKey]))[0]
          if(prev){
            const prevItems=await tx.query('SELECT variant_id,quantity,unit_cost FROM purchase_items WHERE purchase_id=$1',[prev.id])
            const prevLines=prevItems.map((r:any)=>`${String(r.variant_id).toLowerCase()}:${Number(r.quantity)}:${money(r.unit_cost)}`).sort()
            const samePayload=prev.status==='draft'
              &&String(prev.supplier_id).toLowerCase()===String(supplierId).toLowerCase()
              &&prevLines.length===lines.length
              &&lines.map((l:any)=>`${String(l.variantId).toLowerCase()}:${l.qty}:${l.cost}`).sort()
                .every((line:string,idx:number)=>line===prevLines[idx])
            if(!samePayload)throw new HttpError('مفتاح المسودة ده مستخدم لمسودة مختلفة — حدّث الصفحة ونفّذ من جديد',409,{code:'IDEMPOTENCY_KEY_REUSED'})
            return json({...aliasRow(prev),duplicate:true,items:lines.map((l:any)=>({variantId:l.variantId,qty:l.qty,cost:l.cost}))})
          }
        }
        const branch=(await tx.query('SELECT code FROM branches WHERE id=$1 AND organization_id=$2',[branchId,orgId]))[0]
        const invoiceNo=await nextInvoiceNo(tx,branchId!,branch?.code||'MAIN','purchase','PUR')
        const purchase=(await tx.query(`INSERT INTO purchases(organization_id,branch_id,invoice_no,supplier_id,user_id,subtotal,total,paid,status,notes,idempotency_key)
          VALUES($1,$2,$3,$4,$5,$6,$6,0,'draft','مسودة إعادة شراء مقترحة — تحتاج مراجعة واعتماد',$7) RETURNING *`,[orgId,branchId,invoiceNo,supplierId,user.id,money(total),draftKey]))[0]
        for(const l of lines)await tx.query('INSERT INTO purchase_items(purchase_id,variant_id,quantity,unit_cost,total) VALUES($1,$2,$3,$4,$5)',[purchase.id,l.variantId,l.qty,l.cost,money(l.qty*l.cost)])
        await audit(tx,user,'create','purchase_draft',purchase.id,{supplierId,total:money(total),items:lines.length})
        return json({...aliasRow(purchase),items:lines.map((l:any)=>({variantId:l.variantId,qty:l.qty,cost:l.cost}))},201)
      })
    }

    // ---- register sessions ---------------------------------------------
    if (p.startsWith('/register-sessions')) await ensureDrawerSweepSchema(db)
    if (p === '/register-sessions' && method === 'GET') {
      const bad = needBranch(); if (bad) return bad
      const rows = await db.query(
        `SELECT rs.*, u.name AS user_name,
           COALESCE((SELECT SUM(sp.amount) FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id WHERE s.register_session_id = rs.id AND s.status='completed' AND sp.method='cash'),0) AS cash_sales,
           COALESCE((SELECT SUM(sp.amount) FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id WHERE s.register_session_id = rs.id AND s.status='completed' AND sp.method='card'),0) AS card_sales,
           COALESCE((SELECT SUM(sp.amount) FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id WHERE s.register_session_id = rs.id AND s.status='completed' AND sp.method='transfer'),0) AS transfer_sales,
           COALESCE((SELECT SUM(GREATEST(total-paid,0)) FROM sales WHERE register_session_id = rs.id AND status='completed'),0) AS credit_sales,
           COALESCE((SELECT COUNT(*) FROM sales WHERE register_session_id = rs.id AND status='completed'),0) AS invoice_count,
           COALESCE((SELECT SUM(amount_out) FROM cash_ledger WHERE register_session_id = rs.id AND entry_type='SALE_RETURN'),0) AS cash_refunds,
           COALESCE((SELECT SUM(amount_in) FROM cash_ledger WHERE register_session_id = rs.id AND entry_type='CUSTOMER_PAYMENT'),0) AS customer_cash
         FROM register_sessions rs
         JOIN users u ON u.id = rs.user_id
         WHERE rs.branch_id = $1 AND ($2 OR rs.user_id = $3)
         ORDER BY rs.opened_at DESC LIMIT 100`, [branchId, isManager, user.id])
      const items = rows.map((r: any) => ({ ...aliasRow(r),
        cashSales: money(r.cash_sales), cardSales: money(r.card_sales), transferSales: money(r.transfer_sales),
        creditSales: money(r.credit_sales), invoiceCount: Number(r.invoice_count || 0),
        cashRefunds: money(r.cash_refunds), customerCash: money(r.customer_cash),
        user: { id: r.user_id, name: r.user_name || '' } }))
      const [lastClosed] = await db.query(
        `SELECT keep_float FROM register_sessions
         WHERE branch_id = $1 AND status = 'closed' AND keep_float IS NOT NULL
         ORDER BY closed_at DESC NULLS LAST, opened_at DESC LIMIT 1`, [branchId])
      return json({ items, total: items.length,
        lastKeepFloat: lastClosed ? money(lastClosed.keep_float) : null })
    }
    if (p === '/register-sessions' && method === 'POST') {
      const bad = needBranch(); if (bad) return bad
      if (!body.pin) fail('PIN مطلوب لفتح الوردية', 403)
      const me = (await db.query('SELECT id, pin_hash, organization_id FROM users WHERE id = $1', [user.id]))[0]
      if (!me) fail('PIN غير صحيح', 403)
      await verifyOperationalPin(db, me, String(body.pin), 'shift_open', user)
      if (body.openingFloat != null && typeof body.openingFloat !== 'number' && typeof body.openingFloat !== 'string')
        fail('العهدة غير صالحة')
      if (body.openingFloat != null && !isExactCents(body.openingFloat))
        fail('العهدة بكسور قرش غير مسموحة — العهدة بقرش كامل')
      if (money(body.openingFloat) < 0) fail('العهدة لا يمكن أن تكون سالبة')
      // One open shift per user across ALL branches (unique index): name
      // the branch holding it instead of a misleading "already open" here
      // or a raw unique-violation when opening in a second branch.
      const existing = (await db.query(
        `SELECT rs.id, rs.branch_id, b.name AS branch_name
         FROM register_sessions rs LEFT JOIN branches b ON b.id = rs.branch_id
         WHERE rs.user_id = $1 AND rs.status = 'open'`,
        [user.id]))[0]
      if (existing) fail(existing.branch_id === branchId
        ? 'عندك وردية مفتوحة بالفعل في هذا الفرع'
        : `عندك وردية مفتوحة في فرع «${existing.branch_name || 'آخر'}» — اقفلها أولًا قبل فتح وردية في فرع تاني`, 409)
      const rows = await db.query(
        `INSERT INTO register_sessions(organization_id, branch_id, user_id, opening_float, notes)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [orgId, branchId, user.id, money(body.openingFloat), body.notes || null])
      return json(aliasRow(rows[0]), 201)
    }
    const closeMatch = p.match(/^\/register-sessions\/([0-9a-f-]{36})\/close$/i)
    if (closeMatch && method === 'POST') {
      // PIN check (with its attempt counter) runs before the transaction:
      // inside it, a wrong PIN would roll the counter increment back.
      const pre = (await db.query(
        'SELECT * FROM register_sessions WHERE id = $1', [closeMatch[1]]))[0]
      if (!pre || pre.organization_id !== orgId) fail('الوردية غير موجودة', 404)
      if (pre.status !== 'open') fail('الوردية مغلقة بالفعل', 409)
      if (pre.user_id !== user.id && !isManager) fail('صلاحية غير كافية', 403)
      if (!body.pin) fail('PIN مطلوب لقفل الوردية', 403)
      const me = (await db.query('SELECT id, pin_hash, organization_id FROM users WHERE id = $1', [user.id]))[0]
      if (!me) fail('PIN غير صحيح', 403)
      await verifyOperationalPin(db, me, String(body.pin), 'shift_close', user)
      return await db.tx(async (tx) => {
        const session = (await tx.query(
          'SELECT * FROM register_sessions WHERE id = $1 FOR UPDATE', [closeMatch[1]]))[0]
        if (!session || session.organization_id !== orgId) fail('الوردية غير موجودة', 404)
        if (session.status !== 'open') fail('الوردية مغلقة بالفعل', 409)
        if (session.user_id !== user.id && !isManager) fail('صلاحية غير كافية', 403)
        if (body.closingFloat != null && typeof body.closingFloat !== 'number' && typeof body.closingFloat !== 'string')
          fail('النقد الفعلي غير صالح')
        if (body.closingFloat != null && !isExactCents(body.closingFloat))
          fail('النقد الفعلي بكسور قرش غير مسموح — العد بقرش كامل')
        if (money(body.closingFloat) < 0) fail('النقد الفعلي لا يمكن أن يكون سالبًا')
        const cash = (await tx.query(
          `SELECT COALESCE(SUM(amount_in - amount_out),0) AS net
           FROM cash_ledger WHERE register_session_id = $1`, [session.id]))[0]
        const expected = money(Number(session.opening_float) + Number(cash.net))
        const closing = money(body.closingFloat)
        const { keep, swept } = parseKeepFloat(body, closing)
        const rows = await tx.query(
          `UPDATE register_sessions SET status='closed', closed_at=now(),
             closing_float=$2, expected_cash=$3, difference=$4,
             keep_float=$5, swept_amount=$6
           WHERE id=$1 RETURNING *`,
          [session.id, closing, expected, money(closing - expected),
           keep, keep == null ? null : swept])
        if (keep != null) await postDrawerSweep(tx, {
          orgId, branchId: session.branch_id, sessionId: session.id,
          userId: user.id, swept, keep })
        return json({ ...aliasRow(rows[0]),
          keepFloat: keep, sweptAmount: keep == null ? null : swept })
      })
    }

    // ---- sales ----------------------------------------------------------
    if (p === '/sales' && method === 'GET') {
      const bad = needBranch(); if (bad) return bad
      const status = u.searchParams.get('status') || ''
      const from = u.searchParams.get('from') || ''
      const to = u.searchParams.get('to') || ''
      const search = (u.searchParams.get('search') || u.searchParams.get('q') || '').trim()
      const { page, pageSize, offset } = pageParams(u, 200)
      const [salesCount] = await db.query(
        `SELECT COUNT(*)::int AS total FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
         WHERE s.branch_id = $1 AND ($6 OR s.user_id = $7)
           AND ($2 = '' OR s.status = $2)
           AND ($3 = '' OR COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) >= $3::date)
           AND ($4 = '' OR COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) <= $4::date)
           AND ($5 = '' OR s.invoice_no ILIKE '%' || $5 || '%' OR c.name ILIKE '%' || $5 || '%')`,
        [branchId, status, from, to, search, isManager, user.id])
      const rows = await db.query(
        `SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, usr.name AS user_name,
           (SELECT COUNT(*)::int FROM sale_items si WHERE si.sale_id = s.id) AS items_count
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
         LEFT JOIN users usr ON usr.id = s.user_id
         WHERE s.branch_id = $1 AND ($7 OR s.user_id = $8)
           AND ($2 = '' OR s.status = $2)
           AND ($3 = '' OR COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) >= $3::date)
           AND ($4 = '' OR COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) <= $4::date)
           AND ($5 = '' OR s.invoice_no ILIKE '%' || $5 || '%' OR c.name ILIKE '%' || $5 || '%')
         ORDER BY COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) DESC, s.created_at DESC LIMIT $6 OFFSET $9`, [branchId, status, from, to, search, pageSize, isManager, user.id, offset])
      const items = rows.map((r: any) => ({ ...aliasRow(r), itemsCount: r.items_count,
        user: { name: r.user_name || '' },
        customer: r.customer_id ? { name: r.customer_name || '', phone: r.customer_phone || null } : null, items: [] }))
      return json({ items, ...pageMeta(Number(salesCount.total || 0), page, pageSize) })
    }

    if (p === '/sales' && method === 'POST') {
      const bad = needBranch(); if (bad) return bad
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('الفاتورة فارغة')
      // A provided-but-malformed customer id (stale/deleted client copy)
      // must not silently unlink the customer from the invoice.
      if (body.customerId != null && body.customerId !== '' && !isUuid(body.customerId))
        fail('العميل غير موجود في متجرك', 404)
      const customerId = isUuid(body.customerId) ? body.customerId : null
      if (body.discount != null && typeof body.discount !== 'number' && typeof body.discount !== 'string')
        fail('خصم غير صالح')
      if (body.discount != null && !isExactCents(body.discount))
        fail('خصم بكسور قرش غير مسموح — الخصم بقرش كامل')
      const discount = money(body.discount)
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null

      const isDraft = body.status === 'draft'
      // Merge only identical variant+pack factor: a dozen line must keep its
      // pack price instead of collapsing into piece pricing.
      const merged = new Map<string, { variantId: string; qty: number; factor: number; unit: string; warehouseId: string | null }>()
      for (const it of items) {
        if (!it || typeof it !== 'object' || !isUuid(it.variantId)) fail('صنف غير صالح في الفاتورة')
        // strictInt refuses boolean/array coercion (true->1 piece,
        // [12]->dozen factor unlocking pack pricing) and null items
        // used to 500 instead of a clean 400.
        const qty = strictInt(it.quantity, 'الكمية', { min: 1 })
        const factor = strictInt(it.factor, 'معامل الوحدة', { min: 1, fallback: 1 })
        if (factor > 1000) fail('معامل وحدة غير صالح')
        if (qty % factor !== 0) fail('كمية الوحدة غير صحيحة')
        const unit = typeof it.unit === 'string' && it.unit.trim()
          ? it.unit.trim().slice(0, 32)
          : factor === 12 ? 'dozen' : factor === 6 ? 'half_dozen'
            : factor === 3 ? 'quarter_dozen' : 'piece'
        if (it.warehouseId != null && it.warehouseId !== '' && !isUuid(it.warehouseId))
          fail('المخزن غير موجود في متجرك', 404)
        const warehouseId = isUuid(it.warehouseId) ? it.warehouseId : null
        const key = `${it.variantId}::${factor}::${unit}::${warehouseId || ''}`
        const cur = merged.get(key)
        if (cur) cur.qty += qty
        else merged.set(key, { variantId: it.variantId, qty, factor, unit, warehouseId })
      }

      // A promoted manager who has not upgraded their credential yet
      // (must_change_*) cannot approve with the old PIN: their own
      // session is restricted to the upgrade screen, and approval
      // must not be a side door around it (same in return/drawer).
      // Manager discount approval is verified BEFORE the sale transaction:
      // the PIN attempt counter must commit even when the sale is refused,
      // or guessing would roll back with the transaction every time.
      let managerApprovedBy: string | null = null
      if (!isManager && !isDraft && discount > 0 && body.managerUsername && body.managerPin) {
        const mgr = (await db.query(
          'SELECT id, pin_hash, role, organization_id FROM users WHERE username = $1 AND organization_id = $2 AND active AND NOT must_change_password AND NOT must_change_pin',
          [String(body.managerUsername).trim().toLowerCase(), orgId]))[0]
        if (!mgr || !['admin', 'manager'].includes(mgr.role)) {
          throw new HttpError('خصم أكبر من 5% يحتاج موافقة المدير', 403, { needsManagerApproval: true })
        }
        try {
          await verifyOperationalPin(db, mgr, String(body.managerPin), 'discount_approval', user)
        } catch (e: any) {
          if (e instanceof HttpError && e.status === 429) throw e
          throw new HttpError('PIN المدير غير صحيح — خصم أكبر من 5% يحتاج موافقة المدير', 403,
            { needsManagerApproval: true })
        }
        managerApprovedBy = mgr.id
      }
      return await db.tx(async (tx) => {
        if (idempotencyKey) {
          // Serialize against the offline-sync path for the same physical
          // invoice (sync takes the same lock): one key = one sale,
          // whichever endpoint lands first.
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
            [orgId + ':sale-key:' + idempotencyKey])
          let prev = await tx.query(
            'SELECT * FROM sales WHERE branch_id = $1 AND idempotency_key = $2',
            [branchId, idempotencyKey])
          if (!prev.length) {
            // Already applied via POST /sync/sales-batch under this key
            // (checkout queued offline, synced, then retried online).
            const receipt = (await tx.query(
              `SELECT sale_id FROM offline_sale_sync
               WHERE organization_id = $1 AND idempotency_key = $2`,
              [orgId, idempotencyKey]))[0]
            if (receipt) prev = await tx.query(
              'SELECT * FROM sales WHERE id = $1 AND organization_id = $2',
              [receipt.sale_id, orgId])
          }
          if (prev.length) {
            if (!isManager && prev[0].user_id !== user.id) fail('صلاحية غير كافية', 403)
            const prevItems = await tx.query(
              `SELECT si.*, v.sku, v.size, v.color, pr.name AS product_name, w.name AS warehouse_name
               FROM sale_items si JOIN product_variants v ON v.id = si.variant_id
               JOIN products pr ON pr.id = v.product_id
               LEFT JOIN warehouses w ON w.id = si.warehouse_id WHERE si.sale_id = $1`, [prev[0].id])
            const prevCustomer = prev[0].customer_id
              ? (await tx.query('SELECT name, phone FROM customers WHERE id = $1', [prev[0].customer_id]))[0]
              : null
            return json({ ...aliasRow(prev[0]), duplicate: true, customer: prevCustomer || null,
              payments: await salePaymentsOf(tx, prev[0].id),
              items: prevItems.map((r: any) => ({ id: r.id, variantId: r.variant_id, quantity: Number(r.quantity),
                warehouseId: r.warehouse_id || null, warehouseName: r.warehouse_name || null,
                unit: r.unit || 'piece', factor: Number(r.unit_factor || 1),
                unitPrice: Number(r.unit_price), total: Number(r.total),
                variant: { sku: r.sku, size: r.size, color: r.color, product: { name: r.product_name } } })) })
          }
        }
        const session = (await tx.query(
          `SELECT * FROM register_sessions
           WHERE user_id = $1 AND branch_id = $2 AND status = 'open' FOR UPDATE`,
          [user.id, branchId]))[0]
        if (!session) {
          const elsewhere = (await tx.query(
            `SELECT b.name AS branch_name FROM register_sessions rs
             LEFT JOIN branches b ON b.id = rs.branch_id
             WHERE rs.user_id = $1 AND rs.status = 'open'`, [user.id]))[0]
          fail(elsewhere
            ? `ورديتك المفتوحة في فرع «${elsewhere.branch_name || 'آخر'}» — اقفلها أولًا أو ارجع لفرعها قبل البيع هنا`
            : 'افتح وردية أولًا قبل البيع', 409)
        }
        if (customerId) {
          const cust = await tx.query(
            'SELECT 1 FROM customers WHERE id = $1 AND organization_id = $2', [customerId, orgId])
          if (!cust.length) fail('العميل غير موجود في متجرك', 404)
        }

        // Prices and cost come from the database, never from the client.
        let subtotal = 0
        const lines: any[] = []
        for (const { variantId, qty, factor, unit, warehouseId } of [...merged.values()].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
          const v = (await tx.query(
            `SELECT v.*, pr.name AS product_name FROM product_variants v
             JOIN products pr ON pr.id = v.product_id WHERE v.id = $1 AND v.organization_id = $2`,
            [variantId, orgId]))[0]
          if (!v) fail('صنف غير موجود في متجرك', 404)
          const packPrice = factor === 3 ? v.quarter_dozen_price
            : factor === 6 ? v.half_dozen_price
            : factor === 12 ? v.dozen_price : null
          const saleFactor = Math.max(1, Math.trunc(Number(v.sale_unit_factor) || 1))
          const lineTotal = factor > 1 && packPrice != null
            ? money(Number(packPrice) * (qty / factor))
            : factor === saleFactor && saleFactor > 1
              ? money(Number(v.sell_price) * (qty / factor))
              : money((Number(v.sell_price) / saleFactor) * qty)
          const unitPrice = Math.round((lineTotal / qty) * 10000) / 10000
          subtotal = money(subtotal + lineTotal)
          // The branch invoice mixes warehouses: each line records its
          // source warehouse and deducts from that warehouse only. A
          // variant held in several warehouses splits by priority.
          const allocations = isDraft
            ? [await resolveWarehouse(tx, orgId, branchId!, warehouseId, { sellable: true, actor: user })
                .then((wh) => ({ warehouseId: wh.id, warehouseName: wh.name, qty }))]
            : await allocateWarehouseStock(tx, { orgId, branchId: branchId!,
                variantId, qty, warehouseId, sellable: true, sku: v.sku, actor: user })
          const shares = splitLineTotal(lineTotal, allocations, qty)
          allocations.forEach((a, idx) => lines.push({
            variantId, qty: a.qty, factor, unit, unitPrice,
            unitCost: cost4(v.cost_price), total: shares[idx],
            warehouseId: a.warehouseId, warehouseName: a.warehouseName,
            sku: v.sku, size: v.size, color: v.color, productName: v.product_name }))
        }
        if (discount < 0 || discount > subtotal) fail('خصم غير صالح')
        if (!isManager && !isDraft && subtotal > 0 && discount / subtotal > 0.05 && !managerApprovedBy) {
          throw new HttpError('خصم أكبر من 5% يحتاج موافقة المدير', 403, { needsManagerApproval: true })
        }
        const shopTax = await taxSettings(tx, orgId)
        const taxRate = shopTax.enabled ? shopTax.rate : 0
        const { taxAmount, total } = computeTax(money(subtotal - discount), taxRate, shopTax.inclusive)
        const payment = normalizeSalePayments(body, total, isDraft)
        if (!isDraft && payment.receivable > 0 && !customerId)
          fail('الدفع الجزئي/الآجل يحتاج اختيار عميل عشان المتبقي يتسجل عليه')
        const parsedDate = parseInvoiceDate(body.date)
        if (body.date && !parsedDate) fail('تاريخ البيع غير صحيح')
        const legacyDate = parsedDate && parsedDate !== cairoDate() ? parsedDate : null
        if (legacyDate && !isManager) fail('المبيعات السابقة للمدير فقط', 403)
        if (legacyDate && legacyDate > cairoDate()) fail('تاريخ البيع لا يمكن أن يكون في المستقبل')
        const change = isDraft ? 0 : payment.change

        const branch = (await tx.query('SELECT code FROM branches WHERE id = $1 AND organization_id = $2', [branchId, orgId]))[0]
        const invoiceNo = await nextInvoiceNo(tx, branchId!, branch.code, 'sale', 'S')
        const sale = (await tx.query(
          `INSERT INTO sales(organization_id, branch_id, invoice_no, user_id, customer_id, register_session_id,
             subtotal, discount, tax_rate, tax_amount, tax_inclusive, total, paid, change_amount, payment_method, notes, idempotency_key, status, legacy_date)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
          [orgId, branchId, invoiceNo, user.id, customerId, session.id, subtotal, discount, taxRate, taxAmount,
           shopTax.inclusive && taxRate > 0, total,
           isDraft ? 0 : payment.paid, change, payment.primary, body.notes || null, idempotencyKey,
           isDraft ? 'draft' : 'completed', legacyDate],
        ))[0]
        // Resuming a draft consumes it whether the sale completes now or
        // is held again — re-holding used to leave the old draft behind
        // next to the new one.
        if (isUuid(body.resumeDraftId) && body.resumeDraftId !== sale.id) {
          const consumed = await tx.query(
            `UPDATE sales SET status='voided', void_reason=$5
             WHERE id=$1 AND branch_id=$2 AND status='draft' AND ($3 OR user_id=$4) RETURNING id`,
            [body.resumeDraftId, branchId, isManager, user.id,
             isDraft ? 'تم استئنافها وإعادة تعليقها' : 'تم استئنافها وإتمامها'])
          if (!consumed.length) fail('المسودة المستأنفة لم تعد متاحة', 409)
        }
        for (const l of lines) {
          const inserted = await tx.query(
            `INSERT INTO sale_items(sale_id, variant_id, warehouse_id, quantity, unit_price, unit_cost, total, unit, unit_factor)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [sale.id, l.variantId, l.warehouseId, l.qty, l.unitPrice, l.unitCost, l.total, l.unit, l.factor])
          l.id = inserted[0]?.id
          if (!isDraft) await stockMovement(tx, { orgId, branchId: branchId!,
            warehouseId: l.warehouseId, variantId: l.variantId, type: 'SALE',
            quantity: -l.qty, referenceType: 'sale', referenceId: sale.id,
            userId: user.id, unitCost: l.unitCost })
        }
        await insertSalePayments(tx, orgId, branchId!, sale.id, isDraft ? [] : payment.allocations)
        if (!isDraft && payment.cash > 0) {
          await tx.query(
            `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_in, account)
             VALUES ($1,$2,$3,$4,'SALE','sale',$5,$6,'drawer')`,
            [orgId, branchId, session.id, user.id, sale.id, payment.cash])
        }
        if (!isDraft && payment.receivable > 0 && customerId) {
          await tx.query('UPDATE customers SET balance = balance + $2, updated_at = now() WHERE id = $1 AND organization_id = $3',
            [customerId, payment.receivable, orgId])
        }
        await audit(tx, user, 'create', 'sale', sale.id, { invoiceNo, total, ...(managerApprovedBy ? { managerApprovedBy } : {}) })
        const customer = customerId
          ? (await tx.query('SELECT name, phone FROM customers WHERE id = $1', [customerId]))[0]
          : null
        return json({ ...aliasRow(sale), change, customer: customer || null, payments: payment.allocations,
          items: lines.map((l: any) => ({ id: l.id, variantId: l.variantId, quantity: l.qty,
            warehouseId: l.warehouseId, warehouseName: l.warehouseName,
            unit: l.unit, factor: l.factor,
            unitPrice: l.unitPrice, ...(isManager ? { unitCost: l.unitCost } : {}), total: l.total,
            variant: { sku: l.sku, size: l.size, color: l.color, product: { name: l.productName } } })) }, 201)
      })
    }

    // ---- purchases ------------------------------------------------------
    if (p === '/purchases' && method === 'GET') {
      if (!isManager) fail('فواتير الشراء والتكلفة للمدير فقط', 403)
      const bad = needBranch(); if (bad) return bad
      const search = (u.searchParams.get('search') || u.searchParams.get('q') || '').trim()
      const supplier = (u.searchParams.get('supplier') || '').trim()
      const status = (u.searchParams.get('status') || '').trim()
      const from = (u.searchParams.get('from') || '').trim()
      const to = (u.searchParams.get('to') || '').trim()
      const { page, pageSize, offset } = pageParams(u, 200)
      const purchasesWhere = `pu.branch_id = $1
         AND ($2 = '' OR pu.invoice_no ILIKE '%' || $2 || '%' OR s.name ILIKE '%' || $2 || '%')
         AND ($3 = '' OR s.name = $3) AND ($4 = '' OR pu.status = $4)
         AND ($5 = '' OR (pu.created_at AT TIME ZONE 'Africa/Cairo')::date >= $5::date)
         AND ($6 = '' OR (pu.created_at AT TIME ZONE 'Africa/Cairo')::date <= $6::date)`
      const [purchasesCount] = await db.query(
        `SELECT COUNT(*)::int AS total FROM purchases pu JOIN suppliers s ON s.id = pu.supplier_id
         WHERE ${purchasesWhere}`,
        [branchId, search, supplier, status, from, to])
      const rows = await db.query(
        `SELECT pu.*, s.name AS supplier_name, (SELECT method FROM supplier_payments sp WHERE sp.purchase_id=pu.id ORDER BY sp.created_at LIMIT 1) AS payment_method FROM purchases pu
         JOIN suppliers s ON s.id = pu.supplier_id
         WHERE ${purchasesWhere}
         ORDER BY pu.created_at DESC LIMIT $7 OFFSET $8`, [branchId, search, supplier, status, from, to, pageSize, offset])
      const out = []
      for (const r of rows) {
        const its = await db.query(
          `SELECT pi.*, v.sku, v.barcode, v.size, v.color, v.sell_price, pr.name AS product_name,
             w.name AS warehouse_name
           FROM purchase_items pi JOIN product_variants v ON v.id = pi.variant_id
           JOIN products pr ON pr.id = v.product_id
           LEFT JOIN warehouses w ON w.id = pi.warehouse_id WHERE pi.purchase_id = $1`, [r.id])
        out.push({ ...aliasRow(r), taxAmount: money(r.tax_amount), taxRate: Number(r.tax_rate || 0),
          remaining: money(Math.max(0, Number(r.total) - Number(r.returned_amount || 0) - Number(r.paid || 0))),
          supplier: { id: r.supplier_id, name: r.supplier_name || '' },
          paymentMethod: r.payment_method || 'cash', items: its.map((i: any) => ({ id: i.id, variantId: i.variant_id, quantity: Number(i.quantity),
            warehouseId: i.warehouse_id || null, warehouseName: i.warehouse_name || null,
            enteredQuantity: i.entered_quantity == null ? Number(i.quantity) : Number(i.entered_quantity), unit: i.unit || 'piece', unitFactor: Number(i.unit_factor || 1),
            unitCost: Number(i.unit_cost), grossUnitCost: Number(i.gross_unit_cost ?? i.unit_cost),
            discountAmount: Number(i.discount_amount || 0), total: Number(i.total),
            variant: { sku: i.sku, barcode: i.barcode, size: i.size, color: i.color, sellPrice: Number(i.sell_price || 0), product: { name: i.product_name } } })) })
      }
      return json({ items: out, ...pageMeta(Number(purchasesCount.total || 0), page, pageSize) })
    }
    if (p === '/purchases' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      if (!isUuid(body.supplierId)) fail('المورد مطلوب')
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('فاتورة الشراء فارغة')
      const discount = money(body.discount)
      if (body.paid != null && !isExactCents(body.paid)) fail('مبلغ دفع بكسور قرش غير مسموح — الدفع بقرش كامل')
      const paid = money(body.paid)
      // A regex-only due date ('2026-02-31') reached Postgres and 500'd.
      const dueDate = body.dueDate ? parseDateInput(body.dueDate, null, 'تاريخ استحقاق فاتورة الشراء') : null
      const supplierInvoiceNo = String(body.supplierInvoiceNo || '').trim().slice(0, 64) || null
      const taxRateInput = body.taxRate == null || body.taxRate === '' ? null : Number(body.taxRate)
      if (taxRateInput != null && (!Number.isFinite(taxRateInput) || taxRateInput < 0 || taxRateInput > 100))
        fail('نسبة ضريبة غير صالحة')
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      // Parse lines strictly BEFORE the idempotency check: null items used
      // to 500, and boolean/array quantities coerced through Number()
      // (true→1, [5]→5) into real stock and supplier debt.
      let subtotal = 0
      const lines: any[] = []
      for (const raw of items) {
        const it = raw && typeof raw === 'object' ? raw : {}
        if (!isUuid(it.variantId)) fail('صنف غير صالح')
        const qty = strictInt(it.quantity, 'كمية الشراء', { min: 1 })
        const factor = strictInt(it.unitFactor, 'معامل وحدة الشراء', { min: 1, fallback: 1 })
        const enteredQty = qty / factor
        if (it.enteredQuantity != null
          && (typeof it.enteredQuantity !== 'number' && typeof it.enteredQuantity !== 'string'
            || !Number.isFinite(Number(it.enteredQuantity))
            || Math.abs(Number(it.enteredQuantity) - enteredQty) > 0.001))
          fail('كمية الشراء لا تطابق الوحدة المختارة')
        const enteredUnitCost = strictPrice(it.unitCost, 'تكلفة الشراء')
        const lineTotal = money(enteredQty * enteredUnitCost)
        // Piece cost keeps 4 decimals (a 100-EGP dozen is 8.3333/piece).
        const unitCost = cost4(lineTotal / qty)
        subtotal = money(subtotal + lineTotal)
        if (it.warehouseId != null && it.warehouseId !== '' && !isUuid(it.warehouseId))
          fail('المخزن غير موجود في متجرك', 404)
        lines.push({ variantId: it.variantId, qty, unitCost, total: lineTotal, enteredQty,
          warehouseId: isUuid(it.warehouseId) ? it.warehouseId : (isUuid(body.warehouseId) ? body.warehouseId : null),
          unit: typeof it.unit === 'string' && it.unit ? it.unit.slice(0, 32) : 'piece', factor })
      }
      if (discount < 0 || discount > subtotal) fail('خصم غير صالح')
      return await db.tx(async (tx) => {
        const prevPurchase = async () => {
          if (!idempotencyKey) return null
          const prev = await tx.query(
            'SELECT * FROM purchases WHERE branch_id = $1 AND idempotency_key = $2',
            [branchId, idempotencyKey])
          if (!prev.length) return null
          // Same key must mean same invoice. A different payload under a
          // reused key used to return the old invoice as success while the
          // new stock/debt never landed (mirrors the transfer guard).
          const prevItems = await tx.query(
            'SELECT variant_id, warehouse_id, quantity, total FROM purchase_items WHERE purchase_id = $1', [prev[0].id])
          const lineKey = (variantId: string, qty: number, total: number, warehouseId?: string | null) =>
            `${String(variantId).toLowerCase()}:${qty}:${money(total)}:${warehouseId ? String(warehouseId).toLowerCase() : ''}`
          const prevLines = prevItems.map((r: any) =>
            lineKey(r.variant_id, Number(r.quantity), Number(r.total), r.warehouse_id)).sort()
          const samePayload = prev[0].status === 'completed'
            && String(prev[0].supplier_id).toLowerCase() === String(body.supplierId).toLowerCase()
            && money(prev[0].discount) === discount
            && money(prev[0].subtotal) === subtotal
            && (taxRateInput == null || Number(prev[0].tax_rate || 0) === taxRateInput)
            && (prev[0].supplier_invoice_no || null) === supplierInvoiceNo
            && prevLines.length === lines.length
            && lines.map((l: any) => lineKey(l.variantId, l.qty, l.total,
                l.warehouseId || prevItems.find((r: any) =>
                  String(r.variant_id).toLowerCase() === String(l.variantId).toLowerCase())?.warehouse_id)).sort()
              .every((line: string, idx: number) => line === prevLines[idx])
          // paid may have grown via later supplier payments, so only the
          // initial payment (if any) is comparable.
          const initialPay = paid > 0 ? (await tx.query(
            `SELECT amount, method FROM supplier_payments
             WHERE purchase_id = $1 AND status = 'completed' ORDER BY created_at LIMIT 1`,
            [prev[0].id]))[0] : null
          const samePaid = paid === 0
            ? money(prev[0].paid) >= 0 && !(await tx.query(
                `SELECT 1 FROM supplier_payments WHERE purchase_id = $1 AND status = 'completed'
                 AND notes LIKE 'دفعة فاتورة شراء %'`, [prev[0].id])).length
            : Boolean(initialPay) && money(initialPay.amount) === paid
          if (!samePayload || !samePaid)
            throw new HttpError('مفتاح فاتورة الشراء ده مستخدم لفاتورة مختلفة — حدّث الصفحة ونفّذ الشراء من جديد',
              409, { code: 'IDEMPOTENCY_KEY_REUSED' })
          return json({ ...aliasRow(prev[0]), duplicate: true, items: [] })
        }
        const dup = await prevPurchase()
        if (dup) return dup
        // Lock the supplier row (its balance moves at the end anyway),
        // then re-check: a same-key twin that passed the first check
        // while this tx waited on the lock answers duplicate here
        // instead of dying on the unique index.
        const sup = await tx.query(
          'SELECT 1 FROM suppliers WHERE id = $1 AND organization_id = $2 FOR UPDATE', [body.supplierId, orgId])
        if (!sup.length) fail('المورد غير موجود في متجرك', 404)
        const dupAfterLock = await prevPurchase()
        if (dupAfterLock) return dupAfterLock
        for (const l of lines) {
          const v = await tx.query(
            'SELECT 1 FROM product_variants WHERE id = $1 AND organization_id = $2', [l.variantId, orgId])
          if (!v.length) fail('صنف غير موجود في متجرك', 404)
        }
        // Purchase tax: explicit rate on the invoice wins, otherwise the
        // shop VAT setting. Added on top of the discounted net (input VAT
        // is not part of inventory cost).
        const shopTax = await taxSettings(tx, orgId)
        const taxRate = taxRateInput != null ? taxRateInput : (shopTax.enabled ? shopTax.rate : 0)
        const { taxAmount, total } = computeTax(money(subtotal - discount), taxRate, false)
        // The invoice discount is allocated across lines by value so the
        // effective unit cost (what weighted-average cost and profit use)
        // is net of discount, not the gross entered cost.
        // Largest-remainder shares sum exactly to the invoice discount;
        // per-line rounding allocated 0.03 of a 0.02 discount.
        const discountShares = allocateCents(toCents(discount), lines.map((l: any) => toCents(l.total)))
        lines.forEach((l: any, idx: number) => {
          l.grossUnitCost = l.unitCost
          l.discountAmount = discountShares[idx] / 100
          l.unitCost = cost4((l.total - l.discountAmount) / l.qty)
        })
        if (paid < 0 || paid > total) fail('مبلغ مدفوع غير صالح')
        const paymentMethod = ['cash','card','transfer'].includes(body.paymentMethod) ? body.paymentMethod : 'cash'
        // FOR UPDATE serializes with shift close: the cash payment either
        // lands inside the expected-cash math or finds the shift closed.
        const session = paid > 0 && paymentMethod === 'cash'
          ? (await tx.query(`SELECT id FROM register_sessions WHERE user_id=$1 AND branch_id=$2 AND status='open' FOR UPDATE`, [user.id, branchId]))[0]
          : null
        if (paid > 0 && paymentMethod === 'cash' && !session) fail('افتح وردية أولًا قبل الدفع النقدي للمورد', 409)
        // Supplier cash leaves the same drawer every other payout is
        // guarded on: paying more than it holds used to drive the
        // drawer negative with no warning (scenario5).
        const cashGuard = paid > 0 && paymentMethod === 'cash' && session
          ? await assertCashAvailable(tx, { orgId, branchId: branchId!,
              sessionId: session.id, amount: paid, confirmOverdraft: body.confirmOverdraft })
          : { available: 0, overdraft: 0 }
        const branch = (await tx.query('SELECT code FROM branches WHERE id = $1 AND organization_id = $2', [branchId, orgId]))[0]
        const invoiceNo = await nextInvoiceNo(tx, branchId!, branch.code, 'purchase', 'P')
        const purchase = (await tx.query(
          `INSERT INTO purchases(organization_id, branch_id, invoice_no, supplier_id, user_id, subtotal, discount, tax_rate, tax_amount, total, paid, notes, idempotency_key, register_session_id, due_date, supplier_invoice_no)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
          [orgId, branchId, invoiceNo, body.supplierId, user.id, subtotal, discount, taxRate, taxAmount, total, paid,
           body.notes || null, idempotencyKey, session?.id || null, dueDate, supplierInvoiceNo],
        ))[0]
        for (const l of lines) {
          // Each purchase line lands in its own warehouse, which carries
          // that line's cost in its capital.
          const wh = await resolveWarehouse(tx, orgId, branchId!, l.warehouseId, { actor: user })
          l.warehouseId = wh.id; l.warehouseName = wh.name
          await tx.query(
            `INSERT INTO purchase_items(purchase_id, variant_id, warehouse_id, quantity, unit_cost, gross_unit_cost, discount_amount, total, entered_quantity, unit, unit_factor)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [purchase.id, l.variantId, wh.id, l.qty, l.unitCost, l.grossUnitCost, l.discountAmount, l.total, l.enteredQty, l.unit, l.factor])
          await adjustWarehouseStock(tx, { branchId: branchId!, warehouseId: wh.id,
            variantId: l.variantId, delta: l.qty })
          await stockMovement(tx, { orgId, branchId: branchId!, warehouseId: wh.id,
            variantId: l.variantId, type: 'PURCHASE', quantity: l.qty,
            referenceType: 'purchase', referenceId: purchase.id,
            userId: user.id, unitCost: l.unitCost })
          // Weighted-average cost. Prior stock is total-after minus this
          // line. When prior stock was zero/negative (oversold), every
          // remaining unit came from this purchase, so cost is exactly the
          // purchase cost — blending the full line value over the smaller
          // post-negative remainder inflated cost above the invoice price.
          await tx.query(
            // Explicit casts: without them PG can infer $2 as bigint from
            // $2 * $3 and reject a fractional unit cost ('0.01') with a 500.
            `UPDATE product_variants SET cost_price = CASE
               WHEN (SELECT COALESCE(SUM(bi.quantity),0) FROM branch_inventory bi JOIN branches br ON br.id = bi.branch_id WHERE bi.variant_id = $1 AND br.organization_id = $4) - $3::int > 0
               THEN ROUND(((cost_price * ((SELECT COALESCE(SUM(bi.quantity),0) FROM branch_inventory bi JOIN branches br ON br.id = bi.branch_id WHERE bi.variant_id = $1 AND br.organization_id = $4) - $3::int))
                     + $2::numeric * $3::int) / (SELECT SUM(bi.quantity) FROM branch_inventory bi JOIN branches br ON br.id = bi.branch_id WHERE bi.variant_id = $1 AND br.organization_id = $4), 4)
               ELSE $2::numeric END, updated_at = now() WHERE id = $1 AND organization_id = $4`,
            [l.variantId, l.unitCost, l.qty, orgId])
        }
        if (paid > 0) {
          const initialPayment = (await tx.query(
            `INSERT INTO supplier_payments(organization_id, branch_id, supplier_id, user_id, amount, method, purchase_id, notes, register_session_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [orgId, branchId, body.supplierId, user.id, paid, paymentMethod, purchase.id, `دفعة فاتورة شراء ${invoiceNo}`, session?.id || null]))[0]
          // purchases.paid already holds this amount; record the allocation
          // without double-counting it.
          await tx.query(
            `INSERT INTO supplier_payment_allocations(organization_id, supplier_payment_id, purchase_id, amount)
             VALUES ($1,$2,$3,$4)`, [orgId, initialPayment.id, purchase.id, paid])
          if (paymentMethod === 'cash' && session) await treasuryEntry(tx, {
            orgId, branchId, sessionId: session.id, userId: user.id, type: 'PURCHASE_PAYMENT',
            refType: 'purchase', refId: purchase.id, amountOut: paid, note: `دفع مورد — ${invoiceNo}` })
        }
        const due = money(total - paid)
        if (due > 0)
          await tx.query('UPDATE suppliers SET balance = balance + $2, updated_at = now() WHERE id = $1 AND organization_id = $3',
            [body.supplierId, due, orgId])
        await audit(tx, user, 'create', 'purchase', purchase.id,
          { invoiceNo, total, ...(cashGuard.overdraft > 0
            ? { overdraftConfirmed: true, availableBefore: cashGuard.available, overdraft: cashGuard.overdraft } : {}) })
        return json({ ...aliasRow(purchase), taxAmount, taxRate, paymentMethod,
          ...(cashGuard.overdraft > 0
            ? { overdraft: cashGuard.overdraft, availableBefore: cashGuard.available } : {}),
          remaining: money(Math.max(0, total - paid)),
          items: lines.map((l: any) => ({ variantId: l.variantId, warehouseId: l.warehouseId, warehouseName: l.warehouseName, quantity: l.qty, enteredQuantity: l.enteredQty, unit: l.unit, unitFactor: l.factor, unitCost: l.unitCost, grossUnitCost: l.grossUnitCost, discountAmount: l.discountAmount, total: l.total })) }, 201)
      })
    }

    // ---- sale returns ---------------------------------------------------
    // Priced from the stored invoice (line totals + discount share) and
    // refunded exactly the way the customer paid: cash portion from the
    // drawer, card/transfer back to source, unpaid remainder off the
    // customer balance. The client cannot pick a different refund method.
    if (p === '/sale-returns' && method === 'POST') {
      const bad = needBranch(); if (bad) return bad
      if (!isUuid(body.saleId)) fail('الفاتورة الأصلية مطلوبة')
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('لا توجد أصناف مرتجعة')
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      // Manager PIN for returns > 200 is verified BEFORE the transaction
      // with the lockout counter (verifyOperationalPin): verifying inside
      // the tx with plain verifyPin let unlimited guesses roll back.
      let returnManagerApproved = false
      if (!isManager) {
        const preSale = (await db.query(
          'SELECT * FROM sales WHERE id = $1 AND organization_id = $2', [body.saleId, orgId]))[0]
        if (preSale && preSale.branch_id === branchId && preSale.status === 'completed') {
          const preItems = await db.query('SELECT * FROM sale_items WHERE sale_id = $1', [preSale.id])
          const prePrior = await db.query(
            `SELECT sri.sale_item_id, COALESCE(SUM(sri.quantity),0)::int AS q
             FROM sale_return_items sri JOIN sale_returns sr ON sr.id = sri.sale_return_id
             WHERE sr.sale_id = $1 AND sr.status = 'completed' GROUP BY sri.sale_item_id`, [preSale.id])
          const preQty = new Map(prePrior.map((r: any) => [r.sale_item_id, Number(r.q)]))
          const requestedPre: Record<string, number> = {}
          for (const it of items) if (it && typeof it === 'object' && isUuid(it.saleItemId)
              && (typeof it.quantity === 'number' || typeof it.quantity === 'string'))
            requestedPre[it.saleItemId] = (requestedPre[it.saleItemId] || 0) + Math.trunc(Number(it.quantity) || 0)
          const [prePriorTotal] = await db.query(
            `SELECT COALESCE(SUM(total),0) AS t FROM sale_returns
             WHERE sale_id = $1 AND status = 'completed'`, [preSale.id])
          let preTotal = 0
          try {
            preTotal = priceSaleReturn({
              subtotal: Number(preSale.subtotal), discount: Number(preSale.discount),
              total: Number(preSale.total), paid: Number(preSale.paid),
              paymentMethod: preSale.payment_method,
              payments: await salePaymentsOf(db, preSale.id),
              laterPayments: await laterPaymentsOf(db, preSale.id),
              priorRefunds: await priorRefundsOf(db, preSale.id),
              lines: preItems.map((item: any) => ({ id: item.id,
                quantity: Number(item.quantity), total: Number(item.total),
                alreadyReturned: preQty.get(item.id) || 0 })),
              requested: requestedPre,
            }).total
          } catch { preTotal = 0 /* the tx re-prices and reports the real error */ }
          // Cumulative, not per-request: splitting one big return into
          // <=200 slices must not bypass manager approval.
          if (money(Number(prePriorTotal?.t || 0) + preTotal) > 200) {
            const mgr = body.managerUsername
              ? (await db.query('SELECT id, pin_hash, role, organization_id FROM users WHERE username = $1 AND organization_id = $2 AND active AND NOT must_change_password AND NOT must_change_pin',
                  [String(body.managerUsername).trim().toLowerCase(), orgId]))[0]
              : null
            if (!mgr || !['admin', 'manager'].includes(mgr.role))
              fail('مرتجع أكبر من 200 يحتاج موافقة المدير', 403)
            try {
              await verifyOperationalPin(db, mgr, String(body.managerPin || ''), 'return_approval', user)
            } catch (e: any) {
              if (e instanceof HttpError && e.status === 429) throw e
              fail('PIN المدير غير صحيح — مرتجع أكبر من 200 يحتاج موافقة المدير', 403)
            }
            returnManagerApproved = true
          }
        }
      }
      return await db.tx(async (tx) => {
        const prevReturn = async () => {
          if (!idempotencyKey) return null
          const prev = await tx.query(
            'SELECT * FROM sale_returns WHERE branch_id = $1 AND idempotency_key = $2',
            [branchId, idempotencyKey])
          if (!prev.length) return null
          if (!isManager && prev[0].user_id !== user.id) fail('صلاحية غير كافية', 403)
          const portions = await tx.query(
            'SELECT method, amount FROM sale_return_refunds WHERE sale_return_id = $1 ORDER BY amount DESC', [prev[0].id])
          return json({ ...aliasRow(prev[0]), duplicate: true, items: [],
            portions: portions.map((r: any) => ({ method: r.method, amount: money(r.amount) })) })
        }
        const dup = await prevReturn()
        if (dup) return dup
        const sale = (await tx.query('SELECT * FROM sales WHERE id = $1 AND organization_id = $2 FOR UPDATE', [body.saleId, orgId]))[0]
        // Re-check under the sale lock: a same-key twin that passed the
        // first check while this tx waited on the lock has committed by
        // now — answer duplicate instead of hitting the unique index.
        const dupAfterLock = await prevReturn()
        if (dupAfterLock) return dupAfterLock
        if (!sale || sale.branch_id !== branchId) fail('الفاتورة غير موجودة في هذا الفرع', 404)
        if (sale.online_order_id) fail(ONLINE_SALE_GUARD, 409)
        if (!isManager && sale.user_id !== user.id)
          fail('الكاشير يرجّع فواتيره فقط — مرتجع فاتورة بائع آخر يحتاج مديرًا', 403)
        if (sale.status !== 'completed') fail('لا يمكن إرجاع فاتورة ملغاة')

        const requested = new Map<string, number>()
        for (const it of items) {
          if (!it || typeof it !== 'object' || !isUuid(it.saleItemId)) fail('بند غير صالح')
          const qty = strictInt(it.quantity, 'كمية المرتجع', { min: 1 })
          requested.set(it.saleItemId, (requested.get(it.saleItemId) || 0) + qty)
        }
        const saleItems = await tx.query('SELECT * FROM sale_items WHERE sale_id = $1', [sale.id])
        const priorRows = await tx.query(
          `SELECT sri.sale_item_id, COALESCE(SUM(sri.quantity),0)::int AS q
           FROM sale_return_items sri JOIN sale_returns sr ON sr.id = sri.sale_return_id
           WHERE sr.sale_id = $1 AND sr.status = 'completed' GROUP BY sri.sale_item_id`, [sale.id])
        const priorQty = new Map(priorRows.map((r: any) => [r.sale_item_id, Number(r.q)]))
        for (const saleItemId of requested.keys()) {
          if (!saleItems.some((item: any) => item.id === saleItemId)) fail('البند لا ينتمي لهذه الفاتورة', 404)
        }
        let priced: ReturnType<typeof priceSaleReturn>
        try {
          priced = priceSaleReturn({
          subtotal: Number(sale.subtotal), discount: Number(sale.discount), total: Number(sale.total),
          paid: Number(sale.paid), paymentMethod: sale.payment_method,
          payments: await salePaymentsOf(tx, sale.id),
          laterPayments: await laterPaymentsOf(tx, sale.id),
          priorRefunds: await priorRefundsOf(tx, sale.id),
          lines: saleItems.map((item: any) => ({
            id: item.id, quantity: Number(item.quantity), total: Number(item.total),
            alreadyReturned: priorQty.get(item.id) || 0,
          })),
            requested: Object.fromEntries(requested),
          })
        } catch (e: any) {
          fail(e?.message || 'كمية مرتجع غير صحيحة')
        }
        // A 100%-discounted invoice returns at value 0: stock must still
        // come back, with no refund portions. Rejecting it stranded stock.
        // Cumulative refunds can never exceed what the invoice took in.
        const prevReturns = (await tx.query(
          `SELECT COALESCE(SUM(total),0) AS t FROM sale_returns
           WHERE sale_id = $1 AND status = 'completed'`, [sale.id]))[0]
        if (money(Number(prevReturns.t) + priced.total) > money(Number(sale.total) + 0.01))
          fail('إجمالي المرتجعات يتجاوز إجمالي الفاتورة الأصلية', 409)

        // The credit portion is already capped at what this invoice still
        // owes (later settlements refund by their own method); this balance
        // cap is only a guard against inconsistent legacy balances.
        let portions = priced.portions.map(portion => ({ method: portion.method, amount: portion.amount }))
        const creditPortion = portions.find(portion => portion.method === 'credit')?.amount || 0
        let creditApplied = 0
        if (creditPortion > 0) {
          if (!sale.customer_id) fail('جزء المرتجع الآجل يحتاج عميل الفاتورة')
          const cust = (await tx.query(
            'SELECT balance FROM customers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
            [sale.customer_id, orgId]))[0]
          creditApplied = Math.min(creditPortion, Math.max(0, money(cust?.balance)))
          const excess = money(creditPortion - creditApplied)
          if (excess > 0) {
            portions = portions.filter(portion => portion.method !== 'credit')
            if (creditApplied > 0) portions.push({ method: 'credit', amount: creditApplied })
            const cash = portions.find(portion => portion.method === 'cash')
            if (cash) cash.amount = money(cash.amount + excess)
            else portions.push({ method: 'cash', amount: excess })
          }
        }
        portions = portions.filter(portion => portion.amount > 0).sort((a, b) => b.amount - a.amount)
        const refundMethod = portions.length === 1 ? portions[0].method : portions.length ? 'mixed' : 'credit'
        if (priced.total > 0 && body.refundMethod && body.refundMethod !== refundMethod)
          fail(`طريقة الرد تتحدد من طريقة دفع الفاتورة الأصلية (${refundMethod}) ولا يمكن تغييرها`, 403)
        const cashPortion = portions.find(portion => portion.method === 'cash')?.amount || 0
        if (!isManager && money(Number(prevReturns.t) + priced.total) > 200
            && !returnManagerApproved)
          fail('مرتجع أكبر من 200 يحتاج موافقة المدير', 403)
        const session = cashPortion > 0
          ? (await tx.query(
              `SELECT * FROM register_sessions WHERE user_id = $1 AND branch_id = $2 AND status='open' FOR UPDATE`,
              [user.id, branchId]))[0]
          : null
        if (cashPortion > 0 && !session) fail('افتح وردية أولًا للمرتجع الكاش', 409)

        const branch = (await tx.query('SELECT code FROM branches WHERE id = $1 AND organization_id = $2', [branchId, orgId]))[0]
        const returnNo = await nextInvoiceNo(tx, branchId!, branch.code, 'sale_return', 'R')
        const ret = (await tx.query(
          `INSERT INTO sale_returns(organization_id, branch_id, return_no, sale_id, customer_id, user_id, register_session_id,
             total, reason, refund_method, idempotency_key, manager_approved)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
          [orgId, branchId, returnNo, sale.id, sale.customer_id, user.id, session?.id || null,
           priced.total, body.reason || null, refundMethod, idempotencyKey, returnManagerApproved],
        ))[0]
        for (const line of priced.lines) {
          const item = saleItems.find((row: any) => row.id === line.id)
          // The return goes back to the warehouse the piece was sold from.
          const whId = item.warehouse_id
            || (await branchWarehouse(tx, orgId, branchId!, { actor: user })).id
          await assertWarehouseAccess(tx, user, whId)
          await tx.query(
            `INSERT INTO sale_return_items(sale_return_id, sale_item_id, variant_id, warehouse_id, quantity, unit_price, total)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [ret.id, line.id, item.variant_id, whId, line.quantity, line.unitPrice, line.total])
          await adjustWarehouseStock(tx, { branchId: branchId!, warehouseId: whId,
            variantId: item.variant_id, delta: line.quantity })
          await stockMovement(tx, { orgId, branchId: branchId!, warehouseId: whId,
            variantId: item.variant_id, type: 'SALE_RETURN',
            quantity: line.quantity, referenceType: 'sale_return',
            referenceId: ret.id, userId: user.id,
            unitCost: cost4(item.unit_cost) })
        }
        for (const portion of portions) {
          await tx.query(
            `INSERT INTO sale_return_refunds(organization_id, branch_id, sale_return_id, method, amount)
             VALUES ($1,$2,$3,$4,$5)`,
            [orgId, branchId, ret.id, portion.method, portion.amount])
        }
        if (cashPortion > 0) {
          await tx.query(
            `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_out, account)
             VALUES ($1,$2,$3,$4,'SALE_RETURN','sale_return',$5,$6,'drawer')`,
            [orgId, branchId, session.id, user.id, ret.id, cashPortion])
        }
        if (creditApplied > 0 && sale.customer_id) {
          await tx.query(
            'UPDATE customers SET balance = GREATEST(0, balance - $2), updated_at = now() WHERE id = $1 AND organization_id = $3',
            [sale.customer_id, creditApplied, orgId])
        }
        await audit(tx, user, 'create', 'sale_return', ret.id, { returnNo, total: priced.total, refundMethod, portions })
        return json({ ...aliasRow(ret), portions,
          items: priced.lines.map(line => ({ saleItemId: line.id, quantity: line.quantity, total: line.total })) }, 201)
      })
    }

    // ---- payments -------------------------------------------------------
    if ((p === '/customer-payments' || p === '/supplier-payments') && method === 'POST') {
      const bad = needBranch(); if (bad) return bad
      const isCustomer = p === '/customer-payments'
      if (!isCustomer && !isManager) fail('دفع الموردين للمدير فقط', 403)
      const partyId = isCustomer ? body.customerId : body.supplierId
      if (!isUuid(partyId)) fail(isCustomer ? 'العميل مطلوب' : 'المورد مطلوب')
      if (typeof body.amount !== 'number' && typeof body.amount !== 'string')
        fail('مبلغ غير صالح')
      if (!isExactCents(body.amount)) fail('مبلغ دفع بكسور قرش غير مسموح — الدفع بقرش كامل')
      const amount = money(body.amount)
      if (amount <= 0) fail('مبلغ غير صالح')
      // An unknown method used to land as cash in the drawer.
      if (body.method != null && body.method !== ''
        && !['cash', 'card', 'transfer'].includes(body.method))
        fail('طريقة دفع غير صحيحة')
      const methodPay = ['cash', 'card', 'transfer'].includes(body.method) ? body.method : 'cash'
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      const table = isCustomer ? 'customers' : 'suppliers'
      const payTable = isCustomer ? 'customer_payments' : 'supplier_payments'
      const fk = isCustomer ? 'customer_id' : 'supplier_id'
      return await db.tx(async (tx) => {
        const prevPayment = async () => {
          if (!idempotencyKey) return null
          const prev = await tx.query(
            `SELECT * FROM ${payTable} WHERE organization_id = $1 AND idempotency_key = $2`, [orgId, idempotencyKey])
          if (!prev.length) return null
          // Same key must mean same payment: a different amount/party/method
          // under a reused key used to answer duplicate-success while the
          // new payment never landed.
          const preferredId = isCustomer
            ? (isUuid(body.saleId) ? String(body.saleId).toLowerCase() : null)
            : (isUuid(body.purchaseId) ? String(body.purchaseId).toLowerCase() : null)
          const prevPreferred = isCustomer ? null
            : (prev[0].purchase_id ? String(prev[0].purchase_id).toLowerCase() : null)
          const samePayload = String(prev[0][fk]).toLowerCase() === String(partyId).toLowerCase()
            && money(prev[0].amount) === amount
            && prev[0].method === methodPay
            && (isCustomer || prevPreferred === preferredId)
          if (!samePayload)
            throw new HttpError('مفتاح الدفعة ده مستخدم لدفعة مختلفة — حدّث الصفحة وسجّل الدفعة من جديد',
              409, { code: 'IDEMPOTENCY_KEY_REUSED' })
          return json({ ...aliasRow(prev[0]), duplicate: true, items: [] })
        }
        const dup = await prevPayment()
        if (dup) return dup
        const party = (await tx.query(`SELECT * FROM ${table} WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [partyId, orgId]))[0]
        // Re-check under the party lock (same-key twin committed while
        // this tx waited): duplicate, not a unique-violation 409.
        const dupAfterLock = await prevPayment()
        if (dupAfterLock) return dupAfterLock
        if (!party) fail('غير موجود في متجرك', 404)
        if (amount > Number(party.balance)) fail('المبلغ أكبر من الرصيد المستحق')
        // FOR UPDATE serializes with shift close: a payment racing the
        // close either lands inside the expected-cash math or finds the
        // shift closed and is refused, never cash into a closed drawer.
        const session = methodPay === 'cash'
          ? (await tx.query(
              `SELECT * FROM register_sessions WHERE user_id = $1 AND branch_id = $2 AND status='open' FOR UPDATE`,
              [user.id, branchId]))[0]
          : null
        if (methodPay === 'cash' && !session) fail('افتح وردية أولًا قبل تسجيل دفعة نقدية', 409)
        // Cash out to a supplier gets the same drawer guard as every
        // other payout; customer cash in needs none (scenario5).
        const cashGuard = !isCustomer && methodPay === 'cash' && session
          ? await assertCashAvailable(tx, { orgId, branchId: branchId!,
              sessionId: session.id, amount, confirmOverdraft: body.confirmOverdraft })
          : { available: 0, overdraft: 0 }
        const preferredPurchaseId = !isCustomer && isUuid(body.purchaseId) ? body.purchaseId : null
        if (preferredPurchaseId) {
          const inv = await tx.query(
            'SELECT 1 FROM purchases WHERE id = $1 AND supplier_id = $2 AND organization_id = $3 AND status = $4',
            [preferredPurchaseId, partyId, orgId, 'completed'])
          if (!inv.length) fail('فاتورة الشراء غير موجودة لهذا المورد', 404)
        }
        const preferredSaleId = isCustomer && isUuid(body.saleId) ? body.saleId : null
        if (preferredSaleId) {
          const inv = await tx.query(
            'SELECT 1 FROM sales WHERE id = $1 AND customer_id = $2 AND organization_id = $3 AND status = $4',
            [preferredSaleId, partyId, orgId, 'completed'])
          if (!inv.length) fail('فاتورة البيع غير موجودة لهذا العميل', 404)
        }
        const cols = isCustomer
          ? 'organization_id, branch_id, customer_id, user_id, register_session_id, amount, method, notes, idempotency_key'
          : 'organization_id, branch_id, supplier_id, user_id, amount, method, notes, idempotency_key, purchase_id, register_session_id'
        const vals = isCustomer
          ? [orgId, branchId, partyId, user.id, session?.id || null, amount, methodPay, body.notes || null, idempotencyKey]
          : [orgId, branchId, partyId, user.id, amount, methodPay, body.notes || null, idempotencyKey, preferredPurchaseId, session?.id || null]
        const placeholders = vals.map((_, i) => `$${i + 1}`).join(',')
        const payment = (await tx.query(
          `INSERT INTO ${payTable}(${cols}) VALUES (${placeholders}) RETURNING *`, vals))[0]
        await tx.query(`UPDATE ${table} SET balance = balance - $2, updated_at = now() WHERE id = $1 AND organization_id = $3`,
          [partyId, amount, orgId])
        const allocations = isCustomer
          ? await allocateCustomerPayment(tx, orgId, partyId, payment.id, amount, preferredSaleId)
          : await allocateSupplierPayment(tx, orgId, partyId, payment.id, amount, preferredPurchaseId)
        if (methodPay === 'cash' && session) {
          await tx.query(
            `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_in, amount_out, account)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'drawer')`,
            [orgId, branchId, session.id, user.id, isCustomer ? 'CUSTOMER_PAYMENT' : 'SUPPLIER_PAYMENT',
             payTable, payment.id, isCustomer ? amount : 0, isCustomer ? 0 : amount])
        }
        if (cashGuard.overdraft > 0)
          await audit(tx, user, 'supplier_payment_overdraft', 'supplier_payment', payment.id,
            { amount, availableBefore: cashGuard.available, overdraft: cashGuard.overdraft })
        return json({ ...aliasRow(payment), allocations,
          ...(cashGuard.overdraft > 0
            ? { overdraft: cashGuard.overdraft, availableBefore: cashGuard.available } : {}),
          balanceAfter: money(Number(party.balance) - amount) }, 201)
      })
    }

    // Official supplier statement (invoices + returns + payments + running
    // balance + open invoices with due dates).
    const supplierStatementMatch = p.match(/^\/suppliers\/([0-9a-f-]{36})\/statement$/i)
    if (supplierStatementMatch && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return json(await supplierStatement(db, orgId, supplierStatementMatch[1]))
    }

    // ---- expenses & dashboard ------------------------------------------
    if (p === '/expenses' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      await db.tx(tx => generateDueRecurring(tx, orgId, branchId!, user.id))

      const fromRaw = u.searchParams.get('from'), toRaw = u.searchParams.get('to')
      const from = fromRaw ? parseDateInput(fromRaw, null, 'تاريخ بداية الفترة')! : '0001-01-01'
      const to = toRaw ? parseDateInput(toRaw, null, 'تاريخ نهاية الفترة')! : '9999-12-31'
      if (fromRaw && toRaw) assertValidPeriod(from, to)
      else if (from > to) fail('تاريخ بداية الفترة بعد تاريخ نهايتها — راجع الفترة')
      const rows = await db.query(
        `SELECT e.*, COALESCE(e.legacy_date::date,(e.created_at AT TIME ZONE 'Africa/Cairo')::date) AS expense_date,
           COALESCE(e.expense_type,'operating') AS expense_type, u.name AS user_name
         FROM expenses e LEFT JOIN users u ON u.id=e.user_id
         WHERE e.branch_id=$1
           AND COALESCE(e.legacy_date::date,(e.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
         ORDER BY expense_date DESC, e.created_at DESC LIMIT 1000`, [branchId, from, to])
      return json({ items: rows.map((r:any)=>({ ...aliasRow(r), date:dateOnly(r.expense_date), amount:Number(r.amount||0) })), total: rows.length })
    }
    if (p === '/expenses' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const category = String(body.category || '').trim()
      const amount = money(body.amount)
      const date = parseDateInput(body.date, cairoDate(), 'تاريخ المصروف')!
      const expenseType = ['operating','fixed','shift'].includes(body.expenseType) ? body.expenseType : 'operating'
      const paymentMethod = ['cash','card','transfer'].includes(body.paymentMethod) ? body.paymentMethod : 'cash'
      if (!category || amount <= 0) fail('تصنيف ومبلغ موجب مطلوبان')
      if (date > cairoDate()) fail('تاريخ المصروف لا يمكن أن يكون في المستقبل')
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      await ensureExpenseIdempotencySchema(db)
      return await db.tx(async (tx) => {
        const prevExpense = async () => {
          if (!idempotencyKey) return null
          const prev = await tx.query(
            'SELECT * FROM expenses WHERE organization_id = $1 AND idempotency_key = $2',
            [orgId, idempotencyKey])
          return prev.length
            ? json({ ...aliasRow(prev[0]), date: String(prev[0].legacy_date || date).slice(0, 10),
                amount: money(prev[0].amount), duplicate: true })
            : null
        }
        // Duplicate first: a retry after the drawer drained (or the
        // shift closed) must still answer duplicate, not a refusal.
        const dup = await prevExpense()
        if (dup) return dup
        // Resolve the shift INSIDE the tx under its row lock: resolving
        // it before the tx let a shift expense post into a drawer that
        // closed (expected_cash frozen) while the request was in flight.
        const session = expenseType === 'shift' ? (await tx.query(
          `SELECT rs.id FROM register_sessions rs
           WHERE rs.user_id = $1 AND rs.branch_id = $2 AND rs.status = 'open' FOR UPDATE`,
          [user.id, branchId]))[0] : null
        if (expenseType === 'shift' && !session) fail('مصروف الوردية يحتاج وردية مفتوحة', 409)
        const cashGuard = paymentMethod === 'cash'
          ? await assertCashAvailable(tx, { orgId, branchId: branchId!,
              sessionId: expenseType === 'shift' ? session?.id : null,
              amount, confirmOverdraft: body.confirmOverdraft })
          : { available: 0, overdraft: 0 }
        const expenseWarehouse = body.warehouseId
          ? await resolveWarehouse(tx, orgId, branchId!, body.warehouseId, { actor: user }) : null
        const rows = await tx.query(
          `INSERT INTO expenses(organization_id, branch_id, warehouse_id, category, amount, note, user_id, register_session_id, legacy_date, expense_type, period_month, payment_method, created_at, idempotency_key)
           VALUES ($1,$2,$13,$3,$4,$5,$6,$7,$8,$9,$10,$11,($8::text::date + time '12:00') AT TIME ZONE 'Africa/Cairo',$12)
           ON CONFLICT (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
           RETURNING *`,
          [orgId, branchId, category, amount, body.note || null, user.id, session?.id || null, date, expenseType, date.slice(0,7), paymentMethod, idempotencyKey, expenseWarehouse?.id || null])
        if (!rows.length) {
          // Same-key twin won the insert race; its row is the expense.
          const winner = await prevExpense()
          if (winner) return winner
          fail('قيمة مكررة', 409)
        }
        // Cash expenses move real cash: from the drawer for shift expenses,
        // from the treasury for general/fixed ones. Card/transfer do not
        // touch cash.
        if (paymentMethod === 'cash') await treasuryEntry(tx, {
          orgId, branchId, sessionId: expenseType === 'shift' ? session?.id : null,
          userId: user.id, type: 'EXPENSE', refType: 'expense', refId: rows[0].id,
          amountOut: amount, note: category,
          // A backdated expense left the safe on its own date (like the
          // recurring poster): stamping it "now" put it in treasury
          // today-out while PnL counted it last month (scenario5).
          createdAt: `${date}T12:00:00` })
        await audit(tx, user, 'create', 'expense', rows[0].id,
          { category, amount, expenseType, ...(cashGuard.overdraft > 0
            ? { overdraftConfirmed: true, availableBefore: cashGuard.available, overdraft: cashGuard.overdraft } : {}) })
        return json({ ...aliasRow(rows[0]), date, amount,
          ...(cashGuard.overdraft > 0 ? { overdraft: cashGuard.overdraft, availableBefore: cashGuard.available } : {}) }, 201)
      })
    }

    const expenseMatch = p.match(/^\/expenses\/([0-9a-f-]{36})$/i)
    if (expenseMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      return await db.tx(async (tx) => {
        const exp = (await tx.query(
          'SELECT * FROM expenses WHERE id=$1 AND branch_id=$2 AND organization_id=$3 FOR UPDATE',
          [expenseMatch[1], branchId, orgId]))[0]
        if (!exp) fail('المصروف غير موجود', 404)
        if (exp.register_session_id) {
          const sess = (await tx.query(
            'SELECT status FROM register_sessions WHERE id = $1 FOR UPDATE',
            [exp.register_session_id]))[0]
          if (sess && sess.status !== 'open')
            fail('المصروف مربوط بوردية مغلقة — تعديله أو حذفه هيغيّر تسوية اتقفلت خلاص', 409)
        }
        const oldCash = (exp.payment_method || 'cash') === 'cash' ? money(exp.amount) : 0
        if (method === 'DELETE') {
          await tx.query('DELETE FROM expenses WHERE id=$1', [exp.id])
          if (oldCash > 0) await treasuryEntry(tx, {
            orgId, branchId, sessionId: exp.register_session_id || null, userId: user.id,
            type: 'EXPENSE_REVERSAL', refType: 'expense', refId: exp.id,
            amountIn: oldCash, note: `عكس مصروف محذوف — ${exp.category}` })
          await audit(tx, user, 'delete', 'expense', exp.id, { amount: money(exp.amount), category: exp.category })
          return json({ ok: true })
        }
        const category = body.category !== undefined ? String(body.category || '').trim() : exp.category
        const amount = body.amount !== undefined ? money(body.amount) : money(exp.amount)
        const date = body.date !== undefined
          ? parseDateInput(body.date, null, 'تاريخ المصروف')!
          : String(exp.legacy_date || cairoDate()).slice(0, 10)
        const paymentMethod = ['cash','card','transfer'].includes(body.paymentMethod)
          ? body.paymentMethod : (exp.payment_method || 'cash')
        // The edit dialog sends expenseType: ignoring it left PnL's
        // fixed/operating split unchanged while the user saw "saved"
        // (scenario5). operating<->fixed relabels freely; anything
        // involving 'shift' would move cash between drawer and safe,
        // so it is refused openly instead of silently dropped.
        const expenseType = body.expenseType !== undefined
          ? (['operating','fixed','shift'].includes(body.expenseType)
              ? body.expenseType : fail('نوع مصروف غير صالح'))
          : (exp.expense_type || 'operating')
        if (expenseType !== (exp.expense_type || 'operating')
            && (expenseType === 'shift' || exp.expense_type === 'shift'))
          fail('تغيير نوع المصروف من/إلى مصروف وردية غير متاح — احذف المصروف وسجّله من جديد بالنوع الصحيح', 409)
        if (!category || amount <= 0) fail('تصنيف ومبلغ موجب مطلوبان')
        if (date > cairoDate()) fail('تاريخ المصروف لا يمكن أن يكون في المستقبل')
        const newCash = paymentMethod === 'cash' ? amount : 0
        const delta = money(newCash - oldCash)
        if (delta > 0) await assertCashAvailable(tx, { orgId, branchId: branchId!,
          sessionId: exp.register_session_id || null, amount: delta,
          confirmOverdraft: body.confirmOverdraft })
        const rows = await tx.query(
          `UPDATE expenses SET category=$2, amount=$3, note=$4, legacy_date=$5,
             period_month=$6, payment_method=$7, expense_type=$8,
             created_at=($5::text::date + time '12:00') AT TIME ZONE 'Africa/Cairo'
           WHERE id=$1 RETURNING *`,
          [exp.id, category, amount, body.note !== undefined ? (body.note || null) : exp.note,
           date, date.slice(0, 7), paymentMethod, expenseType])
        if (delta !== 0) await treasuryEntry(tx, {
          orgId, branchId, sessionId: exp.register_session_id || null, userId: user.id,
          type: 'EXPENSE_ADJUSTMENT', refType: 'expense', refId: exp.id,
          amountIn: delta < 0 ? -delta : 0, amountOut: delta > 0 ? delta : 0,
          note: `تعديل مصروف — ${category}`, createdAt: `${date}T12:00:00` })
        await audit(tx, user, 'update', 'expense', exp.id, { amount, category })
        return json({ ...aliasRow(rows[0]), date, amount })
      })
    }

    if (p === '/dashboard/stats' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      await db.tx(tx => generateDueRecurring(tx, orgId, branchId!, user.id))

      const from = u.searchParams.get('from') || cairoDate()
      const to = u.searchParams.get('to') || cairoDate()
      assertValidPeriod(from, to)
      const [period] = await db.query(
        `SELECT COALESCE(SUM(s.total),0) AS sales_total, COUNT(*)::int AS invoices,
           COALESCE((SELECT SUM(sp.amount) FROM sale_payments sp JOIN sales s2 ON s2.id=sp.sale_id
             WHERE s2.branch_id=$1 AND s2.status='completed' AND sp.method='cash'
               AND COALESCE(s2.legacy_date::date,(s2.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0) AS cash,
           COALESCE((SELECT SUM(sp.amount) FROM sale_payments sp JOIN sales s2 ON s2.id=sp.sale_id
             WHERE s2.branch_id=$1 AND s2.status='completed' AND sp.method='card'
               AND COALESCE(s2.legacy_date::date,(s2.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0) AS card,
           COALESCE((SELECT SUM(sp.amount) FROM sale_payments sp JOIN sales s2 ON s2.id=sp.sale_id
             WHERE s2.branch_id=$1 AND s2.status='completed' AND sp.method='transfer'
               AND COALESCE(s2.legacy_date::date,(s2.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0) AS transfer
         FROM sales s WHERE s.branch_id = $1 AND s.status = 'completed'
           AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date`,
        [branchId, from, to])
      const [returnsRow] = await db.query(
        `SELECT COALESCE(SUM(total),0) AS returns_total,
           COALESCE(SUM(total) FILTER (WHERE refund_method='cash'),0) AS returns_cash,
           COALESCE(SUM(total) FILTER (WHERE refund_method='card'),0) AS returns_card,
           COALESCE(SUM(total) FILTER (WHERE refund_method='transfer'),0) AS returns_transfer
         FROM sale_returns
         WHERE branch_id=$1 AND status='completed'
           AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date`, [branchId, from, to])
      const [profit] = await db.query(
        `SELECT COALESCE(SUM(si.total * (1 - CASE WHEN s.subtotal>0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END)/s.subtotal ELSE 0 END) - si.quantity*si.unit_cost),0)
           + COALESCE((SELECT SUM(COALESCE(delivery_fee,0)) FROM sales
              WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0)
           - COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END) - sri.quantity*si2.unit_cost) FROM sale_return_items sri
              JOIN sale_returns sr ON sr.id=sri.sale_return_id JOIN sale_items si2 ON si2.id=sri.sale_item_id
              JOIN sales os ON os.id=sr.sale_id
              WHERE sr.branch_id=$1 AND sr.status='completed'
              AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0) AS gross,
           (SELECT COALESCE(SUM(amount),0) FROM expenses
             WHERE branch_id = $1
               AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS expenses
         FROM sale_items si JOIN sales s ON s.id = si.sale_id
         WHERE s.branch_id = $1 AND s.status = 'completed'
           AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date`,
        [branchId, from, to])
      const [stock] = await db.query(
        `SELECT COUNT(*) FILTER (WHERE bi.quantity > 0 AND bi.quantity <= v.min_quantity)::int AS low_stock,
           COUNT(*) FILTER (WHERE bi.quantity = 0)::int AS out_of_stock,
           COALESCE(SUM(bi.quantity * v.cost_price),0) AS inventory_value,
           COALESCE(SUM(bi.quantity * v.sell_price / GREATEST(COALESCE(v.sale_unit_factor,1),1)),0) AS retail_value
         FROM branch_inventory bi
         JOIN product_variants v ON v.id = bi.variant_id
         WHERE bi.branch_id = $1`, [branchId])
      const lowList = await db.query(
        `SELECT v.id, pr.name, v.sku, bi.quantity, v.min_quantity, v.reorder_qty, c.name AS category
         FROM branch_inventory bi
         JOIN product_variants v ON v.id = bi.variant_id
         JOIN products pr ON pr.id = v.product_id
         LEFT JOIN categories c ON c.id = pr.category_id
         WHERE bi.branch_id = $1 AND bi.quantity <= v.min_quantity
         ORDER BY bi.quantity ASC LIMIT 20`, [branchId])
      const [debts] = await db.query(
        `SELECT (SELECT COALESCE(SUM(balance),0) FROM customers WHERE organization_id = $1 AND balance > 0) AS customer_debt,
                (SELECT COALESCE(SUM(balance),0) FROM suppliers WHERE organization_id = $1 AND balance > 0) AS supplier_debt`, [orgId])
      const recent = await db.query(
        `SELECT s.*, COALESCE(c.name,'عميل نقدي') AS customer_name,
           (SELECT COUNT(*)::int FROM sale_items si WHERE si.sale_id = s.id) AS items_count
         FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
         WHERE s.branch_id = $1 AND s.status = 'completed'
         ORDER BY s.created_at DESC LIMIT 5`, [branchId])
      const topRows = await db.query(
        `SELECT pr.name, v.sku,
           (SUM(si.quantity) - COALESCE(MAX(ret.qty),0))::int AS qty,
           SUM(si.total * (1 - CASE WHEN s.subtotal>0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END)/s.subtotal ELSE 0 END)) - COALESCE(MAX(ret.revenue),0) AS revenue,
           SUM(si.total * (1 - CASE WHEN s.subtotal>0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END)/s.subtotal ELSE 0 END) - si.quantity*si.unit_cost) - COALESCE(MAX(ret.profit),0) AS profit
         FROM sale_items si JOIN sales s ON s.id = si.sale_id
         JOIN product_variants v ON v.id = si.variant_id
         JOIN products pr ON pr.id = v.product_id
         LEFT JOIN (SELECT sri.variant_id, SUM(sri.quantity) AS qty,
                      SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)) AS revenue,
                      SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END) - sri.quantity*si2.unit_cost) AS profit
                    FROM sale_return_items sri
                    JOIN sale_returns sr ON sr.id=sri.sale_return_id
                    JOIN sale_items si2 ON si2.id=sri.sale_item_id
                    JOIN sales os ON os.id=sr.sale_id
                    WHERE sr.branch_id=$1 AND sr.status='completed'
                      AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
                    GROUP BY sri.variant_id) ret ON ret.variant_id = v.id
         WHERE s.branch_id = $1 AND s.status = 'completed'
           AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
         GROUP BY pr.name, v.sku ORDER BY revenue DESC LIMIT 5`, [branchId, from, to])
      const top = [...topRows, ...await returnOnlyVariants(db, branchId!, from, to)]
        .sort((a: any, b: any) => Number(b.revenue) - Number(a.revenue)).slice(0, 5)
      const trend = await db.query(
        `SELECT d.day, COALESCE(sales_agg.sales,0) - COALESCE(ret_agg.returns,0) AS sales,
           COALESCE(profit_agg.profit,0) - COALESCE(ret_profit_agg.profit,0)
             + COALESCE(delivery_agg.fees,0) AS profit
         FROM generate_series($2::date, $3::date, interval '1 day') AS d(day)
         LEFT JOIN (SELECT COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) AS day, SUM(total) AS sales
           FROM sales WHERE branch_id=$1 AND status='completed' GROUP BY 1) sales_agg ON sales_agg.day=d.day
         LEFT JOIN (SELECT COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) AS day, SUM(total) AS returns
           FROM sale_returns WHERE branch_id=$1 AND status='completed' GROUP BY 1) ret_agg ON ret_agg.day=d.day
         LEFT JOIN (SELECT COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) AS day,
             SUM(si.total*(1 - CASE WHEN s.subtotal>0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END)/s.subtotal ELSE 0 END)-si.quantity*si.unit_cost) AS profit
           FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.branch_id=$1 AND s.status='completed' GROUP BY 1) profit_agg ON profit_agg.day=d.day
         LEFT JOIN (SELECT COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) AS day,
             SUM(sri.total*(CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)-sri.quantity*si.unit_cost) AS profit
           FROM sale_return_items sri JOIN sale_returns sr ON sr.id=sri.sale_return_id
           JOIN sale_items si ON si.id=sri.sale_item_id JOIN sales os ON os.id=sr.sale_id
           WHERE sr.branch_id=$1 AND sr.status='completed' GROUP BY 1) ret_profit_agg ON ret_profit_agg.day=d.day
         LEFT JOIN (SELECT COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) AS day,
             SUM(COALESCE(delivery_fee,0)) AS fees
           FROM sales WHERE branch_id=$1 AND status='completed' GROUP BY 1) delivery_agg ON delivery_agg.day=d.day
         ORDER BY d.day`, [branchId, from, to])
      const gross = money(profit.gross), expenses = money(profit.expenses)
      const inventoryValue = money(stock.inventory_value), retailValue = money(stock.retail_value)
      const lowMapped = lowList.map((r: any) => ({ id: r.id, name: r.name, sku: r.sku,
        quantity: Number(r.quantity), minQuantity: Number(r.min_quantity), reorderQty: Number(r.reorder_qty || 10),
        suggestedOrder: Math.max(Number(r.reorder_qty || 10), Number(r.min_quantity) * 2 - Number(r.quantity)), category: r.category }))
      return json({
        from, to,
        todaySales: money(Number(period.sales_total)-Number(returnsRow.returns_total)), todaySalesCount: period.invoices,
        todayGrossProfit: gross, todayNetProfit: money(gross - expenses), todayProfit: money(gross - expenses),
        todayExpenses: expenses,
        lowStockCount: stock.low_stock, outOfStockCount: stock.out_of_stock,
        inventoryValue, retailValue, potentialProfit: money(retailValue - inventoryValue),
        customerBalance: money(debts.customer_debt), supplierBalance: money(debts.supplier_debt),
        periodNetSales: money(Number(period.sales_total)-Number(returnsRow.returns_total)), periodGrossProfit: gross,
        periodNetProfit: money(gross - expenses), periodExpenses: expenses,
        salesTrend: trend.map((r: any) => ({ date: dateOnly(r.day) || '', label: (dateOnly(r.day) || '').slice(5, 10), sales: money(r.sales), profit: money(r.profit) })),
        lowStockList: lowMapped, reorderList: lowMapped,
        topProducts: top.map((r: any) => ({ name: r.name, sku: r.sku, qty: Number(r.qty),
          revenue: money(r.revenue), profit: money(r.profit) })),
        recentSales: recent.map((r: any) => ({ ...aliasRow(r), itemsCount: r.items_count })),
        todayByMethod: { cash: money(Number(period.cash)-Number(returnsRow.returns_cash)),
          card: money(Number(period.card)-Number(returnsRow.returns_card)),
          transfer: money(Number(period.transfer)-Number(returnsRow.returns_transfer)) },
      })
    }

    if (p === '/reports/pnl' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      await db.tx(tx => generateDueRecurring(tx, orgId, branchId!, user.id))

      const from = u.searchParams.get('from') || cairoDate()
      const to = u.searchParams.get('to') || cairoDate()
      assertValidPeriod(from, to)
      const [row] = await db.query(
        `SELECT
           (SELECT COALESCE(SUM(total - COALESCE(tax_amount,0)),0) FROM sales WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS revenue_gross,
           (SELECT COALESCE(SUM(COALESCE(tax_amount,0)),0) FROM sales WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS tax_collected,
           (SELECT COALESCE(SUM(COALESCE(delivery_fee,0)),0) FROM sales WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS delivery_fees,
           (SELECT COALESCE(SUM(si.quantity * si.unit_cost),0) FROM sale_items si
              JOIN sales s ON s.id = si.sale_id
              WHERE s.branch_id=$1 AND s.status='completed'
              AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS cogs_gross,
           (SELECT COALESCE(SUM(sr.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)),0) FROM sale_returns sr
              JOIN sales os ON os.id=sr.sale_id
              WHERE sr.branch_id=$1 AND sr.status='completed'
              AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS returns,
           (SELECT COALESCE(SUM(total),0) FROM sale_returns WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS returns_gross,
           (SELECT COALESCE(SUM(sri.quantity*si.unit_cost),0) FROM sale_return_items sri
              JOIN sale_returns sr ON sr.id=sri.sale_return_id JOIN sale_items si ON si.id=sri.sale_item_id
              WHERE sr.branch_id=$1 AND sr.status='completed'
              AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS return_cogs,
           (SELECT COALESCE(SUM(amount),0) FROM expenses WHERE branch_id=$1
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS expenses,
           (SELECT COALESCE(SUM(amount),0) FROM expenses WHERE branch_id=$1 AND COALESCE(expense_type,'operating')='fixed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS fixed_expenses`,
        [branchId, from, to])
      const expCat = await db.query(
        `SELECT category, COALESCE(expense_type,'operating') AS type, SUM(amount) AS total, COUNT(*)::int AS count
         FROM expenses WHERE branch_id=$1
           AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
         GROUP BY category, COALESCE(expense_type,'operating') ORDER BY total DESC`, [branchId, from, to])
      // Budget vs actual over the WHOLE period (mirror of the local PnL):
      // budgets of every month the period touches are summed per category,
      // and actuals are the in-period expenses only — a Jan15-Feb15 report
      // used to show January's budget against all of January's spending.
      const budgets = await db.query(
        `SELECT b.category, SUM(b.planned_amount) AS planned,
           COALESCE((SELECT SUM(e.amount) FROM expenses e WHERE e.branch_id=$1 AND e.category=b.category
             AND COALESCE(e.legacy_date::date,(e.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0) AS actual
         FROM budgets b WHERE b.branch_id=$1 AND b.period_month BETWEEN $4 AND $5
         GROUP BY b.category ORDER BY b.category`,
        [branchId, from, to, from.slice(0, 7), to.slice(0, 7)])
      const revenue = money(Number(row.revenue_gross) - Number(row.returns))
      const cogs = money(Number(row.cogs_gross) - Number(row.return_cogs))
      const grossProfit = money(revenue - cogs)
      const totalExpenses = money(row.expenses)
      const fixedExpenses = money(row.fixed_expenses)
      const netProfit = money(grossProfit - totalExpenses)
      return json({
        from, to, revenue, cogs, returns: money(row.returns), grossProfit,
        // Tax held for the state, net of the tax share refunded on returns.
        taxCollected: money(Number(row.tax_collected)
          - (Number(row.returns_gross) - Number(row.returns))),
        deliveryFees: money(row.delivery_fees),
        grossMargin: revenue > 0 ? Math.round((grossProfit/revenue)*1000)/10 : 0,
        operatingExpenses: money(totalExpenses-fixedExpenses), fixedExpenses, totalExpenses,
        expenses: totalExpenses, netProfit,
        netMargin: revenue > 0 ? Math.round((netProfit/revenue)*1000)/10 : 0,
        expensesByCategory: expCat.map((r:any)=>({ category:r.category, type:r.type, total:money(r.total), count:r.count })),
        budgetVsActual: budgets.map((r:any)=>({ category:r.category, planned:money(r.planned), actual:money(r.actual), variance:money(Number(r.planned)-Number(r.actual)) })),
      })
    }
    // ---- UI compatibility endpoints ------------------------------------
    if (p === '/store-settings' && method === 'GET') {
      const rows = await db.query('SELECT key, value FROM settings WHERE organization_id = $1', [orgId])
      const out: Record<string, string> = { storeName: 'طيبه ستور', currency: 'EGP' }
      const cashierSafe = new Set(['storeName','currency','storeAddress','storePhone','receiptFooter','storeTemplate','sizePresets','barcodeLabelSize','barcodeLabelCalibration','vatEnabled','vatRate','vatInclusive','taxNumber'])
      for (const r of rows) { if (isManager || cashierSafe.has(r.key)) out[r.key] = r.value }
      return json(out)
    }
    if (p === '/store-settings' && (method === 'POST' || method === 'PATCH')) {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const input = (body && typeof body.settings === 'object' && body.settings) ? body.settings : (body || {})
      const allowed = new Set(['storeName','currency','storeAddress','storePhone','taxNumber','vatEnabled','vatRate','vatInclusive','invoicePrefix','purchasePrefix','returnPrefix','loyaltyEnabled','loyaltyRate','receiptFooter','gs1CompanyPrefix','storeTemplate','sizePresets','barcodeLabelSize','barcodeLabelCalibration','onlineStoreEnabled','onlineStoreTagline','onlineDeliveryFee','onlineFreeDeliveryAbove','onlineDeliveryEnabled','onlinePickupEnabled','onlineWhatsapp','onlineStoreImage','onlineStoreDomain'])
      const aliases: Record<string,string> = { storeTaxNumber:'taxNumber', saleInvoicePrefix:'invoicePrefix', purchaseInvoicePrefix:'purchasePrefix' }
      const ignored: string[] = []
      // Validate EVERYTHING before writing anything: the old loop saved
      // key by key, so a bad domain/image late in the payload left a
      // half-applied settings save behind a 400.
      const entries = new Map<string, string>()
      for (let [k, v] of Object.entries(input)) {
        k = aliases[k] || k
        if (!allowed.has(k)) { ignored.push(k); continue }
        // Settings are scalar strings: an object/array value used to be
        // JSON-stringified into e.g. the store name («{"nested":true}»
        // on every receipt). Only the two JSON-shaped keys may carry
        // structured values; null only clears the clearable keys.
        const structured = k === 'barcodeLabelCalibration' || k === 'sizePresets'
        if (!structured && v !== null && typeof v === 'object')
          fail(`قيمة ${k} غير صحيحة`)
        if (v === null && !['onlineDeliveryFee', 'onlineFreeDeliveryAbove', 'vatRate',
          'loyaltyRate', 'onlineWhatsapp', 'onlineStoreDomain', 'onlineStoreImage'].includes(k))
          fail(`قيمة ${k} غير صحيحة`)
        if (k === 'storeName' && !String(v ?? '').trim()) fail('اسم المحل مطلوب')
        if (k === 'barcodeLabelCalibration') {
          const text = typeof v === 'string' ? v : JSON.stringify(v)
          if (text.length > 4000) fail('إعدادات تظبيط الملصق كبيرة زيادة')
          try { const parsed = JSON.parse(text); if (!parsed || typeof parsed !== 'object') throw new Error() }
          catch { fail('إعدادات تظبيط الملصق غير صحيحة') }
        }
        if (k === 'onlineStoreImage' && String(v).trim() && !/^https:\/\/[^\s]+$/i.test(String(v).trim()))
          fail('صورة المتجر لازم تكون رابط https مباشر')
        let rawValue: unknown = v
        if (k === 'onlineStoreDomain') {
          rawValue = String(v).trim() ? normalizeShopDomain(v) : ''
          if (String(v).trim() && !rawValue)
            fail('الدومين غير صحيح، اكتبه زي tayba-store.vercel.app من غير https')
        }
        // Store money/toggles are validated and canonicalized at save:
        // a fee typed «٥٠» or «50,5» used to read back as 0 (unknown fee),
        // a negative/absurd fee or VAT rate silently changed what buyers
        // pay, and a toggle saved as «TRUE»/«yes» closed the store.
        const numericSetting: Record<string, { label: string, max: number }> = {
          onlineDeliveryFee: { label: 'رسوم التوصيل', max: 100000 },
          onlineFreeDeliveryAbove: { label: 'حد التوصيل المجاني', max: 100000 },
          vatRate: { label: 'نسبة ضريبة القيمة المضافة', max: 100 },
        }
        if (numericSetting[k]) {
          const { label, max } = numericSetting[k]
          if (v === '' || v === null) rawValue = ''
          else {
            const n = parseSettingNumber(v)
            if (n === null || n > max)
              fail(`${label} لازم تكون رقمًا من 0 لـ${max}`)
            rawValue = String(money(n))
          }
        }
        if (k === 'loyaltyRate') {
          // Points-per-pound rate: validate like the money settings but
          // keep full precision (money() would round 0.001 to 0).
          if (v === '' || v === null) rawValue = ''
          else {
            const n = parseSettingNumber(v)
            if (n === null || n > 100) fail('معدل نقاط الولاء لازم يكون رقمًا من 0 لـ100')
            rawValue = String(n)
          }
        }
        if (['onlineStoreEnabled', 'onlineDeliveryEnabled', 'onlinePickupEnabled',
          'vatEnabled', 'vatInclusive', 'loyaltyEnabled'].includes(k)) {
          const text = typeof v === 'boolean' ? String(v) : String(v ?? '').trim().toLowerCase()
          if (text !== 'true' && text !== 'false')
            fail('قيمة التشغيل/الإيقاف غير صحيحة')
          rawValue = text
        }
        if (k === 'onlineWhatsapp') {
          const text = String(v ?? '').trim()
          if (!text) rawValue = ''
          else {
            const mobile = normalizeEgyptianMobile(text)
            const digits = phoneSearchDigits(text).replace(/^00/, '')
            // Egyptian mobile, or a full international number (stored
            // canonical digits re-save cleanly). A landline (02…) or bare
            // short garbage used to pass the length check and produce a
            // dead wa.me link on the storefront (scenario4).
            const intlOk = !digits.startsWith('0') && digits.length >= 11 && digits.length <= 15
              && (!digits.startsWith('20') || /^201[0125]\d{8}$/.test(digits))
            if (!mobile && !intlOk)
              fail('رقم واتساب المحل غير صحيح — اكتب موبايل مصري 01xxxxxxxxx أو رقمًا دوليًا كاملًا بكود الدولة')
            rawValue = mobile || digits
          }
        }
        entries.set(k, typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean'
          ? String(rawValue) : JSON.stringify(rawValue))
      }
      return await db.tx(async (tx) => {
        const domain = entries.get('onlineStoreDomain')
        if (domain) {
          // Serialize claims of the same bare domain (www and bare are
          // one claim) and re-check inside the lock: two shops saving
          // the same domain concurrently both passed the old check.
          const bare = domain.replace(/^www\./, '')
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
            ['online-store-domain:' + bare])
          const others = await tx.query(
            `SELECT value FROM settings WHERE key = 'onlineStoreDomain'
               AND organization_id <> $1 AND value <> ''`, [orgId])
          if (others.some((r: any) =>
              normalizeShopDomain(r.value).replace(/^www\./, '') === bare))
            fail('الدومين ده مربوط بمحل تاني بالفعل', 409)
        }
        for (const [k, value] of entries) await tx.query(
          `INSERT INTO settings(organization_id, key, value) VALUES ($1,$2,$3)
           ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value`, [orgId, k, value])
        return json({ ok: true, ...(ignored.length ? { ignored } : {}) })
      })
    }

    // UI closes a shift with PATCH + sessionId; server core uses POST /:id/close
    if (p === '/register-sessions' && method === 'PATCH') {
      await ensureDrawerSweepSchema(db)
      const sessionId = isUuid(body.sessionId) ? body.sessionId : null
      if (!sessionId) fail('الوردية مطلوبة')
      const pre = (await db.query(
        'SELECT * FROM register_sessions WHERE id = $1', [sessionId]))[0]
      if (!pre || pre.organization_id !== orgId) fail('الوردية غير موجودة', 404)
      if (pre.status !== 'open') fail('الوردية مغلقة بالفعل', 409)
      if (pre.user_id !== user.id && !isManager) fail('صلاحية غير كافية', 403)
      if (!body.pin) fail('PIN مطلوب لقفل الوردية', 403)
      const me = (await db.query('SELECT id, pin_hash, organization_id FROM users WHERE id = $1', [user.id]))[0]
      if (!me) fail('PIN غير صحيح', 403)
      await verifyOperationalPin(db, me, String(body.pin), 'shift_close', user)
      return await db.tx(async (tx) => {
        const session = (await tx.query(
          'SELECT * FROM register_sessions WHERE id = $1 FOR UPDATE', [sessionId]))[0]
        if (!session || session.organization_id !== orgId) fail('الوردية غير موجودة', 404)
        if (session.status !== 'open') fail('الوردية مغلقة بالفعل', 409)
        if (session.user_id !== user.id && !isManager) fail('صلاحية غير كافية', 403)
        if (body.closingFloat != null && typeof body.closingFloat !== 'number' && typeof body.closingFloat !== 'string')
          fail('النقد الفعلي غير صالح')
        if (body.closingFloat != null && !isExactCents(body.closingFloat))
          fail('النقد الفعلي بكسور قرش غير مسموح — العد بقرش كامل')
        if (money(body.closingFloat) < 0) fail('النقد الفعلي لا يمكن أن يكون سالبًا')
        const [agg] = await tx.query(
          `SELECT COUNT(*)::int AS invoices, COALESCE(SUM(total),0) AS total_sales,
             COALESCE(SUM(GREATEST(total-paid,0)),0) AS credit_sales
           FROM sales WHERE register_session_id = $1 AND status = 'completed'`, [session.id])
        const methodRows = await tx.query(
          `SELECT sp.method, COALESCE(SUM(sp.amount),0) AS amount
           FROM sale_payments sp JOIN sales s ON s.id = sp.sale_id
           WHERE s.register_session_id = $1 AND s.status = 'completed' GROUP BY sp.method`, [session.id])
        const byMethod = (method: string) => money(methodRows.find((r: any) => r.method === method)?.amount || 0)
        const [cash] = await tx.query(
          `SELECT COALESCE(SUM(amount_in - amount_out),0) AS net,
             COALESCE(SUM(amount_in) FILTER (WHERE entry_type='CUSTOMER_PAYMENT'),0) AS customer_cash,
             COALESCE(SUM(amount_out) FILTER (WHERE entry_type='SALE_RETURN'),0) AS cash_refunds,
             COALESCE(SUM(amount_in) FILTER (WHERE entry_type='CASH_IN'),0) AS cash_in,
             COALESCE(SUM(amount_out) FILTER (WHERE entry_type='CASH_OUT'),0) AS cash_out
           FROM cash_ledger WHERE register_session_id = $1`, [session.id])
        const [exp] = await tx.query(
          `SELECT COALESCE(SUM(amount),0) AS total,
             COALESCE(SUM(amount) FILTER (WHERE COALESCE(payment_method,'cash')='cash'),0) AS cash_total
           FROM expenses WHERE register_session_id = $1`, [session.id])
        const expected = money(Number(session.opening_float) + Number(cash.net))
        const closing = money(body.closingFloat)
        const { keep, swept } = parseKeepFloat(body, closing)
        const rows = await tx.query(
          `UPDATE register_sessions SET status='closed', closed_at=now(),
             closing_float=$2, expected_cash=$3, difference=$4, notes=COALESCE($5, notes),
             keep_float=$6, swept_amount=$7
           WHERE id=$1 RETURNING *`,
          [session.id, closing, expected, money(closing - expected), body.notes || null,
           keep, keep == null ? null : swept])
        if (keep != null) await postDrawerSweep(tx, {
          orgId, branchId: session.branch_id, sessionId: session.id,
          userId: user.id, swept, keep })
        const report = {
          invoiceCount: agg.invoices, totalSales: money(agg.total_sales),
          cashSales: byMethod('cash'), cardSales: byMethod('card'),
          transferSales: byMethod('transfer'), creditSales: money(agg.credit_sales),
          customerCash: money(cash.customer_cash), cashRefunds: money(cash.cash_refunds),
          openingFloat: money(session.opening_float), expectedCash: expected,
          closingFloat: closing, difference: money(closing - expected),
          keepFloat: keep, sweptAmount: keep == null ? null : swept,
          cashIn: money(cash.cash_in), cashOut: money(cash.cash_out), expenses: money(exp.total),
          otherCashNet: money(expected - (money(session.opening_float) + byMethod('cash')
            + money(cash.customer_cash) + money(cash.cash_in) - money(cash.cash_refunds)
            - money(cash.cash_out) - money(exp.cash_total))),
          openedAt: session.opened_at, closedAt: rows[0].closed_at,
        }
        return json({ ...aliasRow(rows[0]), report })
      })
    }

    const saleMatch = p.match(/^\/sales\/([0-9a-f-]{36})$/i)
    if (saleMatch && method === 'GET') {
      const sale = (await db.query(
        `SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, c.balance AS customer_balance, usr.name AS user_name FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id LEFT JOIN users usr ON usr.id=s.user_id WHERE s.id = $1 AND s.organization_id = $2`, [saleMatch[1], orgId]))[0]
      if (!sale) fail('الفاتورة غير موجودة', 404)
      if (!isManager && sale.user_id !== user.id) fail('صلاحية غير كافية', 403)
      const rets = await db.query(`SELECT sr.*, COALESCE(json_agg(json_build_object('saleItemId',sri.sale_item_id,'quantity',sri.quantity,'total',sri.total)) FILTER (WHERE sri.id IS NOT NULL),'[]') AS ret_items FROM sale_returns sr LEFT JOIN sale_return_items sri ON sri.sale_return_id=sr.id WHERE sr.sale_id=$1 AND sr.status='completed' GROUP BY sr.id`, [sale.id])
      const items = await db.query(
        `SELECT si.*, v.sku, v.size, v.color, pr.name AS product_name, w.name AS warehouse_name
         FROM sale_items si JOIN product_variants v ON v.id = si.variant_id
         JOIN products pr ON pr.id = v.product_id
         LEFT JOIN warehouses w ON w.id = si.warehouse_id WHERE si.sale_id = $1`, [sale.id])
      return json({ ...aliasRow(sale), payments: await salePaymentsOf(db, sale.id),
        laterPayments: await laterPaymentsOf(db, sale.id),
        priorRefunds: await priorRefundsOf(db, sale.id),
        customer: sale.customer_id ? { name: sale.customer_name || '', phone: sale.customer_phone || null, balance: money(sale.customer_balance) } : null,
        user: { name: sale.user_name || '' }, returns: rets.map((r:any)=>({ ...aliasRow(r), items: r.ret_items })),
        items: items.map((r: any) => ({ id: r.id, variantId: r.variant_id, quantity: Number(r.quantity),
          warehouseId: r.warehouse_id || null, warehouseName: r.warehouse_name || null,
          unit: r.unit || 'piece', factor: Number(r.unit_factor || 1),
          product_name: r.product_name, sku: r.sku,
          unitPrice: Number(r.unit_price), ...(isManager ? { unitCost: Number(r.unit_cost) } : {}), total: Number(r.total),
          variant: { sku: r.sku, size: r.size, color: r.color, product: { name: r.product_name } } })) })
    }

    if (p === '/sale-returns' && method === 'GET') {
      const search = (u.searchParams.get('search') || u.searchParams.get('q') || '').trim()
      const { page, pageSize, offset } = pageParams(u, 100)
      const [returnsCount] = await db.query(
        `SELECT COUNT(*)::int AS total FROM sale_returns sr
         LEFT JOIN sales s ON s.id=sr.sale_id LEFT JOIN customers c ON c.id=sr.customer_id
         WHERE sr.branch_id = $1 AND ($3 OR sr.user_id = $4)
           AND ($2 = '' OR sr.return_no ILIKE '%' || $2 || '%' OR s.invoice_no ILIKE '%' || $2 || '%' OR c.name ILIKE '%' || $2 || '%')`,
        [branchId, search, isManager, user.id])
      const rows = await db.query(
        `SELECT sr.*, s.invoice_no, c.name AS customer_name FROM sale_returns sr
         LEFT JOIN sales s ON s.id=sr.sale_id LEFT JOIN customers c ON c.id=sr.customer_id
         WHERE sr.branch_id = $1 AND ($5 OR sr.user_id = $6)
           AND ($2 = '' OR sr.return_no ILIKE '%' || $2 || '%' OR s.invoice_no ILIKE '%' || $2 || '%' OR c.name ILIKE '%' || $2 || '%')
         ORDER BY sr.created_at DESC LIMIT $3 OFFSET $4`, [branchId, search, pageSize, offset, isManager, user.id])
      const out = []
      for (const r of rows) {
        const its = await db.query(`SELECT sri.*, v.sku, v.size, v.color, pr.name AS product_name, w.name AS warehouse_name FROM sale_return_items sri JOIN product_variants v ON v.id=sri.variant_id JOIN products pr ON pr.id=v.product_id LEFT JOIN warehouses w ON w.id=sri.warehouse_id WHERE sri.sale_return_id=$1`, [r.id])
        const portions = await db.query(
          'SELECT method, amount FROM sale_return_refunds WHERE sale_return_id = $1 ORDER BY amount DESC', [r.id])
        out.push({ ...aliasRow(r), total: money(r.total),
          portions: portions.map((x: any) => ({ method: x.method, amount: money(x.amount) })),
          sale: { invoiceNo: r.invoice_no || '' },
          customer: r.customer_id ? { name: r.customer_name || '' } : null,
          items: its.map((i:any)=>({ id:i.id, saleItemId:i.sale_item_id, variantId:i.variant_id, warehouseId:i.warehouse_id||null, warehouseName:i.warehouse_name||null, quantity:Number(i.quantity), unitPrice:Number(i.unit_price), total:Number(i.total), variant:{ sku:i.sku, size:i.size, color:i.color, product:{ name:i.product_name } } })) })
      }
      return json({ items: out, ...pageMeta(Number(returnsCount.total || 0), page, pageSize) })
    }
    if (p === '/audit-logs' && method === 'GET') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const rows = await db.query(
        `SELECT a.*, u.name AS user_name FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         WHERE a.organization_id = $1 ORDER BY a.created_at DESC LIMIT 200`, [orgId])
      return json({ items: rows.map((r:any)=>({ ...aliasRow(r), action:String(r.action||'').toLowerCase(), entityId:r.entity_id, after:r.after_json, user:{ name:r.user_name || '' } })), total: rows.length })
    }
    if (p === '/cash-movements' && method === 'POST') {
      if (!isManager) fail('حركات النقد للمدير فقط', 403)
      const bad = needBranch(); if (bad) return bad
      const amount = money(body.amount)
      const type = body.direction === 'out' || body.type === 'out' || body.entryType === 'CASH_OUT' ? 'CASH_OUT' : 'CASH_IN'
      if (amount <= 0) fail('مبلغ غير صالح')
      const idem = String(req.headers.get('idempotency-key') || body.idempotencyKey || '').slice(0,128)
      const note = [body.category, body.note, idem ? '[idem:'+idem+']' : ''].filter(Boolean).join(' — ') || null
      return await db.tx(async (tx) => {
        // Idempotency by exact key column under an advisory lock. The old
        // note LIKE '%[idem:key]%' check ran outside the tx (concurrent
        // retries both inserted) and %/_ in a key matched other keys.
        const idemKey = idem ? `manual:${branchId}:${idem}` : null
        if (idemKey) {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
            [orgId + ':cash-movement:' + idemKey])
          const prev = (await tx.query(
            `SELECT * FROM cash_ledger WHERE organization_id = $1
               AND (idempotency_key = $2
                 OR (idempotency_key IS NULL AND branch_id = $3
                     AND reference_type = 'manual'
                     AND note LIKE '%[idem:' || $4 || ']%' ESCAPE '\\'))
             ORDER BY created_at DESC LIMIT 1`,
            [orgId, idemKey, branchId, escapeLike(idem)]))[0]
          if (prev) {
            const prevAmount = money(Number(prev.amount_in || 0) + Number(prev.amount_out || 0))
            if (prev.entry_type !== type || prevAmount !== amount)
              fail('مفتاح عدم التكرار مستخدم قبل كده لحركة مختلفة', 409)
            return json({ ...aliasRow(prev), duplicate: true })
          }
        }
        // Session re-checked open FOR UPDATE inside the tx: it cannot
        // close between the check and the drawer entry landing.
        const session = isUuid(body.registerSessionId)
          ? (await tx.query(`SELECT id FROM register_sessions WHERE id=$1 AND branch_id=$2 AND organization_id=$3 AND status='open' FOR UPDATE`, [body.registerSessionId, branchId, orgId]))[0]
          : (await tx.query(`SELECT id FROM register_sessions WHERE user_id = $1 AND branch_id = $2 AND status='open' FOR UPDATE`, [user.id, branchId]))[0]
        if (!session) fail('الوردية المستهدفة غير مفتوحة', 409)
        const cashGuard = type === 'CASH_OUT'
          ? await assertCashAvailable(tx, { orgId, branchId: branchId!,
              sessionId: session.id, amount, confirmOverdraft: body.confirmOverdraft })
          : { available: 0, overdraft: 0 }
        const rows = await tx.query(
          `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id, entry_type, reference_type, amount_in, amount_out, note, account, idempotency_key)
           VALUES ($1,$2,$3,$4,$5,'manual',$6,$7,$8,'drawer',$9) RETURNING *`,
          [orgId, branchId, session.id, user.id, type, type === 'CASH_IN' ? amount : 0, type === 'CASH_OUT' ? amount : 0, note, idemKey])
        if (cashGuard.overdraft > 0)
          await audit(tx, user, 'cash_out_overdraft', 'cash_ledger', rows[0].id,
            { amount, availableBefore: cashGuard.available, overdraft: cashGuard.overdraft })
        return json({ ...aliasRow(rows[0]),
          ...(cashGuard.overdraft > 0 ? { overdraft: cashGuard.overdraft, availableBefore: cashGuard.available } : {}) }, 201)
      })
    }

    if (p === '/stock-adjustments' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const rawItems = Array.isArray(body.items) ? body.items : []
      if (!rawItems.length) fail('لا توجد بنود جرد')
      // One line per variant, finite quantities only: a duplicated or broken
      // line must stop the whole batch instead of half-applying a count.
      // UUIDs are case-insensitive in Postgres, so normalize before the
      // duplicate check or the same variant slips in twice under two cases.
      const seenVariants = new Set<string>()
      const items = rawItems.map((raw: any) => {
        const it = raw && typeof raw === 'object' ? raw : {}
        if (!isUuid(it.variantId)) fail('صنف غير صالح')
        const variantId = String(it.variantId).toLowerCase()
        const whId = it.warehouseId ?? body.warehouseId ?? null
        if (whId != null && whId !== '' && !isUuid(whId)) fail('المخزن غير موجود في متجرك', 404)
        const seenKey = `${variantId}::${whId ? String(whId).toLowerCase() : ''}`
        if (seenVariants.has(seenKey)) fail('صنف مكرر في بنود الجرد — راجع العدّ قبل الاعتماد', 409)
        seenVariants.add(seenKey)
        return { ...it, variantId, warehouseId: isUuid(whId) ? whId : null }
      })
      // Deterministic lock order: a stocktake racing a transfer/sale on
      // the same rows must queue, not deadlock on opposite row order.
      items.sort((a: any, b: any) => a.variantId.localeCompare(b.variantId))
      for (const it of items) {
        // Negative/fractional counts are entry errors: reject the whole
        // batch instead of clamping to zero / truncating (a mistyped -5
        // used to wipe the shelf quantity).
        if (it.actualQuantity != null) strictInt(it.actualQuantity, 'الكمية الفعلية', { min: 0 })
        if (it.quantity != null) strictInt(it.quantity, 'الكمية', { min: 0 })
        // expectedQuantity is the current-stock snapshot and may legitimately
        // be negative after a manager override; integer only.
        if (it.expectedQuantity != null) strictInt(it.expectedQuantity, 'الكمية المتوقعة')
        if (it.quantityChange != null) strictInt(it.quantityChange, 'تغيّر الكمية')
        assertPieceOnly(it, 'كمية الجرد')
        // A line carrying no quantity at all used to settle as a silent
        // no-op "applied" count, masking a torn client payload.
        if (it.actualQuantity == null && it.quantity == null && it.quantityChange == null)
          fail('بند جرد من غير كمية — راجع العدّ قبل الاعتماد')
        // The UI sends a consistent actual/expected/change triple. When
        // the fields disagree the payload is torn or stale; settling on
        // whichever field the server happened to prefer moved stock to a
        // quantity nobody counted.
        const counted = it.actualQuantity ?? it.quantity
        if (counted != null && it.actualQuantity != null && it.quantity != null
          && Number(it.actualQuantity) !== Number(it.quantity))
          fail('بنود الجرد غير متسقة (الفعلي لا يطابق الكمية) — حدّث الصفحة وراجع العدّ', 409)
        if (counted != null && it.expectedQuantity != null && it.quantityChange != null
          && Number(counted) !== Number(it.expectedQuantity) + Number(it.quantityChange))
          fail('بنود الجرد غير متسقة (الفعلي لا يساوي المتوقع + التغيّر) — حدّث الصفحة وراجع العدّ', 409)
      }
      return await db.tx(async (tx) => {
        // Stocktake is per warehouse: counting one warehouse never
        // touches another, and uncounted variants are never zeroed.
        const activeWarehouses = await tx.query(
          'SELECT id, name FROM warehouses WHERE organization_id = $1 AND branch_id = $2 AND active ORDER BY priority, created_at',
          [orgId, branchId])
        if (!body.warehouseId && items.some((it: any) => !it.warehouseId)
            && activeWarehouses.length > 1)
          fail('الفرع فيه أكتر من مخزن — اختر المخزن اللي بتجرده الأول', 409)
        const sessions = new Map<string, string>()
        const results: any[] = []
        for (const it of items) {
          const owned = await tx.query(
            'SELECT cost_price FROM product_variants WHERE id = $1 AND organization_id = $2', [it.variantId, orgId])
          if (!owned.length) fail('صنف غير موجود في متجرك', 404)
          const wh = await resolveWarehouse(tx, orgId, branchId!, it.warehouseId, { actor: user })
          const hasDelta = it.quantityChange !== undefined && it.quantityChange !== null
          const delta = hasDelta ? strictInt(it.quantityChange, 'تغيّر الكمية') : 0
          const cur = (await tx.query(
            `SELECT quantity FROM warehouse_inventory WHERE warehouse_id=$1 AND variant_id=$2 FOR UPDATE`,
            [wh.id, it.variantId]))[0]
          const before = Number(cur?.quantity || 0)
          if (it.expectedQuantity != null && Number(it.expectedQuantity) !== before)
            fail('تغيّر المخزون أثناء الجرد (بيع/حركة جديدة). حدّث الصفحة وراجع الأصناف قبل الاعتماد.', 409)
          const actual = it.actualQuantity != null ? strictInt(it.actualQuantity, 'الكمية الفعلية', { min: 0 })
            : hasDelta ? before + delta
            : it.quantity != null ? strictInt(it.quantity, 'الكمية', { min: 0 }) : before
          if (actual < 0) fail('تغيّر الكمية هيخلي المخزون سالب — راجع العدّ قبل الاعتماد', 409)
          if (!sessions.has(wh.id)) {
            const session = (await tx.query(
              `INSERT INTO warehouse_stocktake_sessions(organization_id, branch_id, warehouse_id, status, notes, created_by, completed_at)
               VALUES ($1,$2,$3,'completed',$4,$5,now()) RETURNING id`,
              [orgId, branchId, wh.id,
               typeof body.notes === 'string' ? body.notes.slice(0, 500) : null, user.id]))[0]
            sessions.set(wh.id, session.id)
          }
          await tx.query(
            `INSERT INTO warehouse_stocktake_items(session_id, variant_id, expected_quantity, counted_quantity, reason)
             VALUES ($1,$2,$3,$4,$5)`,
            [sessions.get(wh.id), it.variantId, before, actual,
             typeof it.reason === 'string' ? it.reason.slice(0, 300) : null])
          if (actual !== before) {
            await adjustWarehouseStock(tx, { branchId: branchId!, warehouseId: wh.id,
              variantId: it.variantId, delta: actual - before, allowNegative: true })
            await stockMovement(tx, { orgId, branchId: branchId!, warehouseId: wh.id,
              variantId: it.variantId, type: 'ADJUSTMENT',
              quantity: actual - before, referenceType: 'stocktake',
              referenceId: sessions.get(wh.id)!, userId: user.id,
              unitCost: cost4(owned[0].cost_price) })
          }
          results.push({ variantId: it.variantId, warehouseId: wh.id,
            warehouseName: wh.name, before, actual, difference: actual - before })
        }
        await audit(tx, user, 'stocktake', 'inventory', null,
          { count: items.length, warehouses: [...sessions.keys()] })
        return json({ ok: true, count: items.length, applied: items.length,
          sessions: [...sessions.entries()].map(([warehouseId, id]) => ({ id, warehouseId })),
          items: results })
      })
    }

    // Generic party/catalog edit+delete used by the UI
    const partyMatch = p.match(/^\/(categories|brands|customers|suppliers)\/([0-9a-f-]{36})$/i)
    if (partyMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const table = partyMatch[1]
      const owned = await db.query(
        `SELECT 1 FROM ${table} WHERE id = $1 AND organization_id = $2`, [partyMatch[2], orgId])
      if (!owned.length) fail('غير موجود في متجرك', 404)
      if (method === 'DELETE') {
        if (table === 'categories' || table === 'brands') {
          const col = table === 'categories' ? 'category_id' : 'brand_id'
          const [ref] = await db.query(`SELECT COUNT(*)::int AS n FROM products WHERE ${col}=$1`, [partyMatch[2]])
          if (Number(ref.n) > 0) fail(`لا يمكن الحذف: مرتبط بـ ${ref.n} منتج. انقل المنتجات أولًا.`, 409)
        }
        if (table === 'customers' || table === 'suppliers') {
          const [party] = await db.query(
            `SELECT balance FROM ${table} WHERE id = $1 AND organization_id = $2`,
            [partyMatch[2], orgId])
          if (Math.abs(Number(party?.balance || 0)) > 0.005)
            fail(table === 'customers'
              ? `لا يمكن حذف عميل عليه رصيد (${money(party.balance)}) — سدّد الرصيد أولًا`
              : `لا يمكن حذف مورد له رصيد (${money(party.balance)}) — سدّد الرصيد أولًا`, 409)
        }
        if (table === 'customers') {
          const [ref] = await db.query(`SELECT (SELECT COUNT(*)::int FROM sales WHERE customer_id=$1)+(SELECT COUNT(*)::int FROM customer_payments WHERE customer_id=$1)+(SELECT COUNT(*)::int FROM online_orders WHERE customer_id=$1) AS n`, [partyMatch[2]])
          if (Number(ref.n) > 0) fail('لا يمكن حذف عميل له فواتير أو مدفوعات أو طلبات متجر حتى لا تضيع السجلات.', 409)
        }
        if (table === 'suppliers') {
          const [ref] = await db.query(`SELECT (SELECT COUNT(*)::int FROM purchases WHERE supplier_id=$1)+(SELECT COUNT(*)::int FROM supplier_payments WHERE supplier_id=$1) AS n`, [partyMatch[2]])
          if (Number(ref.n) > 0) fail('لا يمكن حذف مورد له فواتير أو مدفوعات حتى لا تضيع السجلات.', 409)
        }
        await db.query(`DELETE FROM ${table} WHERE id = $1 AND organization_id = $2`, [partyMatch[2], orgId])
        return json({ ok: true })
      }
      const fields = table === 'categories' || table === 'brands'
        ? ['name'] : ['name', 'phone', 'address', 'notes']
      // One clean line per text field, bounded, type-checked: an object
      // name used to store «[object Object]» and a garbage phone («abc»)
      // silently nulled phone_normalized, splitting the customer's
      // identity so their next store order created a second customer.
      const cleanParty = (raw: unknown, label: string, max: number) => {
        if (raw === null) return null
        if (typeof raw !== 'string') fail(`${label} غير صحيح`)
        const text = raw.replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, ' ')
          .replace(/\s+/g, ' ').trim()
        if (text.length > max) fail(`${label} طويل زيادة — اختصره لـ${max} حرف أو أقل`)
        return text || null
      }
      const limits: Record<string, number> = { name: 200, phone: 30, address: 300, notes: 500 }
      const labels: Record<string, string> = { name: 'الاسم', phone: 'رقم التليفون', address: 'العنوان', notes: 'الملاحظات' }
      const cleaned: Record<string, string | null> = {}
      for (const f of fields) if (body[f] !== undefined)
        cleaned[f] = cleanParty(body[f], labels[f], limits[f])
      if (body.name !== undefined && !cleaned.name) fail('الاسم مطلوب')
      let phoneNormalized: string | null = null
      if(table==='customers'&&body.phone!==undefined){
        phoneNormalized=normalizePhone(cleaned.phone)
        if(cleaned.phone&&!phoneNormalized)fail('رقم التليفون غير صحيح')
        if(phoneNormalized){const dup=(await db.query('SELECT id,name FROM customers WHERE organization_id=$3 AND phone_normalized=$1 AND id<>$2',[phoneNormalized,partyMatch[2],orgId]))[0];if(dup)fail(`الرقم مسجل لعميل آخر: ${dup.name}`,409);cleaned.phone=phoneNormalized}
      }
      const sets: string[] = []; const vals: any[] = []
      if(table==='suppliers'&&body.phone!==undefined){
        // Normalize on store and refuse another supplier's number, the
        // same identity rule as supplier create (scenario5).
        const n=cleaned.phone?normalizePhone(cleaned.phone):null
        if(n){
          const others=await db.query('SELECT id,name,phone FROM suppliers WHERE organization_id=$1 AND id<>$2 AND phone IS NOT NULL',[orgId,partyMatch[2]])
          const dup=others.find((r:any)=>{try{return normalizePhone(r.phone)===n}catch{return false}})
          if(dup)fail(`الرقم مسجل لمورد آخر: ${dup.name}`,409)
          cleaned.phone=n
        }
      }
      for (const f of fields) if (body[f] !== undefined) { vals.push(cleaned[f]); sets.push(`${f} = $${vals.length}`) }
      if(table==='customers'&&body.phone!==undefined){vals.push(phoneNormalized);sets.push(`phone_normalized=$${vals.length}`)}
      if(table==='customers'&&body.marketingConsent!==undefined){const consent=body.marketingConsent===true;vals.push(consent);sets.push(`marketing_consent=$${vals.length}`);sets.push(consent?`consent_at=now(),consent_source='manager'`:`consent_at=NULL,consent_source=NULL`)}
      if (!sets.length) fail('لا توجد تعديلات')
      vals.push(partyMatch[2], orgId)
      const rows = await db.query(
        `UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND organization_id = $${vals.length} RETURNING *`, vals)
      if (!rows.length) fail('غير موجود', 404)
      return json({...aliasRow(rows[0]),marketingConsent:Boolean(rows[0].marketing_consent)})
    }
    const productMatch = p.match(/^\/products\/([0-9a-f-]{36})$/i)
    if (productMatch && method === 'DELETE') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return await db.tx(async (tx) => {
        const product=(await tx.query('SELECT id FROM products WHERE id=$1 AND organization_id=$2 FOR UPDATE',[productMatch[1],orgId]))[0]
        if (!product) fail('المنتج غير موجود',404)
        const [refs]=await tx.query(
          `SELECT
             (SELECT COALESCE(SUM(ABS(quantity)),0)::int FROM branch_inventory bi JOIN product_variants v ON v.id=bi.variant_id WHERE v.product_id=$1) AS stock,
             (SELECT COUNT(*)::int FROM sale_items si JOIN product_variants v ON v.id=si.variant_id WHERE v.product_id=$1) AS sales,
             (SELECT COUNT(*)::int FROM purchase_items pi JOIN product_variants v ON v.id=pi.variant_id WHERE v.product_id=$1) AS purchases,
             (SELECT COUNT(*)::int FROM stock_transfer_items ti JOIN product_variants v ON v.id=ti.variant_id WHERE v.product_id=$1) AS transfers,
             (SELECT COUNT(*)::int FROM online_order_items oi JOIN product_variants v ON v.id=oi.variant_id WHERE v.product_id=$1) AS online_orders,
             (SELECT COUNT(*)::int FROM sale_return_items sri JOIN product_variants v ON v.id=sri.variant_id WHERE v.product_id=$1)
             + (SELECT COUNT(*)::int FROM purchase_return_items pri JOIN product_variants v ON v.id=pri.variant_id WHERE v.product_id=$1) AS returns`,
          [productMatch[1]])
        // ABS: positive stock in one branch must not hide behind a
        // negative (offline-override) balance in another.
        if (Number(refs.stock)>0) fail('لا يمكن حذف منتج له مخزون. صفّر المخزون بالجرد أولًا أو أبقِ المنتج.',409)
        if (Number(refs.sales)>0 || Number(refs.purchases)>0 || Number(refs.transfers)>0
          || Number(refs.online_orders)>0 || Number(refs.returns)>0)
          fail('لا يمكن حذف منتج له سجلات (فواتير/تحويلات بين الفروع/طلبات متجر/مرتجعات) حتى لا تضيع السجلات.',409)
        await tx.query(`DELETE FROM warehouse_inventory WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id=$1)`,[productMatch[1]])
        await tx.query(`DELETE FROM warehouse_stocktake_items WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id=$1)`,[productMatch[1]])
        await tx.query(`DELETE FROM branch_inventory WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id=$1)`,[productMatch[1]])
        await tx.query(`DELETE FROM stock_movements WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id=$1)`,[productMatch[1]])
        await tx.query('DELETE FROM products WHERE id=$1 AND organization_id=$2',[productMatch[1],orgId])
        await audit(tx,user,'delete','product',productMatch[1],{})
        return json({ ok:true })
      })
    }
    if (productMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      await ensureSharedBarcodeSchema(db)
      return await db.tx(async (tx) => {
        if (isUuid(body.categoryId)) {
          const cat = await tx.query('SELECT 1 FROM categories WHERE id=$1 AND organization_id=$2', [body.categoryId, orgId])
          if (!cat.length) fail('التصنيف غير موجود في متجرك', 404)
        }
        if (isUuid(body.brandId)) {
          const brand = await tx.query('SELECT 1 FROM brands WHERE id=$1 AND organization_id=$2', [body.brandId, orgId])
          if (!brand.length) fail('الماركة غير موجودة في متجرك', 404)
        }
        const rows = await tx.query(
          `UPDATE products SET name = COALESCE($2, name), description = COALESCE($3, description),
             category_id = COALESCE($4, category_id), brand_id = $5, gender = COALESCE($6, gender),
             season = COALESCE($7, season), material = COALESCE($8, material), image=CASE WHEN $12 THEN $9 ELSE image END, online_visible=COALESCE($11, online_visible), updated_at = now()
           WHERE id = $1 AND organization_id = $10 RETURNING *`,
          [productMatch[1], body.name || null, body.description || null,
           isUuid(body.categoryId) ? body.categoryId : null,
           isUuid(body.brandId) ? body.brandId : null,
           body.gender || null, body.season || null, body.material || null, body.image === undefined ? null : validProductImage(body.image), orgId, typeof body.onlineVisible === 'boolean' ? body.onlineVisible : null, body.image !== undefined])
        if (!rows.length) fail('المنتج غير موجود', 404)
        const incoming = Array.isArray(body.variants) ? body.variants : null
        if (incoming) {
          if (!incoming.length) fail('يجب وجود مقاس/لون واحد على الأقل')
          const existing = await tx.query('SELECT id, barcode FROM product_variants WHERE product_id=$1 FOR UPDATE',[productMatch[1]])
          const keepIds = new Set(incoming.filter((v:any)=>isUuid(v.id)).map((v:any)=>v.id))
          for (const old of existing) {
            if (keepIds.has(old.id)) continue
            const [refs]=await tx.query(
              `SELECT COALESCE((SELECT SUM(ABS(quantity)) FROM branch_inventory WHERE variant_id=$1),0)::int AS stock,
                 (SELECT COUNT(*)::int FROM sale_items WHERE variant_id=$1) AS sales,
                 (SELECT COUNT(*)::int FROM purchase_items WHERE variant_id=$1) AS purchases,
                 (SELECT COUNT(*)::int FROM stock_transfer_items WHERE variant_id=$1) AS transfers,
                 (SELECT COUNT(*)::int FROM online_order_items WHERE variant_id=$1) AS online_orders,
                 (SELECT COUNT(*)::int FROM sale_return_items WHERE variant_id=$1)
                 + (SELECT COUNT(*)::int FROM purchase_return_items WHERE variant_id=$1) AS returns`,[old.id])
            if (Number(refs.stock)>0) fail('لا يمكن حذف مقاس/لون له مخزون. صفّر مخزونه بالجرد أولًا.',409)
            if (Number(refs.sales)>0 || Number(refs.purchases)>0 || Number(refs.transfers)>0
              || Number(refs.online_orders)>0 || Number(refs.returns)>0)
              fail('لا يمكن حذف مقاس/لون له سجلات (فواتير/تحويلات/طلبات متجر/مرتجعات) حتى لا تضيع السجلات.',409)
            await tx.query('DELETE FROM warehouse_inventory WHERE variant_id=$1',[old.id])
            await tx.query('DELETE FROM warehouse_stocktake_items WHERE variant_id=$1',[old.id])
            await tx.query('DELETE FROM branch_inventory WHERE variant_id=$1',[old.id])
            await tx.query('DELETE FROM stock_movements WHERE variant_id=$1',[old.id])
            await tx.query('DELETE FROM product_variants WHERE id=$1',[old.id])
          }
          // Two-phase barcode update: park every kept variant on a temp
          // code first so swapping two barcodes in one save cannot hit a
          // uniqueness clash halfway and roll the whole edit back.
          for (const old of existing) {
            if (!keepIds.has(old.id)) continue
            await tx.query('UPDATE product_variants SET barcode=$2 WHERE id=$1',
              [old.id, `__tmp__${old.id}`])
          }
          for (const v of incoming) {
            // A blank barcode on an existing variant keeps its printed
            // label alive; «توليد جديد» (regenerateBarcode) is explicit.
            const priorVariant = isUuid(v.id) ? existing.find((old: any) => old.id === v.id) : null
            const barcodeValue = v.regenerateBarcode === true
              ? await internalBarcode(tx, orgId)
              : canonicalBarcode(v.barcode) || (priorVariant ? canonicalBarcode(priorVariant.barcode) : '')
                || await internalBarcode(tx, orgId)
            await assertBarcodeShareable(tx, orgId, barcodeValue, productMatch[1])
            const common=[v.size||null,v.color||null,v.material||null,
              strictPrice(v.costPrice,'سعر التكلفة',0),strictPrice(v.sellPrice,'سعر البيع',0),
              strictInt(v.minQuantity,'حد التنبيه',{min:0,fallback:5}),
              strictInt(v.reorderQty,'كمية إعادة الطلب',{min:0,fallback:10}),
              barcodeValue,v.baseUnit||'piece',v.purchaseUnit||'piece',
              strictInt(v.purchaseUnitFactor,'معامل الشراء',{min:1,fallback:1}),v.saleUnit||'piece',
              strictInt(v.saleUnitFactor,'معامل البيع',{min:1,fallback:1}),
              v.quarterDozenPrice==null||v.quarterDozenPrice==='' ? null:strictPrice(v.quarterDozenPrice,'سعر ربع الدستة'),
              v.halfDozenPrice==null||v.halfDozenPrice==='' ? null:strictPrice(v.halfDozenPrice,'سعر نصف الدستة'),
              v.dozenPrice==null||v.dozenPrice==='' ? null:strictPrice(v.dozenPrice,'سعر الدستة')]
            if (isUuid(v.id)) {
              const upd=await tx.query(
                `UPDATE product_variants SET size=$2,color=$3,material=$4,cost_price=$5,sell_price=$6,
                   min_quantity=$7,reorder_qty=$8,barcode=$9,base_unit=$10,purchase_unit=$11,
                   purchase_unit_factor=$12,sale_unit=$13,sale_unit_factor=$14,
                   quarter_dozen_price=$15,half_dozen_price=$16,dozen_price=$17,updated_at=now()
                 WHERE id=$1 AND product_id=$18 RETURNING id`,[v.id,...common,productMatch[1]])
              if (!upd.length) fail('مقاس/لون غير تابع لهذا المنتج',400)
            } else {
              const sku=String(v.sku||'').trim()||`TAYBA-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2,7).toUpperCase()}`
              const variant=(await tx.query(
                `INSERT INTO product_variants(organization_id,product_id,sku,size,color,material,cost_price,sell_price,min_quantity,reorder_qty,barcode,
                   base_unit,purchase_unit,purchase_unit_factor,sale_unit,sale_unit_factor,quarter_dozen_price,half_dozen_price,dozen_price)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
                [orgId,productMatch[1],sku,...common]))[0]
              const qty=strictInt(v.quantity,'الكمية الافتتاحية',{min:0,fallback:0})
              const wh=await resolveWarehouse(tx,orgId,branchId!,v.warehouseId ?? body.warehouseId,{actor:user})
              await adjustWarehouseStock(tx,{branchId:branchId!,warehouseId:wh.id,variantId:variant.id,delta:qty})
              if (qty>0) await stockMovement(tx,{orgId,branchId:branchId!,warehouseId:wh.id,
                variantId:variant.id,type:'OPENING_STOCK',quantity:qty,
                referenceType:'product',userId:user.id})
            }
          }
        }
        await audit(tx,user,'update','product',productMatch[1],{name:rows[0].name})
        return json(aliasRow(rows[0]))
      })
    }

    // ---- missing UI endpoints: voids, payments list, reports, users ----
    const purchaseMatch = p.match(/^\/purchases\/([0-9a-f-]{36})$/i)
    if (purchaseMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      // Any PATCH used to void the invoice (a notes-only edit cancelled
      // the purchase and pulled its stock). Voiding requires the explicit
      // action the UI sends; a notes-only PATCH edits notes; anything
      // else is refused, mirroring the local purchase route.
      if (body.action !== 'void') {
        if (typeof body.notes === 'string' && body.action === undefined) {
          const rows = await db.query(
            'UPDATE purchases SET notes = $2 WHERE id = $1 AND organization_id = $3 RETURNING *',
            [purchaseMatch[1], body.notes.slice(0, 1000) || null, orgId])
          if (!rows.length) fail('فاتورة الشراء غير موجودة', 404)
          return json(aliasRow(rows[0]))
        }
        fail('إجراء غير معروف — إلغاء الفاتورة يحتاج action: void')
      }
      return await db.tx(async (tx) => {
        const pu = (await tx.query('SELECT * FROM purchases WHERE id=$1 AND organization_id=$2 FOR UPDATE', [purchaseMatch[1], orgId]))[0]
        if (!pu) fail('فاتورة الشراء غير موجودة', 404)
        if (pu.status === 'voided') fail('الفاتورة ملغاة بالفعل', 409)
        if (pu.status === 'draft') {
          // A reorder draft never added stock, cost, supplier balance or
          // payments — cancelling it must not pull inventory back out.
          const rows = await tx.query(
            "UPDATE purchases SET status='voided', paid=0, notes=COALESCE(notes || ' | ', '') || $2 WHERE id=$1 RETURNING *",
            [pu.id, String(body.voidReason || 'إلغاء مسودة إعادة شراء')])
          await audit(tx, user, 'void', 'purchase_draft', pu.id, { draft: true })
          return json({ ...aliasRow(rows[0]), draft: true, reversedPayments: 0, cashRefund: 0 })
        }
        const [retCount] = await tx.query(
          `SELECT COUNT(*)::int AS n FROM purchase_returns WHERE purchase_id=$1 AND status='completed'`, [pu.id])
        if (Number(retCount.n) > 0)
          fail('لا يمكن إلغاء فاتورة لها مرتجعات شراء مسجلة حتى لا يتضاعف المخزون والفلوس. عالج المرتجع أولًا.', 409)
        const its = await tx.query('SELECT * FROM purchase_items WHERE purchase_id=$1', [pu.id])
        // Aggregate cost reversal per variant: duplicate lines of one
        // variant reversed one-by-one rounded the average mid-way and
        // restored a cost a piastre off the true prior cost.
        const voidCostByVariant = new Map<string, { qty: number, value: number }>()
        for (const i of its) {
          const whId = i.warehouse_id
            || (await branchWarehouse(tx, orgId, pu.branch_id, { actor: user })).id
          await assertWarehouseAccess(tx, user, whId)
          try {
            await adjustWarehouseStock(tx, { branchId: pu.branch_id, warehouseId: whId,
              variantId: i.variant_id, delta: -Number(i.quantity) })
          } catch (e: any) {
            if (e instanceof HttpError && e.status === 409)
              fail('لا يمكن الإلغاء: جزء من الكمية اتباع بالفعل من مخزنه', 409)
            throw e
          }
          await stockMovement(tx, { orgId, branchId: pu.branch_id, warehouseId: whId,
            variantId: i.variant_id, type: 'PURCHASE_RETURN',
            quantity: -Number(i.quantity), referenceType: 'purchase',
            referenceId: pu.id, userId: user.id, unitCost: cost4(i.unit_cost) })
          const agg = voidCostByVariant.get(i.variant_id) || { qty: 0, value: 0 }
          agg.qty += Number(i.quantity)
          agg.value += Number(i.quantity) * Number(i.unit_cost)
          voidCostByVariant.set(i.variant_id, agg)
        }
        for (const [variantId, agg] of voidCostByVariant)
          await reverseAverageCost(tx, orgId, variantId, agg.qty,
            agg.qty ? agg.value / agg.qty : 0, agg.value)
        // Every payment that settled this invoice — the initial one and
        // later independent payments allocated to it — is reversed, never
        // deleted, and cash comes back through the treasury/drawer. The
        // supplier balance only loses the still-unpaid remainder, so a
        // fully-paid credit invoice voids to exactly zero, not negative.
        const allocated = await tx.query(
          `SELECT a.amount AS allocated_amount, sp.*
           FROM supplier_payment_allocations a
           JOIN supplier_payments sp ON sp.id = a.supplier_payment_id
           WHERE a.purchase_id = $1 AND sp.status = 'completed'
           ORDER BY sp.created_at FOR UPDATE OF sp`, [pu.id])
        const allocatedTotal = money(allocated.reduce(
          (sum: number, r: any) => sum + Number(r.allocated_amount || 0), 0))
        const settled = money(Math.max(Number(pu.paid || 0), allocatedTotal))
        const due = money(Math.max(0, Number(pu.total) - Number(pu.returned_amount || 0) - settled))
        if (due > 0) await tx.query(
          'UPDATE suppliers SET balance = balance - $2, updated_at = now() WHERE id=$1 AND organization_id=$3',
          [pu.supplier_id, due, orgId])
        const cashRefund = money(allocated
          .filter((r: any) => r.method === 'cash')
          .reduce((sum: number, r: any) => sum + Number(r.allocated_amount || 0), 0))
        const openSession = cashRefund > 0
          ? (await tx.query(
              `SELECT id FROM register_sessions WHERE user_id=$1 AND branch_id=$2 AND status='open' FOR UPDATE`,
              [user.id, pu.branch_id]))[0]
          : null
        const voidNote = String(body.voidReason || 'إلغاء فاتورة شراء')
        for (const pay of allocated) {
          const allocAmount = money(pay.allocated_amount)
          const fullyAllocatedHere = money(pay.amount) <= allocAmount + 0.005
          if (fullyAllocatedHere) {
            await tx.query(
              `UPDATE supplier_payments SET status='reversed', reversed_at=now(), reversal_reason=$2
               WHERE id=$1`, [pay.id, `إلغاء فاتورة شراء ${pu.invoice_no}`])
          } else {
            // Payment also settled other invoices: shrink it to the part
            // that stays valid and keep the allocation history truthful.
            await tx.query('UPDATE supplier_payments SET amount = amount - $2 WHERE id=$1',
              [pay.id, allocAmount])
          }
          await tx.query(
            'DELETE FROM supplier_payment_allocations WHERE supplier_payment_id=$1 AND purchase_id=$2',
            [pay.id, pu.id])
          if (pay.method === 'cash' && allocAmount > 0) await treasuryEntry(tx, {
            orgId, branchId: pu.branch_id, sessionId: openSession?.id || null, userId: user.id,
            type: 'PURCHASE_VOID_REFUND', refType: 'purchase', refId: pu.id,
            amountIn: allocAmount, note: `استرداد إلغاء فاتورة شراء ${pu.invoice_no}` })
        }
        const rows = await tx.query(
          "UPDATE purchases SET status='voided', paid=0, notes=COALESCE(notes || ' | ', '') || $2 WHERE id=$1 RETURNING *",
          [pu.id, voidNote])
        await audit(tx, user, 'void', 'purchase', pu.id, { settled, due, cashRefund })
        return json({ ...aliasRow(rows[0]), reversedPayments: allocated.length, cashRefund })
      })
    }
    // Partial purchase return: return some units of a purchase invoice.
    // Value credited is the payable share (net of invoice discount, plus
    // its tax share); stock and average cost reverse at effective cost.
    if (p === '/purchase-returns' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const rows = await db.query(
        `SELECT pr.*, pu.invoice_no, s.name AS supplier_name FROM purchase_returns pr
         JOIN purchases pu ON pu.id = pr.purchase_id
         LEFT JOIN suppliers s ON s.id = pr.supplier_id
         WHERE pr.organization_id = $1 ORDER BY pr.created_at DESC LIMIT 200`, [orgId])
      return json({ items: rows.map((r: any) => ({ ...aliasRow(r), total: money(r.total),
        invoiceNo: r.invoice_no, supplierName: r.supplier_name })), total: rows.length })
    }
    if (p === '/purchase-returns' && method === 'POST') {
      if (!isManager) fail('مرتجعات الشراء للمدير فقط', 403)
      const bad = needBranch(); if (bad) return bad
      if (!isUuid(body.purchaseId)) fail('فاتورة الشراء مطلوبة')
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('لا توجد أصناف مرتجعة')
      const refundMethod = ['cash', 'card', 'transfer', 'credit'].includes(body.refundMethod)
        ? body.refundMethod : 'credit'
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      // Validate strictly up front: null items used to 500 and boolean/array
      // quantities coerced through Number() into real returned stock.
      const requested = items.map((raw: any) => {
        const it = raw && typeof raw === 'object' ? raw : {}
        if (!isUuid(it.purchaseItemId) && !isUuid(it.variantId)) fail('بند مرتجع غير صالح')
        assertPieceOnly(it, 'كمية مرتجع الشراء')
        return {
          purchaseItemId: isUuid(it.purchaseItemId) ? String(it.purchaseItemId).toLowerCase() : null,
          variantId: isUuid(it.variantId) ? String(it.variantId).toLowerCase() : null,
          qty: strictInt(it.quantity, 'كمية مرتجع الشراء', { min: 1 }),
        }
      })
      return await db.tx(async (tx) => {
        const prevReturn = async () => {
          if (!idempotencyKey) return null
          const prev = await tx.query(
            'SELECT * FROM purchase_returns WHERE organization_id=$1 AND idempotency_key=$2',
            [orgId, idempotencyKey])
          if (!prev.length) return null
          // Same key must mean same return (invoice, method, quantities per
          // variant); a different payload used to answer duplicate-success
          // while nothing was returned.
          const prevItems = await tx.query(
            'SELECT variant_id, quantity FROM purchase_return_items WHERE purchase_return_id=$1',
            [prev[0].id])
          const sumByVariant = (rows: Array<{ variantId: string; qty: number }>) => {
            const map = new Map<string, number>()
            for (const r of rows) map.set(r.variantId, (map.get(r.variantId) || 0) + r.qty)
            return [...map.entries()].map(([v, q]) => `${v}:${q}`).sort()
          }
          const requestedByVariant: Array<{ variantId: string; qty: number }> = []
          for (const r of requested) {
            let vid = r.variantId
            if (!vid && r.purchaseItemId) {
              const row = (await tx.query(
                'SELECT variant_id FROM purchase_items WHERE id=$1 AND purchase_id=$2',
                [r.purchaseItemId, body.purchaseId]))[0]
              vid = row ? String(row.variant_id).toLowerCase() : 'missing'
            }
            requestedByVariant.push({ variantId: vid!, qty: r.qty })
          }
          const prevLines = sumByVariant(prevItems.map((r: any) => ({
            variantId: String(r.variant_id).toLowerCase(), qty: Number(r.quantity) })))
          const reqLines = sumByVariant(requestedByVariant)
          const samePayload = String(prev[0].purchase_id).toLowerCase()
              === String(body.purchaseId).toLowerCase()
            && prev[0].refund_method === refundMethod
            && prevLines.length === reqLines.length
            && reqLines.every((line, idx) => line === prevLines[idx])
          if (!samePayload)
            throw new HttpError('مفتاح مرتجع الشراء ده مستخدم لمرتجع مختلف — حدّث الصفحة ونفّذ المرتجع من جديد',
              409, { code: 'IDEMPOTENCY_KEY_REUSED' })
          return json({ ...aliasRow(prev[0]), total: money(prev[0].total), duplicate: true })
        }
        const dup = await prevReturn()
        if (dup) return dup
        const pu = (await tx.query(
          'SELECT * FROM purchases WHERE id=$1 AND organization_id=$2 FOR UPDATE',
          [body.purchaseId, orgId]))[0]
        // Re-check under the purchase lock (same-key twin committed
        // while this tx waited): duplicate, not a unique-violation 409.
        const dupAfterLock = await prevReturn()
        if (dupAfterLock) return dupAfterLock
        if (!pu) fail('فاتورة الشراء غير موجودة', 404)
        if (pu.status !== 'completed') fail('لا يمكن إرجاع فاتورة ملغاة', 409)
        if (pu.branch_id !== branchId) {
          const [invBranch] = await tx.query('SELECT name FROM branches WHERE id=$1', [pu.branch_id])
          fail(`مرتجع الشراء يتعمل من فرع الفاتورة (${invBranch?.name || 'فرع آخر'}) فقط — بدّل الفرع من فوق لفرع الفاتورة، ولو البضاعة في فرع تاني حوّلها لفرع الفاتورة الأول وبعدين اعمل المرتجع`, 409)
        }
        if (body.supplierId && body.supplierId !== pu.supplier_id)
          fail('المورد لا يطابق فاتورة الشراء')
        // Allocate every requested piece against the invoice's own lines.
        // The same line addressed once by purchaseItemId and once by
        // variantId used to pass the per-line cap twice and return double
        // the bought quantity; a variant-addressed return also stopped at
        // the first of several duplicate lines. Allocation tracks what is
        // left per line (bought − already returned − allocated here), and
        // a variant return spans its lines oldest-first.
        const purchaseItems = await tx.query(
          'SELECT * FROM purchase_items WHERE purchase_id=$1 ORDER BY ctid', [pu.id])
        const alreadyRows = await tx.query(
          `SELECT pri.purchase_item_id, COALESCE(SUM(pri.quantity),0)::int AS q
           FROM purchase_return_items pri
           JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
           WHERE pr.purchase_id=$1 AND pr.status='completed'
           GROUP BY pri.purchase_item_id`, [pu.id])
        const leftByItem = new Map<string, number>(purchaseItems.map((item: any) => [
          String(item.id).toLowerCase(),
          Number(item.quantity)
            - Number(alreadyRows.find((r: any) =>
                String(r.purchase_item_id).toLowerCase() === String(item.id).toLowerCase())?.q || 0),
        ]))
        // Payable share factor: (subtotal - discount + tax) / subtotal.
        const payableFactor = Number(pu.subtotal) > 0 ? Number(pu.total) / Number(pu.subtotal) : 1
        const taxFactor = Number(pu.subtotal) > 0 ? Number(pu.tax_amount || 0) / Number(pu.subtotal) : 0
        let total = 0, taxTotal = 0
        const lines: any[] = []
        for (const r of requested) {
          const candidates = r.purchaseItemId
            ? purchaseItems.filter((item: any) =>
                String(item.id).toLowerCase() === r.purchaseItemId
                && (!r.variantId || String(item.variant_id).toLowerCase() === r.variantId))
            : purchaseItems.filter((item: any) =>
                String(item.variant_id).toLowerCase() === r.variantId)
          if (!candidates.length) fail('البند لا ينتمي لفاتورة الشراء', 404)
          let remaining = r.qty
          for (const item of candidates) {
            if (remaining <= 0) break
            const left = leftByItem.get(String(item.id).toLowerCase()) || 0
            const take = Math.min(left, remaining)
            if (take <= 0) continue
            leftByItem.set(String(item.id).toLowerCase(), left - take)
            remaining -= take
            const grossShare = money(Number(item.gross_unit_cost ?? item.unit_cost) * take)
            const lineTotal = money(grossShare * payableFactor)
            total = money(total + lineTotal)
            taxTotal = money(taxTotal + grossShare * taxFactor)
            lines.push({ item, qty: take, lineTotal })
          }
          if (remaining > 0) fail('كمية المرتجع تتجاوز الكمية المشتراة', 409)
        }
        // Slice-by-slice rounding must never credit more than the invoice
        // still owes back, and the return that completes the invoice
        // settles the exact remainder: 3 @ 33.33 + 14% tax returned one
        // by one credited 38.00 x3 = 114.00 against a 113.99 invoice,
        // leaving a phantom piastre of supplier credit (and the mirror
        // case stranded a piastre owed for goods already returned).
        const remainingPayable = money(Math.max(0,
          Number(pu.total) - Number(pu.returned_amount || 0)))
        const completesInvoice = [...leftByItem.values()].every((left) => left <= 0)
        const exactTotal = completesInvoice ? remainingPayable
          : Math.min(total, remainingPayable)
        if (exactTotal !== total && lines.length) {
          lines[lines.length - 1].lineTotal = money(
            lines[lines.length - 1].lineTotal + (exactTotal - total))
          total = exactTotal
        }
        if (completesInvoice) {
          const [priorTax] = await tx.query(
            `SELECT COALESCE(SUM(tax_amount),0) AS tax FROM purchase_returns
             WHERE purchase_id=$1 AND status='completed'`, [pu.id])
          taxTotal = money(Math.max(0, Number(pu.tax_amount || 0) - Number(priorTax?.tax || 0)))
        }
        // Deduct from the warehouse each purchase line landed in.
        for (const l of lines) {
          l.warehouseId = l.item.warehouse_id
            || (await branchWarehouse(tx, orgId, pu.branch_id, { actor: user })).id
          await assertWarehouseAccess(tx, user, l.warehouseId)
          try {
            await adjustWarehouseStock(tx, { branchId: pu.branch_id,
              warehouseId: l.warehouseId, variantId: l.item.variant_id, delta: -l.qty })
          } catch (e: any) {
            if (e instanceof HttpError && e.status === 409)
              fail('المخزون في مخزن الفاتورة لا يكفي لمرتجع الشراء — لو البضاعة اتنقلت لمخزن تاني حوّلها لمخزن الفاتورة الأول وبعدين اعمل المرتجع', 409)
            throw e
          }
        }
        const branch = (await tx.query('SELECT code FROM branches WHERE id=$1', [pu.branch_id]))[0]
        const returnNo = await nextInvoiceNo(tx, pu.branch_id, branch?.code || 'MAIN', 'purchase_return', 'PR')
        // FOR UPDATE serializes with shift close: a cash refund racing
        // the close either lands inside the expected-cash math or finds
        // no open drawer and falls back to treasury, never into a
        // drawer whose expected_cash was already frozen.
        const openSession = refundMethod === 'cash'
          ? (await tx.query(
              `SELECT id FROM register_sessions WHERE user_id=$1 AND branch_id=$2 AND status='open' FOR UPDATE`,
              [user.id, pu.branch_id]))[0]
          : null
        const stillOwedEarly = money(Math.max(0,
          Number(pu.total) - Number(pu.returned_amount || 0) - Number(pu.paid || 0)))
        const refundAmount = refundMethod === 'credit'
          ? 0 : money(Math.max(0, total - Math.min(total, stillOwedEarly)))
        const ret = (await tx.query(
          `INSERT INTO purchase_returns(organization_id, branch_id, return_no, purchase_id, supplier_id,
             total, tax_amount, refund_method, refund_amount, reason, notes, status, idempotency_key, user_id, register_session_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'completed',$12,$13,$14) RETURNING *`,
          [orgId, pu.branch_id, returnNo, pu.id, pu.supplier_id, total, taxTotal, refundMethod,
           refundAmount, body.reason || null, body.notes || null, idempotencyKey, user.id,
           openSession?.id || null]))[0]
        // Aggregate cost reversal per variant (duplicate lines reversed
        // one-by-one drifted the restored average by a piastre).
        const returnCostByVariant = new Map<string, { qty: number, value: number }>()
        for (const l of lines) {
          await tx.query(
            `INSERT INTO purchase_return_items(purchase_return_id, purchase_item_id, variant_id, warehouse_id, quantity, unit_cost, total)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [ret.id, l.item.id, l.item.variant_id, l.warehouseId, l.qty, cost4(l.item.unit_cost), l.lineTotal])
          await stockMovement(tx, { orgId, branchId: pu.branch_id,
            warehouseId: l.warehouseId, variantId: l.item.variant_id,
            type: 'PURCHASE_RETURN', quantity: -l.qty,
            referenceType: 'purchase_return', referenceId: ret.id,
            userId: user.id, unitCost: cost4(l.item.unit_cost) })
          const agg = returnCostByVariant.get(l.item.variant_id) || { qty: 0, value: 0 }
          agg.qty += l.qty
          agg.value += l.qty * Number(l.item.unit_cost)
          returnCostByVariant.set(l.item.variant_id, agg)
        }
        for (const [variantId, agg] of returnCostByVariant)
          await reverseAverageCost(tx, orgId, variantId, agg.qty,
            agg.qty ? agg.value / agg.qty : 0, agg.value)
        await tx.query(
          'UPDATE purchases SET returned_amount = COALESCE(returned_amount,0) + $2 WHERE id=$1',
          [pu.id, total])
        // The return first offsets what is still owed on this invoice;
        // only the excess (already-paid part) comes back as cash/credit.
        const stillOwed = money(Math.max(0,
          Number(pu.total) - Number(pu.returned_amount || 0) - Number(pu.paid || 0)))
        const offset = money(Math.min(total, stillOwed))
        const excess = money(total - offset)
        if (offset > 0 || refundMethod === 'credit') await tx.query(
          'UPDATE suppliers SET balance = balance - $2, updated_at = now() WHERE id=$1 AND organization_id=$3',
          [pu.supplier_id, money(offset + (refundMethod === 'credit' ? excess : 0)), orgId])
        if (refundAmount > 0 && refundMethod === 'cash') await treasuryEntry(tx, {
          orgId, branchId: pu.branch_id, sessionId: openSession?.id || null, userId: user.id,
          type: 'PURCHASE_RETURN', refType: 'purchase_return', refId: ret.id,
          amountIn: refundAmount, note: `رد نقدي من المورد — مرتجع ${returnNo}` })
        await audit(tx, user, 'create', 'purchase_return', ret.id, { returnNo, total })
        return json({ ...aliasRow(ret), total, taxAmount: taxTotal, refundMethod,
          items: lines.map(l => ({ purchaseItemId: l.item.id, variantId: l.item.variant_id,
            quantity: l.qty, total: l.lineTotal })) }, 201)
      })
    }
    if (saleMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      return await db.tx(async (tx) => {
        const sale = (await tx.query('SELECT * FROM sales WHERE id=$1 AND organization_id=$2 FOR UPDATE', [saleMatch[1], orgId]))[0]
        if (!sale) fail('الفاتورة غير موجودة', 404)
        if (sale.online_order_id && (body.status === 'voided' || body.action === 'void' || body.action === 'edit'))
          fail(ONLINE_SALE_GUARD, 409)
        const [retCount] = await tx.query(`SELECT COUNT(*)::int AS n FROM sale_returns WHERE sale_id=$1 AND status='completed'`, [sale.id])
        if (body.status === 'voided' || body.action === 'void') {
          let voidSettlement: any = null
          if (sale.status === 'voided') fail('الفاتورة ملغاة بالفعل', 409)
          if (Number(retCount.n) > 0) fail('لا يمكن إلغاء فاتورة لها مرتجعات مسجلة حتى لا يتضاعف المخزون والفلوس. عالج المرتجع أولًا.', 409)
          if (sale.status === 'completed') {
            const its = await tx.query('SELECT * FROM sale_items WHERE sale_id=$1', [sale.id])
            for (const i of its) {
              const whId = i.warehouse_id
                || (await branchWarehouse(tx, orgId, sale.branch_id, { actor: user })).id
              await assertWarehouseAccess(tx, user, whId)
              await adjustWarehouseStock(tx, { branchId: sale.branch_id,
                warehouseId: whId, variantId: i.variant_id, delta: Number(i.quantity) })
              await stockMovement(tx, { orgId, branchId: sale.branch_id,
                warehouseId: whId, variantId: i.variant_id, type: 'SALE_RETURN',
                quantity: Number(i.quantity), referenceType: 'sale',
                referenceId: sale.id, userId: user.id, unitCost: cost4(i.unit_cost) })
            }
            // Settlement: refund everything actually collected toward this
            // invoice — the initial tender plus later customer payments
            // allocated to it — and take only the still-unpaid remainder
            // off the customer balance. The old math subtracted the full
            // original receivable even after the customer had paid it
            // down, trapping a negative balance that could never be
            // refunded. Later payments are reversed (never deleted),
            // mirroring purchase void.
            const allocated = await tx.query(
              `SELECT a.amount AS allocated_amount, cp.*
               FROM customer_payment_allocations a
               JOIN customer_payments cp ON cp.id = a.customer_payment_id
               WHERE a.sale_id = $1 AND cp.status = 'completed'
               ORDER BY cp.created_at FOR UPDATE OF cp`, [sale.id])
            const allocatedTotal = money(allocated.reduce(
              (sum: number, r: any) => sum + Number(r.allocated_amount || 0), 0))
            const initialPaid = money(Math.min(Number(sale.paid || 0), Number(sale.total)))
            const collected = money(initialPaid + allocatedTotal)
            const stillOwed = money(Math.max(0, Number(sale.total) - collected))
            if (sale.customer_id && stillOwed > 0) await tx.query(
              'UPDATE customers SET balance = balance - $2, updated_at = now() WHERE id=$1 AND organization_id=$3',
              [sale.customer_id, stillOwed, orgId])
            const voidAllocations = await salePaymentsOf(tx, sale.id)
            const refundByMethod: Record<string, number> = {}
            const addRefund = (method: string, amount: number) => {
              if (amount > 0) refundByMethod[method] = money((refundByMethod[method] || 0) + amount)
            }
            if (voidAllocations.length)
              for (const a of voidAllocations) addRefund(a.method, a.amount)
            else if (initialPaid > 0 && sale.payment_method !== 'credit')
              addRefund(sale.payment_method || 'cash', initialPaid)
            for (const pay of allocated) addRefund(pay.method, money(pay.allocated_amount))
            const voidCash = refundByMethod.cash || 0
            if (voidCash > 0) {
              const open = (await tx.query(`SELECT id FROM register_sessions WHERE user_id=$1 AND branch_id=$2 AND status='open' FOR UPDATE`, [user.id, sale.branch_id]))[0]
              if (!open) fail('افتح وردية أولًا لتسجيل رد النقد للعميل من الدرج الحالي', 409)
              await tx.query(
                `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_out, note, account)
                 VALUES ($1,$2,$3,$4,'SALE_VOID','sale',$5,$6,$7,'drawer')`,
                [orgId, sale.branch_id, open.id, user.id, sale.id, voidCash,
                 `رد نقدي للعميل — إلغاء فاتورة ${sale.invoice_no}`])
            }
            for (const pay of allocated) {
              const allocAmount = money(pay.allocated_amount)
              if (money(pay.amount) <= allocAmount + 0.005) {
                await tx.query(
                  `UPDATE customer_payments SET status='reversed', reversed_at=now(), reversal_reason=$2
                   WHERE id=$1`, [pay.id, `إلغاء فاتورة بيع ${sale.invoice_no}`])
              } else {
                await tx.query('UPDATE customer_payments SET amount = amount - $2 WHERE id=$1',
                  [pay.id, allocAmount])
              }
              await tx.query(
                'DELETE FROM customer_payment_allocations WHERE customer_payment_id=$1 AND sale_id=$2',
                [pay.id, sale.id])
            }
            voidSettlement = { collected, stillOwed, refundByMethod,
              refundTotal: money(Object.values(refundByMethod).reduce((a, b) => a + b, 0)),
              reversedPayments: allocated.length }
          }
          const rows = await tx.query(
            "UPDATE sales SET status='voided', void_reason=$2 WHERE id=$1 RETURNING *",
            [sale.id, body.voidReason || body.reason || null])
          await audit(tx, user, 'void', 'sale', sale.id, voidSettlement || {})
          return json({ ...aliasRow(rows[0]), settlement: voidSettlement })
        }
        if (body.action === 'edit') {
          if (sale.status !== 'completed') fail('يمكن تعديل الفواتير المكتملة فقط', 409)
          if (Number(retCount.n) > 0) fail('لا يمكن تعديل فاتورة لها مرتجعات مسجلة', 409)
          const [allocCount] = await tx.query(
            `SELECT COUNT(*)::int AS n FROM customer_payment_allocations a
             JOIN customer_payments cp ON cp.id = a.customer_payment_id
             WHERE a.sale_id = $1 AND cp.status = 'completed'`, [sale.id])
          if (Number(allocCount.n) > 0)
            fail('الفاتورة عليها دفعات لاحقة مسجلة من العميل — إلغِ الفاتورة بتسويتها أو عالج الدفعات أولًا قبل التعديل', 409)
          const oldItems = await tx.query('SELECT * FROM sale_items WHERE sale_id=$1', [sale.id])
          const rawItems = Array.isArray(body.items) && body.items.length ? body.items
            : oldItems.map((i:any)=>({ variantId:i.variant_id, quantity:Number(i.quantity), price:Number(i.unit_price) }))
          // validate + price lines first (manager-entered prices, must be >=0)
          let subtotal = 0; const lines:any[] = []
          const mergedQty = new Map<string, number>()
          for (const raw of rawItems) {
            if (!raw || typeof raw !== 'object') fail('بند تعديل غير صالح')
            mergedQty.set(raw.variantId, (mergedQty.get(raw.variantId)||0) + Math.trunc(Number(raw.quantity)||0))
          }
          // An unchanged line keeps its stored exact total and unit: a
          // dozen at 100 stores unit_price 8.33, and recomputing
          // 8.33 x 12 turned a no-change edit into 99.96, dozen unit lost.
          const unmatchedOld = [...oldItems]
          for (const raw of rawItems) {
            const qty = strictInt(raw.quantity, 'كمية التعديل', { min: 1 })
            // A missing price used to price the line at 0 (free) and a
            // boolean at 1; the editor always sends a price, require it.
            const price = strictPrice(raw.price, 'سعر التعديل')
            if (!isUuid(raw.variantId)) fail('بند تعديل غير صالح')
            const v = (await tx.query(`SELECT v.*, pr.name AS product_name, COALESCE(bi.quantity,0) AS stock FROM product_variants v JOIN products pr ON pr.id=v.product_id LEFT JOIN branch_inventory bi ON bi.variant_id=v.id AND bi.branch_id=$2 WHERE v.id=$1 AND v.organization_id=$3`, [raw.variantId, sale.branch_id, orgId]))[0]
            if (!v) fail('صنف غير موجود في متجرك', 404)
            const oldQty = oldItems.filter((i:any)=>i.variant_id===raw.variantId).reduce((a:number,i:any)=>a+Number(i.quantity),0)
            if (Number(v.stock) + oldQty < (mergedQty.get(raw.variantId)||0)) fail(`المخزون لا يكفي للصنف ${v.sku}`, 409)
            const matchIdx = unmatchedOld.findIndex((i:any) =>
              i.variant_id === raw.variantId && Number(i.quantity) === qty &&
              toCents(i.unit_price) === toCents(price))
            const matched = matchIdx >= 0 ? unmatchedOld.splice(matchIdx, 1)[0] : null
            const total = matched ? money(matched.total) : money(price * qty)
            subtotal = money(subtotal + total)
            lines.push({ variantId: raw.variantId, qty, price,
              warehouseId: isUuid(raw.warehouseId) ? raw.warehouseId
                : (matched?.warehouse_id || null),
              cost: matched ? cost4(matched.unit_cost) : cost4(v.cost_price), total,
              unit: matched ? (matched.unit || 'piece') : 'piece',
              factor: matched ? Math.max(1, Math.trunc(Number(matched.unit_factor) || 1)) : 1 })
          }
          if (body.discount != null && typeof body.discount !== 'number' && typeof body.discount !== 'string')
            fail('خصم غير صالح')
          if (body.discount != null && !isExactCents(body.discount))
            fail('خصم بكسور قرش غير مسموح — الخصم بقرش كامل')
          const discount = money(body.discount ?? sale.discount)
          if (discount < 0 || discount > subtotal) fail('خصم غير صالح')
          // Keep the invoice's own VAT terms: recompute tax on the edited
          // net instead of dropping it from the total while tax_amount
          // stayed stale.
          const editTax = computeTax(money(subtotal - discount),
            Number(sale.tax_rate || 0), Boolean(sale.tax_inclusive))
          const total = editTax.total
          if (body.customerId != null && body.customerId !== '' && !isUuid(body.customerId))
            fail('العميل غير موجود في متجرك', 404)
          const customerId = body.customerId !== undefined ? (isUuid(body.customerId) ? body.customerId : null) : sale.customer_id
          if (customerId) {
            const cust = await tx.query('SELECT 1 FROM customers WHERE id=$1 AND organization_id=$2', [customerId, orgId])
            if (!cust.length) fail('العميل غير موجود في متجرك', 404)
          }
          const date = parseInvoiceDate(body.date)
          if (body.date && !date) fail('تاريخ الفاتورة غير صحيح')
          if (date && date > cairoDate()) fail('تاريخ الفاتورة لا يمكن أن يكون في المستقبل')
          // reverse old effects
          for (const i of oldItems) {
            const whId = i.warehouse_id
              || (await branchWarehouse(tx, orgId, sale.branch_id, { actor: user })).id
            await assertWarehouseAccess(tx, user, whId)
            await adjustWarehouseStock(tx, { branchId: sale.branch_id, warehouseId: whId,
              variantId: i.variant_id, delta: Number(i.quantity) })
            await stockMovement(tx, { orgId, branchId: sale.branch_id, warehouseId: whId,
              variantId: i.variant_id, type: 'SALE_RETURN', quantity: Number(i.quantity),
              referenceType: 'sale_edit', referenceId: sale.id, userId: user.id,
              unitCost: cost4(i.unit_cost) })
          }
          if (sale.customer_id) {
            const receivable = Math.max(0, money(Number(sale.total) - Number(sale.paid)))
            if (receivable > 0) await tx.query('UPDATE customers SET balance=balance-$2, updated_at=now() WHERE id=$1 AND organization_id=$3', [sale.customer_id, receivable, orgId])
          }
          const oldAllocations = await salePaymentsOf(tx, sale.id)
          const oldCash = oldAllocations.length
            ? (oldAllocations.find(a => a.method === 'cash')?.amount || 0)
            : (sale.payment_method === 'cash' ? money(Math.min(Number(sale.paid), Number(sale.total))) : 0)
          let allocations: SaleAllocation[]
          // Change is cash handed back: with explicit tendered payments
          // it is their overpay; with derived allocations the cash leg
          // shrinks first. oldPaid-total invented cash change on a card
          // sale edited down and lost the overpay on one edited up.
          let tenderedChange: number | null = null
          if (Array.isArray(body.payments)) {
            const normalized = normalizeSalePayments(body, total, false)
            allocations = normalized.allocations
            tenderedChange = normalized.change
          } else if (body.paymentMethod && !['cash', 'card', 'transfer', 'credit'].includes(body.paymentMethod)) {
            fail('طريقة دفع غير صحيحة')
          } else if (body.paymentMethod && body.paymentMethod !== sale.payment_method) {
            const kept = money(Math.min(Number(sale.paid), total))
            allocations = body.paymentMethod !== 'credit' && kept > 0
              ? [{ method: body.paymentMethod, amount: kept }] : []
          } else {
            allocations = []
            let remaining = total
            const ordered = oldAllocations.length ? oldAllocations
              : (sale.payment_method !== 'credit' && Number(sale.paid) > 0
                ? [{ method: sale.payment_method, amount: money(Math.min(Number(sale.paid), Number(sale.total))) }] : [])
            for (const allocation of [...ordered].sort((a, b) => (a.method === 'cash' ? 1 : -1) - (b.method === 'cash' ? 1 : -1))) {
              const kept = money(Math.min(allocation.amount, remaining))
              if (kept > 0) allocations.push({ method: allocation.method, amount: kept })
              remaining = money(remaining - kept)
            }
            allocations.sort((a, b) => b.amount - a.amount)
          }
          const paid = money(allocations.reduce((sum, a) => sum + a.amount, 0))
          const paymentMethod = allocations[0]?.method || 'credit'
          if (paid < total && !customerId) fail('المتبقي بعد التعديل يحتاج عميلًا يتسجل عليه')
          const newCash = allocations.find(a => a.method === 'cash')?.amount || 0
          const cashDelta = money(newCash - oldCash)
          if (cashDelta !== 0) {
            const open = (await tx.query(`SELECT id FROM register_sessions WHERE user_id=$1 AND branch_id=$2 AND status='open' FOR UPDATE`, [user.id, sale.branch_id]))[0]
            if (!open) fail('افتح وردية أولًا لتسجيل فرق النقد بعد التعديل', 409)
            await tx.query(`INSERT INTO cash_ledger(organization_id,branch_id,register_session_id,user_id,entry_type,reference_type,reference_id,amount_in,amount_out,note,account) VALUES ($1,$2,$3,$4,'SALE','sale_edit',$5,$6,$7,'فرق نقد تعديل فاتورة','drawer')`,
              [orgId, sale.branch_id, open.id, user.id, sale.id, cashDelta > 0 ? cashDelta : 0, cashDelta < 0 ? -cashDelta : 0])
          }
          await tx.query('DELETE FROM sale_items WHERE sale_id=$1', [sale.id])
          for (const l of lines) {
            const allocations = await allocateWarehouseStock(tx, { orgId,
              branchId: sale.branch_id, variantId: l.variantId, qty: l.qty,
              warehouseId: l.warehouseId, sellable: true, actor: user })
            const shares = splitLineTotal(l.total, allocations, l.qty)
            for (let idx = 0; idx < allocations.length; idx++) {
              const a = allocations[idx]
              await tx.query(`INSERT INTO sale_items(sale_id,variant_id,warehouse_id,quantity,unit_price,unit_cost,total,unit,unit_factor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                [sale.id, l.variantId, a.warehouseId, a.qty, l.price, l.cost, shares[idx], l.unit, l.factor])
              await stockMovement(tx, { orgId, branchId: sale.branch_id,
                warehouseId: a.warehouseId, variantId: l.variantId, type: 'SALE',
                quantity: -a.qty, referenceType: 'sale_edit', referenceId: sale.id,
                userId: user.id, unitCost: l.cost })
            }
          }
          const receivable = money(Math.max(0, total - paid))
          if (receivable > 0 && customerId) await tx.query('UPDATE customers SET balance=balance+$2, updated_at=now() WHERE id=$1 AND organization_id=$3', [customerId, receivable, orgId])
          const rows = await tx.query(
            `UPDATE sales SET customer_id=$2, subtotal=$3, discount=$4, total=$5, paid=$6,
               change_amount=$7, payment_method=$8, legacy_date=COALESCE($9, legacy_date),
               tax_amount=$10 WHERE id=$1 RETURNING *`,
            [sale.id, customerId, subtotal, discount, total, paid,
             tenderedChange ?? money(Math.max(0, oldCash - newCash)), paymentMethod, date, editTax.taxAmount])
          await tx.query('DELETE FROM sale_payments WHERE sale_id=$1', [sale.id])
          await insertSalePayments(tx, orgId, sale.branch_id, sale.id, allocations)
          await audit(tx, user, 'update', 'sale', sale.id, { total, discount, reason: body.reason || null })
          return json({ ...aliasRow(rows[0]), payments: allocations })
        }
        const rows = await tx.query(
          'UPDATE sales SET notes = COALESCE($2, notes) WHERE id=$1 RETURNING *',
          [sale.id, body.notes ?? null])
        return json(aliasRow(rows[0]))
      })
    }
    if ((p === '/customer-payments' || p === '/supplier-payments') && method === 'GET') {
      const isCustomer = p === '/customer-payments'
      if (!isCustomer && !isManager) fail('صلاحية غير كافية', 403)
      const partyId = u.searchParams.get(isCustomer ? 'customerId' : 'supplierId') || ''
      const table = isCustomer ? 'customer_payments' : 'supplier_payments'
      const fk = isCustomer ? 'customer_id' : 'supplier_id'
      const rows = isCustomer
        ? await db.query(
            `SELECT cp.*,
               (SELECT string_agg(s.invoice_no, '، ' ORDER BY a.created_at)
                FROM customer_payment_allocations a
                JOIN sales s ON s.id = a.sale_id
                WHERE a.customer_payment_id = cp.id) AS allocated_invoices
             FROM customer_payments cp WHERE cp.organization_id = $2 AND ($1 = '' OR cp.customer_id::text = $1)
               AND ($3 OR cp.user_id = $4)
             ORDER BY cp.created_at DESC LIMIT 500`, [partyId, orgId, isManager, user.id])
        : await db.query(
            `SELECT sp.*,
               (SELECT string_agg(pu.invoice_no, '، ' ORDER BY a.created_at)
                FROM supplier_payment_allocations a
                JOIN purchases pu ON pu.id = a.purchase_id
                WHERE a.supplier_payment_id = sp.id) AS allocated_invoices,
               pu.invoice_no AS linked_invoice_no
             FROM supplier_payments sp
             LEFT JOIN purchases pu ON pu.id = sp.purchase_id
             WHERE sp.organization_id = $2 AND ($1 = '' OR sp.supplier_id::text = $1)
             ORDER BY sp.created_at DESC LIMIT 500`, [partyId, orgId])
      return json({ items: rows.map((r: any) => ({ ...aliasRow(r),
        amount: money(r.amount),
        purchase: (r.allocated_invoices || r.linked_invoice_no)
          ? { invoiceNo: r.allocated_invoices || r.linked_invoice_no } : null,
        sale: r.allocated_invoices ? { invoiceNo: r.allocated_invoices } : null })),
        total: rows.length })
    }
    if (p === '/reports' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      await db.tx(tx => generateDueRecurring(tx, orgId, branchId!, user.id))

      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })
      const from = u.searchParams.get('from') || today
      const to = u.searchParams.get('to') || today
      assertValidPeriod(from, to)
      const [agg] = await db.query(
        `SELECT
           (SELECT COUNT(*)::int FROM sales WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS sales_count,
           (SELECT COALESCE(SUM(total),0) FROM sales WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS total_sales,
           (SELECT COALESCE(SUM(total),0) FROM sale_returns WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS total_returns,
           (SELECT COALESCE(SUM(sr.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)),0) FROM sale_returns sr JOIN sales os ON os.id=sr.sale_id
              WHERE sr.branch_id=$1 AND sr.status='completed'
              AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS returns_ex_tax,
           (SELECT COALESCE(SUM(COALESCE(tax_amount,0)),0) FROM sales WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS tax_total,
           (SELECT COALESCE(SUM(COALESCE(delivery_fee,0)),0) FROM sales WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS delivery_fees,
           (SELECT COALESCE(SUM(total),0) FROM purchases WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS total_purchases,
           (SELECT COALESCE(SUM(total),0) FROM purchase_returns WHERE branch_id=$1 AND status='completed'
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS total_purchase_returns,
           (SELECT COALESCE(SUM(quantity),0)::int FROM sale_items si JOIN sales s ON s.id=si.sale_id
              WHERE s.branch_id=$1 AND s.status='completed'
              AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS total_units,
           (SELECT COALESCE(SUM(si.quantity*si.unit_cost),0) FROM sale_items si JOIN sales s ON s.id=si.sale_id
              WHERE s.branch_id=$1 AND s.status='completed'
              AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS cogs_gross,
           (SELECT COALESCE(SUM(sri.quantity*si.unit_cost),0) FROM sale_return_items sri
              JOIN sale_returns sr ON sr.id=sri.sale_return_id
              JOIN sale_items si ON si.id=sri.sale_item_id
              WHERE sr.branch_id=$1 AND sr.status='completed'
              AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS return_cogs,
           (SELECT COALESCE(SUM(amount),0) FROM expenses WHERE branch_id=$1
              AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS expenses,
           (SELECT COALESCE(SUM(balance),0) FROM customers WHERE organization_id=$4 AND balance>0) AS customer_balance,
           (SELECT COALESCE(SUM(balance),0) FROM suppliers WHERE organization_id=$4 AND balance>0) AS supplier_balance`,
        [branchId, from, to, orgId])
      const [stock] = await db.query(
        `SELECT COUNT(*)::int AS variants,
           COUNT(*) FILTER (WHERE bi.quantity > 0 AND bi.quantity <= v.min_quantity)::int AS low_stock,
           COUNT(*) FILTER (WHERE bi.quantity = 0)::int AS out_of_stock,
           COALESCE(SUM(bi.quantity*v.cost_price),0) AS cost_value,
           COALESCE(SUM(bi.quantity*v.sell_price/GREATEST(COALESCE(v.sale_unit_factor,1),1)),0) AS retail_value
         FROM branch_inventory bi JOIN product_variants v ON v.id=bi.variant_id
         WHERE bi.branch_id=$1`, [branchId])
      const bestRows = await db.query(
        `SELECT v.id, pr.name, v.sku,
           (SUM(si.quantity) - COALESCE(MAX(ret.qty),0))::int AS qty,
           SUM(si.total * (1 - CASE WHEN s.subtotal>0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END)/s.subtotal ELSE 0 END)) - COALESCE(MAX(ret.revenue),0) AS revenue,
           SUM(si.total * (1 - CASE WHEN s.subtotal>0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END)/s.subtotal ELSE 0 END) - si.quantity*si.unit_cost) - COALESCE(MAX(ret.profit),0) AS profit
         FROM sale_items si JOIN sales s ON s.id=si.sale_id
         JOIN product_variants v ON v.id=si.variant_id
         JOIN products pr ON pr.id=v.product_id
         LEFT JOIN (SELECT sri.variant_id, SUM(sri.quantity) AS qty,
                      SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)) AS revenue,
                      SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END) - sri.quantity*si2.unit_cost) AS profit
                    FROM sale_return_items sri
                    JOIN sale_returns sr ON sr.id=sri.sale_return_id
                    JOIN sale_items si2 ON si2.id=sri.sale_item_id
                    JOIN sales os ON os.id=sr.sale_id
                    WHERE sr.branch_id=$1 AND sr.status='completed'
                      AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
                    GROUP BY sri.variant_id) ret ON ret.variant_id = v.id
         WHERE s.branch_id=$1 AND s.status='completed'
           AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
         GROUP BY v.id, pr.name, v.sku ORDER BY revenue DESC LIMIT 30`, [branchId, from, to])
      const best = [...bestRows, ...await returnOnlyVariants(db, branchId!, from, to)]
        .sort((a: any, b: any) => Number(b.revenue) - Number(a.revenue)).slice(0, 30)
      const byCatRows = await db.query(
        `SELECT COALESCE(c.name,'بدون تصنيف') AS name,
           SUM(si.total * (1 - CASE WHEN s.subtotal>0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END)/s.subtotal ELSE 0 END)) - COALESCE(MAX(ret.value),0) AS value
         FROM sale_items si JOIN sales s ON s.id=si.sale_id
         JOIN product_variants v ON v.id=si.variant_id
         JOIN products pr ON pr.id=v.product_id
         LEFT JOIN categories c ON c.id=pr.category_id
         LEFT JOIN (SELECT pr2.category_id, SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)) AS value
                    FROM sale_return_items sri
                    JOIN sale_returns sr ON sr.id=sri.sale_return_id
                    JOIN sales os ON os.id=sr.sale_id
                    JOIN product_variants v2 ON v2.id=sri.variant_id
                    JOIN products pr2 ON pr2.id=v2.product_id
                    WHERE sr.branch_id=$1 AND sr.status='completed'
                      AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
                    GROUP BY pr2.category_id) ret ON ret.category_id IS NOT DISTINCT FROM pr.category_id
         WHERE s.branch_id=$1 AND s.status='completed'
           AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
         GROUP BY c.name ORDER BY value DESC`, [branchId, from, to])
      const byCat = [...byCatRows, ...await returnOnlyCategories(db, branchId!, from, to)]
        .sort((a: any, b: any) => Number(b.value) - Number(a.value))
      const byMethod = await db.query(
        `SELECT m.name, COALESCE(sales_agg.value,0) - COALESCE(ret_agg.value,0) AS value
         FROM (VALUES ('cash'),('card'),('transfer'),('credit')) AS m(name)
         LEFT JOIN (
           SELECT method, SUM(amount) AS value FROM (
             SELECT sp.method, sp.amount FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id
             WHERE s.branch_id=$1 AND s.status='completed'
               AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
             UNION ALL
             SELECT 'credit', GREATEST(s.total - s.paid, 0) FROM sales s
             WHERE s.branch_id=$1 AND s.status='completed' AND s.total > s.paid
               AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
           ) alloc GROUP BY method) sales_agg ON sales_agg.method = m.name
         LEFT JOIN (SELECT rr.method, SUM(rr.amount) AS value
           FROM sale_return_refunds rr JOIN sale_returns sr ON sr.id = rr.sale_return_id
           WHERE sr.branch_id=$1 AND sr.status='completed'
             AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
           GROUP BY rr.method) ret_agg ON ret_agg.method = m.name
         WHERE COALESCE(sales_agg.value,0) <> 0 OR COALESCE(ret_agg.value,0) <> 0
         ORDER BY value DESC`, [branchId, from, to])
      const trend = await db.query(
        `SELECT d::date AS day,
           COALESCE((SELECT SUM(total) FROM sales WHERE branch_id=$1 AND status='completed'
             AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date),0)
           - COALESCE((SELECT SUM(total) FROM sale_returns WHERE branch_id=$1 AND status='completed'
             AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date),0) AS sales,
           COALESCE((SELECT SUM(total) FROM sale_returns WHERE branch_id=$1 AND status='completed'
             AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date),0) AS returns,
           COALESCE((SELECT SUM(total) FROM purchases WHERE branch_id=$1 AND status='completed'
             AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date),0)
           - COALESCE((SELECT SUM(total) FROM purchase_returns WHERE branch_id=$1 AND status='completed'
             AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date),0) AS purchases,
           COALESCE((SELECT SUM(si.total * (1 - CASE WHEN s.subtotal>0 THEN (s.discount + CASE WHEN s.tax_inclusive THEN COALESCE(s.tax_amount,0) ELSE 0 END)/s.subtotal ELSE 0 END) - si.quantity*si.unit_cost) FROM sale_items si
             JOIN sales s ON s.id=si.sale_id WHERE s.branch_id=$1 AND s.status='completed'
             AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date),0)
           + COALESCE((SELECT SUM(COALESCE(delivery_fee,0)) FROM sales WHERE branch_id=$1 AND status='completed'
             AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date),0)
           - COALESCE((SELECT SUM(sri.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END) - sri.quantity*si2.unit_cost)
             FROM sale_return_items sri JOIN sale_returns sr ON sr.id=sri.sale_return_id
             JOIN sale_items si2 ON si2.id=sri.sale_item_id JOIN sales os ON os.id=sr.sale_id
             WHERE sr.branch_id=$1 AND sr.status='completed'
             AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) = d::date),0) AS profit
         FROM generate_series($2::date, $3::date, interval '1 day') d ORDER BY d`,
        [branchId, from, to])
      const expCat = await db.query(
        `SELECT category, COALESCE(expense_type,'operating') AS type, SUM(amount) AS total, COUNT(*)::int AS count
         FROM expenses WHERE branch_id=$1
           AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date
         GROUP BY category, COALESCE(expense_type,'operating') ORDER BY total DESC`, [branchId, from, to])
      const totalSales = money(agg.total_sales), totalReturns = money(agg.total_returns)
      // Net tax held: gross tax minus the tax share refunded on returns
      // (returns gross minus their ex-tax value).
      const taxTotal = money(Number(agg.tax_total)
        - (Number(agg.total_returns) - Number(agg.returns_ex_tax)))
      const deliveryFees = money(agg.delivery_fees)
      // Net sales for profit: collected total minus GROSS tax minus the
      // ex-tax value of returns (delivery fees stay as revenue). Using the
      // net tax here would add the refunded tax back into revenue.
      const netSales = money(totalSales - money(agg.tax_total) - money(agg.returns_ex_tax))
      const cogs = money(Number(agg.cogs_gross) - Number(agg.return_cogs))
      const grossProfit = money(netSales - cogs)
      const totalExpenses = money(agg.expenses)
      const netProfit = money(grossProfit - totalExpenses)
      return json({ from, to, salesCount: agg.sales_count, totalUnits: agg.total_units,
        totalSales, netSales, totalReturns, taxTotal, deliveryFees,
        // Net purchases: gross minus purchase returns in the period.
        totalPurchases: money(Number(agg.total_purchases) - Number(agg.total_purchase_returns || 0)),
        totalPurchasesGross: money(agg.total_purchases),
        totalPurchaseReturns: money(agg.total_purchase_returns || 0),
        cogs, grossProfit, totalExpenses, netProfit,
        profitMargin: netSales > 0 ? Math.round((netProfit / netSales) * 1000) / 10 : 0,
        grossMargin: netSales > 0 ? Math.round((grossProfit / netSales) * 1000) / 10 : 0,
        bestSelling: best.map((r: any) => ({ id: r.id, name: r.name, sku: r.sku, qty: Number(r.qty), revenue: money(r.revenue), profit: money(r.profit) })),
        salesByCategory: byCat.map((r: any) => ({ name: r.name, value: money(r.value) })),
        salesByMethod: byMethod.map((r: any) => ({ name: r.name, value: money(r.value) })),
        dailyTrend: trend.map((r: any) => ({ date: dateOnly(r.day) || '', sales: money(r.sales), profit: money(r.profit), purchases: money(r.purchases), returns: money(r.returns) })),
        expensesByCategory: expCat.map((r: any) => ({ category: r.category, type: r.type, total: money(r.total), count: r.count })),
        inventory: { cost_value: money(stock.cost_value), retail_value: money(stock.retail_value),
          potential_profit: money(Number(stock.retail_value) - Number(stock.cost_value)),
          variants: stock.variants, low_stock: stock.low_stock, out_of_stock: stock.out_of_stock },
        customerBalance: money(agg.customer_balance), supplierBalance: money(agg.supplier_balance) })
    }
    if (p === '/sync/report-export' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      await db.tx(tx => generateDueRecurring(tx, orgId, branchId!, user.id))
      const today = cairoDate()
      const from = parseDateInput(u.searchParams.get('from'), today, 'تاريخ بداية الفترة')!
      const to = parseDateInput(u.searchParams.get('to'), today, 'تاريخ نهاية الفترة')!
      assertValidPeriod(from, to)
      const format = u.searchParams.get('format') === 'xlsx' ? 'xlsx' : 'csv'
      // Completed invoices only (voided/draft never pollute the export),
      // with the real business date, tax, delivery fee and source. Invoice
      // rows and summary aggregates read ONE repeatable-read snapshot, so
      // a sale landing mid-export cannot make the totals disagree with
      // the invoice list (report 2026-12-23, low: export consistency).
      const { rows, summary } = await db.tx(async (tx) => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const rows = await tx.query(
        `SELECT s.invoice_no,
           COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) AS day,
           (s.created_at AT TIME ZONE 'Africa/Cairo') AS created_local,
           COALESCE(c.name,'') AS customer, s.payment_method, s.subtotal, s.discount,
           COALESCE(s.tax_amount,0) AS tax_amount, COALESCE(s.delivery_fee,0) AS delivery_fee,
           s.total, s.paid, COALESCE(s.source,'pos') AS source
         FROM sales s LEFT JOIN customers c ON c.id=s.customer_id
         WHERE s.branch_id=$1 AND s.status='completed'
           AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date)
               BETWEEN $2::date AND $3::date
         ORDER BY day, s.created_at`, [branchId, from, to])
      const [summary] = await tx.query(
        `SELECT
           (SELECT COALESCE(SUM(total - COALESCE(tax_amount,0)),0) FROM sales
             WHERE branch_id=$1 AND status='completed'
               AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date)
                   BETWEEN $2::date AND $3::date) AS revenue_ex_tax,
           (SELECT COALESCE(SUM(sr.total * (CASE WHEN os.total>0 THEN (os.total-COALESCE(os.tax_amount,0))/os.total ELSE 0 END)),0)
             FROM sale_returns sr JOIN sales os ON os.id=sr.sale_id
             WHERE sr.branch_id=$1 AND sr.status='completed'
               AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date)
                   BETWEEN $2::date AND $3::date) AS returns_ex_tax,
           (SELECT COALESCE(SUM(total),0) FROM sale_returns
             WHERE branch_id=$1 AND status='completed'
               AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date)
                   BETWEEN $2::date AND $3::date) AS returns_gross,
           (SELECT COALESCE(SUM(si.quantity*si.unit_cost),0) FROM sale_items si
             JOIN sales s ON s.id=si.sale_id
             WHERE s.branch_id=$1 AND s.status='completed'
               AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date)
                   BETWEEN $2::date AND $3::date) AS cogs_gross,
           (SELECT COALESCE(SUM(sri.quantity*si.unit_cost),0) FROM sale_return_items sri
             JOIN sale_returns sr ON sr.id=sri.sale_return_id
             JOIN sale_items si ON si.id=sri.sale_item_id
             WHERE sr.branch_id=$1 AND sr.status='completed'
               AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date)
                   BETWEEN $2::date AND $3::date) AS return_cogs,
           (SELECT COALESCE(SUM(amount),0) FROM expenses WHERE branch_id=$1
               AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date)
                   BETWEEN $2::date AND $3::date) AS expenses,
           (SELECT COALESCE(SUM(COALESCE(tax_amount,0)),0) FROM sales
             WHERE branch_id=$1 AND status='completed'
               AND COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date)
                   BETWEEN $2::date AND $3::date) AS tax_total`,
        [branchId, from, to])
      return { rows, summary }
      })
      const netSales = money(Number(summary.revenue_ex_tax) - Number(summary.returns_ex_tax))
      const cogs = money(Number(summary.cogs_gross) - Number(summary.return_cogs))
      const grossProfit = money(netSales - cogs)
      const totalExpenses = money(summary.expenses)
      const summaryRows = [
        { 'البند': 'من تاريخ', 'القيمة': from },
        { 'البند': 'إلى تاريخ', 'القيمة': to },
        { 'البند': 'عدد الفواتير المكتملة', 'القيمة': rows.length },
        { 'البند': 'صافي المبيعات (بدون ضريبة، بعد المرتجع)', 'القيمة': netSales },
        { 'البند': 'ضريبة محصلة (بعد المرتجع)', 'القيمة': money(Number(summary.tax_total)
          - (Number(summary.returns_gross) - Number(summary.returns_ex_tax))) },
        { 'البند': 'تكلفة المبيعات', 'القيمة': cogs },
        { 'البند': 'الربح الإجمالي', 'القيمة': grossProfit },
        { 'البند': 'المصروفات', 'القيمة': totalExpenses },
        { 'البند': 'الربح الصافي', 'القيمة': money(grossProfit - totalExpenses) },
      ]
      const invoiceRows = rows.map((r: any) => ({
        'رقم الفاتورة': r.invoice_no,
        'التاريخ': dateOnly(r.day) || '',
        'الوقت': r.created_local ? new Date(r.created_local).toISOString().slice(11, 19) : '',
        'العميل': r.customer,
        'طريقة الدفع': r.payment_method,
        'المصدر': r.source === 'online' ? 'متجر إلكتروني' : 'نقطة بيع',
        'الإجمالي قبل الخصم': money(r.subtotal),
        'الخصم': money(r.discount),
        'الضريبة': money(r.tax_amount),
        'رسوم التوصيل': money(r.delivery_fee),
        'الإجمالي': money(r.total),
        'المدفوع': money(r.paid),
      }))
      if (format === 'xlsx') {
        const XLSX = await import('xlsx')
        const wb = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), 'الملخص')
        XLSX.utils.book_append_sheet(wb,
          XLSX.utils.json_to_sheet(invoiceRows.length ? invoiceRows : [{ 'رقم الفاتورة': '' }]),
          'الفواتير')
        const out = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
        return new Response(out, { status: 200, headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="kayan-sales-${from}-${to}.xlsx"` } })
      }
      const headers = invoiceRows.length ? Object.keys(invoiceRows[0])
        : ['رقم الفاتورة','التاريخ','الوقت','العميل','طريقة الدفع','المصدر',
           'الإجمالي قبل الخصم','الخصم','الضريبة','رسوم التوصيل','الإجمالي','المدفوع']
      const csv = [headers.map(csvCell).join(','),
        ...invoiceRows.map((r: any) => headers.map(h => csvCell(r[h])).join(','))].join('\n')
      return new Response('﻿' + csv, { status: 200, headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="kayan-sales-${from}-${to}.csv"` } })
    }
    const userBranchesMatch = p.match(/^\/users\/([0-9a-f-]{36})\/branches$/i)
    if (userBranchesMatch && method === 'POST') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      if (!isUuid(body.branchId)) fail('الفرع مطلوب')
      // grant:"false"/0 used to fall into the else branch and GRANT the
      // branch the admin meant to revoke.
      if (body.grant !== undefined && typeof body.grant !== 'boolean')
        fail('قيمة grant لازم تكون true أو false')
      const target = await db.query(
        'SELECT platform_admin FROM users WHERE id = $1 AND organization_id = $2', [userBranchesMatch[1], orgId])
      if (!target.length) fail('المستخدم غير موجود في متجرك', 404)
      if (target[0].platform_admin && !(user as any).platform_admin)
        fail('حساب أدمن المنصة لا يُعدَّل من إدارة المحل', 403)
      const branch = await db.query(
        `SELECT 1 FROM branches WHERE id = $1 AND organization_id = $2
           AND (active OR $3)`, [body.branchId, orgId, body.grant === false])
      if (!branch.length) fail('الفرع غير موجود أو معطّل في متجرك', 404)
      if (body.grant === false) {
        // Revoking mid-shift strands the drawer: the cashier can neither
        // sell nor see the shift to close it. Close first, then revoke.
        const openShift = await db.query(
          `SELECT 1 FROM register_sessions
            WHERE user_id = $1 AND branch_id = $2 AND status = 'open' LIMIT 1`,
          [userBranchesMatch[1], body.branchId])
        if (openShift.length)
          fail('المستخدم عنده وردية مفتوحة في الفرع ده؛ اقفلها أولًا قبل سحب الصلاحية', 409)
        await db.query('DELETE FROM user_branches WHERE user_id = $1 AND branch_id = $2',
          [userBranchesMatch[1], body.branchId])
      } else {
        await db.query(
          'INSERT INTO user_branches(organization_id, user_id, branch_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [orgId, userBranchesMatch[1], body.branchId])
      }
      const rows = await db.query(
        'SELECT branch_id FROM user_branches WHERE user_id = $1', [userBranchesMatch[1]])
      return json({ ok: true, branchIds: rows.map((r: any) => r.branch_id) })
    }
    const userMatch = p.match(/^\/users\/([0-9a-f-]{36})$/i)
    if (userMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const targetUser = (await db.query(
        'SELECT id, username, role, password_hash, active, platform_admin, branch_id FROM users WHERE id = $1 AND organization_id = $2',
        [userMatch[1], orgId]))[0]
      if (!targetUser) fail('المستخدم غير موجود في متجرك', 404)
      // A shop admin must never reset/demote/deactivate the platform
      // admin who happens to live in the same org: that is a takeover
      // of subscription approval, not shop user management.
      if (targetUser.platform_admin && !(user as any).platform_admin)
        fail('حساب أدمن المنصة لا يُعدَّل من إدارة المحل', 403)
      if (method === 'DELETE') {
        if (userMatch[1] === user.id) fail('لا يمكنك حذف حسابك الحالي', 409)
        const openShift = await db.query(
          `SELECT 1 FROM register_sessions WHERE user_id = $1 AND status = 'open' LIMIT 1`,
          [userMatch[1]])
        if (openShift.length)
          fail('المستخدم عنده وردية مفتوحة؛ اقفلها أولًا قبل تعطيله', 409)
        await db.query('UPDATE users SET active=false WHERE id=$1 AND organization_id=$2', [userMatch[1], orgId])
        await db.query('DELETE FROM sessions WHERE user_id=$1', [userMatch[1]])
        await auditEvent(db, orgId, user.id, user.branch_id, 'user_deactivated', userMatch[1],
          { username: targetUser.username })
        return json({ ok: true })
      }
      // Non-boolean active ("false"/0/null) bypassed the strict guards
      // below while Boolean() applied the opposite of what was sent —
      // including reactivating past the plan limit. Invalid role killed
      // the target's sessions without changing anything. Refuse both.
      if (body.active !== undefined && typeof body.active !== 'boolean')
        fail('قيمة active لازم تكون true أو false')
      if (body.role !== undefined && !['admin', 'manager', 'cashier'].includes(body.role))
        fail('دور غير صالح')
      if (body.name !== undefined &&
          (typeof body.name === 'object' || !String(body.name ?? '').trim()))
        fail('اسم المستخدم مطلوب')
      // Moving the primary branch or changing the role mid-shift strands
      // the drawer exactly like deactivation/revoke do: the cashier's
      // default branch and permissions change under an open shift (and
      // a role change kills their session). Close first, then edit.
      // Name/PIN/password edits stay allowed — PIN reset is the recovery
      // path for a locked-out cashier with an open drawer.
      const movesBranch = body.branchId !== undefined && body.branchId !== targetUser.branch_id
      const changesRole = body.role !== undefined && body.role !== targetUser.role
      if (body.active === false || movesBranch || changesRole) {
        const openShift = await db.query(
          `SELECT 1 FROM register_sessions WHERE user_id = $1 AND status = 'open' LIMIT 1`,
          [userMatch[1]])
        if (openShift.length)
          fail('المستخدم عنده وردية مفتوحة؛ اقفلها أولًا قبل تعطيله أو نقل فرعه أو تغيير دوره', 409)
      }
      return await db.tx(async (tx) => {
        if (body.active === true) {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
            [orgId + ':plan-limit:users'])
          const fresh = (await tx.query(
            'SELECT active FROM users WHERE id = $1 AND organization_id = $2 FOR UPDATE',
            [userMatch[1], orgId]))[0]
          if (fresh && !fresh.active) await assertPlanLimit(tx, tenant, 'users')
        }
      // Only an actual change is a self-demotion/deactivation: a no-op
      // role/active value (full-object edit forms send both) must pass.
      if (userMatch[1] === user.id && (changesRole ||
          (body.active !== undefined && body.active !== targetUser.active)))
        fail('لا يمكنك تغيير دورك أو تعطيل حسابك الحالي', 409)
      const sets: string[] = []; const vals: any[] = []
      if (body.name !== undefined) { vals.push(String(body.name).trim()); sets.push(`name=$${vals.length}`) }
      if (body.role !== undefined && ['admin','manager','cashier'].includes(body.role)) { vals.push(body.role); sets.push(`role=$${vals.length}`) }
      if (body.role !== undefined && ['admin','manager'].includes(body.role) &&
          targetUser.role === 'cashier' && !targetUser.password_hash && body.password === undefined) {
        // Promoting a cashier with no strong password: the 6-digit PIN may
        // only open a restricted session that forces setting one. Without
        // this flag the promoted account was a full manager on a PIN.
        sets.push('must_change_password=true')
      }
      if (body.role === 'cashier' && targetUser.role !== 'cashier') {
        // Demotion: a stale must-change flag must not trap the cashier in
        // the restricted upgrade screen.
        sets.push('must_change_password=false')
      }
      if (body.active !== undefined) { vals.push(Boolean(body.active)); sets.push(`active=$${vals.length}`) }
      if (body.pin !== undefined) {
        const pinErr = validateCashierPin(String(body.pin))
        if (pinErr) fail(pinErr)
        vals.push(await hashPin(String(body.pin))); sets.push(`pin_hash=$${vals.length}`)
        sets.push(userMatch[1] === user.id ? 'must_change_pin=false' : 'must_change_pin=true')
      }
      if (body.password !== undefined) {
        const pwErr = validateStrongPassword(String(body.password), targetUser.username)
        if (pwErr) fail(pwErr)
        vals.push(await hashSecret(String(body.password))); sets.push(`password_hash=$${vals.length}`)
        sets.push(userMatch[1] === user.id ? 'must_change_password=false' : 'must_change_password=true')
      }
      if (body.pin !== undefined || body.password !== undefined || changesRole)
        sets.push('credential_version=credential_version+1')
      if (body.pin !== undefined || body.password !== undefined) {
        // An admin reset is the recovery path for a locked-out account:
        // without clearing the locks the fresh credential stays unusable
        // (login locked_until + operational-PIN attempt counter).
        sets.push('failed_logins=0', 'lock_count=0', 'locked_until=NULL')
      }
      if (body.branchId !== undefined) {
        if (!isUuid(body.branchId)) fail('الفرع غير صالح')
        const branch = await tx.query(
          'SELECT 1 FROM branches WHERE id = $1 AND organization_id = $2 AND active', [body.branchId, orgId])
        if (!branch.length) fail('الفرع غير موجود أو معطّل في متجرك', 404)
        vals.push(body.branchId); sets.push(`branch_id=$${vals.length}`)
      }
      if (!sets.length) fail('لا توجد تعديلات')
      vals.push(userMatch[1], orgId)
      const rows = await tx.query(
        `UPDATE users SET ${sets.join(', ')} WHERE id=$${vals.length - 1} AND organization_id=$${vals.length}
         RETURNING id, username, name, role, branch_id, active`, vals)
      if (body.branchId !== undefined) await tx.query(
        'INSERT INTO user_branches(organization_id, user_id, branch_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [orgId, userMatch[1], body.branchId])
      if (!rows.length) fail('المستخدم غير موجود', 404)
      if (body.pin !== undefined || body.password !== undefined || changesRole ||
          (body.active === false && targetUser.active))
        await tx.query('DELETE FROM sessions WHERE user_id=$1', [userMatch[1]])
      if (body.pin !== undefined || body.password !== undefined) {
        for (const key of [`pin:${userMatch[1]}`, `cred:${userMatch[1]}`])
          await tx.query('DELETE FROM login_attempts WHERE attempt_key = $1',
            [createHash('sha256').update(key).digest('hex')])
      }
      await auditEvent(tx, orgId, user.id, user.branch_id, 'user_updated', userMatch[1], {
        username: targetUser.username,
        ...(body.role !== undefined ? { roleFrom: targetUser.role, roleTo: body.role } : {}),
        ...(body.pin !== undefined ? { pinReset: true } : {}),
        ...(body.password !== undefined ? { passwordReset: true } : {}),
        ...(body.active !== undefined ? { active: Boolean(body.active) } : {}),
      })
      // Resetting your OWN credential from user management killed every
      // session including this device's, with no fresh cookie — the
      // admin was silently logged out mid-work. Other devices still
      // die; this one continues on a fresh bound session, exactly like
      // /auth/change-credential.
      if (userMatch[1] === user.id &&
          (body.pin !== undefined || body.password !== undefined)) {
        const token = await createSession(tx, user.id)
        return json(aliasRow(rows[0]), 200, { 'Set-Cookie': sessionCookie(token, req) })
      }
      return json(aliasRow(rows[0]))
      })
    }



    // ---- accounting: recurring expenses, owner capital, budgets --------
    if (p === '/recurring-expenses' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const rows = await db.query(
        `SELECT *, CASE WHEN active THEN 1 ELSE 0 END AS active_int FROM recurring_expenses
         WHERE branch_id=$1 ORDER BY active DESC, day_of_month NULLS LAST, name`, [branchId])
      return json({ items: rows.map((r:any)=>({ ...r, active:r.active_int, amount:Number(r.amount||0) })), total: rows.length })
    }
    if (p === '/recurring-expenses' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const name=String(body.name||'').trim(), category=String(body.category||'').trim(), amount=money(body.amount)
      const day=Math.trunc(Number(body.dayOfMonth||1))
      if (!name || !category || amount<=0 || day<1 || day>28) fail('الاسم والتصنيف وقيمة موجبة ويوم من 1 إلى 28 مطلوبة')
      const paymentMethod=['cash','card','transfer'].includes(body.paymentMethod)?body.paymentMethod:'cash'
      const startDate=parseDateInput(body.startDate,cairoDate(),'تاريخ بدء المصروف الثابت')!
      const endDate=parseDateInput(body.endDate,null,'تاريخ انتهاء المصروف الثابت')
      if (endDate && endDate < startDate) fail('تاريخ انتهاء المصروف الثابت قبل تاريخ بدئه')
      return await db.tx(async(tx)=>{
        const rows=await tx.query(
          `INSERT INTO recurring_expenses(organization_id,branch_id,name,category,amount,day_of_month,note,start_date,end_date,payment_method)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,[orgId,branchId,name,category,amount,day,body.note||null,startDate,endDate,paymentMethod])
        // If this month's due day already passed, post it right away.
        const { created }=await generateDueRecurring(tx,orgId,branchId!,user.id,{explicit:true,confirmOverdraft:body.confirmOverdraft===true})
        return json({ ...rows[0], active:1, amount, paymentMethod, generated:created },201)
      })
    }
    if (p === '/recurring-expenses/generate-due' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      return await db.tx(async(tx)=>{ const r=await generateDueRecurring(tx, orgId, branchId!, user.id,
        { explicit:true, confirmOverdraft: body.confirmOverdraft===true })
        return json({ ok:true, created:r.created, deferred:r.deferred }) })
    }
    const recurringMatch=p.match(/^\/recurring-expenses\/([0-9a-f-]{36})(\/toggle)?$/i)
    if (recurringMatch && (method==='POST' || method==='DELETE')) {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      if (method==='DELETE') {
        const rows=await db.query(`DELETE FROM recurring_expenses WHERE id=$1 AND branch_id=$2 RETURNING id`,[recurringMatch[1],branchId])
        if (!rows.length) fail('المصروف الثابت غير موجود',404)
        return json({ ok:true })
      }
      // Strict boolean: Boolean('false') is true, so a stringly-typed
      // client used to switch a paused expense back ON.
      if (typeof body.active !== 'boolean') fail('قيمة active لازم تكون true أو false')
      await ensureRecurringPauseSchema(db)
      return await db.tx(async(tx)=>{
        const row=(await tx.query(
          `SELECT * FROM recurring_expenses WHERE id=$1 AND branch_id=$2 FOR UPDATE`,
          [recurringMatch[1],branchId]))[0]
        if (!row) fail('المصروف الثابت غير موجود',404)
        const shape=(r:any)=>({ ...r, active:r.active?1:0, amount:Number(r.amount||0) })
        // Re-sending the current state is a no-op: in particular a repeated
        // «off» must not move the pause start (updated_at) forward, or the
        // months already paused would post on resume.
        if (Boolean(row.active) === body.active) return json(shape(row))
        if (!body.active) {
          const rows=await tx.query(
            `UPDATE recurring_expenses SET active=false,updated_at=now()
             WHERE id=$1 RETURNING *`,[row.id])
          return json(shape(rows[0]))
        }
        // Resuming: record the paused interval so generation skips it.
        // While inactive nothing else updates the row (generation only
        // touches active definitions), so updated_at is the pause moment
        // — including for rows paused before this fix existed. The first
        // paused month is the first whose due date fell after the pause;
        // a month already due while active still posts. The last paused
        // month is the one before the resume month, so pausing and
        // resuming inside one month still posts that month.
        const today=cairoDate(), period=today.slice(0,7)
        const addMonths=(ym:string,n:number)=>{
          const [yy,mm]=ym.split('-').map(Number)
          return new Date(Date.UTC(yy,mm-1+n,1)).toISOString().slice(0,7)
        }
        const pausedDate=row.updated_at
          ? new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Cairo'})
              .format(new Date(row.updated_at)) : today
        const pausedPeriod=/^\d{4}-\d{2}-\d{2}$/.test(pausedDate)
          ? pausedDate.slice(0,7) : period
        const dueDay=Math.min(28,Math.max(1,Number(row.day_of_month||1)))
        let dueDate=`${pausedPeriod}-${String(dueDay).padStart(2,'0')}`
        const startDate=isValidDateOnly(String(row.start_date||'').slice(0,10))
          ? String(row.start_date).slice(0,10) : null
        if (startDate && startDate.slice(0,7)===pausedPeriod && dueDate<startDate)
          dueDate=startDate
        let pausedFrom=dueDate>pausedDate ? pausedPeriod : addMonths(pausedPeriod,1)
        const pausedThrough=addMonths(period,-1)
        // An earlier pause interval the generation pointer has not passed
        // yet (cash-deferred backlog) must not be forgotten: keep its
        // start and extend the skip to this resume.
        const prevFrom=/^\d{4}-\d{2}$/.test(String(row.paused_from_period||''))
          ? String(row.paused_from_period) : null
        const prevThrough=/^\d{4}-\d{2}$/.test(String(row.paused_through_period||''))
          ? String(row.paused_through_period) : null
        const lastGenerated=row.last_generated_period
          ? String(row.last_generated_period).slice(0,7) : null
        if (prevFrom && prevThrough && (!lastGenerated || lastGenerated<prevThrough)
            && prevFrom<pausedFrom) pausedFrom=prevFrom
        const rows=await tx.query(
          `UPDATE recurring_expenses SET active=true,updated_at=now(),
             paused_from_period=$2,paused_through_period=$3
           WHERE id=$1 RETURNING *`,
          [row.id, pausedFrom<=pausedThrough?pausedFrom:null,
           pausedFrom<=pausedThrough?pausedThrough:null])
        // Post what is due now (active backlog + current month, paused
        // months skipped) instead of waiting for the next finance read;
        // the lazy cash guard still defers rather than overdrawing.
        await generateDueRecurring(tx,orgId,branchId!,user.id)
        const fresh=(await tx.query(
          `SELECT * FROM recurring_expenses WHERE id=$1`,[row.id]))[0]
        return json(shape(fresh||rows[0]))
      })
    }
    if (p === '/owner-transactions' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const rows=await db.query(
        `SELECT *, COALESCE(legacy_date::date,(created_at AT TIME ZONE 'Africa/Cairo')::date) AS tx_date
         FROM owner_transactions WHERE branch_id=$1 ORDER BY tx_date ASC, created_at ASC`,[branchId])
      let balance=0,totalContributions=0,totalWithdrawals=0
      const items=rows.map((r:any)=>{ const amount=Number(r.amount||0); if(r.type==='contribution'){balance+=amount;totalContributions+=amount}else{balance-=amount;totalWithdrawals+=amount} return { ...r,date:dateOnly(r.tx_date),amount,balanceAfter:money(balance) } })
      return json({ items:items.reverse(), totalContributions:money(totalContributions), totalWithdrawals:money(totalWithdrawals), netBalance:money(balance) })
    }
    if (p === '/owner-transactions' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const type=body.type==='withdrawal'?'withdrawal':'contribution', amount=money(body.amount)
      const date=parseDateInput(body.date,cairoDate(),'تاريخ عملية المالك')!
      const paymentMethod=['cash','card','transfer'].includes(body.paymentMethod)?body.paymentMethod:'cash'
      if (amount<=0) fail('مبلغ موجب مطلوب')
      if (date > cairoDate()) fail('تاريخ عملية المالك لا يمكن أن يكون في المستقبل')
      return await db.tx(async(tx)=>{
        const cashGuard = type==='withdrawal' && paymentMethod==='cash'
          ? await assertCashAvailable(tx,{orgId,branchId:branchId!,amount,confirmOverdraft:body.confirmOverdraft})
          : { available:0, overdraft:0 }
        const rows=await tx.query(
          `INSERT INTO owner_transactions(organization_id,branch_id,type,amount,legacy_date,note,user_id,payment_method,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,($5::text::date+time '12:00') AT TIME ZONE 'Africa/Cairo') RETURNING *`,
          [orgId,branchId,type,amount,date,body.note||null,user.id,paymentMethod])
        if (paymentMethod==='cash') await treasuryEntry(tx,{
          orgId,branchId,userId:user.id,
          type:type==='contribution'?'OWNER_CONTRIBUTION':'OWNER_WITHDRAWAL',
          refType:'owner_transaction',refId:rows[0].id,
          amountIn:type==='contribution'?amount:0,
          amountOut:type==='withdrawal'?amount:0,
          note:body.note||(type==='contribution'?'إيداع مالك':'سحب مالك'),
          createdAt:`${date}T12:00:00`})
        if (cashGuard.overdraft>0) await audit(tx,user,'owner_withdrawal_overdraft','owner_transaction',rows[0].id,
          { amount, availableBefore:cashGuard.available, overdraft:cashGuard.overdraft })
        return json({ ...rows[0],date,amount,paymentMethod,
          ...(cashGuard.overdraft>0?{overdraft:cashGuard.overdraft,availableBefore:cashGuard.available}:{}) },201)
      })
    }
    const ownerMatch=p.match(/^\/owner-transactions\/([0-9a-f-]{36})$/i)
    if (ownerMatch && method==='DELETE') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      return await db.tx(async(tx)=>{
        const gone=(await tx.query(
          `SELECT * FROM owner_transactions WHERE id=$1 AND branch_id=$2 AND organization_id=$3 FOR UPDATE`,
          [ownerMatch[1],branchId,orgId]))[0]
        if (!gone) fail('العملية غير موجودة',404)
        // Deleting a cash contribution reverses money OUT of the
        // treasury: if it was already spent, that silently drove the
        // safe negative. Same confirm-overdraft gate as any payout.
        const cashGuard = gone.type==='contribution' && (gone.payment_method||'cash')==='cash'
          ? await assertCashAvailable(tx,{orgId,branchId:branchId!,
              amount:money(gone.amount),confirmOverdraft:body.confirmOverdraft})
          : { available:0, overdraft:0 }
        await tx.query(`DELETE FROM owner_transactions WHERE id=$1`,[gone.id])
        // Reverse the treasury movement instead of erasing history.
        if ((gone.payment_method||'cash')==='cash') await treasuryEntry(tx,{
          orgId,branchId,userId:user.id,type:'OWNER_TX_REVERSAL',
          refType:'owner_transaction',refId:gone.id,
          amountIn:gone.type==='withdrawal'?money(gone.amount):0,
          amountOut:gone.type==='contribution'?money(gone.amount):0,
          note:'عكس عملية مالك محذوفة'})
        if (cashGuard.overdraft>0) await audit(tx,user,'owner_contribution_delete_overdraft',
          'owner_transaction',gone.id,
          { amount:money(gone.amount), availableBefore:cashGuard.available, overdraft:cashGuard.overdraft })
        return json({ ok:true,
          ...(cashGuard.overdraft>0?{overdraft:cashGuard.overdraft,availableBefore:cashGuard.available}:{}) })
      })
    }
    if (p === '/treasury' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const [agg] = await db.query(
        `SELECT COALESCE(SUM(amount_in-amount_out),0) AS balance,
           COALESCE(SUM(amount_in),0) AS total_in, COALESCE(SUM(amount_out),0) AS total_out,
           COALESCE(SUM(amount_in-amount_out) FILTER (WHERE account='drawer'),0) AS drawer_net,
           COALESCE(SUM(amount_in-amount_out) FILTER (WHERE account<>'drawer'),0) AS treasury_net,
           COALESCE(SUM(amount_in) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Cairo')::date = $2::date),0) AS today_in,
           COALESCE(SUM(amount_out) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Cairo')::date = $2::date),0) AS today_out
         FROM cash_ledger WHERE branch_id=$1 AND organization_id=$3`,
        [branchId, cairoDate(), orgId])
      const byType = await db.query(
        `SELECT entry_type, COALESCE(SUM(amount_in),0) AS total_in,
           COALESCE(SUM(amount_out),0) AS total_out, COUNT(*)::int AS count
         FROM cash_ledger WHERE branch_id=$1 AND organization_id=$2
         GROUP BY entry_type ORDER BY entry_type`, [branchId, orgId])
      const recent = await db.query(
        `SELECT cl.*, u.name AS user_name FROM cash_ledger cl
         LEFT JOIN users u ON u.id = cl.user_id
         WHERE cl.branch_id=$1 AND cl.organization_id=$2
         ORDER BY cl.created_at DESC LIMIT 100`, [branchId, orgId])
      return json({
        balance: money(agg.balance), totalIn: money(agg.total_in), totalOut: money(agg.total_out),
        drawerNet: money(agg.drawer_net), treasuryNet: money(agg.treasury_net),
        todayIn: money(agg.today_in), todayOut: money(agg.today_out),
        byType: byType.map((r:any)=>({ entryType:r.entry_type, totalIn:money(r.total_in),
          totalOut:money(r.total_out), count:r.count })),
        recent: recent.map((r:any)=>({ ...aliasRow(r), amountIn:money(r.amount_in),
          amountOut:money(r.amount_out), entryType:r.entry_type, account:r.account,
          userName:r.user_name || null })),
      })
    }
    if (p === '/budgets' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const periodMonth=String(body.periodMonth||''), category=String(body.category||'').trim(), planned=money(body.plannedAmount)
      // A real calendar month and a real amount: '2026-13' used to store a
      // dead budget no report could ever match, and 'abc' became planned 0.
      const monthNum=Number(periodMonth.slice(5,7))
      if (!/^\d{4}-\d{2}$/.test(periodMonth)||monthNum<1||monthNum>12||!category
        ||body.plannedAmount==null||body.plannedAmount===''||!Number.isFinite(Number(body.plannedAmount))
        ||Number(body.plannedAmount)<0) fail('الشهر والتصنيف وقيمة غير سالبة مطلوبة')
      return await db.tx(async(tx)=>{
        const existing=await tx.query(`SELECT id FROM budgets WHERE branch_id=$1 AND period_month=$2 AND category=$3 FOR UPDATE`,[branchId,periodMonth,category])
        const rows=existing.length
          ? await tx.query(`UPDATE budgets SET planned_amount=$2,updated_at=now() WHERE id=$1 RETURNING *`,[existing[0].id,planned])
          : await tx.query(`INSERT INTO budgets(organization_id,branch_id,period_month,category,planned_amount) VALUES ($1,$2,$3,$4,$5) RETURNING *`,[orgId,branchId,periodMonth,category,planned])
        return json({ ...rows[0],plannedAmount:planned })
      })
    }

    // ---- Excel product export/import -----------------------------------
    if (p === '/products/export' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const assignedWh = await assignedWarehouseIds(db, user)
      const rows=await db.query(
        `SELECT pr.name AS "اسم المنتج", c.name AS "التصنيف", COALESCE(b.name,'') AS "الماركة",
           v.sku AS "SKU", COALESCE(v.barcode,'') AS "الباركود", COALESCE(v.size,'') AS "المقاس",
           COALESCE(v.color,'') AS "اللون", COALESCE(v.material,pr.material,'') AS "الخامة",
           v.cost_price AS "سعر التكلفة", v.sell_price AS "سعر البيع",
           CASE WHEN $3::uuid[] IS NULL THEN COALESCE(bi.quantity,0)
             ELSE COALESCE((SELECT SUM(wi.quantity) FROM warehouse_inventory wi
               JOIN warehouses w ON w.id = wi.warehouse_id
               WHERE wi.variant_id = v.id AND w.branch_id = $1 AND w.active
                 AND w.id = ANY($3::uuid[])),0) END AS "الكمية",
           v.min_quantity AS "حد التنبيه", COALESCE(v.reorder_qty,10) AS "إعادة الطلب",
           v.base_unit AS "الوحدة الأساسية", v.purchase_unit AS "وحدة الشراء", v.purchase_unit_factor AS "معامل الشراء",
           v.sale_unit AS "وحدة البيع", v.sale_unit_factor AS "معامل البيع",
           v.quarter_dozen_price AS "سعر ربع الدستة", v.half_dozen_price AS "سعر نصف الدستة", v.dozen_price AS "سعر الدستة",
           CASE WHEN pr.online_visible THEN 'نعم' ELSE 'لا' END AS "ظاهر في المتجر",
           COALESCE(pr.image,'') AS "رابط الصورة"
         FROM product_variants v JOIN products pr ON pr.id=v.product_id JOIN categories c ON c.id=pr.category_id
         LEFT JOIN brands b ON b.id=pr.brand_id LEFT JOIN branch_inventory bi ON bi.variant_id=v.id AND bi.branch_id=$1
         WHERE pr.organization_id=$2
         ORDER BY pr.name,v.sku`,[branchId,orgId,assignedWh ? [...assignedWh] : null])
      return json({ items:rows,total:rows.length })
    }
    if (p === '/products/import' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const rowsIn=Array.isArray(body.rows)?body.rows:[]
      if (!rowsIn.length) fail('لا توجد صفوف للاستيراد')
      if (rowsIn.length>2000) fail('الحد الأقصى 2000 صف في المرة الواحدة')
      await ensureSharedBarcodeSchema(db)
      const mode=body.mode==='skip'?'skip':'update'
      const updateQuantities=body.updateQuantities===true
      return await db.tx(async(tx)=>{
        let created=0,updated=0,skipped=0
        const importErrors: Array<{ row: number; sku: string; error: string }> = []
        // Imported quantities land in one named warehouse; with several
        // warehouses the target must be explicit, never guessed.
        const importWarehouse = await resolveWarehouse(tx, orgId, branchId!, body.warehouseId, { actor: user })
        if (!body.warehouseId) {
          const whCount = await tx.query(
            'SELECT COUNT(*)::int AS n FROM warehouses WHERE organization_id=$1 AND branch_id=$2 AND active',
            [orgId, branchId])
          if (Number(whCount[0].n) > 1 && (updateQuantities
              || rowsIn.some((r: any) => Number(r?.quantity || 0) > 0)))
            fail('الفرع فيه أكتر من مخزن — اختر مخزن الاستيراد الأول', 409)
        }
        // Plan limit at import time (single-product create already checks):
        // count current products once inside the tx, then refuse the whole
        // import atomically when a NEW product would pass max_products.
        // Variants of an existing product do not consume the limit, exactly
        // like assertPlanLimit('products') counts product rows.
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
          [orgId + ':plan-limit:products'])
        const seenImportSkus = new Set<string>()
        let productCount = tenant.max_products === null ? 0
          : Number((await tx.query(
              'SELECT COUNT(*)::int AS n FROM products WHERE organization_id=$1', [orgId]))[0].n)
        for (const [rowIndex, raw] of rowsIn.entries()) {
          const productName=String(raw.productName||'').trim(), categoryName=String(raw.categoryName||'').trim()
          if (!productName||!categoryName) { skipped++; continue }
          // Negative/fractional quantities or prices reject the row with a
          // visible reason — never silently clamp/truncate imported stock.
          let importVals: any[]; let importQty: number
          let importOnline: boolean | null = null
          try {
            // Units are a closed list (mirror of the Excel parser/local
            // import): an unknown unit stored verbatim breaks pack pricing.
            const importUnits = ['piece','quarter-dozen','half-dozen','dozen',
              'pair','pack','box','meter','kg','liter']
            for (const [value, label] of [[raw.baseUnit,'الوحدة الأساسية'],
              [raw.purchaseUnit,'وحدة الشراء'], [raw.saleUnit,'وحدة البيع']] as const) {
              const unit = String(value || 'piece').trim() || 'piece'
              if (!importUnits.includes(unit)) fail(`${label} وحدة غير معروفة: ${unit}`)
            }
            // Online visibility round-trips through the sheet as نعم/لا
            // (or a boolean); anything else is a row error, never a guess.
            if (raw.onlineVisible != null && String(raw.onlineVisible).trim() !== '') {
              const v = typeof raw.onlineVisible === 'boolean'
                ? String(raw.onlineVisible)
                : String(raw.onlineVisible).trim().toLowerCase()
              if (['true','نعم','1','yes'].includes(v)) importOnline = true
              else if (['false','لا','0','no'].includes(v)) importOnline = false
              else fail('قيمة «ظاهر في المتجر» لازم تكون نعم أو لا')
            }
            importVals=[String(raw.size||'').trim()||null,String(raw.color||'').trim()||null,String(raw.material||'').trim()||null,
              strictPrice(raw.costPrice,'سعر التكلفة',0),strictPrice(raw.sellPrice,'سعر البيع',0),
              strictInt(raw.minQuantity,'حد التنبيه',{min:0,fallback:5}),
              strictInt(raw.reorderQty,'كمية إعادة الطلب',{min:0,fallback:10}),
              String(raw.baseUnit||'piece'),String(raw.purchaseUnit||'piece'),
              strictInt(raw.purchaseUnitFactor,'معامل الشراء',{min:1,fallback:1}),
              String(raw.saleUnit||'piece'),
              strictInt(raw.saleUnitFactor,'معامل البيع',{min:1,fallback:1}),
              raw.quarterDozenPrice==null||raw.quarterDozenPrice==='' ? null:strictPrice(raw.quarterDozenPrice,'سعر ربع الدستة'),
              raw.halfDozenPrice==null||raw.halfDozenPrice==='' ? null:strictPrice(raw.halfDozenPrice,'سعر نصف الدستة'),
              raw.dozenPrice==null||raw.dozenPrice==='' ? null:strictPrice(raw.dozenPrice,'سعر الدستة')]
            importQty=strictInt(raw.quantity,'الكمية',{min:0,fallback:0})
            if (raw.image != null && String(raw.image).trim()) validProductImage(raw.image)
          } catch (e: any) {
            skipped++
            importErrors.push({ row: rowIndex + 1, sku: String(raw.sku||'').trim(),
              error: e?.message || 'قيم غير صالحة' })
            continue
          }
          const rawSku=String(raw.sku||'').trim()
          // Same SKU twice in one file: the second row must be reported,
          // never silently overwrite the first row's size/price/stock.
          if (rawSku && seenImportSkus.has(rawSku.toLowerCase())) {
            skipped++; importErrors.push({ row: rowIndex + 1, sku: rawSku,
              error: `SKU ${rawSku} مكرر داخل الملف نفسه — الصف اترفض والأول فضل زي ما هو` })
            continue
          }
          if (rawSku) seenImportSkus.add(rawSku.toLowerCase())
          const sku=rawSku||`TAYBA-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2,7).toUpperCase()}`
          const rawBarcode=canonicalBarcode(raw.barcode)
          if (rawBarcode) await lockBarcode(tx, orgId, rawBarcode)
          const bySku=(await tx.query(
            `SELECT v.*,pr.name AS product_name FROM product_variants v JOIN products pr ON pr.id=v.product_id
             WHERE v.organization_id=$2 AND v.sku=$1 LIMIT 1 FOR UPDATE OF v`,[sku,orgId]))[0]
          const barcodeRows=rawBarcode?await tx.query(
            `SELECT v.*,pr.name AS product_name FROM product_variants v JOIN products pr ON pr.id=v.product_id
             WHERE v.organization_id=$2 AND v.barcode=$1 FOR UPDATE OF v`,[rawBarcode,orgId]):[]
          // Shared factory code: pick the size this row describes; never
          // overwrite a different size/SKU that happens to carry the code.
          const rowSize=normalizeArabicText(raw.size), rowColor=normalizeArabicText(raw.color)
          const byBarcode=barcodeRows.find((r:any)=>normalizeArabicText(r.size)===rowSize
            && normalizeArabicText(r.color)===rowColor) || null
          if (bySku && barcodeRows.length && !barcodeRows.some((r:any)=>r.id===bySku.id)) {
            skipped++; importErrors.push({ row: rowIndex + 1, sku,
              error: `الباركود ${rawBarcode} مستخدم لمنتج «${barcodeRows[0].product_name}» — الصف اترفض ومفيش حاجة اتكتبت فوقه` })
            continue
          }
          // Same product (by name) + new size/color sharing the factory
          // code: create that size under the existing product. A different
          // product name is a conflict — never overwrite another size.
          const sharedProductId = !bySku && barcodeRows.length && !byBarcode
            && barcodeRows.every((r:any)=>r.product_id===barcodeRows[0].product_id)
            && normalizeArabicText(barcodeRows[0].product_name)===normalizeArabicText(productName)
            ? barcodeRows[0].product_id : null
          if (!bySku && barcodeRows.length && !byBarcode && !sharedProductId) {
            skipped++; importErrors.push({ row: rowIndex + 1, sku,
              error: `الباركود ${rawBarcode} موجود على مقاس/لون مختلف (${barcodeRows.map((r:any)=>[r.size,r.color].filter(Boolean).join('/')||'عام').join('، ')}) لمنتج «${barcodeRows[0].product_name}» — الصف اترفض بدل الكتابة فوق مقاس تاني` })
            continue
          }
          if (bySku && byBarcode && bySku.id !== byBarcode.id) {
            skipped++; importErrors.push({ row: rowIndex + 1, sku,
              error: `تعارض: SKU ${sku} لصنف والباركود ${rawBarcode} لصنف آخر — الصف اترفض` })
            continue
          }
          if (byBarcode && !bySku && String(raw.sku||'').trim() && byBarcode.sku !== sku) {
            skipped++; importErrors.push({ row: rowIndex + 1, sku,
              error: `الباركود ${rawBarcode} موجود على SKU مختلف (${byBarcode.sku}) لمنتج «${byBarcode.product_name}» — الصف اترفض بدل الكتابة فوقه` })
            continue
          }
          const existing=bySku||byBarcode
          // Re-import without a barcode column must never replace the
          // barcode already printed on shelf labels.
          const barcode=rawBarcode||existing?.barcode||await internalBarcode(tx, orgId)
          if (existing && mode==='skip') { skipped++; continue }
          const cat=(await tx.query(`INSERT INTO categories(organization_id,name) VALUES ($1,$2) ON CONFLICT(organization_id,name) DO UPDATE SET name=EXCLUDED.name RETURNING id`,[orgId,categoryName]))[0]
          const brandName=String(raw.brandName||'').trim()
          const brand=brandName?(await tx.query(`INSERT INTO brands(organization_id,name) VALUES ($1,$2) ON CONFLICT(organization_id,name) DO UPDATE SET name=EXCLUDED.name RETURNING id`,[orgId,brandName]))[0]:null
          const vals=[barcode,...importVals]
          const qty=importQty
          const applyImportUpdate=async(variantId:string,productId:string,rowVals:any[])=>{
            await assertBarcodeShareable(tx, orgId, rowVals[0], productId)
            await tx.query(`UPDATE products SET name=$2,category_id=$3,brand_id=COALESCE($4,brand_id),material=COALESCE($5,material),online_visible=COALESCE($6,online_visible),image=COALESCE($7,image),updated_at=now() WHERE id=$1`,
              [productId,productName,cat.id,brand?.id||null,String(raw.material||'').trim()||null,
               importOnline, raw.image != null && String(raw.image).trim() ? validProductImage(raw.image) : null])
            await tx.query(
              `UPDATE product_variants SET barcode=$2,size=$3,color=$4,material=$5,cost_price=$6,sell_price=$7,min_quantity=$8,reorder_qty=$9,
                 base_unit=$10,purchase_unit=$11,purchase_unit_factor=$12,sale_unit=$13,sale_unit_factor=$14,
                 quarter_dozen_price=$15,half_dozen_price=$16,dozen_price=$17,updated_at=now() WHERE id=$1`,
              [variantId,...rowVals])
            if (updateQuantities) {
              const inv=(await tx.query(`SELECT quantity FROM warehouse_inventory WHERE warehouse_id=$1 AND variant_id=$2 FOR UPDATE`,[importWarehouse.id,variantId]))[0]
              const oldQty=Number(inv?.quantity||0)
              if (qty!==oldQty) {
                await adjustWarehouseStock(tx,{branchId:branchId!,warehouseId:importWarehouse.id,
                  variantId,delta:qty-oldQty,allowNegative:true})
                await stockMovement(tx,{orgId,branchId:branchId!,warehouseId:importWarehouse.id,
                  variantId,type:'ADJUSTMENT',quantity:qty-oldQty,
                  referenceType:'excel_import',userId:user.id})
              }
            }
          }
          // Duplicate size/color of the same product hits
          // UNIQUE(product_id,size,color): that must skip/update this row,
          // never abort (and roll back) the whole file.
          const sameSizeColor=async(productId:string,exceptId?:string)=>{
            if (!rowSize || !rowColor) return null
            const rows=await tx.query(
              'SELECT * FROM product_variants WHERE product_id=$1 FOR UPDATE',[productId])
            return rows.find((r:any)=>r.id!==exceptId
              && normalizeArabicText(r.size)===rowSize
              && normalizeArabicText(r.color)===rowColor) || null
          }
          if (existing) {
            const clash=await sameSizeColor(existing.product_id, existing.id)
            if (clash) {
              skipped++; importErrors.push({ row: rowIndex + 1, sku,
                error: `المقاس/اللون ده موجود أصلًا على SKU مختلف (${clash.sku}) لنفس المنتج — الصف اترفض وباقي الملف كمل` })
              continue
            }
            await applyImportUpdate(existing.id, existing.product_id, vals)
            updated++
          } else {
            let product=sharedProductId?{id:sharedProductId}:(await tx.query(`SELECT id FROM products WHERE organization_id=$3 AND lower(name)=lower($1) AND category_id=$2 LIMIT 1`,[productName,cat.id,orgId]))[0]
            if (!product && tenant.max_products !== null && productCount >= tenant.max_products)
              throw new HttpError(
                `الاستيراد هيعدّي حد الخطة الحالية (المنتجات: ${tenant.max_products}). رقِّ الخطة أو قلّل الصفوف الجديدة.`,
                403, { code: 'PLAN_LIMIT', kind: 'products', limit: tenant.max_products, planCode: tenant.plan_code })
            if (!product) { productCount++; product=(await tx.query(
              `INSERT INTO products(organization_id,name,category_id,brand_id,material,image,online_visible) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
              [orgId,productName,cat.id,brand?.id||null,String(raw.material||'').trim()||null,
               raw.image != null && String(raw.image).trim() ? validProductImage(raw.image) : null,
               importOnline ?? false]))[0] }
            const dup=await sameSizeColor(product.id)
            if (dup) {
              if (mode==='skip' || (rawSku && rawSku!==dup.sku)) {
                skipped++
                if (rawSku && rawSku!==dup.sku) importErrors.push({ row: rowIndex + 1, sku,
                  error: `المقاس/اللون ده موجود أصلًا على SKU مختلف (${dup.sku}) لنفس المنتج — الصف اترفض وباقي الملف كمل` })
                continue
              }
              // Same size/color, no conflicting SKU: this row updates the
              // variant already there (keeping its printed barcode when
              // the file has none) instead of inserting a duplicate.
              await applyImportUpdate(dup.id, product.id,
                [rawBarcode||dup.barcode,...importVals])
              updated++
              continue
            }
            await assertBarcodeShareable(tx, orgId, barcode, product.id)
            const variant=(await tx.query(
              `INSERT INTO product_variants(organization_id,product_id,sku,barcode,size,color,material,cost_price,sell_price,min_quantity,reorder_qty,
                 base_unit,purchase_unit,purchase_unit_factor,sale_unit,sale_unit_factor,quarter_dozen_price,half_dozen_price,dozen_price)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
              [orgId,product.id,sku,...vals]))[0]
            await adjustWarehouseStock(tx,{branchId:branchId!,warehouseId:importWarehouse.id,
              variantId:variant.id,delta:qty})
            if (qty>0) await stockMovement(tx,{orgId,branchId:branchId!,
              warehouseId:importWarehouse.id,variantId:variant.id,type:'OPENING_STOCK',
              quantity:qty,referenceType:'excel_import',userId:user.id})
            created++
          }
        }
        await audit(tx,user,'import','products',null,{created,updated,skipped,mode})
        return json({ ok:true,created,updated,skipped,errors:importErrors })
      })
    }

    // ---- data health / reconciliation ----------------------------------
    if (p === '/infrastructure/health' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      await db.query('SELECT 1')
      return json({ ok:true, localDatabase:true, online:true, schemaVersion:'Neon/Postgres', mode:'server' })
    }
    if (p === '/reconciliation' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const bad = needBranch(); if (bad) return bad
      const [row]=await db.query(
        `SELECT
          (SELECT COUNT(*)::int FROM customers c WHERE c.organization_id=$2 AND ABS(c.balance - COALESCE((SELECT SUM(s.total-s.paid) FROM sales s WHERE s.customer_id=c.id AND s.status='completed'),0)
             + COALESCE((SELECT SUM(amount) FROM customer_payments cp WHERE cp.customer_id=c.id AND cp.status='completed'),0))>0.01) AS customer_mismatches,
          (SELECT COUNT(*)::int FROM suppliers sp WHERE sp.organization_id=$2 AND ABS(sp.balance
             - (COALESCE((SELECT SUM(total-COALESCE(returned_amount,0)) FROM purchases pu WHERE pu.supplier_id=sp.id AND pu.status='completed'),0)
             - COALESCE((SELECT SUM(amount) FROM supplier_payments pay WHERE pay.supplier_id=sp.id AND pay.status='completed'),0)
             + COALESCE((SELECT SUM(COALESCE(refund_amount,0)) FROM purchase_returns pr WHERE pr.supplier_id=sp.id AND pr.status='completed'),0)))>0.01) AS supplier_mismatches,
          (SELECT COUNT(*)::int FROM branch_inventory bi WHERE bi.branch_id=$1 AND bi.quantity<0) AS stock_mismatches,
          (SELECT COUNT(*)::int FROM register_sessions rs WHERE rs.branch_id=$1 AND rs.status='closed' AND rs.expected_cash IS NOT NULL
             AND ABS(rs.expected_cash - (rs.opening_float + COALESCE((SELECT SUM(amount_in-amount_out) FROM cash_ledger cl WHERE cl.register_session_id=rs.id),0)))>0.01) AS cash_mismatches,
          (SELECT COUNT(*)::int FROM sale_items si JOIN sales s ON s.id=si.sale_id LEFT JOIN product_variants v ON v.id=si.variant_id WHERE s.organization_id=$2 AND v.id IS NULL) AS reference_mismatches,
          (SELECT COUNT(*)::int FROM sales s WHERE s.branch_id=$1 AND s.status='completed'
             AND ABS(s.total - (GREATEST(0,COALESCE((SELECT SUM(total) FROM sale_items si WHERE si.sale_id=s.id),0)-s.discount)
               + CASE WHEN s.tax_inclusive THEN 0 ELSE COALESCE(s.tax_amount,0) END
               + COALESCE(s.delivery_fee,0)))>0.01) AS invariant_mismatches,
          (SELECT COUNT(*)::int FROM sales WHERE branch_id=$1 AND status='completed') AS sales_count,
          (SELECT COALESCE(SUM(total),0) FROM sales WHERE branch_id=$1 AND status='completed') AS sales_total`,[branchId,orgId])
      return json({
        customers:{mismatches:row.customer_mismatches}, suppliers:{mismatches:row.supplier_mismatches},
        stock:{mismatches:row.stock_mismatches}, cash:{mismatches:row.cash_mismatches},
        references:{mismatches:row.reference_mismatches}, invariants:{mismatches:row.invariant_mismatches},
        summary:{salesCount:row.sales_count,salesTotal:money(row.sales_total)},
      })
    }




    // ---- online store admin: link, settings, orders ---------------------
    if (p === '/online-store' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const settings = await onlineStoreSettings(db, orgId)
      const [counts] = await db.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'new')::int AS new_count,
                COUNT(*) FILTER (WHERE status IN ('confirmed','preparing','ready','shipped'))::int AS active_count,
                COUNT(*)::int AS total_count,
                COALESCE(SUM(total) FILTER (WHERE status = 'delivered'), 0) AS delivered_total
         FROM online_orders WHERE organization_id = $1`, [orgId])
      return json({
        slug: tenant.slug, path: `/shop/${tenant.slug}`, settings,
        counts: {
          new: Number(counts.new_count), active: Number(counts.active_count),
          total: Number(counts.total_count), deliveredTotal: money(counts.delivered_total),
        },
      })
    }
    if (p === '/online-orders' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const status = u.searchParams.get('status') || ''
      const search = (u.searchParams.get('q') || '').trim()
      const { page, pageSize, offset } = pageParams(u, 200)
      const [ordersCount] = await db.query(
        `SELECT COUNT(*)::int AS total FROM online_orders o
         WHERE o.organization_id = $1
           AND ($2 = '' OR o.status = $2)
           AND ($3 = '' OR lower(o.order_no) LIKE $3 ESCAPE '\\'
                OR ${arabicSearchSql('o.customer_name')} LIKE $3 ESCAPE '\\'
                OR ($4 <> '' AND COALESCE(o.customer_phone_normalized,'') LIKE '%' || $4 || '%'))`,
        [orgId, status, arabicLikePattern(search), phoneSearchDigits(search)])
      const rows = await db.query(
        `SELECT o.*, b.name AS branch_name, pb.name AS pickup_branch_name,
           s.invoice_no AS sale_invoice_no,
           COALESCE((SELECT json_agg(json_build_object(
             'id', i.id, 'variantId', i.variant_id, 'productName', i.product_name,
             'size', i.size, 'color', i.color, 'quantity', i.quantity,
             'unitPrice', i.unit_price, 'total', i.total) ORDER BY i.product_name)
             FROM online_order_items i WHERE i.order_id = o.id), '[]') AS items,
           COALESCE((SELECT json_agg(json_build_object(
             'branch_id', a.branch_id, 'branch_name', br.name,
             'warehouse_id', a.warehouse_id, 'warehouse_name', w2.name,
             'variant_id', a.variant_id, 'product_name', i2.product_name,
             'quantity', a.quantity) ORDER BY br.name, i2.product_name)
             FROM online_order_allocations a
             JOIN branches br ON br.id = a.branch_id
             LEFT JOIN warehouses w2 ON w2.id = a.warehouse_id
             JOIN online_order_items i2 ON i2.id = a.order_item_id
             WHERE a.order_id = o.id), '[]') AS allocations
         FROM online_orders o
         LEFT JOIN branches b ON b.id = o.branch_id
         LEFT JOIN branches pb ON pb.id = o.pickup_branch_id
         LEFT JOIN sales s ON s.id = o.sale_id
         WHERE o.organization_id = $1
           AND ($2 = '' OR o.status = $2)
           AND ($3 = '' OR lower(o.order_no) LIKE $3 ESCAPE '\\'
                OR ${arabicSearchSql('o.customer_name')} LIKE $3 ESCAPE '\\'
                OR ($6 <> '' AND COALESCE(o.customer_phone_normalized,'') LIKE '%' || $6 || '%'))
         ORDER BY o.created_at DESC LIMIT $4 OFFSET $5`,
        [orgId, status, arabicLikePattern(search), pageSize, offset, phoneSearchDigits(search)])
      return json({
        ...pageMeta(Number(ordersCount.total || 0), page, pageSize),
        items: rows.map((r: any) => onlineOrderJson(r, (r.items || []).map((i: any) => ({
          id: i.id, variant_id: i.variantId, product_name: i.productName, size: i.size,
          color: i.color, quantity: i.quantity, unit_price: i.unitPrice, total: i.total,
        })), r.allocations || [])),
      })
    }
    const onlineOrderMatch = p.match(/^\/online-orders\/([0-9a-f-]{36})$/i)
    if (onlineOrderMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const next = String(body.status || '')
      const feeOnly = !next && body.deliveryFee !== undefined
      if (!feeOnly && !ONLINE_ORDER_NEXT[next] && next !== 'cancelled')
        fail('حالة طلب غير صحيحة')
      await ensureOnlineOrderTaxSchema(db)
      return await db.tx(async (tx) => {
        const order = (await tx.query(
          'SELECT * FROM online_orders WHERE id = $1 AND organization_id = $2 FOR UPDATE',
          [onlineOrderMatch[1], orgId]))[0]
        if (!order) fail('الطلب غير موجود', 404)
        // Delivery fee can still be set/corrected after confirmation, until
        // the order is executed — total follows immediately. But never in
        // the same request that cancels/returns it: the fee used to land
        // on the cancelled order's total first (scenario3).
        if (body.deliveryFee !== undefined && ['cancelled', 'returned'].includes(next))
          fail('رسوم التوصيل ما تتعدلش مع إلغاء أو مرتجع الطلب', 409)
        if (feeOnly || body.deliveryFee !== undefined) {
          if (['delivered', 'cancelled', 'returned'].includes(order.status))
            fail('رسوم التوصيل ما تتعدلش بعد تنفيذ الطلب أو إلغائه', 409)
          // null used to clear the fee and true charged 1: only a real
          // number (Arabic digits / decimal comma included) counts.
          const parsedFee = parseSettingNumber(body.deliveryFee)
          if (parsedFee === null || parsedFee > 100000) fail('رسوم توصيل غير صحيحة')
          const fee = money(parsedFee)
          // Pickup is collected at the shop: a delivery fee on it is a
          // charge for a trip that never happens.
          if (order.fulfillment === 'pickup' && fee > 0)
            fail('طلب الاستلام من المحل مالوش رسوم توصيل', 409)
          // Exclusive VAT stays in the total when the fee is corrected.
          const taxOnTop = order.tax_inclusive ? 0 : money(order.tax_amount || 0)
          await tx.query(
            `UPDATE online_orders SET delivery_fee = $2,
               total = subtotal + $2 + $3, updated_at = now() WHERE id = $1`,
            [order.id, fee, taxOnTop])
          order.delivery_fee = fee
          order.total = money(Number(order.subtotal) + fee + taxOnTop)
          await audit(tx, user, 'online_order_delivery_fee', 'online_order', order.id,
            { orderNo: order.order_no, deliveryFee: fee, total: order.total })
          if (feeOnly) return json(await onlineOrderWithItems(tx, order.id))
        }
        if (order.status === next) {
          // Legacy delivered order (before item-14 fix): record its sale now,
          // exactly once, without touching stock again.
          if (next === 'delivered' && !order.sale_id) {
            await recordOnlineOrderSale(tx, order, user)
            await audit(tx, user, 'online_order_sale_recorded', 'online_order', order.id,
              { orderNo: order.order_no, total: money(order.total) })
          }
          return json(await onlineOrderWithItems(tx, order.id))
        }
        // «طلع للتوصيل» is for delivery orders only; a pickup order goes
        // ready -> delivered at the counter, never shipped.
        if (next === 'shipped' && order.fulfillment === 'pickup')
          fail('طلب الاستلام من المحل ما بيطلعش توصيل — سلّمه من الفرع', 409)
        if (!(ONLINE_ORDER_NEXT[order.status] || []).includes(next))
          fail(`لا يمكن نقل الطلب من ${order.status} إلى ${next}`, 409)
        if (next === 'cancelled' && order.stock_reserved)
          await restockOnlineOrder(tx, order, user.id, 'ONLINE_ORDER_CANCEL')
        if (next === 'returned') {
          await restockOnlineOrder(tx, order, user.id, 'ONLINE_ORDER_RETURN')
          await voidOnlineOrderSale(tx, order, user)
        }
        await tx.query(
          `UPDATE online_orders SET status = $2,
             stock_reserved = CASE WHEN $2 IN ('cancelled','returned') THEN false ELSE stock_reserved END,
             delivered_at = CASE WHEN $2 = 'delivered' THEN COALESCE(delivered_at, now()) ELSE delivered_at END,
             returned_at = CASE WHEN $2 = 'returned' THEN now() ELSE returned_at END,
             cancel_reason = CASE WHEN $2 = 'cancelled'
               THEN COALESCE($3, cancel_reason) ELSE cancel_reason END,
             updated_at = now() WHERE id = $1`,
          [order.id, next, (() => {
            if (body.cancelReason === undefined || body.cancelReason === null) return null
            if (typeof body.cancelReason !== 'string') fail('سبب الإلغاء غير صحيح')
            // Admin/WhatsApp text: collapse forged lines, bound length.
            return body.cancelReason
              .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, ' ')
              .replace(/\s+/g, ' ').trim().slice(0, 200) || null
          })()])
        // Delivered = sold: revenue/profit/cash enter the books once,
        // without deducting the already-reserved stock again.
        let sale = null
        if (next === 'delivered') {
          const fresh = (await tx.query(
            'SELECT * FROM online_orders WHERE id = $1', [order.id]))[0]
          sale = await recordOnlineOrderSale(tx, fresh, user)
        }
        await audit(tx, user, 'online_order_status', 'online_order', order.id,
          { orderNo: order.order_no, from: order.status, to: next,
            saleInvoiceNo: sale?.invoice_no || null })
        const withItems = await onlineOrderWithItems(tx, order.id)
        return json(sale ? { ...withItems, saleId: sale.id, saleInvoiceNo: sale.invoice_no } : withItems)
      })
    }
    // Hide/show a product in the online store without touching POS stock.
    const onlineVisibilityMatch = p.match(/^\/products\/([0-9a-f-]{36})\/online-visibility$/i)
    if (onlineVisibilityMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      // Boolean or refused: 'false'/0/null used to SHOW the product.
      if (typeof body.onlineVisible !== 'boolean')
        fail('قيمة الظهور في المتجر لازم تكون true أو false')
      const rows = await db.query(
        'UPDATE products SET online_visible = $2, updated_at = now() WHERE id = $1 AND organization_id = $3 RETURNING id, online_visible',
        [onlineVisibilityMatch[1], body.onlineVisible, orgId])
      if (!rows.length) fail('المنتج غير موجود', 404)
      return json({ id: rows[0].id, onlineVisible: Boolean(rows[0].online_visible) })
    }

    // Replace the generic category illustration with a real product photo
    // (or clear it back to generic with image: null). Presentation only —
    // never touches price, stock or variants.
    const productImageMatch = p.match(/^\/products\/([0-9a-f-]{36})\/image$/i)
    if (productImageMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const raw = validProductImage(body.image)
      const rows = await db.query(
        'UPDATE products SET image = $2, updated_at = now() WHERE id = $1 AND organization_id = $3 RETURNING id, image',
        [productImageMatch[1], raw, orgId])
      if (!rows.length) fail('المنتج غير موجود', 404)
      return json({ id: rows[0].id, image: rows[0].image })
    }


    // ---- organization / subscription / onboarding ------------------------
    if (p === '/organization' && method === 'GET') {
      const [usage] = await db.query(
        `SELECT (SELECT COUNT(*)::int FROM branches WHERE organization_id=$1 AND active) AS branches,
                (SELECT COUNT(*)::int FROM users WHERE organization_id=$1 AND active) AS users,
                (SELECT COUNT(*)::int FROM products WHERE organization_id=$1) AS products,
                (SELECT COUNT(*)::int FROM sales WHERE organization_id=$1 AND status='completed') AS sales`,
        [orgId])
      return json({ ...tenantSummary(tenant, isManager), usage, isPlatformAdmin: Boolean((user as any).platform_admin) })
    }
    if (p === '/subscription' && method === 'GET') return json(tenantSummary(tenant, isManager))
    if (p === '/plans' && method === 'GET') {
      const rows = await db.query(
        `SELECT code, name, max_branches, max_users, max_products, monthly_price_egp, features
         FROM subscription_plans WHERE active AND code <> 'legacy' ORDER BY monthly_price_egp`)
      return json(rows.map((r: any) => ({ ...r, monthlyPriceEgp: Number(r.monthly_price_egp) })))
    }
    // ---- manual InstaPay subscriptions (no automated payment provider) ---
    // Customer transfers via InstaPay, submits the transaction reference as
    // proof, and the platform admin approves/rejects; approval activates or
    // extends the subscription. Recipient details come from server env so
    // they are never invented in code.
    const instapayInstructions = () => {
      const recipient = String(process.env.INSTAPAY_RECIPIENT || '').trim()
      return {
        method: 'manual_instapay',
        configured: Boolean(recipient),
        recipient: recipient || null,
        recipientName: String(process.env.INSTAPAY_RECIPIENT_NAME || '').trim() || null,
        supportPhone: String(process.env.INSTAPAY_SUPPORT_PHONE || '').trim() || null,
        steps: [
          'اختر الخطة وعدد الشهور واعرف الإجمالي.',
          'حوّل الإجمالي من تطبيق إنستا باي إلى الحساب الظاهر هنا، واكتب كود متجرك في ملاحظة التحويل إن أمكن.',
          'انسخ رقم/مرجع العملية من إيصال إنستا باي والصقه هنا مع اسم المُحوِّل.',
          'هنراجع التحويل يدويًا ونفعّل الاشتراك؛ الحالة هتظهر هنا (قيد المراجعة/مفعّل/مرفوض).',
        ],
      }
    }
    if (p === '/billing/instapay' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const requests = await db.query(
        `SELECT * FROM payment_transactions
         WHERE organization_id = $1 AND provider = 'instapay' AND purpose = 'subscription'
         ORDER BY created_at DESC LIMIT 20`, [orgId])
      return json({ instructions: instapayInstructions(), requests: aliasRows(requests),
        isPlatformAdmin: Boolean((user as any).platform_admin) })
    }
    if (p === '/billing/instapay' && method === 'POST') {
      if (user.role !== 'admin') fail('إدارة الاشتراك لمالك المتجر فقط', 403)
      // The grandfathered legacy shop has no expiry and unlimited limits;
      // letting it buy a paid plan would replace legacy with a capped,
      // expiring one on approval. There is nothing to renew here.
      if (tenant.plan_code === 'legacy')
        fail('متجرك على الخطة الحالية بدون انتهاء — لا يحتاج تجديد اشتراك', 409)
      const planCode = ['basic', 'growth'].includes(body.planCode) ? body.planCode : fail('اختر خطة basic أو growth')
      const months = [1, 3, 6, 12].includes(Number(body.months)) ? Number(body.months) : fail('عدد الشهور يجب أن يكون 1 أو 3 أو 6 أو 12')
      const proofReference = String(body.proofReference || body.transactionReference || '').trim().replace(/\s+/g, '')
      if (!/^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/.test(proofReference))
        fail('اكتب رقم/مرجع عملية إنستا باي كما يظهر في الإيصال')
      const senderName = String(body.senderName || '').trim().slice(0, 120) || null
      const senderPhone = body.senderPhone ? normalizePhone(body.senderPhone) : null
      const proofNote = String(body.proofNote || '').trim().slice(0, 500) || null
      const plan = (await db.query(
        'SELECT * FROM subscription_plans WHERE code = $1 AND active', [planCode]))[0]
      if (!plan) fail('خطة غير صالحة')
      const amount = money(Number(plan.monthly_price_egp) * months)
      // IP cap on proof submissions: each one lands in the platform
      // admin's manual-review queue, so flooding it is a review DoS even
      // from throwaway trial shops. 10/hour/IP; a real owner submits one.
      if (!(await reserveAttempt(db, `instapay:${clientIp(req)}`, 10, 60)))
        fail('طلبات دفع كتير في وقت قصير — استنى شوية وحاول تاني', 429)
      const duplicate = await db.query(
        `SELECT id, organization_id FROM payment_transactions
         WHERE provider = 'instapay' AND proof_reference = $1
           AND status IN ('pending_review','paid') LIMIT 1`, [proofReference])
      if (duplicate.length)
        throw new HttpError('رقم العملية ده متسجل قبل كده؛ لو التحويل بتاعك تواصل مع الدعم برقم العملية.', 409,
          { code: 'PROOF_ALREADY_USED' })
      let rows: any[]
      try {
        rows = await db.query(
          `INSERT INTO payment_transactions(organization_id, branch_id, provider, purpose, plan_code,
             amount, months, status, proof_reference, provider_reference, sender_name, sender_phone,
             proof_note, submitted_at, metadata)
           VALUES ($1,$2,'instapay','subscription',$3,$4,$5,'pending_review',$6,$6,$7,$8,$9,now(),$10)
           RETURNING *`,
          [orgId, branchId, planCode, amount, months, proofReference, senderName, senderPhone, proofNote,
           JSON.stringify({ requestedBy: user.id, organizationSlug: tenant.slug })])
      } catch (e: any) {
        if (String(e?.message || '').includes('uq_payment_instapay_proof'))
          throw new HttpError('رقم العملية ده متسجل قبل كده؛ لو التحويل بتاعك تواصل مع الدعم برقم العملية.', 409,
            { code: 'PROOF_ALREADY_USED' })
        throw e
      }
      return json({ ok: true, request: aliasRow(rows[0]), instructions: instapayInstructions(),
        message: 'وصلنا إثبات التحويل وهو قيد المراجعة اليدوية. الاشتراك هيتفعّل بعد التأكد من وصول المبلغ.' }, 201)
    }
    if (p === '/billing/checkout' && method === 'POST') {
      if (user.role !== 'admin') fail('إدارة الاشتراك لمالك المتجر فقط', 403)
      // Compatibility: checkout is manual InstaPay now, never a gateway.
      return json({ ok: true, checkoutUrl: null, providerConfigured: false,
        integrationStatus: 'manual_instapay', instructions: instapayInstructions(),
        message: 'الدفع يدوي بتحويل إنستا باي: حوّل ثم سجّل رقم العملية من شاشة الاشتراك للمراجعة والتفعيل اليدوي.' })
    }
    if (p === '/admin/subscription-payments' && method === 'GET') {
      if (!(user as any).platform_admin) fail('تفعيل الاشتراكات لأدمن المنصة فقط', 403)
      const status = String(u.searchParams.get('status') || 'pending_review')
      const rows = await db.query(
        `SELECT pt.*, o.name AS organization_name, o.slug AS organization_slug,
                pl.name AS plan_name
         FROM payment_transactions pt
         JOIN organizations o ON o.id = pt.organization_id
         LEFT JOIN subscription_plans pl ON pl.code = pt.plan_code
         WHERE pt.provider = 'instapay' AND pt.purpose = 'subscription'
           AND ($1 = 'all' OR pt.status = $1)
         ORDER BY pt.created_at DESC LIMIT 100`, [status])
      return json({ items: aliasRows(rows), total: rows.length })
    }
    const reviewMatch = p.match(/^\/admin\/subscription-payments\/([0-9a-f-]{36})$/i)
    if (reviewMatch && method === 'PATCH') {
      if (!(user as any).platform_admin) fail('تفعيل الاشتراكات لأدمن المنصة فقط', 403)
      const action = body.action === 'approve' ? 'approve' : body.action === 'reject' ? 'reject' : fail('action يجب أن تكون approve أو reject')
      const reviewNote = String(body.reviewNote || '').trim().slice(0, 500) || null
      return await db.tx(async (tx) => {
        const payment = (await tx.query(
          `SELECT * FROM payment_transactions WHERE id = $1
             AND provider = 'instapay' AND purpose = 'subscription' FOR UPDATE`, [reviewMatch[1]]))[0]
        if (!payment) fail('طلب الاشتراك غير موجود', 404)
        if (payment.status !== 'pending_review')
          throw new HttpError('الطلب ده اتراجع قبل كده وحالته الحالية: ' + payment.status, 409,
            { code: 'ALREADY_REVIEWED', status: payment.status })
        if (action === 'reject') {
          const rows = await tx.query(
            `UPDATE payment_transactions SET status = 'rejected', reviewed_by = $2,
               reviewed_at = now(), review_note = $3, updated_at = now()
             WHERE id = $1 RETURNING *`, [payment.id, user.id, reviewNote])
          return json({ ok: true, request: aliasRow(rows[0]),
            message: 'اترفض طلب الاشتراك. العميل يقدر يراجع بيانات التحويل ويرسل طلبًا جديدًا.' })
        }
        const months = [1, 3, 6, 12].includes(Number(payment.months)) ? Number(payment.months) : 1
        const sub = (await tx.query(
          'SELECT * FROM subscriptions WHERE organization_id = $1 FOR UPDATE', [payment.organization_id]))[0]
        // Approval must never replace the grandfathered legacy plan
        // (no expiry, unlimited) with a capped expiring one — a payment
        // queued before the submit-side guard, or submitted in error,
        // is rejected/refunded instead of activated.
        if (sub?.plan_code === 'legacy')
          throw new HttpError(
            'المتجر ده على خطة legacy بدون انتهاء؛ اعتماد الدفع هيستبدلها بخطة محدودة. ارفض الطلب وردّ المبلغ.',
            409, { code: 'LEGACY_PLAN_PROTECTED' })
        const now = new Date()
        const currentEnd = sub?.current_period_end ? new Date(sub.current_period_end) : null
        // Downgrade must not strip a paid period: approving a cheaper /
        // smaller plan while the current period still runs used to swap
        // plan_code immediately. Defer: the payment stays pending_review
        // and approval succeeds once the paid period ends (or refund it).
        // Status does not matter here: a cancelled/past_due subscription
        // whose paid period still runs is still a paid period.
        if (sub && sub.plan_code !== payment.plan_code && currentEnd && currentEnd > now) {
          const plans = await tx.query(
            'SELECT * FROM subscription_plans WHERE code IN ($1, $2)',
            [sub.plan_code, payment.plan_code])
          const cur = plans.find((x: any) => x.code === sub.plan_code)
          const next = plans.find((x: any) => x.code === payment.plan_code)
          const lim = (v: any) => v == null ? Infinity : Number(v)
          const isDowngrade = cur && next && (
            Number(next.monthly_price_egp) < Number(cur.monthly_price_egp) ||
            lim(next.max_branches) < lim(cur.max_branches) ||
            lim(next.max_users) < lim(cur.max_users) ||
            lim(next.max_products) < lim(cur.max_products))
          if (isDowngrade) throw new HttpError(
            `تخفيض الخطة لا يسري قبل نهاية الفترة المدفوعة (${currentEnd.toISOString().slice(0, 10)}). الطلب يفضل قيد المراجعة ويُعتمد بعدها، أو ارفضه وردّ المبلغ.`,
            409, { code: 'PLAN_DOWNGRADE_DEFERRED', currentPeriodEnd: currentEnd.toISOString(),
              currentPlanCode: sub.plan_code, requestedPlanCode: payment.plan_code })
        }
        const base = currentEnd && currentEnd > now ? currentEnd : now
        const periodEnd = addMonthsClamped(base, months)
        // Extending a running period keeps its original start; setting
        // start = old end put current_period_start in the future.
        // Activating also clears any trial marker so it cannot resurface.
        const periodStart = currentEnd && currentEnd > now && sub?.current_period_start
          ? new Date(sub.current_period_start) : base
        if (sub) {
          await tx.query(
            `UPDATE subscriptions SET plan_code = $2, status = 'active',
               current_period_start = $4, trial_ends_at = NULL,
               current_period_end = $3, cancel_at_period_end = false, updated_at = now()
             WHERE organization_id = $1`,
            [payment.organization_id, payment.plan_code, periodEnd.toISOString(), periodStart.toISOString()])
        } else {
          await tx.query(
            `INSERT INTO subscriptions(organization_id, plan_code, status, current_period_start, current_period_end)
             VALUES ($1,$2,'active',now(),$3)`,
            [payment.organization_id, payment.plan_code, periodEnd.toISOString()])
        }
        const rows = await tx.query(
          `UPDATE payment_transactions SET status = 'paid', reviewed_by = $2,
             reviewed_at = now(), review_note = $3, updated_at = now()
           WHERE id = $1 RETURNING *`, [payment.id, user.id, reviewNote])
        return json({ ok: true, request: aliasRow(rows[0]), currentPeriodEnd: periodEnd.toISOString(),
          message: 'اتفعّل الاشتراك يدويًا بعد مراجعة تحويل إنستا باي.' })
      })
    }
    if (p === '/billing/payments' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const rows = await db.query(
        'SELECT * FROM payment_transactions WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100', [orgId])
      return json({ items: aliasRows(rows), total: rows.length })
    }
    if (p === '/onboarding' && method === 'GET') {
      const [counts] = await db.query(
        `SELECT (SELECT COUNT(*)::int FROM branches WHERE organization_id=$1 AND active) AS branches,
                (SELECT COUNT(*)::int FROM products WHERE organization_id=$1) AS products,
                (SELECT COUNT(*)::int FROM users WHERE organization_id=$1 AND active) AS users,
                (SELECT COUNT(*)::int FROM sales WHERE organization_id=$1 AND status='completed') AS sales`,
        [orgId])
      const state = (await db.query(
        'SELECT * FROM organization_onboarding WHERE organization_id = $1', [orgId]))[0] || {}
      const tax = await db.query(
        `SELECT 1 FROM settings WHERE organization_id = $1 AND key = 'taxNumber' AND value <> ''`, [orgId])
      const steps = [
        { key: 'organization', label: 'إنشاء المتجر', done: true },
        { key: 'branch', label: 'فرع واحد على الأقل', done: Number(counts.branches) > 0 },
        { key: 'products', label: 'إضافة/استيراد منتجات', done: Number(counts.products) > 0 },
        { key: 'users', label: 'إضافة بائع', done: Number(counts.users) > 1 },
        { key: 'printer', label: 'اختبار الطابعة', done: Boolean(state.printer_tested) },
        { key: 'taxProfile', label: 'البيانات الضريبية', done: Boolean(state.tax_profile_done) || tax.length > 0 },
        { key: 'firstSale', label: 'أول فاتورة بيع', done: Number(counts.sales) > 0 },
        { key: 'training', label: 'تدريب البائع', done: Boolean(state.training_done) },
      ]
      const doneCount = steps.filter((x) => x.done).length
      return json({ steps, doneCount, totalSteps: steps.length,
        percent: Math.round((doneCount / steps.length) * 100),
        completedAt: state.completed_at || null, counts })
    }
    if (p === '/onboarding' && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const flags: Record<string, string> = {
        storeProfileDone: 'store_profile_done', printerTested: 'printer_tested',
        taxProfileDone: 'tax_profile_done', trainingDone: 'training_done',
      }
      const sets: string[] = []; const vals: any[] = [orgId]
      for (const [key, col] of Object.entries(flags)) if (body[key] !== undefined) {
        // Boolean('false') is true: a string flag used to mark the step
        // done when the client meant to un-mark it.
        if (typeof body[key] !== 'boolean') fail('قيمة خطوة الإعداد لازم تكون true أو false')
        vals.push(body[key]); sets.push(`${col} = $${vals.length}`)
      }
      if (!sets.length) fail('لا توجد خطوات لتحديثها')
      await db.query(
        `INSERT INTO organization_onboarding(organization_id) VALUES ($1) ON CONFLICT (organization_id) DO NOTHING`, [orgId])
      const rows = await db.query(
        `UPDATE organization_onboarding SET ${sets.join(', ')}, updated_at = now()
         WHERE organization_id = $1 RETURNING *`, vals)
      return json({ ok: true, state: rows[0] })
    }

    // ---- branch transfers + consolidated report --------------------------
    if (p === '/reports/branches-summary' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const fromRaw = u.searchParams.get('from'), toRaw = u.searchParams.get('to')
      const from = fromRaw ? parseDateInput(fromRaw, null, 'تاريخ بداية الفترة')! : '0001-01-01'
      const to = toRaw ? parseDateInput(toRaw, null, 'تاريخ نهاية الفترة')! : '9999-12-31'
      // No params = all-time summary (existing UI contract); an explicit
      // period is validated and capped like every other report.
      if (fromRaw && toRaw) assertValidPeriod(from, to)
      else if (from > to) fail('تاريخ بداية الفترة بعد تاريخ نهايتها — راجع الفترة')
      const rows = await db.query(
        `SELECT b.id, b.code, b.name, b.active,
           COALESCE((SELECT SUM(total) FROM sales s WHERE s.branch_id=b.id AND s.status='completed'
             AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0) AS sales_total,
           (SELECT COUNT(*)::int FROM sales s WHERE s.branch_id=b.id AND s.status='completed'
             AND COALESCE(s.legacy_date::date,(s.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date) AS sales_count,
           COALESCE((SELECT SUM(total) FROM sale_returns sr WHERE sr.branch_id=b.id AND sr.status='completed'
             AND COALESCE(sr.legacy_date::date,(sr.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0) AS returns_total,
           COALESCE((SELECT SUM(amount) FROM expenses e WHERE e.branch_id=b.id
             AND COALESCE(e.legacy_date::date,(e.created_at AT TIME ZONE 'Africa/Cairo')::date) BETWEEN $2::date AND $3::date),0) AS expenses_total,
           COALESCE((SELECT SUM(bi.quantity * v.cost_price) FROM branch_inventory bi
             JOIN product_variants v ON v.id=bi.variant_id WHERE bi.branch_id=b.id),0) AS inventory_value,
           (SELECT COUNT(*)::int FROM users usr WHERE usr.branch_id=b.id AND usr.active) AS users_count
         FROM branches b WHERE b.organization_id = $1 ORDER BY b.code`, [orgId, from, to])
      const branches = rows.map((r: any) => ({
        id: r.id, code: r.code, name: r.name, active: r.active,
        salesTotal: money(r.sales_total), salesCount: r.sales_count,
        returnsTotal: money(r.returns_total), netSales: money(Number(r.sales_total) - Number(r.returns_total)),
        expensesTotal: money(r.expenses_total), inventoryValue: money(r.inventory_value),
        usersCount: r.users_count,
      }))
      const totals = branches.reduce((acc: any, b: any) => ({
        salesTotal: money(acc.salesTotal + b.salesTotal), salesCount: acc.salesCount + b.salesCount,
        returnsTotal: money(acc.returnsTotal + b.returnsTotal), netSales: money(acc.netSales + b.netSales),
        expensesTotal: money(acc.expensesTotal + b.expensesTotal),
        inventoryValue: money(acc.inventoryValue + b.inventoryValue),
      }), { salesTotal: 0, salesCount: 0, returnsTotal: 0, netSales: 0, expensesTotal: 0, inventoryValue: 0 })
      return json({ from, to, branches, totals })
    }
    if (p === '/stock-transfers' && method === 'POST') {
      if (!isManager) fail('التحويل بين المخازن للمدير فقط', 403)
      assertFeature(tenant, 'transfers', 'التحويل بين المخازن')
      // Postgres UUIDs are case-insensitive: normalize before comparing.
      const norm = (v: unknown) => isUuid(v) ? String(v).toLowerCase() : null
      let fromBranchId = norm(body.fromBranchId)
      let toBranchId = norm(body.toBranchId)
      const fromWarehouseId = norm(body.fromWarehouseId)
      const toWarehouseId = norm(body.toWarehouseId)
      if ((body.fromWarehouseId && !fromWarehouseId) || (body.toWarehouseId && !toWarehouseId))
        fail('المخزن غير موجود في متجرك', 404)
      if (fromWarehouseId && toWarehouseId && fromWarehouseId === toWarehouseId)
        fail('اختر مخزنين مختلفين للتحويل')
      if (!fromWarehouseId && !toWarehouseId
          && (!fromBranchId || !toBranchId || fromBranchId === toBranchId))
        fail('اختر فرعين مختلفين للتحويل')
      if (body.notes != null && typeof body.notes !== 'string') fail('ملاحظات التحويل غير صالحة')
      const requestedStatus = body.status === 'draft' ? 'draft' : 'completed'
      const items = Array.isArray(body.items) ? body.items : []
      if (!items.length) fail('لا توجد أصناف للتحويل')
      const merged = new Map<string, number>()
      for (const raw of items) {
        const it = raw && typeof raw === 'object' ? raw : {}
        if (!isUuid(it.variantId)) fail('صنف غير صالح')
        assertPieceOnly(it, 'كمية التحويل')
        const variantId = String(it.variantId).toLowerCase()
        const qty = strictInt(it.quantity, 'كمية التحويل', { min: 1 })
        merged.set(variantId, (merged.get(variantId) || 0) + qty)
      }
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey
        ? body.idempotencyKey.slice(0, 128) : null
      return await db.tx(async (tx) => {
        // Resolve warehouses first (they carry their branch); branch-only
        // requests (legacy UI) use each branch's first warehouse.
        const loadWarehouse = async (wid: string | null, bid: string | null) => {
          if (wid) {
            const row = (await tx.query(
              'SELECT * FROM warehouses WHERE id = $1 AND organization_id = $2', [wid, orgId]))[0]
            if (!row) fail('المخزن غير موجود في متجرك', 404)
            if (bid && row.branch_id !== bid)
              fail('المخزن لا يتبع الفرع المختار', 409)
            return row
          }
          return branchWarehouse(tx, orgId, bid!, { actor: user })
        }
        const fromWh = await loadWarehouse(fromWarehouseId, fromBranchId)
        const toWh = await loadWarehouse(toWarehouseId, toBranchId)
        fromBranchId = fromWh.branch_id; toBranchId = toWh.branch_id
        if (fromWh.id === toWh.id) fail('اختر مخزنين مختلفين للتحويل')
        if (requestedStatus === 'completed') {
          await assertWarehouseAccess(tx, user, fromWh.id)
          await assertWarehouseAccess(tx, user, toWh.id)
        } else {
          await assertAnyWarehouseAccess(tx, user, [fromWh.id, toWh.id])
        }
        for (const bid of [fromBranchId, toBranchId]) {
          const branch = (await tx.query(
            'SELECT id, active FROM branches WHERE id = $1 AND organization_id = $2', [bid, orgId]))[0]
          if (!branch) fail('فرع غير موجود في متجرك', 404)
          if (bid === toBranchId && bid !== fromBranchId && !branch.active)
            fail('الفرع المستقبِل معطّل — فعّله أولًا أو اختر فرعًا آخر', 409)
          if (user.role !== 'admin' && bid !== user.branch_id) {
            const access = await tx.query(
              'SELECT 1 FROM user_branches WHERE user_id = $1 AND branch_id = $2', [user.id, bid])
            if (!access.length) fail('ليس لديك صلاحية على أحد فرعي التحويل', 403)
          }
        }
        if (!toWh.active) fail(`مخزن «${toWh.name}» موقوف — لا يمكن التحويل إليه`, 409)
        if (idempotencyKey) {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [orgId + ':transfer:' + idempotencyKey])
          const prev = await tx.query(
            'SELECT * FROM stock_transfers WHERE organization_id = $1 AND idempotency_key = $2',
            [orgId, idempotencyKey])
          if (prev.length) {
            const prevItems = await tx.query(
              'SELECT variant_id, quantity FROM stock_transfer_items WHERE transfer_id = $1', [prev[0].id])
            const prevMerged = new Map(prevItems.map((r: any) =>
              [String(r.variant_id).toLowerCase(), Number(r.quantity)]))
            const samePayload = String(prev[0].from_warehouse_id || '').toLowerCase() === String(fromWh.id).toLowerCase()
              && String(prev[0].to_warehouse_id || '').toLowerCase() === String(toWh.id).toLowerCase()
              && prevMerged.size === merged.size
              && [...merged.entries()].every(([vid, qty]) => prevMerged.get(vid) === qty)
            if (!samePayload)
              throw new HttpError('مفتاح التحويل ده مستخدم لتحويل مختلف — حدّث الصفحة ونفّذ التحويل من جديد',
                409, { code: 'IDEMPOTENCY_KEY_REUSED' })
            return json({ ...aliasRow(prev[0]), duplicate: true, items: [] })
          }
        }
        const sortedLines = [...merged.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        const lines: any[] = []
        for (const [variantId, qty] of sortedLines) {
          const v = (await tx.query(
            'SELECT id, sku, cost_price FROM product_variants WHERE id = $1 AND organization_id = $2',
            [variantId, orgId]))[0]
          if (!v) fail('صنف غير موجود في متجرك', 404)
          lines.push({ variantId, qty, sku: v.sku, unitCost: cost4(v.cost_price) })
        }
        if (requestedStatus === 'completed') {
          // Lock both warehouses' rows in deterministic order; validate
          // every line before moving anything (no partial transfers).
          for (const wh of [fromWh, toWh])
            for (const l of lines)
              await tx.query(
                `INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity) VALUES ($1,$2,0)
                 ON CONFLICT (warehouse_id, variant_id) DO NOTHING`, [wh.id, l.variantId])
          const locked = await tx.query(
            `SELECT warehouse_id, variant_id, quantity FROM warehouse_inventory
             WHERE warehouse_id = ANY($1::uuid[]) AND variant_id = ANY($2::uuid[])
             ORDER BY warehouse_id, variant_id FOR UPDATE`,
            [[fromWh.id, toWh.id], lines.map((l) => l.variantId)])
          const qtyOf = (wid: string, vid: string) => Number(locked.find((r: any) =>
            String(r.warehouse_id).toLowerCase() === String(wid).toLowerCase()
            && String(r.variant_id).toLowerCase() === vid)?.quantity || 0)
          for (const l of lines) {
            const available = qtyOf(fromWh.id, l.variantId)
            if (available < l.qty)
              throw new HttpError(`المخزون لا يكفي للتحويل: ${l.sku} متاح ${available} في مخزن «${fromWh.name}» والمطلوب ${l.qty}`,
                409, { code: 'INSUFFICIENT_STOCK', variantId: l.variantId, requested: l.qty, available })
          }
        }
        const transfer = (await tx.query(
          `INSERT INTO stock_transfers(organization_id, from_branch_id, to_branch_id,
             from_warehouse_id, to_warehouse_id, status, notes, idempotency_key, created_by, completed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [orgId, fromBranchId, toBranchId, fromWh.id, toWh.id, requestedStatus,
           body.notes || null, idempotencyKey, user.id,
           requestedStatus === 'completed' ? new Date() : null]))[0]
        for (const l of lines) {
          await tx.query(
            `INSERT INTO stock_transfer_items(transfer_id, variant_id, quantity, unit_cost, received_quantity)
             VALUES ($1,$2,$3,$4,$5)`,
            [transfer.id, l.variantId, l.qty, l.unitCost,
             requestedStatus === 'completed' ? l.qty : null])
          if (requestedStatus === 'completed') {
            // Goods move at cost: capital shifts between warehouses,
            // no profit is created.
            await adjustWarehouseStock(tx, { branchId: fromBranchId!, warehouseId: fromWh.id,
              variantId: l.variantId, delta: -l.qty })
            await adjustWarehouseStock(tx, { branchId: toBranchId!, warehouseId: toWh.id,
              variantId: l.variantId, delta: l.qty })
            await stockMovement(tx, { orgId, branchId: fromBranchId!, warehouseId: fromWh.id,
              variantId: l.variantId, type: 'TRANSFER_OUT', quantity: -l.qty,
              referenceType: 'stock_transfer', referenceId: transfer.id,
              userId: user.id, unitCost: l.unitCost })
            await stockMovement(tx, { orgId, branchId: toBranchId!, warehouseId: toWh.id,
              variantId: l.variantId, type: 'TRANSFER_IN', quantity: l.qty,
              referenceType: 'stock_transfer', referenceId: transfer.id,
              userId: user.id, unitCost: l.unitCost })
          }
        }
        await audit(tx, user, 'create', 'stock_transfer', transfer.id,
          { fromWarehouseId: fromWh.id, toWarehouseId: toWh.id, items: lines.length, status: requestedStatus })
        return json({ ...aliasRow(transfer),
          fromWarehouseName: fromWh.name, toWarehouseName: toWh.name, items: lines }, 201)
      })
    }
    const transferActionMatch = p.match(/^\/stock-transfers\/([0-9a-f-]{36})$/i)
    if (transferActionMatch && method === 'PATCH') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const action = String(body.action || '')
      if (!['approve', 'ship', 'receive', 'cancel'].includes(action))
        fail('إجراء تحويل غير معروف')
      return await db.tx(async (tx) => {
        const transfer = (await tx.query(
          'SELECT * FROM stock_transfers WHERE id = $1 AND organization_id = $2 FOR UPDATE',
          [transferActionMatch[1], orgId]))[0]
        if (!transfer) fail('التحويل غير موجود', 404)
        const items = await tx.query(
          'SELECT * FROM stock_transfer_items WHERE transfer_id = $1 ORDER BY variant_id', [transfer.id])
        const fromWhId = transfer.from_warehouse_id
          || (await branchWarehouse(tx, orgId, transfer.from_branch_id)).id
        const toWhId = transfer.to_warehouse_id
          || (await branchWarehouse(tx, orgId, transfer.to_branch_id)).id
        if (action === 'ship' || (action === 'cancel' && transfer.status === 'shipped'))
          await assertWarehouseAccess(tx, user, fromWhId)
        else if (action === 'receive') {
          await assertWarehouseAccess(tx, user, toWhId)
          if (transfer.status !== 'shipped')
            await assertWarehouseAccess(tx, user, fromWhId)
        } else await assertAnyWarehouseAccess(tx, user, [fromWhId, toWhId])
        const moveOut = async () => {
          for (const i of items) {
            try {
              await adjustWarehouseStock(tx, { branchId: transfer.from_branch_id,
                warehouseId: fromWhId, variantId: i.variant_id, delta: -Number(i.quantity) })
            } catch (e: any) {
              if (e instanceof HttpError && e.status === 409)
                fail('المخزون في مخزن المصدر لا يكفي لشحن التحويل', 409)
              throw e
            }
            await stockMovement(tx, { orgId, branchId: transfer.from_branch_id,
              warehouseId: fromWhId, variantId: i.variant_id, type: 'TRANSFER_OUT',
              quantity: -Number(i.quantity), referenceType: 'stock_transfer',
              referenceId: transfer.id, userId: user.id, unitCost: cost4(i.unit_cost) })
          }
        }
        let nextStatus = transfer.status
        if (action === 'approve') {
          if (transfer.status !== 'draft') fail('الاعتماد للمسودات فقط', 409)
          nextStatus = 'approved'
        } else if (action === 'ship') {
          if (!['draft', 'approved'].includes(transfer.status))
            fail('الشحن لمسودة أو تحويل معتمد فقط', 409)
          await moveOut()
          nextStatus = 'shipped'
        } else if (action === 'receive') {
          if (!['draft', 'approved', 'shipped'].includes(transfer.status))
            fail('الاستلام لتحويل لم يكتمل فقط', 409)
          if (transfer.status !== 'shipped') await moveOut()
          const receivedIn = Array.isArray(body.items) ? body.items : []
          const receivedMap = new Map<string, number>()
          for (const raw of receivedIn) {
            const it = raw && typeof raw === 'object' ? raw : {}
            const key = isUuid(it.variantId) ? String(it.variantId).toLowerCase()
              : isUuid(it.itemId) ? String(it.itemId).toLowerCase() : ''
            if (!key) fail('بند استلام غير صالح')
            receivedMap.set(key, strictInt(it.receivedQuantity ?? it.quantity,
              'كمية الاستلام', { min: 0 }))
          }
          // receivedQuantity is the CUMULATIVE total received for the
          // line. A partial receipt used to complete the transfer and
          // the missing pieces vanished from every screen; now the
          // transfer stays 'shipped' (visible in pending alerts) with
          // the remainder still in transit until it arrives or the
          // transfer is cancelled (which returns only the remainder).
          let shortage = 0
          for (const i of items) {
            const already = Number(i.received_quantity || 0)
            const received = receivedMap.get(String(i.variant_id).toLowerCase())
              ?? receivedMap.get(String(i.id).toLowerCase())
              ?? Number(i.quantity)
            if (received > Number(i.quantity))
              fail('كمية الاستلام أكبر من كمية التحويل', 409)
            if (received < already)
              fail('كمية الاستلام التراكمية أقل من المستلم قبل كده — راجع الاستلام', 409)
            const delta = received - already
            await tx.query(
              'UPDATE stock_transfer_items SET received_quantity = $2 WHERE id = $1',
              [i.id, received])
            if (delta > 0) {
              await adjustWarehouseStock(tx, { branchId: transfer.to_branch_id,
                warehouseId: toWhId, variantId: i.variant_id, delta })
              await stockMovement(tx, { orgId, branchId: transfer.to_branch_id,
                warehouseId: toWhId, variantId: i.variant_id, type: 'TRANSFER_IN',
                quantity: delta, referenceType: 'stock_transfer',
                referenceId: transfer.id, userId: user.id, unitCost: cost4(i.unit_cost) })
            }
            i.received_quantity = received
            shortage += Number(i.quantity) - received
          }
          nextStatus = shortage > 0 ? 'shipped' : 'completed'
        } else if (action === 'cancel') {
          if (['completed', 'cancelled'].includes(transfer.status))
            fail('لا يمكن إلغاء تحويل مكتمل أو ملغى', 409)
          if (transfer.status === 'shipped') {
            // Only the unreceived remainder comes back to the source;
            // pieces already received stay at the destination.
            for (const i of items) {
              const remainder = Number(i.quantity) - Number(i.received_quantity || 0)
              if (remainder <= 0) continue
              await adjustWarehouseStock(tx, { branchId: transfer.from_branch_id,
                warehouseId: fromWhId, variantId: i.variant_id, delta: remainder })
              await stockMovement(tx, { orgId, branchId: transfer.from_branch_id,
                warehouseId: fromWhId, variantId: i.variant_id, type: 'TRANSFER_IN',
                quantity: remainder, referenceType: 'stock_transfer',
                referenceId: transfer.id, userId: user.id, unitCost: cost4(i.unit_cost) })
            }
          }
          nextStatus = 'cancelled'
        }
        const rows = await tx.query(
          `UPDATE stock_transfers SET status = $2,
             shipped_at = CASE WHEN $2 = 'shipped' THEN COALESCE(shipped_at, now()) ELSE shipped_at END,
             received_at = CASE WHEN $2 = 'completed' THEN now() ELSE received_at END,
             completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END
           WHERE id = $1 RETURNING *`, [transfer.id, nextStatus])
        await audit(tx, user, action, 'stock_transfer', transfer.id, { status: nextStatus })
        return json({ ...aliasRow(rows[0]), items: items.map((i: any) => ({
          id: i.id, variantId: i.variant_id, quantity: Number(i.quantity),
          receivedQuantity: i.received_quantity == null ? null : Number(i.received_quantity),
          remainingQuantity: Number(i.quantity) - Number(i.received_quantity || 0),
          unitCost: cost4(i.unit_cost) })) })
      })
    }
    if (p === '/stock-transfers' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const assignedWh = await assignedWarehouseIds(db, user)
      const rows = await db.query(
        `SELECT t.*, fb.code AS from_code, fb.name AS from_name, tb.code AS to_code, tb.name AS to_name,
           fw.name AS from_warehouse_name, tw.name AS to_warehouse_name,
           (SELECT COUNT(*)::int FROM stock_transfer_items i WHERE i.transfer_id = t.id) AS items_count,
           (SELECT COALESCE(SUM(quantity),0)::int FROM stock_transfer_items i WHERE i.transfer_id = t.id) AS total_quantity
         FROM stock_transfers t
         JOIN branches fb ON fb.id = t.from_branch_id
         JOIN branches tb ON tb.id = t.to_branch_id
         LEFT JOIN warehouses fw ON fw.id = t.from_warehouse_id
         LEFT JOIN warehouses tw ON tw.id = t.to_warehouse_id
         WHERE t.organization_id = $1
           AND ($2::uuid[] IS NULL OR t.from_warehouse_id = ANY($2::uuid[])
                OR t.to_warehouse_id = ANY($2::uuid[]))
         ORDER BY t.created_at DESC LIMIT 100`,
        [orgId, assignedWh ? [...assignedWh] : null])
      return json({ items: rows.map((r: any) => ({ ...aliasRow(r), itemsCount: r.items_count, totalQuantity: r.total_quantity,
          fromWarehouseName: r.from_warehouse_name, toWarehouseName: r.to_warehouse_name })),
        total: rows.length })
    }
    const transferMatch = p.match(/^\/stock-transfers\/([0-9a-f-]{36})$/i)
    if (transferMatch && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const transfer = (await db.query(
        'SELECT * FROM stock_transfers WHERE id = $1 AND organization_id = $2', [transferMatch[1], orgId]))[0]
      if (!transfer) fail('التحويل غير موجود', 404)
      await assertAnyWarehouseAccess(db, user,
        [transfer.from_warehouse_id, transfer.to_warehouse_id])
      const items = await db.query(
        `SELECT i.*, v.sku, v.size, v.color, pr.name AS product_name
         FROM stock_transfer_items i JOIN product_variants v ON v.id = i.variant_id
         JOIN products pr ON pr.id = v.product_id WHERE i.transfer_id = $1`, [transfer.id])
      return json({ ...aliasRow(transfer), items: items.map((r: any) => ({
        id: r.id, variantId: r.variant_id, quantity: Number(r.quantity),
        receivedQuantity: r.received_quantity == null ? null : Number(r.received_quantity),
        remainingQuantity: Number(r.quantity) - Number(r.received_quantity || 0),
        unitCost: cost4(r.unit_cost),
        sku: r.sku, size: r.size, color: r.color, productName: r.product_name })) })
    }

    // ---- ETA / payment / hardware interfaces (queues, no fake claims) ----
    const etaConfigured = Boolean(process.env.ETA_CLIENT_ID && process.env.ETA_CLIENT_SECRET)
    if (p === '/integrations/eta/status' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const counts = await db.query(
        'SELECT status, COUNT(*)::int AS n FROM eta_documents WHERE organization_id = $1 GROUP BY status', [orgId])
      return json({
        configured: etaConfigured, certified: false,
        mode: etaConfigured ? 'configured_unverified' : 'not_configured',
        planFeature: Boolean(tenant.features?.eta),
        queue: Object.fromEntries(counts.map((r: any) => [r.status, r.n])),
        disclaimer: 'واجهة طابور فقط: لا يوجد اعتماد أو إرسال فعلي لمصلحة الضرائب حتى اكتمال الربط والاعتماد الرسمي.',
      })
    }
    if (p === '/integrations/eta/documents' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const rows = await db.query(
        'SELECT * FROM eta_documents WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100', [orgId])
      return json({ items: aliasRows(rows), total: rows.length })
    }
    if (p === '/integrations/eta/documents' && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      if (!isUuid(body.saleId)) fail('الفاتورة مطلوبة')
      const documentType = ['receipt', 'invoice', 'return_receipt', 'return_invoice'].includes(body.documentType)
        ? body.documentType : 'receipt'
      const sale = (await db.query(
        'SELECT id, branch_id, invoice_no, total FROM sales WHERE id = $1 AND organization_id = $2',
        [body.saleId, orgId]))[0]
      if (!sale) fail('الفاتورة غير موجودة في متجرك', 404)
      assertFeature(tenant, 'eta', 'الفاتورة الإلكترونية ETA')
      const existing = await db.query(
        'SELECT * FROM eta_documents WHERE organization_id = $1 AND sale_id = $2 AND document_type = $3',
        [orgId, sale.id, documentType])
      if (existing.length) return json({ ...aliasRow(existing[0]), duplicate: true })
      const rows = await db.query(
        `INSERT INTO eta_documents(organization_id, branch_id, sale_id, document_type, status, payload)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [orgId, sale.branch_id, sale.id, documentType,
         etaConfigured ? 'queued' : 'blocked_not_configured',
         JSON.stringify({ invoiceNo: sale.invoice_no, total: Number(sale.total) })])
      return json({ ...aliasRow(rows[0]), certified: false,
        message: etaConfigured
          ? 'المستند في طابور الإرسال؛ لم يُرسل بعد.'
          : 'تم تسجيل المستند لكن ربط ETA غير مهيأ، فلم يُرسل أي شيء لمصلحة الضرائب.' }, 201)
    }
    const etaRetryMatch = p.match(/^\/integrations\/eta\/documents\/([0-9a-f-]{36})\/retry$/i)
    if (etaRetryMatch && method === 'POST') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const doc = (await db.query(
        'SELECT * FROM eta_documents WHERE id = $1 AND organization_id = $2', [etaRetryMatch[1], orgId]))[0]
      if (!doc) fail('المستند غير موجود', 404)
      if (!etaConfigured)
        throw new HttpError('ربط ETA غير مهيأ؛ المستند باقٍ في حالة blocked_not_configured ولم يُرسل.',
          409, { code: 'ETA_NOT_CONFIGURED', document: aliasRow(doc) })
      const rows = await db.query(
        `UPDATE eta_documents SET status = 'queued', attempts = attempts + 1, updated_at = now()
         WHERE id = $1 RETURNING *`, [doc.id])
      return json({ ...aliasRow(rows[0]), certified: false })
    }
    if (p === '/integrations/payments/status' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const counts = await db.query(
        'SELECT status, COUNT(*)::int AS n FROM payment_transactions WHERE organization_id = $1 GROUP BY status', [orgId])
      return json({
        provider: process.env.PAYMENT_PROVIDER || 'not_configured',
        providerConfigured: false, integrationStatus: 'not_integrated',
        queue: Object.fromEntries(counts.map((r: any) => [r.status, r.n])),
        disclaimer: 'لا توجد بوابة دفع مربوطة بعد؛ طلبات الدفع المسجلة نية شراء فقط ولم يُخصم أي مبلغ.',
      })
    }
    if (p === '/integrations/hardware/status' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const counts = await db.query(
        `SELECT device_type, status, COUNT(*)::int AS n FROM hardware_jobs
         WHERE organization_id = $1 GROUP BY device_type, status`, [orgId])
      return json({
        supportedDevices: ['printer_58', 'printer_80', 'label_printer', 'cash_drawer', 'barcode_scanner'],
        verifiedOnDevice: false, queue: counts,
        disclaimer: 'طابور مهام فقط: لا يثبت أن الطباعة/الدرج اشتغل على جهاز حقيقي حتى يؤكد عميل الجهاز إتمام المهمة.',
      })
    }
    if (p === '/hardware/jobs' && method === 'POST') {
      assertFeature(tenant, 'hardwareQueue', 'طابور الأجهزة')
      const deviceType = ['printer_58', 'printer_80', 'label_printer', 'cash_drawer', 'barcode_scanner'].includes(body.deviceType)
        ? body.deviceType : fail('نوع جهاز غير صالح')
      const jobType = ['print_receipt', 'print_label', 'open_drawer', 'test'].includes(body.jobType)
        ? body.jobType : fail('نوع مهمة غير صالح')
      const bad = needBranch(); if (bad) return bad
      const payload = body.payload && typeof body.payload === 'object' ? body.payload : {}
      if (JSON.stringify(payload).length > 20000) fail('حجم بيانات المهمة كبير جدًا', 413)
      // Opening the cash drawer is a cash action: a cashier needs a
      // manager's PIN approval (verified outside any tx so the guess
      // counter commits), and the job is bound to the caller's branch
      // (resolveBranch already checked branch access).
      let drawerApprovedBy: string | null = null
      if (jobType === 'open_drawer' && !isManager) {
        const mgr = body.managerUsername && body.managerPin
          ? (await db.query(
              'SELECT id, pin_hash, role, organization_id FROM users WHERE username = $1 AND organization_id = $2 AND active AND NOT must_change_password AND NOT must_change_pin',
              [String(body.managerUsername).trim().toLowerCase(), orgId]))[0]
          : null
        if (!mgr || !['admin', 'manager'].includes(mgr.role))
          throw new HttpError('فتح الدرج يحتاج موافقة المدير', 403, { needsManagerApproval: true })
        try {
          await verifyOperationalPin(db, mgr, String(body.managerPin), 'drawer_approval', user)
        } catch (e: any) {
          if (e instanceof HttpError && e.status === 429) throw e
          throw new HttpError('PIN المدير غير صحيح — فتح الدرج يحتاج موافقة المدير', 403,
            { needsManagerApproval: true })
        }
        drawerApprovedBy = mgr.id
      }
      const rows = await db.query(
        `INSERT INTO hardware_jobs(organization_id, branch_id, device_type, job_type, payload, created_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [orgId, branchId, deviceType, jobType,
         JSON.stringify(drawerApprovedBy ? { ...payload, managerApprovedBy: drawerApprovedBy } : payload), user.id])
      if (jobType === 'open_drawer')
        await audit(db, user, 'hardware_open_drawer', 'hardware_job', rows[0].id,
          { branchId, ...(drawerApprovedBy ? { managerApprovedBy: drawerApprovedBy } : {}) })
      return json({ ...aliasRow(rows[0]), verifiedOnDevice: false }, 201)
    }
    if (p === '/hardware/jobs' && method === 'GET') {
      const rows = await db.query(
        `SELECT * FROM hardware_jobs WHERE organization_id = $1
           AND ($2 OR branch_id = $3) ORDER BY created_at DESC LIMIT 100`,
        [orgId, isManager, branchId])
      return json({ items: aliasRows(rows), total: rows.length })
    }
    const hardwareMatch = p.match(/^\/hardware\/jobs\/([0-9a-f-]{36})$/i)
    if (hardwareMatch && method === 'PATCH') {
      const status = ['claimed', 'completed', 'failed', 'unsupported'].includes(body.status)
        ? body.status : fail('حالة مهمة غير صالحة')
      // Branch check: a non-manager device client may only claim/complete
      // jobs of its own branch; managers may service any branch in shop.
      const rows = await db.query(
        `UPDATE hardware_jobs SET status = $3,
           error_message = $4, attempts = attempts + CASE WHEN $3 IN ('claimed','failed') THEN 1 ELSE 0 END,
           claimed_at = CASE WHEN $3 = 'claimed' THEN now() ELSE claimed_at END,
           completed_at = CASE WHEN $3 = 'completed' THEN now() ELSE completed_at END,
           updated_at = now()
         WHERE id = $1 AND organization_id = $2 AND ($5 OR branch_id = $6) RETURNING *`,
        [hardwareMatch[1], orgId, status,
         body.error ? sanitizeClientText(body.error, 500) : null, isManager, branchId])
      if (!rows.length) fail('المهمة غير موجودة', 404)
      return json(aliasRow(rows[0]))
    }

    // ---- per-shop Google Drive backup -------------------------------------
    if (p === '/drive/status' && method === 'GET') {
      if (user.role !== 'admin') fail('ربط درايف لمالك المتجر فقط', 403)
      const { config, missing } = driveConfig()
      const conn = (await db.query(
        `SELECT google_email, folder_name, connected_at, last_backup_at, last_backup_status,
                last_backup_error, last_file_name
         FROM drive_connections WHERE organization_id = $1`, [orgId]))[0] || null
      return json({ configured: Boolean(config), missing: config ? [] : missing,
        picker: { configured: Boolean(process.env.GOOGLE_PICKER_API_KEY && process.env.GOOGLE_CLOUD_PROJECT_NUMBER),
          apiKey: process.env.GOOGLE_PICKER_API_KEY || null, appId: process.env.GOOGLE_CLOUD_PROJECT_NUMBER || null },
        connected: Boolean(conn), connection: conn ? {
          email: conn.google_email, folderName: conn.folder_name, connectedAt: conn.connected_at,
          lastBackupAt: conn.last_backup_at, lastBackupStatus: conn.last_backup_status,
          lastBackupError: conn.last_backup_error, lastFileName: conn.last_file_name } : null })
    }
    if (p === '/drive/connect' && method === 'POST') {
      if (user.role !== 'admin') fail('ربط درايف لمالك المتجر فقط', 403)
      const { config, missing } = driveConfig()
      if (!config) throw new HttpError('ربط درايف لسه محتاج إعداد OAuth من إدارة المنصة', 503, { code: 'DRIVE_NOT_CONFIGURED', missing })
      const state = randomBytes(32).toString('base64url')
      await db.query('DELETE FROM drive_oauth_states WHERE expires_at <= now()')
      await db.query(
        `INSERT INTO drive_oauth_states(state_hash, organization_id, user_id, expires_at)
         VALUES ($1,$2,$3, now() + interval '10 minutes')`, [hashState(state), orgId, user.id])
      return json({ url: driveAuthUrl(config, state) })
    }
    if (p === '/drive/picker-token' && method === 'POST') {
      if (user.role !== 'admin') fail('اختيار الفولدر لمالك المتجر فقط', 403)
      const { config, missing } = driveConfig()
      if (!config) throw new HttpError('ربط درايف لسه محتاج إعداد OAuth من إدارة المنصة', 503, { code: 'DRIVE_NOT_CONFIGURED', missing })
      const conn = (await db.query(
        'SELECT refresh_token_encrypted FROM drive_connections WHERE organization_id = $1', [orgId]))[0]
      if (!conn) fail('اربط درايف محلك الأول', 409)
      const accessToken = await refreshAccessToken(config, decryptToken(conn.refresh_token_encrypted, config.encryptionKey))
      return json({ accessToken })
    }
    if (p === '/drive/folder' && method === 'POST') {
      if (user.role !== 'admin') fail('اختيار الفولدر لمالك المتجر فقط', 403)
      const { config, missing } = driveConfig()
      if (!config) throw new HttpError('ربط درايف لسه محتاج إعداد OAuth من إدارة المنصة', 503, { code: 'DRIVE_NOT_CONFIGURED', missing })
      const folderId = String(body.folderId || '').trim()
      if (!folderId) fail('اختر فولدر من درايفك')
      const conn = (await db.query(
        'SELECT refresh_token_encrypted FROM drive_connections WHERE organization_id = $1', [orgId]))[0]
      if (!conn) fail('اربط درايف محلك الأول', 409)
      const accessToken = await refreshAccessToken(config, decryptToken(conn.refresh_token_encrypted, config.encryptionKey))
      const folder = await verifyDriveFolder(accessToken, folderId)
      await db.query(
        'UPDATE drive_connections SET folder_id = $2, folder_name = $3, updated_at = now() WHERE organization_id = $1',
        [orgId, folder.id, folder.name])
      return json({ ok: true, folder })
    }
    if (p === '/drive/backup-now' && method === 'POST') {
      if (user.role !== 'admin') fail('النسخ لمالك المتجر فقط', 403)
      const { config, missing } = driveConfig()
      if (!config) throw new HttpError('ربط درايف لسه محتاج إعداد OAuth من إدارة المنصة', 503, { code: 'DRIVE_NOT_CONFIGURED', missing })
      return json(await runDriveBackup(db, config, orgId, 'manual'))
    }
    if (p === '/drive/backups' && method === 'GET') {
      if (user.role !== 'admin') fail('نسخ درايف لمالك المتجر فقط', 403)
      const { config, missing } = driveConfig()
      if (!config) throw new HttpError('ربط درايف لسه محتاج إعداد OAuth من إدارة المنصة', 503, { code: 'DRIVE_NOT_CONFIGURED', missing })
      const { accessToken, folderId } = await driveAccessToken(db, config, orgId)
      return json({ items: await listBackupFiles(accessToken, folderId) })
    }
    if (p === '/drive/restore' && method === 'POST') {
      if (user.role !== 'admin') fail('الاستعادة لمالك المتجر فقط', 403)
      if (body.confirm !== 'RESTORE') fail('اكتب RESTORE للتأكيد — الاستعادة تستبدل بيانات المحل الحالية')
      const fileId = String(body.fileId || '').trim()
      if (!fileId) fail('اختر نسخة من درايف للاستعادة')
      const { config, missing } = driveConfig()
      if (!config) throw new HttpError('ربط درايف لسه محتاج إعداد OAuth من إدارة المنصة', 503, { code: 'DRIVE_NOT_CONFIGURED', missing })
      const { accessToken, folderId } = await driveAccessToken(db, config, orgId)
      const files = await listBackupFiles(accessToken, folderId)
      if (!files.some((f) => f.id === fileId)) fail('النسخة المختارة مش في فولدر نسخ محلك', 404)
      const { name, backup } = await downloadBackupFile(accessToken, fileId)
        .catch((e) => { if (e instanceof RestoreError) fail(e.message, e.status); throw e })
      const restoreOpts = {
        platformAdmin: Boolean((user as any).platform_admin),
        createdBy: user.id, source: 'drive' as const,
      }
      // Verify before touching anything: an unsigned/forged/foreign backup
      // is refused here, before any safety upload or delete.
      try { verifyShopBackup(backup, orgId, restoreOpts) }
      catch (e) { if (e instanceof RestoreError) fail(e.message, e.status); throw e }
      // Safety snapshot of the CURRENT state first (Drive copy here, plus
      // the atomic server-side snapshot inside restoreShopBackup); abort
      // if it fails.
      const safety = await runDriveBackup(db, config, orgId, 'manual', { pruneExcludeFileId: fileId })
      const result = await restoreShopBackup(db, orgId, backup, restoreOpts)
        .catch((e) => { if (e instanceof RestoreError) fail(e.message, e.status); throw e })
      await db.query(
        `INSERT INTO backup_records(organization_id, backup_type, status, storage_provider, storage_key, checksum, completed_at, restore_tested_at, created_by)
         VALUES ($1,'manual','restore_tested','google_drive',$2,$3,now(),now(),$4)`,
        [orgId, fileId, backup.checksum, user.id])
      await audit(db, user, 'restore', 'backup', fileId, { fileName: name, safetyFileId: safety.fileId, restored: result.restored, signed: result.signed, legacyUnsigned: result.legacyUnsigned, safetySnapshotId: result.safetySnapshotId })
      return json({ ok: true, fileName: name, safetyFileName: safety.fileName, ...result })
    }
    if (p === '/drive/connect' && method === 'DELETE') {
      if (user.role !== 'admin') fail('فصل درايف لمالك المتجر فقط', 403)
      const { config } = driveConfig()
      const conn = (await db.query(
        'SELECT refresh_token_encrypted FROM drive_connections WHERE organization_id = $1', [orgId]))[0]
      if (conn && config) {
        try { await revokeToken(decryptToken(conn.refresh_token_encrypted, config.encryptionKey)) } catch { /* still disconnect locally */ }
      }
      await db.query('DELETE FROM drive_connections WHERE organization_id = $1', [orgId])
      return json({ ok: true, disconnected: true })
    }

    // ---- backups (metadata) + monitoring + client errors -----------------
    if (p === '/backups' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      const rows = await db.query(
        'SELECT * FROM backup_records WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 50', [orgId])
      const latest = rows[0] || null
      return json({ items: aliasRows(rows), latest: latest ? aliasRow(latest) : null,
        restoreTested: Boolean(latest?.restore_tested_at),
        disclaimer: 'سجلات بيانات وصفية فقط؛ لا تُعد نسخة قابلة للاستعادة حتى تُسجل حالة restore_tested بعد اختبار استعادة فعلي.' })
    }
    if (p === '/backups/export' && method === 'GET') {
      if (user.role !== 'admin') fail('تصدير النسخة الكاملة لمالك المتجر فقط', 403)
      const backup = await exportShopData(db, orgId)
        .catch((e) => { if (e instanceof RestoreError) fail(e.message, e.status); throw e })
      return new Response(JSON.stringify(backup), {
        headers: {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename="kayan-backup-${cairoDate()}.json"`,
        },
      })
    }
    if (p === '/backups/restore' && method === 'POST') {
      if (user.role !== 'admin') fail('الاستعادة لمالك المتجر فقط', 403)
      if (body.confirm !== 'RESTORE') fail('اكتب RESTORE للتأكيد — الاستعادة تستبدل بيانات المحل الحالية')
      if (!body.backup || typeof body.backup !== 'object') fail('ارفع ملف نسخة كاملة صالح')
      // Signed v2 for the shop admin; unsigned legacy v1 only for a
      // platform_admin, who may also target another shop explicitly
      // (support recovery of a legacy backup). restoreShopBackup
      // re-verifies, checks ownership/FK against the DB, writes the
      // pre-restore safety snapshot and only then replaces allowlisted
      // data, all in one transaction.
      const platformAdmin = Boolean((user as any).platform_admin)
      let targetOrgId = orgId
      if (body.targetOrganizationId && body.targetOrganizationId !== orgId) {
        if (!platformAdmin) fail('استعادة نسخة لمحل تاني لأدمن المنصة فقط', 403)
        if (!isUuid(body.targetOrganizationId)) fail('المحل المستهدف غير صالح')
        targetOrgId = body.targetOrganizationId
      }
      const result = await restoreShopBackup(db, targetOrgId, body.backup, {
        platformAdmin, createdBy: user.id, source: 'upload',
      }).catch((e) => { if (e instanceof RestoreError) fail(e.message, e.status); throw e })
      await db.query(
        `INSERT INTO backup_records(organization_id, backup_type, status, storage_provider, checksum, completed_at, restore_tested_at, created_by)
         VALUES ($1,'manual','restore_tested','upload',$2,now(),now(),$3)`,
        [targetOrgId, body.backup.checksum || null, user.id])
      await audit(db, user, 'restore', 'backup', null, {
        restored: result.restored, signed: result.signed, targetOrganizationId: targetOrgId,
        legacyUnsigned: result.legacyUnsigned, safetySnapshotId: result.safetySnapshotId,
      })
      return json({ ok: true, ...result })
    }
    if (p === '/backups/safety-snapshots' && method === 'GET') {
      if (user.role !== 'admin') fail('نسخ الأمان لمالك المتجر فقط', 403)
      const items = await listSafetySnapshots(db, orgId)
      return json({ items: items.map((r: any) => ({
        id: r.id, kind: r.kind, source: r.source, checksum: r.checksum,
        sizeBytes: Number(r.size_bytes), rowCount: Number(r.row_count),
        createdAt: r.created_at, expiresAt: r.expires_at,
      })) })
    }
    const safetyMatch = p.match(/^\/backups\/safety-snapshots\/([0-9a-f-]{36})\/download$/i)
    if (safetyMatch && method === 'GET') {
      if (user.role !== 'admin') fail('نسخ الأمان لمالك المتجر فقط', 403)
      const snapshot = await downloadSafetySnapshot(db, orgId, safetyMatch[1])
      if (!snapshot) fail('نسخة الأمان غير موجودة أو انتهت', 404)
      return new Response(JSON.stringify(snapshot.backup), {
        headers: {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename="kayan-safety-${snapshot.createdAt.slice(0, 10)}.json"`,
        },
      })
    }
    if (p === '/backups' && method === 'POST') {
      if (user.role !== 'admin') fail('النسخ الاحتياطي لمالك المتجر فقط', 403)
      const backupType = body.backupType === 'scheduled' ? 'scheduled' : 'manual'
      const provider = String(process.env.BACKUP_PROVIDER || 'not_configured')
      const rows = await db.query(
        `INSERT INTO backup_records(organization_id, backup_type, status, storage_provider, created_by)
         VALUES ($1,$2,'queued',$3,$4) RETURNING *`, [orgId, backupType, provider, user.id])
      return json({ ...aliasRow(rows[0]),
        warning: 'تم تسجيل طلب النسخة فقط؛ لا يوجد عامل نسخ مربوط بعد فلم تُنشأ نسخة فعلية.' }, 201)
    }
    const backupMatch = p.match(/^\/backups\/([0-9a-f-]{36})$/i)
    if (backupMatch && method === 'PATCH') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const status = ['running', 'completed', 'failed', 'verified', 'restore_tested'].includes(body.status)
        ? body.status : fail('حالة نسخة غير صالحة')
      const rows = await db.query(
        `UPDATE backup_records SET status = $3,
           storage_provider = COALESCE($4, storage_provider), storage_key = COALESCE($5, storage_key),
           size_bytes = COALESCE($6, size_bytes), checksum = COALESCE($7, checksum),
           error_message = $8,
           started_at = CASE WHEN $3 = 'running' THEN COALESCE(started_at, now()) ELSE started_at END,
           completed_at = CASE WHEN $3 IN ('completed','verified','restore_tested') THEN COALESCE(completed_at, now()) ELSE completed_at END,
           verified_at = CASE WHEN $3 IN ('verified','restore_tested') THEN COALESCE(verified_at, now()) ELSE verified_at END,
           restore_tested_at = CASE WHEN $3 = 'restore_tested' THEN now() ELSE restore_tested_at END,
           retention_until = COALESCE($9, retention_until), updated_at = now()
         WHERE id = $1 AND organization_id = $2 RETURNING *`,
        [backupMatch[1], orgId, status, body.storageProvider || null, body.storageKey || null,
         body.sizeBytes == null ? null : Math.max(0, Math.trunc(Number(body.sizeBytes))),
         body.checksum || null, body.error ? sanitizeClientText(body.error, 500) : null,
         body.retentionUntil || null])
      if (!rows.length) fail('سجل النسخة غير موجود', 404)
      return json(aliasRow(rows[0]))
    }
    if (p === '/monitoring' && method === 'GET') {
      if (!isManager) fail('صلاحية غير كافية', 403)
      await db.query('SELECT 1')
      const [counts] = await db.query(
        `SELECT
           (SELECT COUNT(*)::int FROM eta_documents WHERE organization_id=$1 AND status IN ('blocked_not_configured','queued','failed','rejected')) AS eta_pending,
           (SELECT COUNT(*)::int FROM payment_transactions WHERE organization_id=$1 AND status='pending') AS payments_pending,
           (SELECT COUNT(*)::int FROM hardware_jobs WHERE organization_id=$1 AND status IN ('queued','claimed','failed')) AS hardware_pending,
           (SELECT COUNT(*)::int FROM error_logs WHERE organization_id=$1 AND created_at >= now() - interval '24 hours') AS errors_24h,
           (SELECT COUNT(*)::int FROM offline_sale_sync WHERE organization_id=$1 AND created_at >= now() - interval '24 hours') AS offline_sales_24h`,
        [orgId])
      const latestBackup = (await db.query(
        'SELECT status, created_at, completed_at, restore_tested_at FROM backup_records WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 1',
        [orgId]))[0] || null
      const recentErrors = user.role === 'admin' ? await db.query(
        `SELECT id, level, source, message, created_at FROM error_logs
         WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 10`, [orgId]) : []
      return json({
        ok: true, mode: 'server', schemaVersion: '0005_manual_instapay_subscriptions',
        ...tenantSummary(tenant, isManager),
        queues: {
          etaPending: counts.eta_pending, paymentsPending: counts.payments_pending,
          hardwarePending: counts.hardware_pending,
        },
        errors24h: counts.errors_24h, offlineSales24h: counts.offline_sales_24h,
        latestBackup, recentErrors,
      })
    }
    if (p === '/error-logs' && method === 'GET') {
      if (user.role !== 'admin') fail('صلاحية غير كافية', 403)
      const rows = await db.query(
        `SELECT id, branch_id, user_id, level, source, message, context, created_at
         FROM error_logs WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100`, [orgId])
      return json({ items: aliasRows(rows), total: rows.length })
    }
    if (p === '/client-errors' && method === 'POST') {
      const reports = Array.isArray(body.reports) ? body.reports : null
      if (!reports) fail('reports مطلوبة')
      if (reports.length > 50) fail('الحد الأقصى 50 تقريرًا في الدفعة', 413)
      const [recent] = await db.query(
        `SELECT COUNT(*)::int AS n FROM error_logs
         WHERE organization_id = $1 AND source = 'client' AND created_at >= now() - interval '1 minute'`,
        [orgId])
      if (Number(recent.n) + reports.length > 300)
        throw new HttpError('تم تجاوز حد تقارير الأخطاء؛ حاول بعد دقيقة', 429, { code: 'RATE_LIMITED' })
      let accepted = 0, dropped = 0
      for (const report of reports) {
        if (!report || typeof report !== 'object') { dropped++; continue }
        const message = sanitizeClientText(report.message || report.name || '', 500)
        if (!message) { dropped++; continue }
        const context = {
          ...sanitizeClientContext(report.context),
          fingerprint: sanitizeClientText(report.fingerprint || '', 128) || null,
          name: sanitizeClientText(report.name || 'Error', 100),
          stack: report.stack ? sanitizeClientText(report.stack, 2000) : null,
          route: report.route ? sanitizeClientText(String(report.route).split('?')[0].split('#')[0], 200) : null,
          appVersion: report.appVersion ? sanitizeClientText(report.appVersion, 64) : null,
          online: typeof report.online === 'boolean' ? report.online : null,
          count: Math.min(1000, Math.max(1, Math.trunc(Number(report.count) || 1))),
          clientAt: typeof report.at === 'string' ? report.at.slice(0, 40) : null,
        }
        await db.query(
          `INSERT INTO error_logs(organization_id, branch_id, user_id, level, source, message, context)
           VALUES ($1,$2,$3,'error','client',$4,$5)`,
          [orgId, branchId, user.id, message, JSON.stringify(context)])
        accepted++
      }
      return json({ ok: true, accepted, dropped }, 201)
    }

    // ---- offline sale sync -------------------------------------------------
    // Contract: docs/offline-sync-backup-status.md. One transaction per sale;
    // dedupe only on applied sales (offline_sale_sync receipt); server
    // recomputes prices/total; stock/price problems return as conflicts with
    // no partial deduction.
    if (p === '/sync/sales-batch' && method === 'POST') {
      const deviceId = String(body.deviceId || '').trim().slice(0, 128)
      if (!deviceId) fail('deviceId مطلوب')
      const salesIn = Array.isArray(body.sales) ? body.sales : null
      if (!salesIn || !salesIn.length) fail('sales مطلوبة')
      if (salesIn.length > 100) fail('الحد الأقصى 100 فاتورة في الدفعة', 413)
      const results: any[] = []
      for (const saleIn of salesIn) {
        const key = String(saleIn?.idempotencyKey || '').trim().slice(0, 128)
        const rejected = (error: string, retryable = false) =>
          ({ idempotencyKey: key, status: 'rejected', error, retryable })
        if (!key) { results.push({ idempotencyKey: key, status: 'rejected', error: 'idempotencyKey مطلوب', retryable: false }); continue }
        try {
          const items = Array.isArray(saleIn.items) ? saleIn.items : []
          if (!items.length || items.length > 200) { results.push(rejected('بنود الفاتورة مطلوبة (حتى 200 بند)')); continue }
          const paymentMethod = ['cash', 'card', 'transfer', 'credit'].includes(saleIn.paymentMethod)
            ? saleIn.paymentMethod : null
          if (!paymentMethod) { results.push(rejected('طريقة دفع غير صالحة')); continue }
          const customerId = isUuid(saleIn.customerId) ? saleIn.customerId : null
          if (paymentMethod === 'credit' && !customerId && !Array.isArray(saleIn.payments)) { results.push(rejected('البيع الآجل يحتاج عميلًا')); continue }
          const discount = money(saleIn.discount)
          if (discount < 0) { results.push(rejected('خصم غير صالح')); continue }
          const allowNegative = saleIn.allowNegativeStock === true
          // retry-as-is resolution: apply at the exact price/tax terms the
          // sale was rung up under. Manager-only, like negative stock —
          // a cashier forcing old prices would bypass current pricing.
          const honorOfflineTerms = saleIn.honorOfflineTerms === true
          // accept-server-price resolution: book the rise over the amount
          // actually taken as a price-difference discount (see below).
          const honorPaidTotal = saleIn.honorPaidTotal === true
          if ((allowNegative || honorOfflineTerms) && !isManager) {
            results.push(rejected('تجاوز المخزون/السعر الأصلي (retry-as-is) يحتاج مديرًا أو مالكًا يزامن الفاتورة')); continue
          }
          // Merge only identical variant+pack factor, exactly like online
          // checkout: a dozen line keeps its pack price instead of
          // collapsing into piece pricing (or a false price_changed).
          const merged = new Map<string, { variantId: string; qty: number; factor: number; unit: string; clientPrice: number | null; originalPrice: number | null }>()
          let invalidItem = false
          for (const it of items) {
            const qty = Math.trunc(Number(it?.quantity))
            const factor = it?.factor == null ? 1 : Math.trunc(Number(it.factor))
            if (!isUuid(it?.variantId) || !Number.isFinite(qty) || qty <= 0 || Number(it.quantity) !== qty ||
                !Number.isFinite(factor) || factor < 1 || factor > 1000 || qty % factor !== 0) {
              invalidItem = true; break
            }
            const unit = typeof it.unit === 'string' && it.unit.trim()
              ? it.unit.trim().slice(0, 32)
              : factor === 12 ? 'dozen' : factor === 6 ? 'half_dozen'
                : factor === 3 ? 'quarter_dozen' : 'piece'
            const mergeKey = `${it.variantId}::${factor}::${unit}`
            const cur = merged.get(mergeKey)
            const clientPrice = it.unitPrice == null ? null : money(it.unitPrice)
            // Price the line was rung up at offline, preserved by the
            // accept-server-price resolution (which rewrites unitPrice to
            // the server price). This is the proof a rise actually
            // happened before a price difference may be booked for it.
            const originalPrice = it.offlineOriginalUnitPrice != null
              && Number.isFinite(Number(it.offlineOriginalUnitPrice))
              && Number(it.offlineOriginalUnitPrice) >= 0
              ? money(it.offlineOriginalUnitPrice) : null
            if (cur) {
              cur.qty += qty
              // Conflicting original prices on merged lines = no proof.
              if (cur.originalPrice !== originalPrice) cur.originalPrice = null
            } else merged.set(mergeKey, { variantId: it.variantId, qty, factor, unit, clientPrice, originalPrice })
          }
          if (invalidItem) { results.push(rejected('بند غير صالح في الفاتورة')); continue }
          const clientCreatedAt = saleIn.createdAt ? new Date(saleIn.createdAt) : null
          if (clientCreatedAt && Number.isNaN(clientCreatedAt.getTime())) {
            results.push(rejected('تاريخ إنشاء الفاتورة غير صالح')); continue
          }
          const targetBranchId = isUuid(saleIn.branchId) ? saleIn.branchId : branchId
          if (!targetBranchId) { results.push(rejected('المستخدم غير مرتبط بفرع')); continue }

          const result = await db.tx(async (tx) => {
            // Dedupe scope is (shop, key) — NOT device: the same queued
            // invoice synced after a device-id change (reinstall, new
            // phone, cleared storage) must still land exactly once.
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
              [orgId + ':sync:' + key])
            // Same lock the online checkout takes for this key, so a sale
            // applied online (response lost, then queued) and its queued
            // copy can never both land.
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
              [orgId + ':sale-key:' + key])
            const receipt = (await tx.query(
              `SELECT sale_id, applied_by FROM offline_sale_sync
               WHERE organization_id = $1 AND idempotency_key = $2`,
              [orgId, key]))[0]
            if (receipt) {
              if (!isManager && receipt.applied_by !== user.id)
                return rejected('مفتاح المزامنة ده يخص بائعًا آخر')
              return { idempotencyKey: key, status: 'duplicate', serverSaleId: receipt.sale_id }
            }
            const branch = (await tx.query(
              'SELECT id, code FROM branches WHERE id = $1 AND organization_id = $2 AND active',
              [targetBranchId, orgId]))[0]
            if (!branch) return rejected('الفرع غير موجود في متجرك')
            // Same rule as online checkout (resolveBranch): a cashier's
            // primary branch is not an implicit grant — revoking it must
            // also stop offline sync into that branch.
            if (user.role === 'cashier') {
              const access = await tx.query(
                'SELECT 1 FROM user_branches WHERE user_id = $1 AND branch_id = $2', [user.id, targetBranchId])
              if (!access.length) return rejected('ليس لديك صلاحية على فرع الفاتورة')
            }
            if (customerId) {
              const cust = await tx.query(
                'SELECT 1 FROM customers WHERE id = $1 AND organization_id = $2', [customerId, orgId])
              if (!cust.length) return rejected('العميل غير موجود في متجرك')
            }
            // The checkout that queued this sale may actually have been
            // applied online with only the response lost. That sale
            // carries this exact idempotency key: dedupe against it (and
            // record the receipt) instead of creating a second invoice.
            const onlinePrev = (await tx.query(
              `SELECT id, user_id FROM sales
               WHERE branch_id = $1 AND idempotency_key = $2 AND status = 'completed'`,
              [targetBranchId, key]))[0]
            if (onlinePrev && !isManager && onlinePrev.user_id !== user.id)
              return rejected('مفتاح المزامنة ده يخص بائعًا آخر')
            if (onlinePrev) {
              await tx.query(
                `INSERT INTO offline_sale_sync(organization_id, device_id, idempotency_key, payload_hash, branch_id, sale_id, applied_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
                [orgId, deviceId, key,
                 typeof saleIn.payloadHash === 'string' ? saleIn.payloadHash.slice(0, 128) : null,
                 targetBranchId, onlinePrev.id, user.id])
              return { idempotencyKey: key, status: 'duplicate', serverSaleId: onlinePrev.id }
            }
            // Resolve variants + stock first; any conflict aborts with zero writes.
            const conflicts: any[] = []
            const lines: any[] = []
            let subtotal = 0
            const requestedByVariant = new Map<string, number>()
            for (const l of merged.values())
              requestedByVariant.set(l.variantId, (requestedByVariant.get(l.variantId) ?? 0) + l.qty)
            const stockChecked = new Set<string>()
            for (const { variantId, qty, factor, unit, clientPrice } of [...merged.values()].sort((a, b) => a.variantId.localeCompare(b.variantId) || a.factor - b.factor)) {
              const v = (await tx.query(
                `SELECT v.*, pr.name AS product_name,
                   COALESCE((SELECT SUM(wi.quantity) FROM warehouse_inventory wi
                     JOIN warehouses w ON w.id = wi.warehouse_id
                     WHERE wi.variant_id = v.id AND w.branch_id = $3
                       AND w.active AND w.is_sellable), 0) AS available
                 FROM product_variants v JOIN products pr ON pr.id = v.product_id
                 WHERE v.id = $1 AND v.organization_id = $2`,
                [variantId, orgId, targetBranchId]))[0]
              if (!v) {
                conflicts.push({ variantId, reason: 'unknown_variant', requested: qty,
                  available: null, clientPrice, serverPrice: null })
                continue
              }
              const saleFactor = Math.max(1, Math.trunc(Number(v.sale_unit_factor) || 1))
              // Mirror online checkout pricing exactly, pack lines included.
              const packPrice = factor === 3 ? v.quarter_dozen_price
                : factor === 6 ? v.half_dozen_price
                : factor === 12 ? v.dozen_price : null
              const honoredLine = honorOfflineTerms && clientPrice !== null && clientPrice >= 0
              const lineTotal = honoredLine
                ? money(clientPrice * qty)
                : factor > 1 && packPrice != null
                  ? money(Number(packPrice) * (qty / factor))
                  : factor === saleFactor && saleFactor > 1
                    ? money(Number(v.sell_price) * (qty / factor))
                    : money((Number(v.sell_price) / saleFactor) * qty)
              const serverPrice = Math.round((lineTotal / qty) * 10000) / 10000
              if (!honoredLine && clientPrice !== null && Math.abs(clientPrice - serverPrice) > 0.01)
                conflicts.push({ variantId, reason: 'price_changed', requested: qty,
                  available: Number(v.available), clientPrice, serverPrice, factor, unit })
              if (!allowNegative && !stockChecked.has(variantId)) {
                stockChecked.add(variantId)
                const requestedTotal = requestedByVariant.get(variantId) ?? qty
                if (Number(v.available) < requestedTotal)
                  conflicts.push({ variantId, reason: 'insufficient_stock', requested: requestedTotal,
                    available: Number(v.available), clientPrice, serverPrice, factor, unit })
              }
              subtotal = money(subtotal + lineTotal)
              lines.push({ variantId, qty, factor, unit, unitPrice: serverPrice, unitCost: cost4(v.cost_price),
                total: lineTotal, sku: v.sku })
            }
            if (conflicts.length)
              return { idempotencyKey: key, status: 'conflict', conflicts }
            if (discount > subtotal) return rejected('الخصم أكبر من إجمالي الفاتورة')
            if (!isManager && subtotal > 0 && discount / subtotal > 0.05)
              return rejected('خصم أكبر من 5% يحتاج موافقة المدير قبل المزامنة')
            // Backdating bound: an offline sale is days old at most, never
            // last month. Cashiers get a week; older queues need a manager
            // to sync them (and even then, 90 days is the ceiling). A
            // missing createdAt means "now" — it cannot backdate anything.
            const saleAt = clientCreatedAt ?? new Date()
            if (saleAt.getTime() > Date.now() + 10 * 60_000)
              return rejected('تاريخ إنشاء الفاتورة في المستقبل')
            const maxAgeDays = isManager ? 90 : 7
            if (saleAt.getTime() < Date.now() - maxAgeDays * 86400_000)
              return rejected(isManager
                ? 'فاتورة أوفلاين أقدم من 90 يومًا لا تُزامَن'
                : 'فاتورة أوفلاين أقدم من 7 أيام تحتاج مديرًا للمزامنة')
            // The sale must belong to its seller's shift: the shift named
            // in the queue (owned by the syncing cashier, or any seller
            // when a manager syncs), rung up inside that shift's window.
            // No shift at all = no sale, cash or otherwise.
            const shopTax = await taxSettings(tx, orgId)
            // Tax terms come from shop settings on the server ONLY.
            // A device-supplied taxRate/taxInclusive is never trusted:
            // a tampered queue could otherwise invent or erase VAT.
            // Sole exception: a manager's explicit retry-as-is
            // (honorOfflineTerms) applies the terms the customer paid
            // under, clamped to a sane rate.
            const clientTaxRate = saleIn.taxRate != null && Number.isFinite(Number(saleIn.taxRate))
              ? Math.max(0, Math.min(100, Number(saleIn.taxRate))) : null
            const taxRate = honorOfflineTerms && clientTaxRate != null
              ? clientTaxRate : shopTax.enabled ? shopTax.rate : 0
            const taxInclusive = honorOfflineTerms && clientTaxRate != null
              ? Boolean(saleIn.taxInclusive) : shopTax.inclusive
            let { taxAmount, total } = computeTax(money(subtotal - discount), taxRate, taxInclusive)
            let effectiveDiscount = discount
            let honoredDifference = 0
            // Legacy queue entries carry no paid/payments: they were full
            // payment by the single method. New entries carry allocations
            // (split/partial) and must reconcile exactly.
            let payment: ReturnType<typeof normalizeSalePayments>
            try {
              payment = Array.isArray(saleIn.payments) || saleIn.paid != null
                ? normalizeSalePayments(saleIn, total, false)
                : normalizeSalePayments(
                    { paymentMethod, paid: paymentMethod === 'credit' ? 0 : total }, total, false)
            } catch (e: any) {
              return rejected(e?.message || 'بيانات دفع غير صالحة')
            }
            if (payment.receivable > 0 && !customerId && honorPaidTotal) {
              // Price/tax rose after the customer paid in full and left:
              // there is nobody to carry the difference as receivable.
              // Book it as an audited price-difference discount so the
              // invoice total equals the money actually taken — stock
              // still deducts, revenue never invents the shortfall.
              const originalTotal = Number(saleIn.offlineOriginalTotal)
              if (!Number.isFinite(originalTotal) || originalTotal < 0
                  || payment.paid < originalTotal - 0.01)
                return rejected('فرق السعر لا يُكرَّم إلا لفاتورة مدفوعة بالكامل بسعرها الأصلي — الدفع الجزئي يحتاج عميلًا')
              // Cash tendered over the original total was change handed
              // back; honor only up to what stayed in the drawer.
              const honorTarget = money(Math.min(payment.paid, originalTotal))
              const net = money(subtotal - discount)
              honoredDifference = taxRate > 0 && !taxInclusive
                ? money(net - honorTarget / (1 + taxRate / 100))
                : money(total - honorTarget)
              if (honoredDifference < 0) honoredDifference = 0
              // A price difference exists only for a proven rise over the
              // original offline terms (original unit prices + original
              // tax terms, preserved by the resolution). Without that
              // proof the shortfall is underpayment, not a rise: a
              // cashier may not book it at all, and a legacy queue entry
              // from before this proof existed needs a manager to sync
              // it (the audited exit is kept, never stranded).
              const origTaxRate = saleIn.offlineOriginalTaxRate != null
                && Number.isFinite(Number(saleIn.offlineOriginalTaxRate))
                ? Math.max(0, Math.min(100, Number(saleIn.offlineOriginalTaxRate))) : null
              const mergedLines = [...merged.values()]
              const hasOriginalTerms = origTaxRate != null
                && mergedLines.every(l => l.originalPrice != null)
              if (hasOriginalTerms) {
                const originalSubtotal = money(mergedLines.reduce(
                  (sum, l) => sum + (l.originalPrice as number) * l.qty, 0))
                const originalTermsTotal = computeTax(
                  Math.max(0, money(originalSubtotal - discount)),
                  origTaxRate, Boolean(saleIn.offlineOriginalTaxInclusive)).total
                const riseTotal = money(total - originalTermsTotal)
                // honoredDifference is a pre-tax discount amount; convert
                // the proven total rise to the same basis before capping.
                const maxHonored = taxRate > 0 && !taxInclusive
                  ? money(riseTotal / (1 + taxRate / 100)) : riseTotal
                if (riseTotal <= 0.01 || honoredDifference > maxHonored + 0.01)
                  return rejected('لا يوجد ارتفاع سعر/ضريبة مثبت عن شروط البيع الأصلية — فرق السعر لا يُسجَّل، والمتبقي يحتاج عميلًا أو خصمًا صريحًا')
              } else if (!isManager) {
                return rejected('فرق السعر بلا إثبات لشروط البيع الأصلية يحتاج مديرًا أو مالكًا يزامن الفاتورة — الفاتورة محفوظة في الطابور')
              }
              // One authority line for everything the cashier gives away:
              // the rung discount and the honored difference share the
              // same 5% of subtotal (5% + 5% stacked past the limit
              // before). Exactly 5% combined is allowed; over it needs
              // a manager to sync (sale stays queued, never stranded).
              if (!isManager && subtotal > 0
                  && money(discount + honoredDifference) / subtotal > 0.05 + 1e-9)
                return rejected('الخصم وفرق السعر معًا أكبر من 5% يحتاج مديرًا أو مالكًا يزامن الفاتورة — الفاتورة محفوظة في الطابور')
              effectiveDiscount = money(discount + honoredDifference)
              total = honorTarget
              // The honored total is gross (what stayed in the drawer), so
              // its VAT is extracted from it — inclusive or exclusive.
              // Deriving it as total - (subtotal - effectiveDiscount)
              // booked inclusive VAT as exactly 0.
              taxAmount = taxRate > 0
                ? money(total - total / (1 + taxRate / 100)) : 0
              if (taxAmount < 0) taxAmount = 0
              try {
                payment = normalizeSalePayments(saleIn, total, false)
              } catch (e: any) {
                return rejected(e?.message || 'بيانات دفع غير صالحة')
              }
            }
            if (payment.receivable > 0 && !customerId) {
              // A tax rise alone produced no price conflict, so the sale
              // used to die here terminally. Return it as a resolvable
              // conflict carrying the server tax terms instead.
              const clientTaxTotal = computeTax(
                money(subtotal - discount), clientTaxRate ?? 0, Boolean(saleIn.taxInclusive)).total
              if (!honorOfflineTerms && total > clientTaxTotal + 0.01) {
                const first = [...merged.values()][0]
                return { idempotencyKey: key, status: 'conflict', conflicts: [{
                  variantId: first.variantId, reason: 'tax_changed',
                  requested: first.qty, available: null,
                  clientPrice: first.clientPrice, serverPrice: null,
                  serverTaxRate: taxRate, serverTaxInclusive: taxInclusive,
                }] }
              }
              return rejected('الدفع الجزئي/الآجل يحتاج عميلًا')
            }
            const warnings: string[] = []
            let session: any = null
            if (isUuid(saleIn.shiftId)) {
              session = (await tx.query(
                `SELECT * FROM register_sessions
                 WHERE id = $1 AND organization_id = $2 AND branch_id = $3`,
                [saleIn.shiftId, orgId, targetBranchId]))[0] || null
              if (!session) return rejected('وردية الفاتورة غير موجودة في هذا الفرع')
              if (!isManager && session.user_id !== user.id)
                return rejected('وردية الفاتورة تخص بائعًا آخر')
              const opened = new Date(session.opened_at).getTime()
              const closed = session.closed_at ? new Date(session.closed_at).getTime() : null
              if (saleAt.getTime() < opened - 10 * 60_000 ||
                  (closed !== null && saleAt.getTime() > closed + 10 * 60_000))
                return rejected('تاريخ الفاتورة خارج نافذة ورديتها')
            } else {
              session = (await tx.query(
                `SELECT * FROM register_sessions
                 WHERE user_id = $1 AND branch_id = $2 AND status = 'open'`,
                [user.id, targetBranchId]))[0] || null
              if (!session)
                return rejected('بيع أوفلاين بلا وردية صاحب البيع مفتوحة — افتح وردية أو زامن بمدير')
            }
            const sellerId = session.user_id
            const legacyDate = clientCreatedAt
              ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(clientCreatedAt)
              : null
            const invoiceNo = await nextInvoiceNo(tx, targetBranchId, branch.code, 'sale', 'S')
            const note = [saleIn.note ? String(saleIn.note).slice(0, 500) : null,
              `[offline device=${deviceId} key=${key}]`,
              honoredDifference > 0 ? `[offline price difference honored: ${honoredDifference}]` : null,
              honorOfflineTerms ? '[offline original terms honored]' : null,
            ].filter(Boolean).join(' ')
            const sale = (await tx.query(
              `INSERT INTO sales(organization_id, branch_id, invoice_no, user_id, customer_id, register_session_id,
                 subtotal, discount, tax_rate, tax_amount, tax_inclusive, total, paid, change_amount, payment_method, notes, idempotency_key, status, legacy_date)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'completed',$18) RETURNING *`,
              [orgId, targetBranchId, invoiceNo, sellerId, customerId, session.id,
               subtotal, effectiveDiscount, taxRate, taxAmount, taxInclusive && taxRate > 0, total, payment.paid,
               payment.change, payment.primary, note, `sync:${key}`.slice(0, 256),
               legacyDate && legacyDate !== cairoDate() ? legacyDate : null]))[0]
            for (const l of lines) {
              let allocations
              try {
                allocations = await allocateWarehouseStock(tx, { orgId,
                  branchId: targetBranchId, variantId: l.variantId, qty: l.qty,
                  sellable: true, allowNegative, sku: l.sku, actor: user })
              } catch (e: any) {
                if (e instanceof HttpError && e.status === 409)
                  throw new HttpError('تعارض مخزون أثناء المزامنة', 409, {
                    syncConflicts: [{ variantId: l.variantId, reason: 'insufficient_stock',
                      requested: l.qty, available: null, clientPrice: null, serverPrice: l.unitPrice }],
                  })
                throw e
              }
              const shares = splitLineTotal(l.total, allocations, l.qty)
              for (let idx = 0; idx < allocations.length; idx++) {
                const a = allocations[idx]
                await tx.query(
                  `INSERT INTO sale_items(sale_id, variant_id, warehouse_id, quantity, unit_price, unit_cost, total, unit, unit_factor)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                  [sale.id, l.variantId, a.warehouseId, a.qty, l.unitPrice, l.unitCost, shares[idx], l.unit, l.factor])
                await stockMovement(tx, { orgId, branchId: targetBranchId,
                  warehouseId: a.warehouseId, variantId: l.variantId, type: 'SALE',
                  quantity: -a.qty, referenceType: 'offline_sync',
                  referenceId: sale.id, userId: user.id, unitCost: l.unitCost })
              }
            }
            await insertSalePayments(tx, orgId, targetBranchId, sale.id, payment.allocations)
            if (payment.cash > 0) {
              await tx.query(
                `INSERT INTO cash_ledger(organization_id, branch_id, register_session_id, user_id, entry_type, reference_type, reference_id, amount_in, account)
                 VALUES ($1,$2,$3,$4,'SALE','offline_sync',$5,$6,'drawer')`,
                [orgId, targetBranchId, session.id, sellerId, sale.id, payment.cash])
              if (session.status === 'closed') {
                // The cash was physically in the drawer at close; move the
                // expected figure so the recorded difference stays honest.
                await tx.query(
                  `UPDATE register_sessions
                   SET expected_cash = COALESCE(expected_cash, opening_float) + $2,
                       difference = closing_float - (COALESCE(expected_cash, opening_float) + $2)
                   WHERE id = $1`, [session.id, payment.cash])
              }
            }
            if (payment.receivable > 0 && customerId) {
              await tx.query(
                'UPDATE customers SET balance = balance + $2, updated_at = now() WHERE id = $1 AND organization_id = $3',
                [customerId, payment.receivable, orgId])
            }
            await tx.query(
              `INSERT INTO offline_sale_sync(organization_id, device_id, idempotency_key, payload_hash, branch_id, sale_id, applied_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7)`,
              [orgId, deviceId, key,
               typeof saleIn.payloadHash === 'string' ? saleIn.payloadHash.slice(0, 128) : null,
               targetBranchId, sale.id, user.id])
            await audit(tx, user, 'sync_sale', 'sale', sale.id, {
              invoiceNo, total, deviceId, key, sellerId,
              ...(honoredDifference > 0 ? { honoredDifference } : {}),
              ...(honorOfflineTerms ? { honorOfflineTerms: true } : {}),
            })
            return { idempotencyKey: key, status: 'applied', serverSaleId: sale.id,
              invoiceNo, total, ...(warnings.length ? { warnings } : {}) }
          })
          results.push(result)
        } catch (e: any) {
          if (e instanceof HttpError && Array.isArray(e.extra?.syncConflicts)) {
            results.push({ idempotencyKey: key, status: 'conflict', conflicts: e.extra.syncConflicts })
          } else if (e?.code === '23505') {
            const receipt = (await db.query(
              `SELECT sale_id FROM offline_sale_sync
               WHERE organization_id = $1 AND idempotency_key = $2`,
              [orgId, key]).catch(() => []))[0]
            results.push(receipt
              ? { idempotencyKey: key, status: 'duplicate', serverSaleId: receipt.sale_id }
              : rejected('تعارض بيانات أثناء المزامنة؛ أعد المحاولة', true))
          } else {
            console.error('[TAYBA_SYNC_ERROR]', key, e)
            await db.query(
              `INSERT INTO error_logs(organization_id, branch_id, user_id, level, source, message, context)
               VALUES ($1,$2,$3,'error','sync',$4,$5)`,
              [orgId, branchId, user.id, sanitizeClientText(e?.message || 'sync error', 500),
               JSON.stringify({ deviceId, idempotencyKey: key })]).catch(() => undefined)
            results.push(rejected('خطأ مؤقت في السيرفر أثناء مزامنة الفاتورة', true))
          }
        }
      }
      const summary = { applied: 0, duplicate: 0, conflict: 0, rejected: 0 }
      for (const r of results) if (r.status in summary) (summary as any)[r.status]++
      return json({ results, summary })
    }

    fail(`Unknown API route: ${p}`, 404)
  } catch (e: any) {
    if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status)
    // Unique violations surface as friendly conflicts, not 500s with internals.
    if (e?.code === '23505') return err('قيمة مكررة (SKU/باركود/اسم مستخدم موجود بالفعل)', 409)
    if (e?.code === '23503') return err('مرجع غير موجود (تصنيف/فرع/طرف)', 400)
    if (e?.code === '23514') return err('قيمة خارج الحدود المسموحة', 400)
    console.error('[TAYBA_CLOUD_API_ERROR]', p, method, e)
    await db.query(
      `INSERT INTO error_logs(organization_id, user_id, level, source, message, context)
       VALUES ($1,$2,'error','api',$3,$4)`,
      [logOrgId, logUserId, sanitizeClientText(e?.message || 'unknown error', 500),
       JSON.stringify({ path: p, method, code: e?.code || null })]).catch(() => undefined)
    return err('حدث خطأ غير متوقع في السيرفر', 500)
  }
}

// Response compression + shop ETag. A 500-product page was 1.17MB of JSON
// and the POS cold load 7.58MB (2026-12-23 load report); the platform does
// not gzip function responses for us, so do it here for any sizable
// JSON/CSV body when the client accepts it. Browsers decompress
// transparently; clients that don't ask get identity, unchanged.
export async function handleRequest(db: Db, req: Request): Promise<Response> {
  const method = req.method.toUpperCase()
  let res = await handleRequestInner(db, req)
  const origin = req.headers.get('origin')
  if (isNativeShellOrigin(origin)) {
    const headers = new Headers(res.headers)
    headers.set('Access-Control-Allow-Origin', origin!)
    headers.set('Access-Control-Allow-Credentials', 'true')
    headers.set('Vary', 'Origin')
    res = new Response(res.body, { status: res.status, headers })
  }
  const pathname0 = new URL(req.url).pathname
  if (res.status < 400 && (!['GET', 'HEAD', 'OPTIONS'].includes(method)
      || pathname0.includes('/cron/') || pathname0.endsWith('/drive/callback')))
    bumpShopCacheVersion()
  const type = res.headers.get('content-type') || ''
  if (method !== 'GET' || res.status !== 200
    || !(type.includes('application/json') || type.includes('text/csv'))
    || res.headers.get('content-encoding')) return res
  const text = await res.text()
  const headers = new Headers(res.headers)
  headers.delete('content-length')
  // Public catalog: weak ETag so repeat visitors revalidate with a 304
  // instead of re-downloading the page (same tag for gzip/identity).
  const pathname = new URL(req.url).pathname
  if (/^\/api\/shop\/[a-z0-9-]+$/i.test(pathname)) {
    const etag = `W/"${createHash('sha256').update(text).digest('hex').slice(0, 32)}"`
    headers.set('ETag', etag)
    if ((req.headers.get('if-none-match') || '').includes(etag))
      return new Response(null, { status: 304, headers })
  }
  const acceptsGzip = /\bgzip\b/.test(req.headers.get('accept-encoding') || '')
  if (acceptsGzip && text.length > 4096) {
    headers.set('Content-Encoding', 'gzip')
    headers.set('Vary', isNativeShellOrigin(req.headers.get('origin')) ? 'Origin, Accept-Encoding' : 'Accept-Encoding')
    return new Response(gzipSync(text, { level: 6 }), { status: res.status, headers })
  }
  return new Response(text, { status: res.status, headers })
}
