// Pure parser for the product Excel sheet (template headers in Arabic or
// the English keys of an exported file). Extracted from ProductExcelTools
// so the missing/duplicate-column and Arabic-number scenarios are unit
// tested instead of living inside a React component.
//
// Rules that used to be silent data corruption:
// - A missing سعر البيع / سعر التكلفة / الكمية COLUMN is an error, not
//   price/quantity 0 for every row.
// - Duplicate columns (SheetJS renames the 2nd "سعر البيع" to
//   "سعر البيع_1") still map, and the first FILLED value wins — an empty
//   English twin column never wipes a filled Arabic one.
// - Numbers as Arabic text parse at face value (١٥٠٫٥ = 150.5, not 1505).
// - Invalid/negative values in ANY numeric column are row errors, not
//   just cost/sell/quantity.
import { parseArabicNumber } from './arabic-number'

export const PRODUCT_EXCEL_HEADERS = [
  'اسم المنتج', 'التصنيف', 'الماركة', 'SKU', 'الباركود', 'المقاس', 'اللون', 'الخامة',
  'سعر التكلفة', 'سعر البيع', 'الكمية', 'حد التنبيه', 'إعادة الطلب', 'الوحدة الأساسية',
  'وحدة الشراء', 'معامل الشراء', 'وحدة البيع', 'معامل البيع', 'سعر ربع الدستة',
  'سعر نصف الدستة', 'سعر الدستة', 'ظاهر في المتجر', 'رابط الصورة',
]
export const PRODUCT_EXCEL_KEYS = [
  'productName', 'categoryName', 'brandName', 'sku', 'barcode', 'size', 'color',
  'material', 'costPrice', 'sellPrice', 'quantity', 'minQuantity', 'reorderQty',
  'baseUnit', 'purchaseUnit', 'purchaseUnitFactor', 'saleUnit', 'saleUnitFactor',
  'quarterDozenPrice', 'halfDozenPrice', 'dozenPrice', 'onlineVisible', 'image',
] as const
export type ProductExcelKey = typeof PRODUCT_EXCEL_KEYS[number]
export type ProductExcelRow = Record<ProductExcelKey, any>

export const emptyProductExcelRow = (): ProductExcelRow => ({
  productName: '', categoryName: '', brandName: '', sku: '', barcode: '',
  size: '', color: '', material: '', costPrice: 0, sellPrice: 0, quantity: 0,
  minQuantity: 5, reorderQty: 10, baseUnit: 'piece', purchaseUnit: 'piece',
  purchaseUnitFactor: 1, saleUnit: 'piece', saleUnitFactor: 1,
  quarterDozenPrice: null, halfDozenPrice: null, dozenPrice: null,
  onlineVisible: '', image: '',
})

const NUMERIC_KEYS = new Set<ProductExcelKey>([
  'costPrice', 'sellPrice', 'quantity', 'minQuantity', 'reorderQty',
  'purchaseUnitFactor', 'saleUnitFactor',
  'quarterDozenPrice', 'halfDozenPrice', 'dozenPrice',
])
const INTEGER_KEYS = new Set<ProductExcelKey>([
  'quantity', 'minQuantity', 'reorderQty', 'purchaseUnitFactor', 'saleUnitFactor',
])
const UNIT_KEYS = new Set<ProductExcelKey>(['baseUnit', 'purchaseUnit', 'saleUnit'])
export const PRODUCT_UNITS = [
  'piece', 'quarter-dozen', 'half-dozen', 'dozen', 'pair', 'pack', 'box',
  'meter', 'kg', 'liter',
]
const UNIT_ALIASES: Record<string, string> = {
  'قطعة': 'piece', 'ربع دستة': 'quarter-dozen', 'نصف دستة': 'half-dozen',
  'نص دستة': 'half-dozen', 'دستة': 'dozen', 'زوج': 'pair', 'باك': 'pack',
  'كرتونة': 'box', 'متر': 'meter', 'كيلو': 'kg', 'لتر': 'liter',
}
// Columns without which importing would invent prices/stock.
const REQUIRED_COLUMNS: Array<[ProductExcelKey, string]> = [
  ['productName', 'اسم المنتج'], ['categoryName', 'التصنيف'],
  ['costPrice', 'سعر التكلفة'], ['sellPrice', 'سعر البيع'], ['quantity', 'الكمية'],
]

