// Scenario-2 sales fixes, local (offline) mirror: settled-credit return
// refunds cash without swallowing another invoice's debt, held dozen
// keeps unit/factor + pack total and re-holding leaves one draft,
// split-payment cash change is recorded, online-order sale is guarded.
import { describe, it, expect } from 'vitest'
import { v4 as uuid } from 'uuid'
import { seedBasics } from '../../__tests__/fixtures'
import { completeSale, voidSale, editSale } from '../salesService'
import { returnSale } from '../returnsService'
import { recordCustomerPayment } from '../../repositories/payments'
import { query, run } from '../../db/client'

describe('scenario2 local sales fixes', () => {
  it('return of a later-settled credit invoice refunds cash, other debt untouched', async () => {
    const { db, variantId, userId, sessionId } = await seedBasics()
    const customerId = uuid()
    run(db, `INSERT INTO customers(id,name,balance) VALUES(?,?,0)`, [customerId, 'عميل'])
    const a = await completeSale({
      userId, registerSessionId: sessionId, customerId,
      cart: [{ variantId, quantity: 10, price: 20 } as any],
      discount: 0, paid: 0, paymentMethod: 'credit', role: 'manager',
    })
    await completeSale({
      userId, registerSessionId: sessionId, customerId,
      cart: [{ variantId, quantity: 5, price: 20 } as any],
      discount: 0, paid: 0, paymentMethod: 'credit', role: 'manager',
    })
    expect(query<any>(db, 'SELECT balance FROM customers WHERE id=?', [customerId])[0].balance).toBe(300)
    await recordCustomerPayment({ userId, customerId, amount: 200, method: 'cash', registerSessionId: sessionId })
    expect(query<any>(db, 'SELECT balance FROM customers WHERE id=?', [customerId])[0].balance).toBe(100)

    const item = query<any>(db, 'SELECT id FROM sale_items WHERE sale_id=?', [a.id])[0]
    const ret = await returnSale({
      userId, role: 'manager', saleId: a.id,
      lines: [{ saleItemId: item.id, variantId, quantity: 10 }],
    })
    expect(ret.total).toBe(200)
    expect(ret.portions).toEqual([{ method: 'cash', amount: 200 }])
    expect(query<any>(db, 'SELECT balance FROM customers WHERE id=?', [customerId])[0].balance).toBe(100)
  })

  it('held dozen keeps unit/factor and pack total; re-hold leaves one draft', async () => {
    const { db, variantId, userId, sessionId } = await seedBasics()
    run(db, 'UPDATE product_variants SET quantity=100 WHERE id=?', [variantId])
    const cart = [{
      variantId, quantity: 12, price: 83.33, lineTotalCents: 100000,
      unit: 'dozen', factor: 12,
    } as any]
    const draft = await completeSale({
      userId, registerSessionId: sessionId, cart,
      discount: 0, paid: 0, paymentMethod: 'cash', payments: [],
      role: 'manager', status: 'draft',
    })
    expect(draft.total).toBe(1000)
    const line = query<any>(db, 'SELECT unit,unit_factor,total FROM sale_items WHERE sale_id=?', [draft.id])[0]
    expect(line.unit).toBe('dozen')
    expect(line.unit_factor).toBe(12)
    expect(line.total).toBe(1000)

    const reheld = await completeSale({
      userId, registerSessionId: sessionId, cart,
      discount: 0, paid: 0, paymentMethod: 'cash', payments: [],
      role: 'manager', status: 'draft', resumeDraftId: draft.id,
    })
    const drafts = query<any>(db, `SELECT id FROM sales WHERE status='draft'`)
    expect(drafts.map(d => d.id)).toEqual([reheld.id])

    const done = await completeSale({
      userId, registerSessionId: sessionId, cart,
      discount: 0, paid: 1000, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 1000 }],
      role: 'manager', resumeDraftId: reheld.id,
    })
    expect(done.total).toBe(1000)
    expect(query<any>(db, `SELECT COUNT(*) n FROM sales WHERE status='draft'`)[0].n).toBe(0)
  })

  it('split payment records the customer change', async () => {
    const { db, variantId, userId, sessionId } = await seedBasics()
    const sale = await completeSale({
      userId, registerSessionId: sessionId,
      cart: [{ variantId, quantity: 45, price: 20 } as any],
      discount: 0, paid: 1000, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 700 }, { method: 'card', amount: 300 }],
      role: 'manager',
    })
    expect(sale.total).toBe(900)
    expect(sale.paid).toBe(900)
    expect(sale.change).toBe(100)
    expect(sale.payments).toEqual(expect.arrayContaining([
      { method: 'cash', amount: 600 }, { method: 'card', amount: 300 },
    ]))
    expect(query<any>(db, 'SELECT change FROM sales WHERE id=?', [sale.id])[0].change).toBe(100)
  })

  it('online-order sale cannot be voided, edited or returned locally', async () => {
    const { db, variantId, userId, sessionId } = await seedBasics()
    const sale = await completeSale({
      userId, registerSessionId: sessionId,
      cart: [{ variantId, quantity: 2, price: 20 } as any],
      discount: 0, paid: 40, paymentMethod: 'cash', role: 'manager',
    })
    run(db, `UPDATE sales SET source='online' WHERE id=?`, [sale.id])
    const item = query<any>(db, 'SELECT id FROM sale_items WHERE sale_id=?', [sale.id])[0]
    await expect(voidSale({ userId, saleId: sale.id, reason: 'x' })).rejects.toThrow(/طلب متجر/)
    await expect(editSale({ userId, saleId: sale.id })).rejects.toThrow(/طلب متجر/)
    await expect(returnSale({
      userId, role: 'manager', saleId: sale.id,
      lines: [{ saleItemId: item.id, variantId, quantity: 1 }],
    })).rejects.toThrow(/طلب متجر/)
  })
})
