/**
 * Layer 3 of the KAYAN operations agent: the translator.
 *
 * Abdullah's decision (2026-12-25): the small language model is only a
 * translator for the operations engine, never the decision maker. The
 * measured trial showed a ready small model alone picks the right tool
 * 10-32% of the time, so rules + matching against the shop's own data run
 * first; an on-device model may later cover strange phrasings. This module
 * is that rules translator: Egyptian question -> tool + period. It never
 * invents a number; every figure comes from layer 0 (SQL tools).
 */

export type OpsTool =
  | 'sales_summary'
  | 'warehouse_sales'
  | 'product_movement'
  | 'product_stock'
  | 'low_stock'
  | 'stagnant'
  | 'reorder'
  | 'requested'
  | 'customer_debt'
  | 'supplier_dues'
  | 'store_orders'
  | 'absent_customers'
  | 'open_shifts'
  | 'expenses'
  | 'profit'
  | 'top_products'
  | 'payment_split'
  | 'returns_summary'
  | 'product_sales'
  | 'overview'

export interface OpsTranslation {
  tool: OpsTool
  /** Period in days the question refers to (1 = today). */
  days: number
  /** True when the tool needs a product matched from shop data. */
  needsProduct: boolean
  /** 0..1 — below 0.5 the agent asks instead of guessing. */
  confidence: number
  /** Normalized question, for product/warehouse matching upstream. */
  normalized: string
  /** True when the user named a period explicitly (vs the default). */
  explicitDays?: boolean
}

export function normalizeOpsText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, (c) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إأآا]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .toLowerCase().replace(/[؟?!.,،؛:]/g, ' ').replace(/\s+/g, ' ').trim()
}

const has = (q: string, ...words: string[]) => words.some((w) => q.includes(w))

function periodDays(q: string): { days: number; explicit: boolean } {
  if (has(q, 'امبارح', 'امس')) return { days: 2, explicit: true }
  // Explicit counts first: «آخر 3 شهور» is 90, not the generic month=30,
  // and «راكد من 90 يوم» must keep its 90.
  const mMonths = q.match(/(\d+)\s*(شهر|شهور)/)
  if (mMonths) return { days: Math.min(365, Math.max(30, Number(mMonths[1]) * 30)), explicit: true }
  const mDays = q.match(/(\d+)\s*(يوم|ايام|أيام)/)
  if (mDays) return { days: Math.min(365, Math.max(1, Number(mDays[1]))), explicit: true }
  if (has(q, 'النهارده', 'اليوم', 'انهارده')) return { days: 1, explicit: true }
  if (has(q, 'الاسبوع', 'اسبوع')) return { days: 7, explicit: true }
  if (has(q, 'الشهر', 'شهر')) return { days: 30, explicit: true }
  return { days: 30, explicit: false }
}

/** Yesterday is its own window, not "last 2 days". */
export function isYesterday(q: string): boolean {
  return has(normalizeOpsText(q), 'امبارح', 'امس')
}

const INTENT_GROUPS: string[][] = [
  ['واقف', 'راكد'],
  ['قرب يخلص', 'هيخلص', 'نفدت'],
  ['عليه دين', 'ديون العملا'],
  ['علينا للموردين', 'ديون الموردين'],
  ['طلبات المتجر'],
  ['غايب', 'ماجاش'],
  ['ورديه مفتوحه', 'وردية مفتوحة'],
  ['بيعنا كام', 'مبيعات'],
  ['اطلب ايه', 'اعاده شراء'],
  ['مين سال', 'مين سأل'],
  ['مصروفات', 'مصاريف'],
  ['مكسب', 'ارباح', 'ربح'],
  ['مرتجعات'],
]
function intentCount(q: string): number {
  // Warehouse sales is one intent, not sales+warehouse.
  if (has(q, 'مخزن', 'مخازن') && has(q, 'مبيعات', 'باع')) return 1
  return INTENT_GROUPS.filter((g) => g.some((w) => q.includes(normalizeOpsText(w)))).length
}

