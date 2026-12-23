import { describe, expect, it } from 'vitest'
import {
  cartTotals, deliveryFeeFor, isDeliveryFeeUnknown, parseOnlineStoreSettings, shopSlugFromPath,
  validateCheckout, whatsappLink, orderWhatsappText, ONLINE_ORDER_NEXT,
  arabicIncludes, reconcileCart, cartFingerprint, resolveOrderKey,
  availabilityCap, clampCartLine, onlineOrderNextFor,
} from '../online-store'

describe('online store settings', () => {
  it('defaults to an enabled store with pickup + delivery', () => {
    const s = parseOnlineStoreSettings({})
    expect(s.enabled).toBe(true)
    expect(s.deliveryEnabled).toBe(true)
    expect(s.pickupEnabled).toBe(true)
    expect(s.deliveryFee).toBe(0)
  })
  it('accepts the parsed shape the server returns', () => {
    const s = parseOnlineStoreSettings({ enabled: true, tagline: 'أهلًا', deliveryFee: 50, freeDeliveryAbove: 1000, deliveryEnabled: true, pickupEnabled: false, whatsapp: '0111' })
    expect(s.tagline).toBe('أهلًا'); expect(s.deliveryFee).toBe(50); expect(s.pickupEnabled).toBe(false)
  })
  it('parses stored keys and ignores junk numbers', () => {
    const s = parseOnlineStoreSettings({
      onlineStoreEnabled: 'false', onlineDeliveryFee: '50', onlineFreeDeliveryAbove: 'abc',
      onlineStoreTagline: '  ملابس بيتي  ',
    })
    expect(s.enabled).toBe(false)
    expect(s.deliveryFee).toBe(50)
    expect(s.freeDeliveryAbove).toBe(0)
    expect(s.tagline).toBe('ملابس بيتي')
  })
  it('parses share image and custom domain, normalizing the domain', () => {
    const s = parseOnlineStoreSettings({
      onlineStoreImage: 'https://example.com/logo.png',
      onlineStoreDomain: 'https://Tayba-Store.vercel.app/shop',
    })
    expect(s.image).toBe('https://example.com/logo.png')
    expect(s.domain).toBe('tayba-store.vercel.app')
    expect(parseOnlineStoreSettings({ image: 'https://x/y.jpg', domain: 'shop.example.com' }).domain)
      .toBe('shop.example.com')
  })
})

describe('cart totals and delivery fee', () => {
  const settings = parseOnlineStoreSettings({ onlineDeliveryFee: '50', onlineFreeDeliveryAbove: '1000' })
  const lines = [{ variantId: 'a', quantity: 2, unitPrice: 350 }]
  it('adds the delivery fee under the free threshold', () => {
    expect(cartTotals(lines, 'delivery', settings)).toEqual({ subtotal: 700, deliveryFee: 50, taxAmount: 0, total: 750 })
  })
  it('unset fee is calculated on confirmation, not free', () => {
    const unset = parseOnlineStoreSettings({})
    expect(isDeliveryFeeUnknown(700, 'delivery', unset)).toBe(true)
    expect(isDeliveryFeeUnknown(700, 'pickup', unset)).toBe(false)
    expect(isDeliveryFeeUnknown(700, 'delivery', settings)).toBe(false)
    expect(isDeliveryFeeUnknown(1000, 'delivery', settings)).toBe(false)
    const thresholdOnly = parseOnlineStoreSettings({ onlineFreeDeliveryAbove: '1000' })
    expect(isDeliveryFeeUnknown(700, 'delivery', thresholdOnly)).toBe(true)
    expect(isDeliveryFeeUnknown(1000, 'delivery', thresholdOnly)).toBe(false)
  })
  it('free delivery at/above the threshold, pickup always free', () => {
    expect(deliveryFeeFor(1000, 'delivery', settings)).toBe(0)
    expect(deliveryFeeFor(700, 'pickup', settings)).toBe(0)
    expect(deliveryFeeFor(0, 'delivery', settings)).toBe(0)
  })
})

describe('shop slug routing', () => {
  it('extracts the slug from /shop/<slug> only', () => {
    expect(shopSlugFromPath('/shop/tayba-store')).toBe('tayba-store')
    expect(shopSlugFromPath('/store/tayba-store/')).toBe('tayba-store')
    expect(shopSlugFromPath('/')).toBeNull()
    expect(shopSlugFromPath('/shop/')).toBeNull()
    expect(shopSlugFromPath('/api/shop/x')).toBeNull()
  })
})

