// Scenario-3 money/rounding/dates track: piastre fractions, discount+tax+
// dozen, boundary prices, partial payments, month-end/leap/Cairo timezone,
// day-report boundaries. Simulation only — fresh in-memory DB, no real data.
import { describe, it, expect } from 'vitest'
import { v4 as uuid } from 'uuid'
import { seedBasics } from './fixtures'
import { query, run } from '../db/client'
import { toCents, fromCents } from '../money'
import { completeSale, editSale } from '../services/salesService'
import { completePurchase } from '../services/purchaseService'
import { recordCustomerPayment } from '../repositories/payments'
import { fullReports, profitLossStatement } from '../repositories/reports'
import { cairoDayOf } from '../growth-tools'

function setVat(db: any, rate: number, inclusive = false) {
  for (const [k, v] of [['vatEnabled', 'true'], ['vatRate', String(rate)], ['vatInclusive', String(inclusive)]] as const)
    run(db, 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, v])
}

describe('piastre fractions — half-up rounding', () => {
  it('toCents rounds a half piastre up, symmetrically, for numbers and strings', () => {
    expect(toCents(1.005)).toBe(101)
    expect(toCents(4.015)).toBe(402)
    expect(toCents(0.285)).toBe(29)
    expect(toCents('2.675')).toBe(268)
    expect(toCents(0.005)).toBe(1)
    expect(toCents(0.004)).toBe(0)
    expect(toCents(-1.005)).toBe(-101)
    expect(toCents(-2.675)).toBe(-268)
    expect(fromCents(101)).toBe(1.01)
    expect(toCents(Number.NaN)).toBe(0)
  })
})

describe('discount + tax + dozen (local sale)', () => {
  it('dozen line keeps its exact pack total; tax on discounted net; partial payment leaves exact receivable', async () => {
    const { db, variantId, userId, sessionId } = await seedBasics()
    run(db, 'UPDATE product_variants SET dozen_price=100, quantity=100 WHERE id=?', [variantId])
    setVat(db, 14)
    const customerId = uuid()
    run(db, 'INSERT INTO customers(id,name,balance) VALUES(?,?,0)', [customerId, 'عميل محاكاة'])
    const sale = await completeSale({
      userId, registerSessionId: sessionId, customerId, role: 'manager',
      cart: [{ variantId, quantity: 12, price: 8.33, lineTotalCents: 10000, unit: 'dozen', factor: 12 } as any],
      discount: 10, paid: 2.60, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 2.60 }],
    })
    expect(sale.total).toBe(102.60)
    expect(sale.taxAmount).toBe(12.60)
    expect(sale.paid).toBe(2.60)
    const cust = query<any>(db, 'SELECT balance FROM customers WHERE id=?', [customerId])[0]
    expect(Number(cust.balance)).toBe(100)
    const item = query<any>(db, 'SELECT total,unit,unit_factor FROM sale_items WHERE sale_id=?', [sale.id])[0]
    expect(Number(item.total)).toBe(100)
    expect(item.unit).toBe('dozen')
    expect(Number(item.unit_factor)).toBe(12)
  })

  it('tax of exactly half a piastre rounds up (3.75 net, 14% = 0.525 -> 0.53)', async () => {
    const { db, variantId, userId, sessionId } = await seedBasics()
    setVat(db, 14)
    const sale = await completeSale({
      userId, registerSessionId: sessionId, role: 'manager',
      cart: [{ variantId, quantity: 1, price: 3.75 } as any],
      discount: 0, paid: 4.28, paymentMethod: 'cash',
    })
    expect(sale.taxAmount).toBe(0.53)
    expect(sale.total).toBe(4.28)
    expect(sale.change).toBe(0)
  })

  it('inclusive tax is extracted, not added (114 incl. 14% -> tax 14, total 114)', async () => {
    const { db, variantId, userId, sessionId } = await seedBasics()
    setVat(db, 14, true)
    const sale = await completeSale({
      userId, registerSessionId: sessionId, role: 'manager',
      cart: [{ variantId, quantity: 1, price: 114 } as any],
      discount: 0, paid: 114, paymentMethod: 'cash',
    })
    expect(sale.taxAmount).toBe(14)
    expect(sale.total).toBe(114)
  })

  it('boundary: 100% discount -> total 0, no customer needed, no receivable', async () => {
    const { variantId, userId, sessionId } = await seedBasics()
    const sale = await completeSale({
      userId, registerSessionId: sessionId, role: 'manager',
      cart: [{ variantId, quantity: 1, price: 0.01 } as any],
      discount: 0.01, paid: 0, paymentMethod: 'cash', payments: [],
    })
    expect(sale.total).toBe(0)
    expect(sale.paid).toBe(0)
  })

  it('sub-piastre tendered payments are refused, never rounded into invented change', async () => {
    const { variantId, userId, sessionId } = await seedBasics()
    await expect(completeSale({
      userId, registerSessionId: sessionId, role: 'manager',
      cart: [{ variantId, quantity: 1, price: 0.01 } as any],
      discount: 0, paid: 0.01, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 0.005 }, { method: 'card', amount: 0.005 }],
    })).rejects.toThrow(/قرش|كسور/)
  })
})

