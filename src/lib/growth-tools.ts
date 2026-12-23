// Growth tools for KAYAN POS — Monta lessons applied to a clothing shop:
// start from what the owner already has (Excel / purchase-invoice photo),
// preview before execution, flag ambiguity instead of guessing, deterministic
// checks with one-click fixes, and impact preview before price changes.
//
// Everything here is pure and unit-tested. UI panels fetch through the
// existing /api endpoints (server + offline share those shapes) and only
// write after an explicit owner confirmation.

import { normalizeEgyptianMobile, normalizePhone } from './phone'
import { roundMoney } from './money'
import { normalizeArabicDigits, parseArabicNumber } from './arabic-number'
import { csvCell } from './csv'

export const round2 = (n: number) => roundMoney(n)

/** Arabic-Indic digits → Western. */
export function normalizeDigits(raw: unknown): string {
  return normalizeArabicDigits(raw)
}

/**
 * Numbers as spreadsheet text: ١٢٫٥ = 12.5 (never 125), 1,200.50,
 * 12 جنيه, (50) = -50. Ambiguous text (1/2, 12-15) returns null so the
 * row is flagged instead of importing a guessed price.
 */
export function parseNumber(raw: unknown): number | null {
  return parseArabicNumber(raw)
}

const normKey = (s: unknown) =>
  normalizeDigits(s).trim().toLowerCase()
    .replace(/[إأآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/[\s_\-()]+/g, '')

/** Resolve a sheet header to a field: exact alias, then the same header
 *  without a parenthetical/currency suffix ("سعر البيع (جنيه)"), then a
 *  SheetJS duplicate-column suffix ("سعر البيع_1" for the 2nd such column). */
function headerField(header: string): keyof CatalogDraftRow | undefined {
  const direct = HEADER_ALIASES[normKey(header)]
  if (direct) return direct
  const stripped = String(header)
    .replace(/\([^)]*\)/g, ' ')
    .replace(/_\d+\s*$/, '')
    .replace(/\s*(جنيه|ج\.م\.?|EGP)\s*$/i, '')
  return HEADER_ALIASES[normKey(stripped)]
}

// ---------------------------------------------------------------------------
// 1) Catalog builder — Excel rows / invoice-photo text → preview → import
// ---------------------------------------------------------------------------

export interface CatalogDraftRow {
  id: string
  productName: string
  categoryName: string
  brandName: string
  sku: string
  barcode: string
  size: string
  color: string
  costPrice: number | null
  sellPrice: number | null
  quantity: number | null
  /** raw source line / row, shown so the owner can verify against the photo */
  source: string
}

export interface CatalogPreviewRow extends CatalogDraftRow {
  issues: string[]
  /** blocking issues must be fixed or the row is excluded from import */
  blocking: boolean
  duplicateOfExisting: boolean
}

const HEADER_ALIASES: Record<string, keyof CatalogDraftRow> = {}
function alias(field: keyof CatalogDraftRow, names: string[]) {
  for (const n of names) HEADER_ALIASES[normKey(n)] = field
}
alias('productName', ['اسم المنتج', 'المنتج', 'الصنف', 'اسم الصنف', 'البيان', 'الوصف', 'product', 'productName', 'name', 'item', 'description'])
alias('categoryName', ['التصنيف', 'القسم', 'الفئة', 'category', 'categoryName', 'section'])
alias('brandName', ['الماركة', 'البراند', 'brand', 'brandName'])
alias('sku', ['SKU', 'الكود', 'كود الصنف', 'code'])
alias('barcode', ['الباركود', 'باركود', 'barcode', 'ean'])
alias('size', ['المقاس', 'مقاس', 'size'])
alias('color', ['اللون', 'لون', 'color', 'colour'])
alias('costPrice', ['سعر التكلفة', 'التكلفة', 'سعر الشراء', 'تكلفة', 'cost', 'costPrice', 'purchasePrice', 'سعر الوحدة', 'السعر'])
alias('sellPrice', ['سعر البيع', 'بيع', 'sell', 'sellPrice', 'retailPrice', 'سعر الجمهور'])
alias('quantity', ['الكمية', 'كمية', 'العدد', 'quantity', 'qty', 'stock', 'المخزون'])

let rowSeq = 0
const nextId = () => `draft-${++rowSeq}`

function emptyDraft(source: string): CatalogDraftRow {
  return {
    id: nextId(), productName: '', categoryName: '', brandName: '', sku: '',
    barcode: '', size: '', color: '', costPrice: null, sellPrice: null,
    quantity: null, source,
  }
}

