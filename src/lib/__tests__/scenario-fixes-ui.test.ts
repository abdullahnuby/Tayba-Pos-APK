// Scenario fixes (2026-12-23): offline VAT, dozen shrink + payment cap,
// cashier queue isolation, per-piece catalog price, shared factory barcode
// scan, receipt money breakdown, 35x25 label size badge + calibration keep.
import { describe, it, expect } from 'vitest'
import { SaleQueue, normalizeSalePayload } from '../offline/sale-queue'
import { checkoutQueueBlocker } from '../offline/checkout-offline'
import { CatalogCache } from '../offline/catalog-cache'
import { MemoryStorage } from '../offline/storage'
import { findAllByBarcodeCode } from '../barcode-scan'
import { buildReceiptHtml } from '../receipt'
import { buildBarcodeLabelsHtml, parseLabelCalibrationProfiles } from '../barcode-labels'

const T0 = Date.parse('2026-12-23T10:00:00.000Z')

describe('offline VAT', () => {
  it('queue payload total includes exclusive VAT', () => {
    const p = normalizeSalePayload(
      { items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }], taxRate: 14, taxInclusive: false }, T0)
    expect(p.total).toBe(114)
    expect(p.taxRate).toBe(14)
  })
  it('checkout blocker does not demand a customer when VAT-inclusive total is fully paid', () => {
    const blocker = checkoutQueueBlocker({
      idempotencyKey: 'k1', paymentMethod: 'cash', paid: 114, discount: 0,
      taxRate: 14, taxInclusive: false,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    } as any, { serverMode: true, role: 'manager' } as any)
    expect(blocker).toBeNull()
  })
})

describe('adjust-to-available', () => {
  it('shrinks dozen lines in whole packs, shares stock, caps payments', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'adj1',
      items: [
        { variantId: 'v1', quantity: 24, unitPrice: 10, factor: 12 },
        { variantId: 'v1', quantity: 5, unitPrice: 10 },
      ],
      discount: 0, paymentMethod: 'cash', paid: 290,
      payments: [{ method: 'card', amount: 200 }, { method: 'cash', amount: 90 }],
    })
    queue.markConflict('adj1', [{
      variantId: 'v1', reason: 'insufficient_stock', requested: 29, available: 17,
      clientPrice: 10, serverPrice: 10,
    }])
    const resolved = queue.resolveConflict('adj1', 'adjust-to-available')
    // Dozen line: floor(17/12)*12 = 12; piece line gets remaining 5.
    expect(resolved.payload.items.map(i => i.quantity)).toEqual([12, 5])
    expect(resolved.payload.total).toBe(170)
    // Payments capped at new total, card first.
    expect(resolved.payload.paid).toBe(170)
    expect(resolved.payload.payments).toEqual([
      { method: 'card', amount: 170 },
    ])
  })
})

describe('cashier queue isolation', () => {
  it('another cashier does not see the queue; a manager does', () => {
    const storage = new MemoryStorage()
    const owner = { organizationId: 'org1', userId: 'cashier-a', branchId: 'b1', role: 'cashier' }
    const q1 = new SaleQueue({ storage, now: () => T0, scope: owner })
    q1.enqueue({ idempotencyKey: 'iso1', items: [{ variantId: 'v1', quantity: 1, unitPrice: 50 }] })
    const otherCashier = new SaleQueue({
      storage, now: () => T0,
      scope: { organizationId: 'org1', userId: 'cashier-b', branchId: 'b1', role: 'cashier' },
    })
    expect(otherCashier.list()).toHaveLength(0)
    const manager = new SaleQueue({
      storage, now: () => T0,
      scope: { organizationId: 'org1', userId: 'mgr', branchId: 'b1', role: 'manager' },
    })
    expect(manager.list()).toHaveLength(1)
  })
})

describe('catalog cache per-piece price', () => {
  it('dozen sell price is cached per piece', () => {
    const cache = new CatalogCache({ storage: new MemoryStorage(), now: () => T0 })
    cache.save([{
      id: 'p1', name: 'شراب', category_id: 'c1',
      variants: [{ id: 'v1', sku: 'S1', barcode: '622', sell_price: 240, sale_unit_factor: 12, quantity: 100 }],
    } as any])
    expect(cache.priceOf('v1')).toBe(20)
  })
})

describe('shared factory barcode scan', () => {
  it('returns every size sharing the code', () => {
    const items = [
      { id: 'a', barcode: '6221234567890', sku: 'A-L', size: 'L' },
      { id: 'b', barcode: '6221234567890', sku: 'A-XL', size: 'XL' },
      { id: 'c', barcode: '999', sku: 'C', size: 'M' },
    ]
    const found = findAllByBarcodeCode(items, '٦٢٢١٢٣٤٥٦٧٨٩٠', i => i.barcode, i => i.sku)
    expect(found.map(i => i.size)).toEqual(['L', 'XL'])
  })
})

describe('receipt breakdown', () => {
  const sale = {
    invoiceNo: 'S-1', subtotal: 200, discount: 20, taxRate: 14, taxAmount: 25.2,
    taxInclusive: false, total: 205.2, paid: 100, paymentMethod: 'cash',
    payments: [{ method: 'cash', amount: 100 }],
    customer: { name: 'عميلة' },
    items: [{ quantity: 2, unitPrice: 100, total: 200, product_name: 'بيجامة', sku: 'P1' }],
  }
  const store = { storeName: 'طيبه', storeAddress: 'الأقصر', storePhone: '0100', taxNumber: '123', receiptFooter: 'شكرًا لزيارتكم' }
  it.each(['80mm', 'a4'] as const)('%s shows store, discount, VAT, paid, remaining', (paper) => {
    const html = buildReceiptHtml(sale, store, paper)
    expect(html).toContain('طيبه')
    expect(html).toContain('الأقصر')
    expect(html).toContain('خصم')
    expect(html).toContain('14')
    expect(html).toContain('المتبقي')
    expect(html).toContain('شكرًا لزيارتكم')
  })
})

describe('35x25 label + calibration', () => {
  it('size is a prominent badge, not a name suffix', () => {
    const html = buildBarcodeLabelsHtml(
      [{ productName: 'بيجامة قطيفة شتوي طويلة الاسم جدًا', size: '3XL', sku: 'SKU-LONG-123', barcode: '6221234567890', sellPrice: 1234, copies: 1 }],
      '35x25')
    expect(html).toContain('size-badge')
    expect(html).toContain('3XL')
  })
  it('saved rotation 90 (25x35) survives parsing for 35x25', () => {
    const raw = JSON.stringify({
      active: 'الطابعة الافتراضية',
      profiles: { 'الطابعة الافتراضية': { rotation: 90, widthMm: 25, heightMm: 35 } },
    })
    const parsed = parseLabelCalibrationProfiles(raw, '35x25')
    const cal = parsed.profiles[parsed.active]
    expect(cal.rotation).toBe(90)
    expect(cal.widthMm).toBe(25)
    expect(cal.heightMm).toBe(35)
  })
})