describe('editSale preserves money (dozen + tax)', () => {
  it('a no-change edit of a dozen invoice with VAT keeps subtotal/total/tax/unit', async () => {
    const { db, variantId, userId, sessionId } = await seedBasics()
    run(db, 'UPDATE product_variants SET dozen_price=100, quantity=100 WHERE id=?', [variantId])
    setVat(db, 14)
    const sale = await completeSale({
      userId, registerSessionId: sessionId, role: 'manager',
      cart: [{ variantId, quantity: 12, price: 8.33, lineTotalCents: 10000, unit: 'dozen', factor: 12 } as any],
      discount: 10, paid: 102.60, paymentMethod: 'cash',
    })
    expect(sale.total).toBe(102.60)
    const edited: any = await editSale({
      userId, saleId: sale.id, discount: 10,
      items: [{ variantId, quantity: 12, price: 8.33 }],
    })
    expect(Number(edited.subtotal)).toBe(100)
    expect(Number(edited.tax_amount)).toBe(12.60)
    expect(Number(edited.total)).toBe(102.60)
    expect(Number(edited.paid)).toBe(102.60)
    const item = query<any>(db, 'SELECT total,unit,unit_factor FROM sale_items WHERE sale_id=?', [sale.id])[0]
    expect(Number(item.total)).toBe(100)
    expect(item.unit).toBe('dozen')
    expect(Number(item.unit_factor)).toBe(12)
  })

  it('negative line price and negative discount are refused on edit', async () => {
    const { variantId, userId, sessionId } = await seedBasics()
    const sale = await completeSale({
      userId, registerSessionId: sessionId, role: 'manager',
      cart: [{ variantId, quantity: 1, price: 20 } as any],
      discount: 0, paid: 20, paymentMethod: 'cash',
    })
    await expect(editSale({ userId, saleId: sale.id, items: [{ variantId, quantity: 1, price: -5 }] }))
      .rejects.toThrow()
    await expect(editSale({ userId, saleId: sale.id, discount: -1 })).rejects.toThrow()
  })
})

describe('partial payments — exact piastres only', () => {
  it('customer payment with sub-piastre fraction is refused; exact settlement zeroes balance', async () => {
    const { db, userId, sessionId } = await seedBasics()
    const customerId = uuid()
    run(db, 'INSERT INTO customers(id,name,balance) VALUES(?,?,10.01)', [customerId, 'عميل محاكاة'])
    await expect(recordCustomerPayment({ userId, customerId, amount: 10.005, method: 'cash', registerSessionId: sessionId }))
      .rejects.toThrow(/قرش|كسور/)
    await expect(recordCustomerPayment({ userId, customerId, amount: 0.001, method: 'cash', registerSessionId: sessionId }))
      .rejects.toThrow()
    await expect(recordCustomerPayment({ userId, customerId, amount: Number.NaN, method: 'cash', registerSessionId: sessionId }))
      .rejects.toThrow()
    const res = await recordCustomerPayment({ userId, customerId, amount: 10.01, method: 'cash', registerSessionId: sessionId })
    expect(res.balance).toBe(0)
    const cust = query<any>(db, 'SELECT balance FROM customers WHERE id=?', [customerId])[0]
    expect(Number(cust.balance)).toBe(0)
  })
})