/** Map arbitrary Excel sheet rows (any header language/order) to draft rows. */
export function catalogRowsFromSheet(sheetRows: Array<Record<string, unknown>>): CatalogDraftRow[] {
  const out: CatalogDraftRow[] = []
  for (const raw of sheetRows) {
    if (!raw || !Object.values(raw).some(v => String(v ?? '').trim() !== '')) continue
    const row = emptyDraft(Object.entries(raw).map(([k, v]) => `${k}: ${v}`).join(' · '))
    for (const [header, value] of Object.entries(raw)) {
      const field = headerField(header)
      if (!field) continue
      // Duplicate/alias columns: the first FILLED value wins. An empty
      // second column (or an empty English twin of a filled Arabic one)
      // must never wipe the value already read.
      const current = (row as any)[field]
      if (current !== null && current !== '' && current !== undefined) continue
      if (field === 'costPrice' || field === 'sellPrice' || field === 'quantity') {
        ;(row as any)[field] = parseNumber(value)
      } else {
        ;(row as any)[field] = String(value ?? '').trim()
      }
    }
    out.push(row)
  }
  return out
}

const DOZEN_WORDS: Array<[RegExp, number]> = [
  [/ربع\s*دست[ةه]/, 3],
  [/نص(?:ف)?\s*دست[ةه]/, 6],
  [/دست[ةه]/, 12],
]

/**
 * Parse purchase-invoice lines (typed/pasted from a photo, or OCR output).
 * Understands shapes like:
 *   "بيجامة حريمي قطن M أحمر 12 × 180"
 *   "شرابات أطفال - 2 دستة - 60 جنيه"
 *   "عباية سودا XL كمية 5 تكلفة 450 بيع 650"
 * Anything it cannot pin down stays null and gets flagged in the preview —
 * it never invents a price.
 */
