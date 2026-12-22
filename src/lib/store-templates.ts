// Pool قوالب محلات جاهزة — ابدأ من قالب وخليه بتاع محلك.
//
// Safety contract (Monta lesson: plan + preview before execution):
// applying a template is ADDITIVE ONLY. It creates missing categories,
// merges size presets (union, never removes), sets the barcode label-size
// preference, and fills the receipt footer only when it is empty.
// It never deletes or renames existing data, never touches products,
// stock, prices or invoices.

import type { LabelSizeId } from './barcode-labels'

export interface StoreTemplate {
  id: 'women' | 'kids' | 'men' | 'home'
  name: string
  tagline: string
  chips: string[]
  categories: string[]
  sizes: string[]
  labelSize: LabelSizeId
  receiptFooter: string
}

export const STORE_TEMPLATES: StoreTemplate[] = [
  {
    id: 'women',
    name: 'ملابس حريمي بيتي',
    tagline: 'بيجامات وعبايات ولانجري بمقاسات وألوان جاهزة.',
    chips: ['تصنيفات', 'مقاسات', 'باركود'],
    categories: ['بيجامات حريمي', 'عبايات', 'لانجري', 'ملابس داخلية حريمي', 'شرابات حريمي', 'إكسسوارات حريمي'],
    sizes: ['S', 'M', 'L', 'XL', '2XL', '3XL'],
    labelSize: '50x30',
    receiptFooter: 'شكرًا لثقتكم بنا — نتمنى لكم يومًا سعيدًا',
  },
  {
    id: 'kids',
    name: 'ملابس أطفال',
    tagline: 'تقسيم بالسن والموسم، ودستة وربع ونص.',
    chips: ['بالسن', 'دستة', 'باركود'],
    categories: ['بيجامات أطفال', 'ملابس داخلية أطفال', 'شرابات أطفال', 'ملابس خروج أطفال', 'حديثي الولادة'],
    sizes: ['0-6 شهور', '6-12 شهر', 'سنة', 'سنتين', '4 سنوات', '6 سنوات', '8 سنوات', '10 سنوات', '12 سنة', '14 سنة'],
    labelSize: '38x25',
    receiptFooter: 'شكرًا لثقتكم بنا — نتمنى لأطفالكم يومًا سعيدًا',
  },
  {
    id: 'men',
    name: 'ملابس رجالي',
    tagline: 'تيشيرتات وبنطلونات بمقاسات وخامات.',
    chips: ['مقاسات', 'خامات', 'فاتورة'],
    categories: ['تيشيرتات رجالي', 'بنطلونات رجالي', 'ملابس داخلية رجالي', 'شرابات رجالي', 'بيجامات رجالي'],
    sizes: ['S', 'M', 'L', 'XL', '2XL', '3XL', '32', '34', '36', '38', '40'],
    labelSize: '50x30',
    receiptFooter: 'شكرًا لثقتكم بنا — نتمنى لكم يومًا سعيدًا',
  },
  {
    id: 'home',
    name: 'مفروشات',
    tagline: 'ملايات وبطاطين وأطقم بمقاسات السرير.',
    chips: ['أطقم', 'مقاسات', 'باركود'],
    categories: ['ملايات', 'بطاطين', 'أطقم سرير', 'فوط وبشاكير', 'مفارش', 'مخدات وخداديات'],
    sizes: ['سنجل 120×200', 'مجوز 160×200', 'كينج 180×200', 'سوبر كينج 200×200'],
    labelSize: '58x40',
    receiptFooter: 'شكرًا لثقتكم بنا — نتمنى لكم نومًا هادئًا',
  },
]

export function parseSizePresets(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed.map(String).map(s => s.trim()).filter(Boolean)
  } catch { /* fall through to comma list */ }
  return String(raw).split(',').map(s => s.trim()).filter(Boolean)
}

export interface TemplateApplyPlan {
  template: StoreTemplate
  /** categories that will be created */
  addCategories: string[]
  /** template categories already present — left untouched */
  skipCategories: string[]
  /** merged size presets after applying (existing ∪ template) */
  sizePresets: string[]
  /** sizes that are new to this store */
  newSizes: string[]
  /** settings key/value pairs that will be written */
  settingsToSet: Record<string, string>
  /** human notes for the preview, e.g. footer kept as-is */
  notes: string[]
}

const norm = (s: string) => s.trim().toLowerCase()

export function planTemplateApply(
  template: StoreTemplate,
  existingCategoryNames: string[],
  currentSettings: Record<string, string | undefined>,
): TemplateApplyPlan {
  const existing = new Set(existingCategoryNames.map(norm))
  const addCategories = template.categories.filter(c => !existing.has(norm(c)))
  const skipCategories = template.categories.filter(c => existing.has(norm(c)))

  const currentSizes = parseSizePresets(currentSettings.sizePresets)
  const sizeSet = new Set(currentSizes.map(norm))
  const newSizes = template.sizes.filter(s => !sizeSet.has(norm(s)))
  const sizePresets = [...currentSizes, ...newSizes]

  const notes: string[] = []
  const settingsToSet: Record<string, string> = {
    storeTemplate: template.id,
    sizePresets: JSON.stringify(sizePresets),
    barcodeLabelSize: template.labelSize,
  }
  const footer = String(currentSettings.receiptFooter || '').trim()
  if (!footer) {
    settingsToSet.receiptFooter = template.receiptFooter
  } else if (footer !== template.receiptFooter) {
    notes.push(`تذييل الفاتورة الحالي «${footer}» هيتفضل زي ما هو ومش هيتغير.`)
  }
  if (skipCategories.length) notes.push(`${skipCategories.length} تصنيف موجود أصلًا هيتخطى من غير أي تعديل.`)
  notes.push('مش هيتمسح ولا هيتعدل أي منتج أو مخزون أو سعر أو فاتورة موجودة.')

  return { template, addCategories, skipCategories, sizePresets, newSizes, settingsToSet, notes }
}