export function translateOpsQuestion(raw: unknown): OpsTranslation {
  const q = normalizeOpsText(raw)
  const { days, explicit } = periodDays(q)
  const base = { days, normalized: q, explicitDays: explicit }

  // Negation («مش واقف») and two questions in one breath are ambiguous:
  // ask instead of confidently answering the opposite / half the question.
  if (/(^|\s)(مش|ما|لا|ليس)\s+\S*(واقف|راكد|قرب|نفد|خلص|غايب)/.test(q)
    || intentCount(q) >= 2) {
    return { ...base, tool: 'overview', needsProduct: false, confidence: 0.4 }
  }

  // Product movement first: «دخل كام دستة من البراه وبالتواريخ» must not
  // fall into generic sales/stock buckets.
  // «دخلنا كام» (money in) is sales; «دخل كام دستة من البراه» is movement.
  if ((has(q, 'جبنا', 'اشترينا', 'حركه', 'حركة', 'بالتواريخ', 'تواريخ')
      || (has(q, 'دخل') && has(q, 'دسته', 'قطعه', 'صنف', 'من ال', 'امتي', 'إمتى')))
    && !has(q, 'مورد', 'موردين')) {
    return { ...base, tool: 'product_movement', needsProduct: true, confidence: 0.9 }
  }
  if (has(q, 'مخزن', 'مخازن') && has(q, 'باع', 'مبيعات', 'بيع', 'عمل')) {
    return { ...base, tool: 'warehouse_sales', needsProduct: false, confidence: 0.9 }
  }
  if (has(q, 'واقف', 'راكد', 'مش بيتحرك', 'محبوس')) {
    return { ...base, tool: 'stagnant', needsProduct: false, confidence: 0.9 }
  }
  if (has(q, 'قرب يخلص', 'هيخلص', 'نفد', 'نفذت', 'خلص', 'منخفض')) {
    return { ...base, tool: 'low_stock', needsProduct: false, confidence: 0.85 }
  }
  if (has(q, 'اطلب', 'اعاده شراء', 'اعادة شراء', 'اجيب', 'نطلب', 'طلبات شراء')) {
    return { ...base, tool: 'reorder', needsProduct: false, confidence: 0.85 }
  }
  if (has(q, 'سأل', 'سال', 'مطلوب', 'بيسال', 'بيسأل', 'طلبوه')) {
    return { ...base, tool: 'requested', needsProduct: false, confidence: 0.85 }
  }
  if (has(q, 'غايب', 'غاب', 'ماجاش', 'مجاش', 'اختفي', 'اختفى')) {
    return { ...base, tool: 'absent_customers', needsProduct: false, confidence: 0.85 }
  }
  if ((has(q, 'عميل', 'عملا', 'عملاء') && has(q, 'دين', 'ديون', 'عليه', 'عليهم', 'باقي', 'مديون'))
    || (has(q, 'عليه دين', 'عليهم دين', 'ديون العملا', 'ديون العملاء'))) {
    return { ...base, tool: 'customer_debt', needsProduct: false, confidence: 0.9 }
  }
  if (has(q, 'مورد', 'موردين') && has(q, 'دين', 'ديون', 'علينا', 'مستحق', 'باقي', 'ندفع')) {
    return { ...base, tool: 'supplier_dues', needsProduct: false, confidence: 0.9 }
  }
  if (has(q, 'طلبات المتجر', 'طلب متجر', 'اونلاين', 'المتجر الالكتروني')) {
    return { ...base, tool: 'store_orders', needsProduct: false, confidence: 0.85 }
  }
  if (has(q, 'ورديه', 'وردية', 'ورديات', 'درج', 'كاشير شغال')) {
    return { ...base, tool: 'open_shifts', needsProduct: false, confidence: 0.85 }
  }
  if (has(q, 'مرتجع', 'مرتجعات', 'رجع كام', 'المرتجع')) {
    return { ...base, tool: 'returns_summary', needsProduct: false, confidence: 0.9 }
  }
  if (has(q, 'مصروفات', 'مصاريف', 'صرفنا', 'المصروف')) {
    return { ...base, tool: 'expenses', needsProduct: false, confidence: 0.9 }
  }
  if (has(q, 'مكسب', 'ربح', 'ارباح', 'أرباح', 'كسبنا', 'هامش')) {
    return { ...base, tool: 'profit', needsProduct: false, confidence: 0.9 }
  }
  if (has(q, 'اكتر صنف', 'أكتر صنف', 'الاكثر مبيعا', 'الأكثر مبيعًا', 'افضل صنف', 'أفضل صنف', 'بيتباع اكتر', 'الاعلى مبيعا')) {
    return { ...base, tool: 'top_products', needsProduct: false, confidence: 0.9 }
  }
  if (has(q, 'طرق الدفع', 'كاش وفيزا', 'فيزا وكاش', 'دفع كاش', 'الكاش كام', 'الفيزا كام')) {
    return { ...base, tool: 'payment_split', needsProduct: false, confidence: 0.85 }
  }
  if (has(q, 'باع كام', 'اتباع كام', 'مبيعات الصنف', 'باع منه')) {
    return { ...base, tool: 'product_sales', needsProduct: true, confidence: 0.85 }
  }
  if (has(q, 'مخزون', 'فاضل', 'عندنا كام', 'موجود كام', 'باقي كام')) {
    return { ...base, tool: 'product_stock', needsProduct: true, confidence: 0.8 }
  }
  if (has(q, 'باع', 'مبيعات', 'بيعنا', 'عملنا كام', 'دخلنا كام', 'ايراد')) {
    return { ...base, tool: 'sales_summary', needsProduct: false, confidence: 0.85 }
  }
  if (has(q, 'ملخص', 'الصبح', 'حاله المحل', 'حالة المحل', 'اخبار المحل', 'ايه الجديد', 'تنبيه')) {
    return { ...base, tool: 'overview', needsProduct: false, confidence: 0.8 }
  }
  // Unknown phrasing: low confidence, the agent asks a clarifying question
  // with examples instead of guessing a tool (and never guesses a number).
  return { ...base, tool: 'overview', needsProduct: false, confidence: 0.3 }
}

