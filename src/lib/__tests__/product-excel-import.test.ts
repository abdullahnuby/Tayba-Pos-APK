// Scenario-3: product Excel sheet parsing (extracted pure parser).
// Missing price columns, duplicate columns, Arabic numbers as text and
// empty English columns must never silently become 0 / overwrite Arabic.
import { describe, it, expect } from 'vitest'
import { parseProductExcelRows } from '../product-excel-import'

describe('product excel sheet parsing', () => {
  it('missing sell-price column is an error, not price 0 for every row', () => {
    const { errors } = parseProductExcelRows([
      { 'اسم المنتج': 'بيجامة', 'التصنيف': 'حريمي', 'سعر التكلفة': 100, 'الكمية': 5 },
    ])
    expect(errors.join(' ')).toContain('سعر البيع')
  })
  it('duplicate column (SheetJS _1) fills an empty first column; empty English never wipes Arabic', () => {
    const { rows, errors } = parseProductExcelRows([
      {
        'اسم المنتج': 'بيجامة', productName: '', 'التصنيف': 'حريمي',
        'سعر التكلفة': '١٠٠', 'سعر البيع': '', 'سعر البيع_1': '١٥٠٫٥', 'الكمية': '٥',
      },
    ])
    expect(errors).toEqual([])
    expect(rows[0]).toMatchObject({
      productName: 'بيجامة', costPrice: 100, sellPrice: 150.5, quantity: 5,
    })
  })
  it('invalid/negative values in ANY numeric column are row errors', () => {
    const base = {
      'اسم المنتج': 'بيجامة', 'التصنيف': 'حريمي', 'سعر التكلفة': 100,
      'سعر البيع': 150, 'الكمية': 5,
    }
    for (const bad of [
      { ...base, 'حد التنبيه': -1 },
      { ...base, 'معامل الشراء': 0 },
      { ...base, 'سعر الدستة': 'abc' },
      { ...base, 'الكمية': 2.5 },
      { ...base, 'الوحدة الأساسية': 'furlong' },
    ]) {
      expect(parseProductExcelRows([bad]).errors.length, JSON.stringify(bad)).toBeGreaterThan(0)
    }
  })
  it('header with surrounding spaces still maps', () => {
    const { rows, errors } = parseProductExcelRows([
      { ' اسم المنتج ': 'بيجامة', 'التصنيف': 'حريمي', 'سعر التكلفة': 100, 'سعر البيع': 150, 'الكمية': 5 },
    ])
    expect(errors).toEqual([])
    expect(rows[0].productName).toBe('بيجامة')
  })
})