const normHeader = (h: string) => h.trim().replace(/\s+/g, ' ')
  .replace(/[إأآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').toLowerCase()

function headerKey(header: string): ProductExcelKey | null {
  const clean = normHeader(header).replace(/_\d+$/, '')
  const byArabic = PRODUCT_EXCEL_HEADERS.findIndex((h) => normHeader(h) === clean)
  if (byArabic >= 0) return PRODUCT_EXCEL_KEYS[byArabic]
  const byEnglish = PRODUCT_EXCEL_KEYS.findIndex((k) => k.toLowerCase() === clean)
  return byEnglish >= 0 ? PRODUCT_EXCEL_KEYS[byEnglish] : null
}

export function parseProductExcelRows(
  raw: Array<Record<string, any>>,
): { rows: ProductExcelRow[]; errors: string[] } {
  const errors: string[] = []
  const present = new Set<ProductExcelKey>()
  for (const row of raw) {
    for (const header of Object.keys(row)) {
      const key = headerKey(header)
      if (key) present.add(key)
    }
  }
  for (const [key, label] of REQUIRED_COLUMNS) {
    if (!present.has(key)) {
      errors.push(`عمود «${label}» ناقص من الملف — الاستيراد متوقف بدل ما يخترع قيم صفرية`)
    }
  }

  const rows: ProductExcelRow[] = []
  raw
    .filter((r) => Object.values(r).some((v) => String(v ?? '').trim() !== ''))
    .forEach((r, i) => {
      const out: any = emptyProductExcelRow()
      const filled = new Set<ProductExcelKey>()
      for (const [header, value] of Object.entries(r)) {
        const key = headerKey(header)
        if (!key || filled.has(key)) continue
        if (value === '' || value === null || value === undefined) continue
        filled.add(key)
        if (UNIT_KEYS.has(key)) {
          out[key] = UNIT_ALIASES[String(value).trim()] || String(value).trim()
        } else if (NUMERIC_KEYS.has(key)) {
          const n = parseArabicNumber(value)
          out[key] = n === null ? NaN : n
        } else {
          out[key] = typeof value === 'string' ? value.trim() : value
        }
      }
      out.sku = String(out.sku || '').trim()
      out.barcode = String(out.barcode || '').trim()
      const line = i + 2
      for (const [key, label] of REQUIRED_COLUMNS) {
        if (present.has(key) && !filled.has(key)) {
          errors.push(`صف ${line}: «${label}» فاضي — اكتبه بدل ما يبقى صفر`)
        }
      }
      if (!String(out.productName || '').trim()) errors.push(`صف ${line}: اسم المنتج مطلوب`)
      if (!String(out.categoryName || '').trim()) errors.push(`صف ${line}: التصنيف مطلوب`)
      for (const key of NUMERIC_KEYS) {
        const v = out[key]
        if (v === null) continue // optional dozen prices
        if (!Number.isFinite(Number(v))) {
          errors.push(`صف ${line}: قيمة رقمية غير صالحة في ${key}`)
        } else if (Number(v) < 0) {
          errors.push(`صف ${line}: قيمة سالبة في ${key}`)
        } else if (INTEGER_KEYS.has(key) && !Number.isInteger(Number(v))) {
          errors.push(`صف ${line}: ${key} لازم يكون عددًا صحيحًا`)
        }
      }
      if (Number(out.purchaseUnitFactor) < 1 || Number(out.saleUnitFactor) < 1) {
        errors.push(`صف ${line}: معامل الوحدة لازم يكون 1 على الأقل`)
      }
      for (const key of UNIT_KEYS) {
        if (!PRODUCT_UNITS.includes(String(out[key]))) {
          errors.push(`صف ${line}: وحدة غير معروفة في ${key}: ${out[key]}`)
        }
      }
      rows.push(out)
    })

  // A factory barcode may repeat across sizes/colors of the SAME product;
  // only the same code on a different product is an error. Duplicate SKU
  // is always an error (the second row would overwrite the first).
  const seenSku = new Set<string>()
  const seenBarcode = new Map<string, string>()
  rows.forEach((r, i) => {
    const sku = String(r.sku || '').trim().toLowerCase()
    const bc = String(r.barcode || '').trim()
    const product = String(r.productName || '').trim().toLowerCase()
    if (sku && seenSku.has(sku)) errors.push(`صف ${i + 2}: SKU مكرر داخل الملف`)
    if (bc && seenBarcode.has(bc) && seenBarcode.get(bc) !== product) {
      errors.push(`صف ${i + 2}: الباركود مستخدم لمنتج مختلف داخل الملف`)
    }
    if (sku) seenSku.add(sku)
    if (bc && !seenBarcode.has(bc)) seenBarcode.set(bc, product)
  })

  return { rows, errors }
}
