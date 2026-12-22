import { describe, expect, it } from 'vitest'
import { STORE_TEMPLATES, parseSizePresets, planTemplateApply } from '../store-templates'

describe('store templates pool', () => {
  it('has the four approved templates with unique categories and sizes', () => {
    expect(STORE_TEMPLATES.map(t => t.id)).toEqual(['women', 'kids', 'men', 'home'])
    for (const t of STORE_TEMPLATES) {
      expect(t.categories.length).toBeGreaterThanOrEqual(5)
      expect(new Set(t.categories).size).toBe(t.categories.length)
      expect(t.sizes.length).toBeGreaterThanOrEqual(4)
      expect(t.receiptFooter.trim()).not.toBe('')
    }
  })

  it('plans only missing categories and skips existing ones (case-insensitive)', () => {
    const women = STORE_TEMPLATES[0]
    const plan = planTemplateApply(women, ['بيجامات حريمي', 'تصنيف قديم'], {})
    expect(plan.skipCategories).toEqual(['بيجامات حريمي'])
    expect(plan.addCategories).toEqual(women.categories.slice(1))
    // existing unrelated categories are never in the plan at all
    expect(plan.addCategories).not.toContain('تصنيف قديم')
  })

  it('merges size presets as a union and never removes existing sizes', () => {
    const kids = STORE_TEMPLATES[1]
    const plan = planTemplateApply(kids, [], { sizePresets: JSON.stringify(['مقاس خاص', 'سنة']) })
    expect(plan.sizePresets[0]).toBe('مقاس خاص')
    expect(plan.sizePresets).toContain('سنة')
    expect(plan.newSizes).not.toContain('سنة')
    expect(plan.sizePresets.length).toBe(2 + kids.sizes.length - 1)
    expect(JSON.parse(plan.settingsToSet.sizePresets)).toEqual(plan.sizePresets)
  })

  it('fills the receipt footer only when empty and keeps an existing one', () => {
    const home = STORE_TEMPLATES[3]
    expect(planTemplateApply(home, [], {}).settingsToSet.receiptFooter).toBe(home.receiptFooter)
    const kept = planTemplateApply(home, [], { receiptFooter: 'تذييل المحل الأصلي' })
    expect(kept.settingsToSet.receiptFooter).toBeUndefined()
    expect(kept.notes.join(' ')).toContain('تذييل المحل الأصلي')
  })

  it('records the template choice and barcode label size as preferences', () => {
    const plan = planTemplateApply(STORE_TEMPLATES[1], [], { barcodeLabelSize: '50x30' })
    expect(plan.settingsToSet.storeTemplate).toBe('kids')
    expect(plan.settingsToSet.barcodeLabelSize).toBe('38x25')
  })

  it('parses size presets from JSON or comma lists, tolerating junk', () => {
    expect(parseSizePresets('["S","M"]')).toEqual(['S', 'M'])
    expect(parseSizePresets('S, M ,L')).toEqual(['S', 'M', 'L'])
    expect(parseSizePresets('')).toEqual([])
    expect(parseSizePresets(undefined)).toEqual([])
  })
})
