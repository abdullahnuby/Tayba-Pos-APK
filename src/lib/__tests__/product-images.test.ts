import { describe, expect, it } from 'vitest'
import {
  genericImageKind, genericPhotoPath, genericProductImage, hasRealImage, isValidProductImage,
} from '../product-images'
import { STORE_TEMPLATES } from '../store-templates'

describe('generic product images by category', () => {
  it('maps every shop-template category to a specific illustration', () => {
    const expected: Record<string, string> = {
      'بيجامات حريمي': 'pajamas', 'عبايات': 'dress', 'لانجري': 'basics',
      'ملابس داخلية حريمي': 'basics', 'شرابات حريمي': 'socks', 'إكسسوارات حريمي': 'accessory',
      'بيجامات أطفال': 'pajamas', 'ملابس داخلية أطفال': 'basics', 'شرابات أطفال': 'socks',
      'ملابس خروج أطفال': 'kids', 'حديثي الولادة': 'baby',
      'تيشيرتات رجالي': 'tshirt', 'بنطلونات رجالي': 'pants',
      'ملابس داخلية رجالي': 'basics', 'شرابات رجالي': 'socks', 'بيجامات رجالي': 'pajamas',
      'ملايات': 'bedding', 'بطاطين': 'blanket', 'أطقم سرير': 'bedding',
      'فوط وبشاكير': 'towel', 'مفارش': 'bedding', 'مخدات وخداديات': 'pillow',
    }
    for (const template of STORE_TEMPLATES) {
      for (const category of template.categories) {
        expect(genericImageKind('', category), category).toBe(expected[category])
      }
    }
  })

  it('product name beats category, Arabic spelling variants still match', () => {
    expect(genericImageKind('عباية بيتي واسعة', 'بيجامات')).toBe('dress')
    expect(genericImageKind('بيجامه قطيفه', '')).toBe('pajamas')
    expect(genericImageKind('شراب أطفال', 'أطفال')).toBe('socks')
    expect(genericImageKind('طقم ملاية قطن', 'مفروشات')).toBe('bedding')
    expect(genericImageKind('منتج جديد', 'تصنيف غريب')).toBe('shirt')
    expect(genericImageKind('', '')).toBe('shirt')
    expect(genericImageKind(null, null)).toBe('shirt')
  })

  it('is deterministic per product and varies across products', () => {
    const a = genericProductImage({ name: 'بيجامة قطيفة', category: 'بيجامات حريمي' })
    const b = genericProductImage({ name: 'بيجامة قطيفة', category: 'بيجامات حريمي' })
    expect(a).toEqual(b)
    const palettes = new Set(
      ['بيجامة قطيفة', 'بيجامة صيفي', 'بيجامة شتوي', 'بيجامة ستان', 'بيجامة قطن', 'بيجامة فرو']
        .map(name => genericProductImage({ name, category: 'بيجامات حريمي' }).palette.main),
    )
    expect(palettes.size).toBeGreaterThan(1)
  })

  it('bundled generic photos cover the main kinds, illustration for the rest', () => {
    for (const kind of ['pajamas', 'bedding', 'blanket', 'towel', 'kids', 'basics', 'tshirt'] as const) {
      expect(genericPhotoPath(kind), kind).toMatch(/^\/store\/generic-.+\.webp$/)
    }
    expect(genericPhotoPath('socks')).toBeNull()
    expect(genericPhotoPath('dress')).toBeNull()
    expect(genericPhotoPath('accessory')).toBeNull()
  })

  it('real image always wins; only https/data images are accepted', () => {
    expect(hasRealImage('https://example.com/p.jpg')).toBe(true)
    expect(hasRealImage('  ')).toBe(false)
    expect(hasRealImage(null)).toBe(false)
    expect(isValidProductImage('https://example.com/p.jpg')).toBe(true)
    expect(isValidProductImage('http://example.com/p.jpg')).toBe(false)
    expect(isValidProductImage('data:image/png;base64,iVBORw0KGgo=')).toBe(true)
    expect(isValidProductImage('javascript:alert(1)')).toBe(false)
    expect(isValidProductImage('مش رابط')).toBe(false)
    expect(isValidProductImage('')).toBe(false)
  })
})
