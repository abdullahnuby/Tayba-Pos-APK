import { describe, expect, it } from 'vitest'
import { priceSaleReturn } from '../return-pricing'
import { stableIdempotencyKey } from '../idempotency'

describe('priceSaleReturn', () => {
  it('refunds a full dozen line at its exact pack price, not 12 x rounded piece price', () => {
    const priced = priceSaleReturn({
      subtotal: 1000, discount: 0, total: 1000, paid: 1000, paymentMethod: 'cash',
      lines: [{ id: 'a', quantity: 12, total: 1000 }],
      requested: { a: 12 },
    })
    expect(priced.total).toBe(1000)
    expect(priced.portions).toEqual([{ method: 'cash', amountCents: 100000, amount: 1000 }])
  })

  it('partial returns of one line add up to the exact line total', () => {
    const base = {
      subtotal: 1000, discount: 0, total: 1000, paid: 1000, paymentMethod: 'cash',
      lines: [{ id: 'a', quantity: 12, total: 1000 }],
    }
    const first = priceSaleReturn({ ...base, requested: { a: 5 } })
    const second = priceSaleReturn({
      ...base,
      lines: [{ id: 'a', quantity: 12, total: 1000, alreadyReturned: 5 }],
      requested: { a: 7 },
    })
    expect(first.total + second.total).toBe(1000)
  })

  it('refunds net of the invoice discount share, by the original method', () => {
    const priced = priceSaleReturn({
      subtotal: 1000, discount: 100, total: 900, paid: 900, paymentMethod: 'transfer',
      lines: [
        { id: 'a', quantity: 1, total: 600 },
        { id: 'b', quantity: 1, total: 400 },
      ],
      requested: { a: 1 },
    })
    expect(priced.total).toBe(540)
    expect(priced.refundMethod).toBe('transfer')
    expect(priced.portions).toEqual([{ method: 'transfer', amountCents: 54000, amount: 540 }])
  })

  it('splits a half-paid return between the original method and the balance', () => {
    const priced = priceSaleReturn({
      subtotal: 1000, discount: 0, total: 1000, paid: 500, paymentMethod: 'card',
      lines: [{ id: 'a', quantity: 2, total: 1000 }],
      requested: { a: 2 },
    })
    expect(priced.total).toBe(1000)
    expect(priced.refundMethod).toBe('mixed')
    expect(priced.portions).toEqual([
      { method: 'card', amountCents: 50000, amount: 500 },
      { method: 'credit', amountCents: 50000, amount: 500 },
    ])
  })

  it('splits across split-payment allocations proportionally and cumulatively', () => {
    const base = {
      subtotal: 1000, discount: 0, total: 1000, paid: 1000, paymentMethod: 'cash',
      payments: [
        { method: 'cash' as const, amount: 300 },
        { method: 'card' as const, amount: 700 },
      ],
      lines: [{ id: 'a', quantity: 2, total: 1000 }],
    }
    const first = priceSaleReturn({ ...base, requested: { a: 1 } })
    expect(first.portions).toEqual([
      { method: 'cash', amountCents: 15000, amount: 150 },
      { method: 'card', amountCents: 35000, amount: 350 },
    ])
    const second = priceSaleReturn({
      ...base,
      lines: [{ id: 'a', quantity: 2, total: 1000, alreadyReturned: 1 }],
      requested: { a: 1 },
    })
    expect(second.portions).toEqual(first.portions)
  })

  it('a credit sale settled later refunds by the settlement method, not off other debt', () => {
    const priced = priceSaleReturn({
      subtotal: 1000, discount: 0, total: 1000, paid: 0, paymentMethod: 'credit',
      laterPayments: [{ method: 'cash', amount: 1000 }],
      priorRefunds: [],
      lines: [{ id: 'a', quantity: 10, total: 1000 }],
      requested: { a: 10 },
    })
    expect(priced.portions).toEqual([{ method: 'cash', amountCents: 100000, amount: 1000 }])
    expect(priced.refundMethod).toBe('cash')
  })

  it('partial later settlement splits between collected cash and remaining balance', () => {
    const priced = priceSaleReturn({
      subtotal: 1000, discount: 0, total: 1000, paid: 0, paymentMethod: 'credit',
      laterPayments: [{ method: 'card', amount: 400 }],
      priorRefunds: [],
      lines: [{ id: 'a', quantity: 10, total: 1000 }],
      requested: { a: 10 },
    })
    expect(priced.portions).toEqual([
      { method: 'card', amountCents: 40000, amount: 400 },
      { method: 'credit', amountCents: 60000, amount: 600 },
    ])
  })

  it('settlement between partial returns: second return refunds cash, portions sum to total', () => {
    // Return 1 took 100 off the balance, customer then settled the other
    // 900 in cash; returning 100 more must refund 100 cash (not 180/credit).
    const priced = priceSaleReturn({
      subtotal: 1000, discount: 0, total: 1000, paid: 0, paymentMethod: 'credit',
      laterPayments: [{ method: 'cash', amount: 900 }],
      priorRefunds: [{ method: 'credit', amount: 100 }],
      lines: [{ id: 'a', quantity: 10, total: 1000, alreadyReturned: 1 }],
      requested: { a: 1 },
    })
    expect(priced.total).toBe(100)
    expect(priced.portions).toEqual([{ method: 'cash', amountCents: 10000, amount: 100 }])
  })

  it('a credit sale refunds only against the balance', () => {
    const priced = priceSaleReturn({
      subtotal: 400, discount: 0, total: 400, paid: 0, paymentMethod: 'credit',
      lines: [{ id: 'a', quantity: 4, total: 400 }],
      requested: { a: 1 },
    })
    expect(priced.portions).toEqual([{ method: 'credit', amountCents: 10000, amount: 100 }])
  })
})

describe('stableIdempotencyKey', () => {
  it('is stable for a retry of the same draft and changes when the draft changes', () => {
    const payload = { supplierId: 's1', items: [{ variantId: 'v1', quantity: 2 }], paid: 100 }
    expect(stableIdempotencyKey('purchase', 'nonce-1', payload)).toBe(
      stableIdempotencyKey('purchase', 'nonce-1', { paid: 100, items: [{ quantity: 2, variantId: 'v1' }], supplierId: 's1' }),
    )
    expect(stableIdempotencyKey('purchase', 'nonce-1', { ...payload, paid: 50 })).not.toBe(
      stableIdempotencyKey('purchase', 'nonce-1', payload),
    )
    expect(stableIdempotencyKey('purchase', 'nonce-2', payload)).not.toBe(
      stableIdempotencyKey('purchase', 'nonce-1', payload),
    )
  })
})