describe('checkout validation', () => {
  const settings = parseOnlineStoreSettings({})
  const base = {
    name: 'أم محمد', phone: '01001234567', fulfillment: 'delivery' as const,
    address: 'الأقصر، شارع الطيب', lines: [{ variantId: 'a', quantity: 1, unitPrice: 100 }],
  }
  it('accepts a complete delivery order', () => {
    expect(validateCheckout(base, settings)).toBeNull()
  })
  it('rejects empty cart, bad phone and missing address', () => {
    expect(validateCheckout({ ...base, lines: [] }, settings)).toContain('السلة')
    expect(validateCheckout({ ...base, phone: '123' }, settings)).toContain('موبايل')
    expect(validateCheckout({ ...base, address: ' ' }, settings)).toContain('عنوان')
    expect(validateCheckout({ ...base, fulfillment: 'pickup', address: '', pickupBranchKey: 'branch-key' }, settings)).toBeNull()
  })
  it('respects disabled store / fulfillment switches', () => {
    expect(validateCheckout(base, parseOnlineStoreSettings({ onlineStoreEnabled: 'false' }))).toContain('مقفول')
    expect(validateCheckout(base, parseOnlineStoreSettings({ onlineDeliveryEnabled: 'false' }))).toContain('التوصيل')
  })
})

describe('order flow + whatsapp', () => {
  it('delivered only returns, cancelled/returned are terminal', () => {
    expect(ONLINE_ORDER_NEXT.delivered).toEqual(['returned'])
    expect(ONLINE_ORDER_NEXT.cancelled).toEqual([])
    expect(ONLINE_ORDER_NEXT.returned).toEqual([])
    expect(ONLINE_ORDER_NEXT.new).toContain('cancelled')
    expect(ONLINE_ORDER_NEXT.ready).toContain('shipped')
  })
  it('writes the full order into the WhatsApp message', () => {
    const text = orderWhatsappText({
      orderNo: 'ON-7', total: 410, customerName: 'سارة', customerPhone: '01001234567',
      fulfillment: 'delivery', city: 'الأقصر', address: 'شارع التلفزيون',
      lines: [{ name: 'بيجامة', variant: 'L · وردي', quantity: 2, unitPrice: 180 }],
    })
    expect(text).toContain('رقم ON-7')
    expect(text).toContain('بيجامة (L · وردي) × 2 = 360 ج.م')
    expect(text).toContain('الإجمالي: 410 ج.م')
    expect(text).toContain('توصيل: الأقصر — شارع التلفزيون')
    const pickup = orderWhatsappText({
      orderNo: 'ON-8', total: 100, customerName: 'منى', customerPhone: '0100',
      fulfillment: 'pickup', lines: [],
    })
    expect(pickup).toContain('استلام من المحل')
    const unknownFee = orderWhatsappText({
      orderNo: 'ON-9', total: 360, customerName: 'سارة', customerPhone: '0100',
      fulfillment: 'delivery', address: 'الأقصر', deliveryFeeUnknown: true, lines: [],
    })
    expect(unknownFee).toContain('والتوصيل يُحسب عند التأكيد')
    expect(unknownFee).not.toContain('مجاني')
  })
  it('builds wa.me links for Egyptian numbers', () => {
    expect(whatsappLink('01149584443')).toBe('https://wa.me/201149584443')
    expect(whatsappLink('123')).toBeNull()
  })
})

describe('cart reconcile + arabic search', () => {
  it('drops sold-out lines and clamps over-stock quantities', () => {
    const out = reconcileCart(
      [{ variantId: 'a', quantity: 5 }, { variantId: 'b', quantity: 1 }, { variantId: 'c', quantity: 2 }],
      { a: 3, b: 0 },
    )
    expect(out.lines).toEqual([{ variantId: 'a', quantity: 3 }])
    expect(out.clamped).toEqual(['a'])
    expect(out.dropped).toEqual(['b', 'c'])
  })
  it('matches Arabic spelling variants', () => {
    expect(arabicIncludes('بيجامة حريمي', 'بيجامه')).toBe(true)
    expect(arabicIncludes('عباية سوداء', 'عبايه')).toBe(true)
    expect(arabicIncludes('شرابات أطفال', 'اطفال')).toBe(true)
    expect(arabicIncludes('بيجامة', 'عباية')).toBe(false)
  })
  it('rejects landlines and fake numbers at checkout', () => {
    const settings = parseOnlineStoreSettings({})
    const base = {
      name: 'سارة', fulfillment: 'pickup' as const, pickupBranchKey: 'branch-key',
      lines: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    }
    expect(validateCheckout({ ...base, phone: '0951234567' }, settings)).toContain('موبايل')
    expect(validateCheckout({ ...base, phone: '01312345678' }, settings)).toContain('موبايل')
    expect(validateCheckout({ ...base, phone: '+20 100 123 4567' }, settings)).toBeNull()
  })
})

