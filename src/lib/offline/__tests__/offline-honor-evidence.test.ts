// accept-server-price must preserve the original offline terms (unit
// prices + tax terms) as proof of the rise, and must not invent a price
// difference when the server total did not actually rise over them
// (e.g. VAT switching to tax-inclusive at the same total).
import { describe, expect, it } from 'vitest'
import { SaleQueue } from '../sale-queue'
import { MemoryStorage } from '../storage'

const T0 = Date.parse('2026-12-26T10:00:00.000Z')

describe('honorPaidTotal original-terms proof', () => {
  it('price rise: payload carries original unit price and tax terms', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'ev-rise', paymentMethod: 'cash', paid: 96,
      payments: [{ method: 'cash', amount: 96 }],
      taxRate: 14, taxInclusive: true,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 96 }],
    })
    queue.markConflict('ev-rise', [{
      variantId: 'v1', reason: 'price_changed', requested: 1,
      available: 5, clientPrice: 96, serverPrice: 114,
    }])
    const resolved = queue.resolveConflict('ev-rise', 'accept-server-price')
    expect(resolved.payload.honorPaidTotal).toBe(true)
    expect(resolved.payload.offlineOriginalTotal).toBe(96)
    expect(resolved.payload.items[0].unitPrice).toBe(114)
    expect(resolved.payload.items[0].offlineOriginalUnitPrice).toBe(96)
    expect(resolved.payload.offlineOriginalTaxRate).toBe(14)
    expect(resolved.payload.offlineOriginalTaxInclusive).toBe(true)
  })

  it('tax becomes inclusive at the same total: no price difference invented', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'ev-incl', paymentMethod: 'cash', paid: 114,
      payments: [{ method: 'cash', amount: 114 }],
      taxRate: 0, taxInclusive: false,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 114 }],
    })
    queue.markConflict('ev-incl', [{
      variantId: 'v1', reason: 'tax_changed', requested: 1,
      available: 5, clientPrice: 114, serverPrice: 114,
      serverTaxRate: 14, serverTaxInclusive: true,
    } as any])
    const resolved = queue.resolveConflict('ev-incl', 'accept-server-price')
    expect(resolved.payload.total).toBe(114)
    expect(resolved.payload.paid).toBe(114)
    expect(resolved.payload.honorPaidTotal).toBeUndefined()
    expect(resolved.payload.offlineOriginalTotal).toBeUndefined()
  })

  it('exclusive tax rise still honors, with original tax terms as proof', () => {
    const queue = new SaleQueue({ storage: new MemoryStorage(), now: () => T0 })
    queue.enqueue({
      idempotencyKey: 'ev-tax', paymentMethod: 'cash', paid: 100,
      payments: [{ method: 'cash', amount: 100 }],
      taxRate: 0, taxInclusive: false,
      items: [{ variantId: 'v1', quantity: 1, unitPrice: 100 }],
    })
    queue.markConflict('ev-tax', [{
      variantId: 'v1', reason: 'tax_changed', requested: 1,
      available: 5, clientPrice: 100, serverPrice: 100,
      serverTaxRate: 14, serverTaxInclusive: false,
    } as any])
    const resolved = queue.resolveConflict('ev-tax', 'accept-server-price')
    expect(resolved.payload.total).toBe(114)
    expect(resolved.payload.honorPaidTotal).toBe(true)
    expect(resolved.payload.items[0].offlineOriginalUnitPrice).toBe(100)
    expect(resolved.payload.offlineOriginalTaxRate).toBe(0)
    expect(resolved.payload.offlineOriginalTaxInclusive).toBe(false)
  })
})