/** Words that are question grammar, not part of a product name. */
const STOP = new Set([
  'كام', 'دسته', 'دستة', 'قطعه', 'قطعة', 'من', 'في', 'علي', 'على', 'ال', 'دخل',
  'جبنا', 'اشترينا', 'باع', 'بيعنا', 'مبيعات', 'مخزون', 'فاضل', 'عندنا',
  'موجود', 'باقي', 'النهارده', 'امبارح', 'الاسبوع', 'الشهر', 'يوم', 'ايام',
  'بالتواريخ', 'تواريخ', 'حركه', 'حركة', 'صنف', 'الصنف', 'ايه', 'إيه', 'هو', 'امتي', 'متي', 'فين', 'مين',
  'هي', 'ده', 'دي', 'لي', 'لو', 'سأل', 'سال', 'عليه', 'علينا',
])

/** Score how well a product name matches the question tokens. */
export function productMatchScore(question: string, productName: string): number {
  const qTokens = new Set(normalizeOpsText(question).split(' ').filter((t) => t && !STOP.has(t)))
  const pTokens = normalizeOpsText(productName).split(' ').filter(Boolean)
  if (!pTokens.length || !qTokens.size) return 0
  let hit = 0
  for (const t of pTokens) {
    if (qTokens.has(t)) { hit++; continue }
    // One-letter typo on a long token still suggests the product
    // («بيجاما» for «بيجامة» after normalization), at partial credit.
    if (t.length >= 4) {
      for (const qt of qTokens) {
        if (qt.length >= 4 && Math.abs(qt.length - t.length) <= 1) {
          let diff = 0
          const n = Math.min(qt.length, t.length)
          for (let i = 0; i < n; i++) if (qt[i] !== t[i]) diff++
          if (diff + Math.abs(qt.length - t.length) <= 1) { hit += 0.6; break }
        }
      }
    }
  }
  // Full-name containment is the strongest signal («براه حريمي عرض»).
  const contained = normalizeOpsText(question).includes(normalizeOpsText(productName)) ? 1 : 0
  return contained + hit / pTokens.length
}