describe('checkout order key bound to cart', () => {
  it('same cart after reload reuses the saved key; changed cart rotates', () => {
    const lines = [{ variantId: 'b', quantity: 1 }, { variantId: 'a', quantity: 2 }]
    const fp = cartFingerprint(lines, 'delivery')
    // Order of lines does not matter.
    expect(cartFingerprint([...lines].reverse(), 'delivery')).toBe(fp)
    const saved = { key: 'saved-key', fingerprint: fp }
    expect(resolveOrderKey(saved, fp, () => 'new-key').key).toBe('saved-key')
    const changed = cartFingerprint([{ variantId: 'a', quantity: 3 }], 'delivery')
    expect(resolveOrderKey(saved, changed, () => 'new-key').key).toBe('new-key')
    expect(resolveOrderKey(null, fp, () => 'new-key')).toEqual({ key: 'new-key', fingerprint: fp })
    expect(cartFingerprint(lines, 'pickup', 'branch-key')).not.toBe(fp)
  })
})

describe('scenario2 store fixes', () => {
  it('cart totals apply VAT like the server (exclusive added, inclusive extracted)', () => {
    const lines = [{ variantId: 'a', quantity: 2, unitPrice: 100 }]
    const exclusive = parseOnlineStoreSettings({
      onlineDeliveryFee: '50', vatEnabled: true, vatRate: 14, vatInclusive: false,
    })
    expect(cartTotals(lines, 'delivery', exclusive))
      .toEqual({ subtotal: 200, deliveryFee: 50, taxAmount: 28, total: 278 })
    const inclusive = parseOnlineStoreSettings({
      vatEnabled: 'true', vatRate: '14', vatInclusive: 'true',
    })
    expect(cartTotals([{ variantId: 'a', quantity: 1, unitPrice: 100 }], 'pickup', inclusive))
      .toEqual({ subtotal: 100, deliveryFee: 0, taxAmount: 12.28, total: 100 })
  })
  it('fingerprint includes corrected customer data', () => {
    const lines = [{ variantId: 'a', quantity: 1 }]
    const before = cartFingerprint(lines, 'delivery', '', {
      name: 'سارة', phone: '01001234567', city: 'الأقصر', address: 'شارع أ',
    })
    const correctedPhone = cartFingerprint(lines, 'delivery', '', {
      name: 'سارة', phone: '01009998877', city: 'الأقصر', address: 'شارع أ',
    })
    const correctedAddress = cartFingerprint(lines, 'delivery', '', {
      name: 'سارة', phone: '01001234567', city: 'الأقصر', address: 'شارع ب',
    })
    const same = cartFingerprint(lines, 'delivery', '', {
      name: ' سارة ', phone: '0100 123 4567', city: 'الأقصر', address: 'شارع أ',
    })
    expect(correctedPhone).not.toBe(before)
    expect(correctedAddress).not.toBe(before)
    expect(same).toBe(before)
    const saved = { key: 'old-key', fingerprint: before }
    expect(resolveOrderKey(saved, correctedPhone, () => 'new-key').key).toBe('new-key')
  })
  it('cart quantity is capped by availability and corrected on stock failure', () => {
    expect(availabilityCap('out')).toBe(0)
    expect(availabilityCap('low')).toBe(3)
    expect(availabilityCap('in_stock')).toBe(30)
    const lines = [{ variantId: 'a', quantity: 5 }, { variantId: 'b', quantity: 1 }]
    expect(clampCartLine(lines, 'a', 2)).toEqual({
      lines: [{ variantId: 'a', quantity: 2 }, { variantId: 'b', quantity: 1 }],
      changed: true,
    })
    expect(clampCartLine(lines, 'a', 0).lines).toEqual([{ variantId: 'b', quantity: 1 }])
    expect(clampCartLine(lines, 'b', 1).changed).toBe(false)
  })
  it('pickup orders never ship and need a branch', () => {
    expect(onlineOrderNextFor('ready', 'pickup')).toEqual(['delivered', 'cancelled'])
    expect(onlineOrderNextFor('ready', 'delivery')).toContain('shipped')
    const settings = parseOnlineStoreSettings({})
    const base = {
      name: 'سارة', phone: '01001234567', fulfillment: 'pickup' as const,
      lines: [{ variantId: 'a', quantity: 1, unitPrice: 100 }],
    }
    expect(validateCheckout({ ...base, pickupBranchKey: '' }, settings)).toContain('فرع الاستلام')
    expect(validateCheckout({ ...base, pickupBranchKey: 'branch-key' }, settings)).toBeNull()
  })
})