export function catalogRowsFromInvoiceText(text: string): CatalogDraftRow[] {
  const rows: CatalogDraftRow[] = []
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = normalizeDigits(rawLine).trim()
    if (!line) continue
    // Skip obvious invoice headers/totals.
    if (/^(فاتورة|ال?إ?جمالي|المجموع|total|invoice|تاريخ|المورد|العميل)/i.test(line)) continue
    const row = emptyDraft(rawLine.trim())

    let rest = ` ${line} `

    const grab = (re: RegExp): string | null => {
      const m = rest.match(re)
      if (!m) return null
      rest = rest.replace(m[0], ' ')
      return m[1]
    }

    const barcode = grab(/(?:باركود|barcode)\s*[:#]?\s*(\d{8,14})/i)
    if (barcode) row.barcode = barcode
    const size = grab(/(?:مقاس|size)\s*[:#]?\s*([A-Za-z0-9\-]{1,8})/i) || grab(/\s(XXXL|XXL|2XL|3XL|XL|S|M|L)\s/)
    if (size) row.size = size.toUpperCase()
    const cost = grab(/(?:تكلفة|شراء|cost)\s*[:#]?\s*([\d.]+)/i)
    if (cost) row.costPrice = parseNumber(cost)
    const sell = grab(/(?:بيع|sell|جمهور)\s*[:#]?\s*([\d.]+)/i)
    if (sell) row.sellPrice = parseNumber(sell)
    const qtyWord = grab(/(?:كمية|عدد|qty)\s*[:#]?\s*([\d.]+)/i)
    if (qtyWord) row.quantity = parseNumber(qtyWord)

    // "12 × 180" / "12x180" → quantity × unit cost
    const times = rest.match(/([\d.]+)\s*[×xX*]\s*([\d.]+)/)
    if (times) {
      if (row.quantity == null) row.quantity = parseNumber(times[1])
      if (row.costPrice == null) row.costPrice = parseNumber(times[2])
      rest = rest.replace(times[0], ' ')
    }

    // dozen quantities: "2 دستة" = 24 pieces; a bare "دستة" = 12
    for (const [re, factor] of DOZEN_WORDS) {
      const m = rest.match(new RegExp(`([\\d.]+)?\\s*${re.source}`))
      if (m) {
        if (row.quantity == null) row.quantity = (parseNumber(m[1]) ?? 1) * factor
        rest = rest.replace(m[0], ' ')
        break
      }
    }

    // Remaining bare numbers: first is quantity, second is cost — but only
    // when both slots are still empty, otherwise leave for the owner.
    const numbers = [...rest.matchAll(/[\d]+(?:\.[\d]+)?/g)].map(m => m[0])
    if (numbers.length && row.quantity == null && row.costPrice == null && numbers.length >= 2) {
      row.quantity = parseNumber(numbers[0])
      row.costPrice = parseNumber(numbers[1])
      for (const n of numbers.slice(0, 2)) rest = rest.replace(n, ' ')
    } else if (numbers.length === 1 && row.costPrice == null && row.quantity != null) {
      row.costPrice = parseNumber(numbers[0])
      rest = rest.replace(numbers[0], ' ')
    }

    row.productName = rest
      .replace(/[-–—|،,.:;()[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (row.productName || row.quantity != null || row.costPrice != null) rows.push(row)
  }
  return rows
}

export interface ExistingVariantRef {
  productName: string
  size?: string | null
  color?: string | null
  sku?: string | null
  barcode?: string | null
}

export function flattenExistingVariants(products: any[]): ExistingVariantRef[] {
  const out: ExistingVariantRef[] = []
  for (const p of products || []) {
    for (const v of p?.variants || []) {
      out.push({
        productName: String(p.name || ''),
        size: v.size ?? null, color: v.color ?? null,
        sku: v.sku ?? null, barcode: v.barcode ?? null,
      })
    }
  }
  return out
}

/** Flag ambiguity + duplicates. Blocking rows are excluded until fixed. */
export function previewCatalog(
  rows: CatalogDraftRow[],
  existing: ExistingVariantRef[],
): CatalogPreviewRow[] {
  const existingByBarcode = new Map<string, ExistingVariantRef[]>()
  for (const e of existing) {
    const bc = String(e.barcode || '').trim()
    if (bc) existingByBarcode.set(bc, [...(existingByBarcode.get(bc) || []), e])
  }
  const existingSkus = new Set(existing.map(e => String(e.sku || '').trim().toLowerCase()).filter(Boolean))
  const existingKeys = new Set(existing.map(e =>
    `${normKey(e.productName)}|${normKey(e.size || '')}|${normKey(e.color || '')}`))
  const seenInFile = new Map<string, number>()
  const seenSkuInFile = new Set<string>()
  const barcodeProductInFile = new Map<string, string>()

  return rows.map(row => {
    const issues: string[] = []
    let blocking = false
    const block = (msg: string) => { issues.push(msg); blocking = true }

    if (!row.productName.trim()) block('اسم الصنف مش واضح')
    if (!row.categoryName.trim()) block('التصنيف ناقص — اختر تصنيفًا افتراضيًا أو اكتبه')
    if (row.quantity == null) block('الكمية مش واضحة')
    else if (row.quantity < 0) block('كمية سالبة')
    else if (!Number.isInteger(row.quantity)) block('الكمية لازم تكون عددًا صحيحًا — مش هنقرّبها من عندنا')
    else if (row.quantity > 2_147_483_647) block('الكمية أكبر من الحد المسموح')
    else if (row.quantity === 0) issues.push('الكمية صفر — هيتضاف من غير مخزون')
    if (row.costPrice == null) block('سعر التكلفة مش واضح — مش هنخمّنه')
    else if (row.costPrice < 0) block('تكلفة سالبة')
    // A missing sell price must never import as 0 (a free product on the
    // shelf): block until the owner writes it or applies the margin.
    if (row.sellPrice == null) block('سعر البيع ناقص — اقترح بهامش أو اكتبه')
    else if (row.sellPrice <= 0) block('سعر البيع لازم يكون أكبر من صفر')
    else if (row.costPrice != null && row.sellPrice < row.costPrice) {
      issues.push('سعر البيع أقل من التكلفة')
    }
    if (!row.size.trim()) issues.push('من غير مقاس')
    if (!row.barcode.trim() && !row.sku.trim()) issues.push('هيتولد باركود داخلي تلقائيًا')

    const key = `${normKey(row.productName)}|${normKey(row.size)}|${normKey(row.color)}`
    // Shared factory barcode: a new size/color of the same product is not
    // a duplicate; the same size/color, or another product, is.
    const barcodeDup = row.barcode.trim() !== '' &&
      (existingByBarcode.get(row.barcode.trim()) || []).some(e =>
        normKey(e.productName) !== normKey(row.productName) ||
        (normKey(e.size || '') === normKey(row.size) &&
          normKey(e.color || '') === normKey(row.color)))
    const dupExisting =
      barcodeDup ||
      (row.sku.trim() !== '' && existingSkus.has(row.sku.trim().toLowerCase())) ||
      (row.productName.trim() !== '' && existingKeys.has(key))
    if (dupExisting) issues.push('موجود أصلًا في المحل — هيتخطى عشان ما يتكررش')

    const seen = seenInFile.get(key) || 0
    if (row.productName.trim() && seen > 0) block('مكرر داخل الملف نفسه')
    seenInFile.set(key, seen + 1)
    // Same SKU twice (even on another size) would make the import update
    // the first row with the second row's data — block the repeat.
    const skuKey = row.sku.trim().toLowerCase()
    if (skuKey && seenSkuInFile.has(skuKey)) block('SKU مكرر داخل الملف نفسه')
    if (skuKey) seenSkuInFile.add(skuKey)
    if (row.barcode.trim()) {
      // Same code on sizes/colors of the same product is the shared
      // factory barcode case; on a different product it is a conflict.
      const bc = row.barcode.trim()
      const bcProduct = barcodeProductInFile.get(bc)
      if (bcProduct !== undefined && bcProduct !== normKey(row.productName))
        block('الباركود مستخدم لمنتج مختلف داخل الملف')
      if (bcProduct === undefined) barcodeProductInFile.set(bc, normKey(row.productName))
    }

    return { ...row, issues, blocking, duplicateOfExisting: dupExisting }
  })
}

/** Rows safe to send to /api/products/import. */
export function catalogImportPayload(rows: CatalogPreviewRow[], includeDuplicates = false) {
  return rows
    .filter(r => !r.blocking && (includeDuplicates || !r.duplicateOfExisting))
    .map(r => ({
      productName: r.productName.trim(),
      categoryName: r.categoryName.trim(),
      brandName: r.brandName.trim(),
      sku: r.sku.trim(),
      barcode: r.barcode.trim(),
      size: r.size.trim(),
      color: r.color.trim(),
      costPrice: r.costPrice ?? 0,
      sellPrice: r.sellPrice ?? 0,
      quantity: Math.max(0, Math.trunc(r.quantity ?? 0)),
      minQuantity: 5,
      reorderQty: 10,
      baseUnit: 'piece', purchaseUnit: 'piece', purchaseUnitFactor: 1,
      saleUnit: 'piece', saleUnitFactor: 1,
    }))
}

export function suggestSellPrice(cost: number, marginPercent: number): number {
  if (!(cost > 0)) return 0
  const raw = cost * (1 + marginPercent / 100)
  // Round up to the nearest 5 EGP — shop-friendly shelf prices.
  return Math.ceil(raw / 5) * 5
}

// ---------------------------------------------------------------------------
// 2) Sample-data guided tour (simulated — never touches real store data)
// ---------------------------------------------------------------------------

export interface TourStep {
  key: string
  title: string
  hint: string
  section: string
}

export const SAMPLE_TOUR_STEPS: TourStep[] = [
  { key: 'template', title: 'اختر قالب المحل', hint: 'قالب حريمي/أطفال/رجالي/مفروشات يجهز التصنيفات والمقاسات.', section: 'settings' },
  { key: 'catalog', title: 'ابنِ الكتالوج', hint: 'من Excel أو صورة فاتورة شراء، بمعاينة قبل الحفظ.', section: 'settings' },
  { key: 'barcode', title: 'اطبع باركود الكمية', hint: 'ملصق لكل قطعة في المخزون أو في فاتورة الشراء.', section: 'print-center' },
  { key: 'sale', title: 'أول عملية بيع', hint: 'امسح الباركود أو ابحث، وكمّل البيع من غير ما توقف الزبون.', section: 'sales' },
  { key: 'customer', title: 'سجّل العميل وموافقته', hint: 'الاسم والتليفون وموافقة العروض — قاعدة عملائك بتتبني.', section: 'customers' },
  { key: 'asked', title: '«عميل سأل»', hint: 'اللي العميل سأل عليه ومش موجود بيتسجل عشان تشتريه المرة الجاية.', section: 'sales' },
]

export const SAMPLE_PRODUCTS = [
  { name: 'بيجامة حريمي قطن', size: 'L', color: 'وردي', cost: 180, sell: 295, qty: 12 },
  { name: 'شرابات أطفال', size: '6 سنوات', color: 'أبيض', cost: 25, sell: 45, qty: 48 },
  { name: 'عباية سودا', size: 'XL', color: 'أسود', cost: 450, sell: 695, qty: 6 },
]

// ---------------------------------------------------------------------------
// 3) Deterministic data-health checks + one-click fixes
// ---------------------------------------------------------------------------

export type HealthFixKind =
  | 'suggest-sell-price'
  | 'regenerate-barcode'
  | 'open-products'
  | 'open-customers'
  | 'none'

export interface HealthIssue {
  id: string
  severity: 'high' | 'medium' | 'low'
  title: string
  detail: string
  fix: HealthFixKind
  fixLabel?: string
  productId?: string
  variantId?: string
  suggestedSellPrice?: number
}

export function dataHealthChecks(products: any[], customers: any[]): HealthIssue[] {
  const issues: HealthIssue[] = []
  const barcodeOwners = new Map<string, string[]>()
  const phoneOwners = new Map<string, string[]>()

  for (const p of products || []) {
    const categoryName = String(p.category_name || p.categoryName || p.category?.name || '').trim()
    if (!categoryName || categoryName === 'بدون تصنيف') {
      issues.push({
        id: `cat-${p.id}`, severity: 'medium',
        title: `«${p.name}» من غير تصنيف واضح`,
        detail: 'التصنيف بيخلي البحث والتقارير وإعادة الشراء أدق.',
        fix: 'open-products', fixLabel: 'افتح المنتجات', productId: p.id,
      })
    }
    for (const v of p.variants || []) {
      const label = `${p.name}${v.size ? ` · ${v.size}` : ''}${v.color ? ` · ${v.color}` : ''}`
      const cost = Number(v.costPrice ?? v.cost_price ?? 0)
      const sell = Number(v.sellPrice ?? v.sell_price ?? 0)
      const qty = Number(v.quantity ?? 0)
      const barcode = String(v.barcode || '').trim()
      if (barcode) {
        const owners = barcodeOwners.get(barcode) || []
        owners.push(label)
        barcodeOwners.set(barcode, owners)
      } else {
        issues.push({
          id: `bc-missing-${v.id}`, severity: 'medium',
          title: `«${label}» من غير باركود`,
          detail: 'من غير باركود المسح السريع وطباعة الملصقات مش هيشتغلوا عليه.',
          fix: 'regenerate-barcode', fixLabel: 'ولّد باركود', productId: p.id, variantId: v.id,
        })
      }
      if (!(sell > 0)) {
        issues.push({
          id: `sell-missing-${v.id}`, severity: 'high',
          title: `«${label}» من غير سعر بيع`,
          detail: 'البائع هيقف عند الكاشير أو يبيع بسعر غلط.',
          fix: cost > 0 ? 'suggest-sell-price' : 'open-products',
          fixLabel: cost > 0 ? `اقترح ${suggestSellPrice(cost, 40)} ج.م (هامش 40%)` : 'افتح المنتجات',
          productId: p.id, variantId: v.id,
          suggestedSellPrice: cost > 0 ? suggestSellPrice(cost, 40) : undefined,
        })
      } else if (cost > 0 && sell < cost) {
        issues.push({
          id: `below-cost-${v.id}`, severity: 'high',
          title: `«${label}» بيتباع بأقل من التكلفة`,
          detail: `تكلفة ${cost} وبيع ${sell} — كل قطعة بتخسر ${round2(cost - sell)} ج.م.`,
          fix: 'suggest-sell-price', fixLabel: `ارفع لـ ${suggestSellPrice(cost, 40)} ج.م`,
          productId: p.id, variantId: v.id, suggestedSellPrice: suggestSellPrice(cost, 40),
        })
      } else if (cost > 0 && (sell - cost) / cost < 0.1) {
        issues.push({
          id: `low-margin-${v.id}`, severity: 'low',
          title: `هامش «${label}» أقل من 10%`,
          detail: `تكلفة ${cost} وبيع ${sell}. راجع السعر قبل ما يعيد شراه.`,
          fix: 'suggest-sell-price', fixLabel: `اقترح ${suggestSellPrice(cost, 40)} ج.م`,
          productId: p.id, variantId: v.id, suggestedSellPrice: suggestSellPrice(cost, 40),
        })
      }
      if (!(cost > 0) && qty > 0) {
        issues.push({
          id: `cost-missing-${v.id}`, severity: 'medium',
          title: `«${label}» في المخزون من غير تكلفة`,
          detail: 'قيمة المخزون والربح هيطلعوا غلط لحد ما التكلفة تتسجل.',
          fix: 'open-products', fixLabel: 'افتح المنتجات', productId: p.id, variantId: v.id,
        })
      }
      if (qty < 0) {
        issues.push({
          id: `neg-stock-${v.id}`, severity: 'high',
          title: `مخزون «${label}» سالب (${qty})`,
          detail: 'اعمل جرد للصنف ده عشان الرقم يرجع حقيقي.',
          fix: 'open-products', fixLabel: 'افتح المنتجات', productId: p.id, variantId: v.id,
        })
      }
    }
  }

  for (const [barcode, owners] of barcodeOwners) {
    if (owners.length > 1) {
      issues.push({
        id: `bc-dup-${barcode}`, severity: 'high',
        title: `باركود ${barcode} مكرر على ${owners.length} صنف`,
        detail: owners.join(' · ') + ' — المسح هيجيب صنف غلط.',
        fix: 'open-products', fixLabel: 'راجع في المنتجات',
      })
    }
  }

  for (const c of customers || []) {
    const phone = normalizePhone(c.phone)
    if (c.phone && !phone) {
      issues.push({
        id: `phone-bad-${c.id}`, severity: 'low',
        title: `رقم «${c.name}» شكله مش مظبوط`,
        detail: `المسجل: ${c.phone} — صححه عشان المتابعة والعروض توصله.`,
        fix: 'open-customers', fixLabel: 'افتح العملاء',
      })
    }
    if (phone) {
      const owners = phoneOwners.get(phone) || []
      owners.push(String(c.name || ''))
      phoneOwners.set(phone, owners)
    }
  }
  for (const [phone, owners] of phoneOwners) {
    if (owners.length > 1) {
      issues.push({
        id: `phone-dup-${phone}`, severity: 'medium',
        title: `رقم ${phone} مسجل لـ ${owners.length} عميل`,
        detail: owners.join(' · ') + ' — ادمجهم عشان تاريخ الشراء ما يتقسمش.',
        fix: 'open-customers', fixLabel: 'افتح العملاء',
      })
    }
  }

  const rank = { high: 0, medium: 1, low: 2 }
  return issues.sort((a, b) => rank[a.severity] - rank[b.severity])
}

// ---------------------------------------------------------------------------
// 4) Price / offer impact preview
// ---------------------------------------------------------------------------

export interface PriceImpactInput {
  costPrice: number
  currentSellPrice: number
  newSellPrice: number
  quantity: number
  quarterDozenPrice?: number | null
  halfDozenPrice?: number | null
  dozenPrice?: number | null
}

export interface PriceImpact {
  oldMarginPercent: number | null
  newMarginPercent: number | null
  marginPerPiece: number
  stockRevenueOld: number
  stockRevenueNew: number
  stockProfitNew: number
  labelsToReprint: number
  scaledPackPrices: { quarter: number | null; half: number | null; dozen: number | null }
  warnings: string[]
}

export function priceImpact(input: PriceImpactInput): PriceImpact {
  const { costPrice: cost, currentSellPrice: oldSell, newSellPrice: newSell, quantity: qty } = input
  const margin = (sell: number) => (cost > 0 ? round2(((sell - cost) / cost) * 100) : null)
  const ratio = oldSell > 0 ? newSell / oldSell : 1
  const scale = (v?: number | null) => (v == null || !(v > 0) ? null : round2(v * ratio))
  const warnings: string[] = []
  if (newSell < cost) warnings.push('السعر الجديد أقل من التكلفة — هتخسر في كل قطعة.')
  else if (cost > 0 && (newSell - cost) / cost < 0.1) warnings.push('الهامش الجديد أقل من 10%.')
  if (qty > 0) warnings.push(`${qty} ملصق باركود في المخزون محتاج إعادة طباعة بالسعر الجديد.`)
  if (input.dozenPrice || input.halfDozenPrice || input.quarterDozenPrice) {
    warnings.push('أسعار الدستة هتتظبط بنفس نسبة التغيير لو اعتمدت.')
  }
  return {
    oldMarginPercent: margin(oldSell),
    newMarginPercent: margin(newSell),
    marginPerPiece: round2(newSell - cost),
    stockRevenueOld: round2(oldSell * qty),
    stockRevenueNew: round2(newSell * qty),
    stockProfitNew: round2((newSell - cost) * qty),
    labelsToReprint: Math.max(0, qty),
    scaledPackPrices: {
      quarter: scale(input.quarterDozenPrice),
      half: scale(input.halfDozenPrice),
      dozen: scale(input.dozenPrice),
    },
    warnings,
  }
}

export function offerPrice(sellPrice: number, discountPercent: number): number {
  return round2(sellPrice * (1 - Math.min(90, Math.max(0, discountPercent)) / 100))
}

// ---------------------------------------------------------------------------
// 5) Morning brief
// ---------------------------------------------------------------------------

export interface MorningBrief {
  yesterdaySalesTotal: number
  yesterdayInvoices: number
  branchName: string | null
  lowStock: Array<{ name: string; quantity: number; coverageDays: number | null }>
  lowStockTotal: number
  requested: Array<{ query: string; requests: number; customers: Array<{ name: string | null; phone: string | null }> }>
  stagnant: Array<{ name: string; quantity: number; tiedValue: number }>
  stagnantTotal: number
  reorderSuppliers: Array<{ supplierName: string; items: number; estimatedCost: number }>
  supplierDueSoon: Array<{ supplierName: string; amount: number; dueDate: string; overdue: boolean }>
  headline: string
}

// Cairo day helpers live in cairo-date.ts (shared with local reports so
// online/offline bucketing cannot drift); re-exported for existing callers.
export { cairoDateString, addDaysISO, cairoDayOf } from './cairo-date'
import { cairoDateString, addDaysISO, cairoDayOf } from './cairo-date'

export function buildMorningBrief(input: {
  sales: any[]
  intelligence: any | null
  supplierDues: Array<{ supplierName: string; amount: number; dueDate: string }>
  today?: string
}): MorningBrief {
  const today = input.today || cairoDateString()
  const yesterday = addDaysISO(today, -1)
  const ySales = (input.sales || []).filter(s => {
    if (s.status && s.status !== 'completed') return false
    const raw = s.legacyDate || s.legacy_date || s.createdAt || s.created_at || s.date || ''
    return cairoDayOf(raw) === yesterday
  })
  const intel = input.intelligence || {}
  const brief: MorningBrief = {
    yesterdaySalesTotal: round2(ySales.reduce((sum, s) => sum + Number(s.total || 0), 0)),
    yesterdayInvoices: ySales.length,
    branchName: intel.branchName ? String(intel.branchName) : null,
    lowStock: (intel.lowCoverage || []).slice(0, 5).map((x: any) => ({
      name: String(x.name || ''), quantity: Number(x.quantity || 0),
      coverageDays: x.coverageDays == null ? null : Number(x.coverageDays),
    })),
    lowStockTotal: Number(intel.lowCoverageTotal ?? (intel.lowCoverage || []).length),
    requested: (intel.requested || []).slice(0, 5).map((x: any) => ({
      query: [x.query, x.size, x.color].filter(Boolean).join(' · '),
      requests: Number(x.requests || 0),
      customers: (x.customers || []).map((c: any) => ({
        name: c.name || null, phone: c.phone || null,
      })),
    })),
    stagnant: (intel.stagnant || []).slice(0, 5).map((x: any) => ({
      name: String(x.name || ''), quantity: Number(x.quantity || 0),
      tiedValue: round2(Number(x.tiedValue || 0)),
    })),
    stagnantTotal: Number(intel.stagnantTotal ?? (intel.stagnant || []).length),
    reorderSuppliers: (intel.bySupplier || []).slice(0, 3).map((g: any) => ({
      supplierName: String(g.supplierName || 'مورد'),
      items: (g.items || []).length,
      estimatedCost: round2(Number(g.estimatedCost || 0)),
    })),
    supplierDueSoon: (input.supplierDues || [])
      .filter(d => d.amount > 0 && d.dueDate <= addDaysISO(today, 7))
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
      .slice(0, 5)
      .map(d => ({ ...d, amount: round2(d.amount), overdue: d.dueDate < today })),
    headline: '',
  }
  const bits: string[] = []
  if (brief.branchName) bits.push(`فرع ${brief.branchName}`)
  bits.push(brief.yesterdayInvoices
    ? `امبارح ${brief.yesterdayInvoices} فاتورة بـ ${brief.yesterdaySalesTotal} ج.م`
    : 'مفيش مبيعات مسجلة امبارح')
  if (brief.lowStock.length) bits.push(`${brief.lowStock.length} صنف قرب ينفد`)
  if (brief.requested.length) bits.push(`أكتر حاجة اتسأل عليها: ${brief.requested[0].query}`)
  if (brief.supplierDueSoon.some(d => d.overdue)) bits.push('فيه مستحقات موردين متأخرة')
  brief.headline = bits.join(' · ')
  return brief
}

// ---------------------------------------------------------------------------
// 6) WhatsApp segments — consent-only drafts, never auto-sent
// ---------------------------------------------------------------------------

export type SegmentKind = 'inactive30' | 'inactive60' | 'inactive90' | 'highSpend' | 'hasBalance' | 'allConsented'

export interface SegmentCustomer {
  id: string
  name: string
  phone: string
  lastVisitAt: string | null
  totalPurchases: number
  balance: number
}

export function whatsappSegment(
  customers: any[],
  kind: SegmentKind,
  options: { minSpend?: number; today?: string } = {},
): SegmentCustomer[] {
  const today = options.today || cairoDateString()
  const minSpend = options.minSpend ?? 1000
  const seenPhones = new Set<string>()
  return (customers || [])
    .filter(c => c.marketingConsent === true || c.marketing_consent === true || c.marketing_consent === 1)
    .map(c => ({
      id: String(c.id),
      name: String(c.name || ''),
      // Item 19: only a real Egyptian mobile enters the queue — landlines
      // and malformed numbers are excluded, not messaged.
      phone: normalizeEgyptianMobile(c.phone) || '',
      lastVisitAt: c.lastVisitAt || c.last_visit_at || null,
      totalPurchases: Number(c.totalPurchases ?? c.total_purchases ?? 0),
      balance: Number(c.balance || 0),
    }))
    .filter(c => c.phone)
    .sort((a, b) => b.totalPurchases - a.totalPurchases)
    // One message per number, even if duplicate customer rows share it.
    .filter(c => {
      if (seenPhones.has(c.phone)) return false
      seenPhones.add(c.phone)
      return true
    })
    .filter(c => {
      if (kind === 'allConsented') return true
      if (kind === 'highSpend') return c.totalPurchases >= minSpend && c.totalPurchases > 0
      if (kind === 'hasBalance') return c.balance > 0
      const days = kind === 'inactive30' ? 30 : kind === 'inactive60' ? 60 : 90
      // «غايب» means bought before and stopped — never-bought customers
      // are not inactive and stay out of win-back segments.
      if (!c.lastVisitAt) return false
      return cairoDayOf(c.lastVisitAt) <= addDaysISO(today, -days)
    })
}

export function renderWhatsappTemplate(template: string, customer: SegmentCustomer, storeName: string): string {
  // Single pass: a customer literally named «{store}» must not have the
  // store name substituted into their own name (scenario4).
  return String(template || '')
    .replace(/\{name\}|\{store\}/g, m => m === '{name}' ? customer.name : storeName)
    .trim()
}

export function whatsappQueueCsv(rows: Array<{ customer: SegmentCustomer; message: string }>): string {
  const lines = [['الاسم', 'رقم التليفون', 'الرسالة', 'الحالة'].map(csvCell).join(',')]
  for (const r of rows) {
    lines.push([r.customer.name, r.customer.phone, r.message, 'مسودة — لم تُرسل'].map(csvCell).join(','))
  }
  return '\uFEFF' + lines.join('\n')
}

// ---------------------------------------------------------------------------
// 7) Supplier statement + due alerts (FIFO allocation of payments)
// ---------------------------------------------------------------------------

export interface SupplierLedgerEntry {
  date: string
  label: string
  debit: number
  credit: number
  balance: number
  dueDate?: string
}

export interface SupplierStatement {
  entries: SupplierLedgerEntry[]
  totalPurchases: number
  totalPaid: number
  balance: number
  openInvoices: Array<{ invoiceNo: string; date: string; dueDate: string; remaining: number; overdue: boolean; dueInDays: number }>
}

export function buildSupplierStatement(input: {
  purchases: any[]
  payments: any[]
  termsDays: number
  today?: string
}): SupplierStatement {
  const today = input.today || cairoDateString()
  const dayOf = (raw: any) => {
    const s = String(raw || '')
    return s.length >= 10 && s[4] === '-' ? s.slice(0, 10) : cairoDateString(new Date(s))
  }
  const purchases = (input.purchases || [])
    .filter(p => !p.status || p.status === 'completed')
    .map(p => ({
      invoiceNo: String(p.invoiceNo || p.invoice_no || '—'),
      date: dayOf(p.date || p.createdAt || p.created_at),
      total: round2(Number(p.total || 0)),
      paidOnInvoice: round2(Number(p.paid || 0)),
      // Server-maintained truth when present: remaining after allocated
      // payments + returns, and the invoice's own due date.
      remaining: p.remaining == null ? null : round2(Number(p.remaining)),
      dueDate: p.dueDate || p.due_date ? dayOf(p.dueDate || p.due_date) : null,
    }))
    .sort((a, b) => a.date.localeCompare(b.date))
  const payments = (input.payments || [])
    .map(p => ({
      date: dayOf(p.date || p.createdAt || p.created_at),
      amount: round2(Number(p.amount || 0)),
      method: String(p.method || 'cash'),
      invoiceNo: String(p.purchase?.invoiceNo || p.invoice_no || ''),
    }))
    .sort((a, b) => a.date.localeCompare(b.date))

  // Ledger: purchases debit the supplier account, payments credit it.
  // Payments recorded on the purchase itself are already separate payment
  // rows in both server and offline data, so they are not double-counted.
  const raw: Array<Omit<SupplierLedgerEntry, 'balance'>> = [
    ...purchases.map(p => ({
      date: p.date,
      label: `فاتورة شراء ${p.invoiceNo}`,
      debit: p.total, credit: 0,
      dueDate: p.dueDate || addDaysISO(p.date, input.termsDays),
    })),
    ...payments.map(p => ({
      date: p.date,
      label: `دفعة ${p.method === 'cash' ? 'نقدي' : p.method === 'card' ? 'بطاقة' : 'تحويل'}${p.invoiceNo ? ` · فاتورة ${p.invoiceNo}` : ''}`,
      debit: 0, credit: p.amount,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date) || b.debit - a.debit)

  let balance = 0
  const entries = raw.map(e => {
    balance = round2(balance + e.debit - e.credit)
    return { ...e, balance }
  })

  // FIFO: oldest invoices are settled first by total payments.
  let remainingPayments = round2(payments.reduce((s, p) => s + p.amount, 0))
  const openInvoices: SupplierStatement['openInvoices'] = []
  for (const p of purchases) {
    const covered = Math.min(p.total, remainingPayments)
    remainingPayments = round2(remainingPayments - covered)
    const remaining = p.remaining != null ? p.remaining : round2(p.total - covered)
    if (remaining > 0) {
      const dueDate = p.dueDate || addDaysISO(p.date, input.termsDays)
      const dueInDays = Math.round(
        (new Date(`${dueDate}T12:00:00Z`).getTime() - new Date(`${today}T12:00:00Z`).getTime()) / 86400000,
      )
      openInvoices.push({
        invoiceNo: p.invoiceNo, date: p.date, dueDate, remaining,
        overdue: dueInDays < 0, dueInDays,
      })
    }
  }

  return {
    entries,
    totalPurchases: round2(purchases.reduce((s, p) => s + p.total, 0)),
    totalPaid: round2(payments.reduce((s, p) => s + p.amount, 0)),
    balance,
    openInvoices,
  }
}
