// Scenario round 3 (storefront client): phone formats must not rotate the
// checkout idempotency key, boundary lengths mirror the server, Arabic /
// Persian digits work in checkout, WhatsApp links and fee settings.
import { describe, expect, it } from 'vitest'
import {
  cartFingerprint, deliveryFeeFor, parseOnlineStoreSettings,
  validateCheckout, whatsappLink,
} from '../online-store'
import { normalizeEgyptianMobile, normalizePhone } from '../phone'

describe('scenario3 phone identity formats', () => {
  it('fingerprint is identical for 01 / +20 / 0020 / Arabic / Persian forms', () => {
    const lines = [{ variantId: 'a', quantity: 1 }]
    const base = { name: 'سارة', city: 'الأقصر', address: 'شارع أ' }
    const fp = cartFingerprint(lines, 'delivery', '', { ...base, phone: '01001234567' })
    for (const phone of ['+20 100 123 4567', '00201001234567', '201001234567',
      '٠١٠٠١٢٣٤٥٦٧', '۰۱۰۰۱۲۳۴۵۶۷', '0100-123-4567']) {
      expect(cartFingerprint(lines, 'delivery', '', { ...base, phone }), phone).toBe(fp)
    }
    expect(cartFingerprint(lines, 'delivery', '', { ...base, phone: '01009998877' })).not.toBe(fp)
  })

  it('checkout and phone helpers accept Persian digits', () => {
    const settings = parseOnlineStoreSettings({})
    const base = {
      name: 'سارة', fulfillment: 'pickup' as const, pickupBranchKey: 'k',
      lines: [{ variantId: 'a', quantity: 1, unitPrice: 100 }],
    }
    expect(validateCheckout({ ...base, phone: '۰۱۰۰۱۲۳۴۵۶۷' }, settings)).toBeNull()
    expect(normalizeEgyptianMobile('۰۱۰۰۱۲۳۴۵۶۷')).toBe('01001234567')
    expect(normalizePhone('۰۱۰۰۱۲۳۴۵۶۷')).toBe('01001234567')
    expect(normalizePhone('+20 100 123 4567')).toBe('01001234567')
  })

  it('whatsapp link works with Arabic and Persian digits', () => {
    expect(whatsappLink('٠١١٤٩٥٨٤٤٤٣')).toBe('https://wa.me/201149584443')
    expect(whatsappLink('۰۱۱۴۹۵۸۴۴۴۳')).toBe('https://wa.me/201149584443')
  })
})

describe('scenario3 boundary name / address (client mirror)', () => {
  const settings = parseOnlineStoreSettings({})
  const base = {
    name: 'سارة', phone: '01001234567', fulfillment: 'delivery' as const,
    city: 'الأقصر', address: 'شارع التلفزيون عمارة ٢', notes: '',
    lines: [{ variantId: 'a', quantity: 1, unitPrice: 100 }],
  }
  it('over-limit fields are refused before submit, exact limits pass', () => {
    expect(validateCheckout({ ...base, name: 'س'.repeat(121) }, settings)).toContain('طويل')
    expect(validateCheckout({ ...base, city: 'م'.repeat(81) }, settings)).toContain('طويل')
    expect(validateCheckout({ ...base, address: 'ع'.repeat(301) }, settings)).toContain('طويل')
    expect(validateCheckout({ ...base, notes: 'م'.repeat(501) }, settings)).toContain('طويل')
    expect(validateCheckout({
      ...base, name: 'س'.repeat(120), address: 'ع'.repeat(300),
    }, settings)).toBeNull()
  })
})

describe('scenario3 fee settings parsing', () => {
  it('Arabic-digit / comma-decimal fees and TRUE toggles parse as meant', () => {
    const s = parseOnlineStoreSettings({
      onlineStoreEnabled: 'TRUE', onlineDeliveryFee: '٥٠',
      onlineFreeDeliveryAbove: '1,000.5', vatEnabled: 'TRUE', vatRate: '١٤',
    })
    expect(s.enabled).toBe(true)
    expect(s.deliveryFee).toBe(50)
    // A thousands separator is not a decimal comma: never guess 1.0005.
    expect(s.freeDeliveryAbove).toBe(0)
    expect(s.vatEnabled).toBe(true)
    expect(s.vatRate).toBe(14)
    expect(parseOnlineStoreSettings({ onlineDeliveryFee: '50,5' }).deliveryFee).toBe(50.5)
  })

  it('free-delivery threshold boundary', () => {
    const settings = parseOnlineStoreSettings({
      onlineDeliveryFee: '50', onlineFreeDeliveryAbove: '200',
    })
    expect(deliveryFeeFor(199.99, 'delivery', settings)).toBe(50)
    expect(deliveryFeeFor(200, 'delivery', settings)).toBe(0)
    expect(deliveryFeeFor(200, 'pickup', settings)).toBe(0)
  })
})
