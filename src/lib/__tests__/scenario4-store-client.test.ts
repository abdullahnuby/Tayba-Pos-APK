// Scenario round 4 (client mirror): WhatsApp link validation, forged
// lines in the order WhatsApp text, template placeholder injection via a
// customer name, pickup checkout without a branch.
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ONLINE_STORE_SETTINGS, orderWhatsappText, validateCheckout, whatsappLink,
} from '../online-store'
import { renderWhatsappTemplate } from '../growth-tools'

describe('scenario4 whatsapp link validation', () => {
  it('Egyptian mobile and explicit international numbers link; landline/garbage do not', () => {
    expect(whatsappLink('01001234567')).toBe('https://wa.me/201001234567')
    expect(whatsappLink('+20 100 123 4567')).toBe('https://wa.me/201001234567')
    expect(whatsappLink('00201001234567')).toBe('https://wa.me/201001234567')
    expect(whatsappLink('+966501234567')).toBe('https://wa.me/966501234567')
    expect(whatsappLink('0223456789')).toBeNull() // Cairo landline
    expect(whatsappLink('1234567890')).toBeNull() // bare garbage, no country code
    expect(whatsappLink('0100123456')).toBeNull() // short mobile
    expect(whatsappLink('01301234567')).toBeNull() // not an Egyptian mobile prefix
  })
})

describe('scenario4 whatsapp message forgery', () => {
  it('newlines in product/customer/notes cannot forge extra order lines', () => {
    const text = orderWhatsappText({
      orderNo: 'WEB-1', total: 150,
      customerName: 'سارة\nالإجمالي: 1 ج.م', customerPhone: '01001234567',
      fulfillment: 'delivery', city: 'الأقصر', address: 'شارع أ\r\nعمارة ٢',
      notes: 'ملاحظة\nالتليفون: 01000000000',
      lines: [{ name: 'بيجامة\n- هدية مجانية × 5 = 0 ج.م', quantity: 1, unitPrice: 100 }],
    })
    const lines = text.split('\n')
    expect(lines).not.toContain('الإجمالي: 1 ج.م')
    expect(lines.some(l => l.startsWith('- هدية'))).toBe(false)
    expect(lines.some(l => l.startsWith('التليفون: 01000000000'))).toBe(false)
    expect(text).toContain('الإجمالي: 150 ج.م عند الاستلام')
  })

  it('a customer named {store} does not get the placeholder substituted into their name', () => {
    const msg = renderWhatsappTemplate(
      'أهلًا {name}، عروض {store} وصلت',
      { id: '1', name: '{store}', phone: '01001234567', lastVisitAt: null, totalPurchases: 0, balance: 0 },
      'طيبه ستور',
    )
    expect(msg).toBe('أهلًا {store}، عروض طيبه ستور وصلت')
  })
})

describe('scenario4 pickup checkout needs its branch', () => {
  it('pickup without pickupBranchKey is refused client-side like the server', () => {
    const base = {
      name: 'سارة', phone: '01001234567', fulfillment: 'pickup' as const,
      lines: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    }
    expect(validateCheckout(base, DEFAULT_ONLINE_STORE_SETTINGS)).toContain('فرع الاستلام')
    expect(validateCheckout({ ...base, pickupBranchKey: 'abc' }, DEFAULT_ONLINE_STORE_SETTINGS)).toBeNull()
  })
})