describe('purchase discount allocation + boundary validation', () => {
  async function seedSupplier(db: any) {
    const supplierId = uuid()
    run(db, 'INSERT INTO suppliers(id,name,balance) VALUES(?,?,0)', [supplierId, 'مورد محاكاة'])
    return supplierId
  }
  it('per-line discount shares sum exactly to the invoice discount (3 x 0.01, discount 0.02)', async () => {
    const { db, productId, userId } = await seedBasics()
    const supplierId = await seedSupplier(db)
    const variantIds = [0, 1, 2].map(i => {
      const id = uuid()
      run(db, `INSERT INTO product_variants(id,product_id,sku,cost_price,sell_price,quantity) VALUES(?,?,?,?,?,0)`,
        [id, productId, `SIM-${i}`, 0.01, 1])
      return id
    })
    const purchase = await completePurchase({
      userId, supplierId, discount: 0.02, paid: 0.01, paymentMethod: 'card',
      lines: variantIds.map(variantId => ({ variantId, quantity: 1, unitCost: 0.01 })),
    })
    expect(purchase.total).toBe(0.01)
    const items = query<any>(db, 'SELECT discount_amount FROM purchase_items WHERE purchase_id=?', [purchase.id])
    const sum = items.reduce((a, r) => a + Math.round(Number(r.discount_amount) * 100), 0)
    expect(sum).toBe(2)
  })

  it('negative discount, NaN/over-100 tax rate, sub-piastre paid are refused', async () => {
    const { db, variantId, userId } = await seedBasics()
    const supplierId = await seedSupplier(db)
    const base = { userId, supplierId, lines: [{ variantId, quantity: 1, unitCost: 10 }], paid: 0 }
    await expect(completePurchase({ ...base, discount: -1 })).rejects.toThrow()
    await expect(completePurchase({ ...base, taxRate: Number.NaN })).rejects.toThrow()
    await expect(completePurchase({ ...base, taxRate: 101 })).rejects.toThrow()
    await expect(completePurchase({ ...base, paid: 5.005, paymentMethod: 'card' })).rejects.toThrow(/قرش|كسور/)
  })
})

describe('Cairo day boundaries in local reports', () => {
  function seedSale(db: any, userId: string, sessionId: string, date: string, total: number, variantId?: string) {
    const id = uuid()
    run(db, `INSERT INTO sales(id,invoice_no,user_id,register_session_id,date,subtotal,discount,total,paid,payment_method,status)
             VALUES(?,?,?,?,?,?,?,?,?,'cash','completed')`,
      [id, `SIM-${uuid().slice(0, 8)}`, userId, sessionId, date, total, 0, total, total])
    if (variantId) run(db, 'INSERT INTO sale_items(id,sale_id,variant_id,quantity,unit_price,unit_cost,total) VALUES(?,?,?,?,?,?,?)',
      [uuid(), id, variantId, 1, total, 0, total])
  }
  it('a sale at 22:30 UTC (= 00:30 Cairo next day) belongs to the Cairo day', async () => {
    const { db, userId, sessionId, variantId } = await seedBasics()
    seedSale(db, userId, sessionId, '2026-12-23T22:30:00.000Z', 100, variantId)
    seedSale(db, userId, sessionId, '2026-12-23 22:30:00', 50, variantId)
    const cairoDay = await fullReports('2026-12-24', '2026-12-24')
    expect(cairoDay.salesCount).toBe(2)
    expect(cairoDay.totalSales).toBe(150)
    expect(cairoDay.dailyTrend).toEqual([{ date: '2026-12-24', sales: 150, profit: 150, purchases: 0, returns: 0 }])
    const utcDay = await fullReports('2026-12-23', '2026-12-23')
    expect(utcDay.salesCount).toBe(0)
  })

  it('cairoDayOf treats a naive SQLite timestamp as UTC, plain dates pass through', () => {
    expect(cairoDayOf('2026-12-23 22:30:00')).toBe('2026-12-24')
    expect(cairoDayOf('2026-12-23T22:30:00.000Z')).toBe('2026-12-24')
    expect(cairoDayOf('2026-12-23')).toBe('2026-12-23')
    expect(cairoDayOf('2026-07-01T21:30:00.000Z')).toBe('2026-07-02')
  })

  it('impossible dates are refused, leap day is real, period is capped', async () => {
    await seedBasics()
    await expect(fullReports('2025-02-29', '2025-03-01')).rejects.toThrow()
    await expect(fullReports('2026-02-31', '2026-03-01')).rejects.toThrow()
    const leap = await fullReports('2024-02-28', '2024-03-01')
    expect(leap.dailyTrend.map((d: any) => d.date)).toEqual(['2024-02-28', '2024-02-29', '2024-03-01'])
    await expect(fullReports('2020-01-01', '2026-01-01')).rejects.toThrow()
  })

  it('P&L budget months include February when the period starts on Jan 31', async () => {
    const { db } = await seedBasics()
    run(db, 'INSERT INTO budgets(id,period_month,category,planned_amount) VALUES(?,?,?,?)',
      [uuid(), '2026-02', 'إيجار', 1000])
    const pnl = await profitLossStatement('2026-01-31', '2026-03-31')
    expect(pnl.budgetVsActual).toEqual([
      { category: 'إيجار', planned: 1000, actual: 0, variance: 1000 },
    ])
  })
})
