import { query, run } from './db/client'
import type { Database } from 'sql.js'
import { v4 as uuid } from 'uuid'

export function addCustomerDebit(db: Database, customerId: string, amount: number, refType: string, refId: string, note?: string) {
  if (amount <= 0) return
  run(db, `INSERT INTO customer_ledger(id,customer_id,entry_type,reference_type,reference_id,debit,credit,note) VALUES(?,?,?,?,?,?,?,?)`, [uuid(), customerId, refType, refType, refId, amount, 0, note ?? null])
}
export function addCustomerCredit(db: Database, customerId: string, amount: number, refType: string, refId: string, note?: string) {
  if (amount <= 0) return
  run(db, `INSERT INTO customer_ledger(id,customer_id,entry_type,reference_type,reference_id,debit,credit,note) VALUES(?,?,?,?,?,?,?,?)`, [uuid(), customerId, refType, refType, refId, 0, amount, note ?? null])
}
export function addSupplierCredit(db: Database, supplierId: string, amount: number, refType: string, refId: string, note?: string) {
  if (amount <= 0) return
  run(db, `INSERT INTO supplier_ledger(id,supplier_id,entry_type,reference_type,reference_id,debit,credit,note) VALUES(?,?,?,?,?,?,?,?)`, [uuid(), supplierId, refType, refType, refId, amount, 0, note ?? null])
}
export function addSupplierDebit(db: Database, supplierId: string, amount: number, refType: string, refId: string, note?: string) {
  if (amount <= 0) return
  run(db, `INSERT INTO supplier_ledger(id,supplier_id,entry_type,reference_type,reference_id,debit,credit,note) VALUES(?,?,?,?,?,?,?,?)`, [uuid(), supplierId, refType, refType, refId, 0, amount, note ?? null])
}
export function addCash(db: Database, input:{sessionId?:string|null;userId?:string|null;type:string;referenceType:string;referenceId:string;amountIn?:number;amountOut?:number;note?:string;idempotencyKey?:string}) {
  run(db, `INSERT INTO cash_ledger(id,register_session_id,user_id,entry_type,reference_type,reference_id,amount_in,amount_out,note,idempotency_key,account) VALUES(?,?,?,?,?,?,?,?,?,?,?)`, [uuid(), input.sessionId ?? null, input.userId ?? null, input.type, input.referenceType, input.referenceId, input.amountIn ?? 0, input.amountOut ?? 0, input.note ?? null, input.idempotencyKey ?? null, input.sessionId ? 'drawer' : 'treasury'])
}

/** Allocate a supplier payment FIFO to open invoices; maintains purchases.paid. */
export function allocateSupplierPayment(db: Database, supplierId: string, paymentId: string, amount: number, preferredPurchaseId?: string | null) {
  let remaining = Math.round(amount * 100) / 100
  const allocations: Array<{purchaseId:string;invoiceNo:string;amount:number}> = []
  if (remaining <= 0) return allocations
  const open = query<any>(db, `SELECT id,invoice_no,total,paid,COALESCE(returned_amount,0) returned_amount FROM purchases
    WHERE supplier_id=? AND status='completed' AND total-COALESCE(returned_amount,0)-paid > 0.005
    ORDER BY (id=?) DESC, due_date IS NULL, due_date, created_at`, [supplierId, preferredPurchaseId || ''])
  for (const inv of open) {
    if (remaining <= 0) break
    const room = Math.round((Number(inv.total) - Number(inv.returned_amount) - Number(inv.paid)) * 100) / 100
    if (room <= 0) continue
    const take = Math.min(remaining, room)
    run(db, `INSERT INTO supplier_payment_allocations(id,supplier_payment_id,purchase_id,amount) VALUES(?,?,?,?)
      ON CONFLICT(supplier_payment_id,purchase_id) DO UPDATE SET amount=amount+excluded.amount`,
      [uuid(), paymentId, inv.id, take])
    run(db, 'UPDATE purchases SET paid=paid+? WHERE id=?', [take, inv.id])
    allocations.push({ purchaseId: inv.id, invoiceNo: inv.invoice_no, amount: take })
    remaining = Math.round((remaining - take) * 100) / 100
  }
  return allocations
}

/** Reverse weighted-average cost after stock was already decremented. */
export function reverseAverageCost(db: Database, variantId: string, qtyRemoved: number, effectiveUnitCost: number) {
  if (qtyRemoved <= 0) return
  const row = query<{quantity:number;cost_price:number}>(db,
    'SELECT quantity,cost_price FROM product_variants WHERE id=?', [variantId])[0]
  if (!row || Number(row.quantity) <= 0) return
  const qtyAfter = Number(row.quantity), current = Number(row.cost_price || 0)
  const next = Math.max(0, Math.round((((qtyAfter + qtyRemoved) * current
    - qtyRemoved * effectiveUnitCost) / qtyAfter) * 100) / 100)
  run(db, "UPDATE product_variants SET cost_price=?,updated_at=datetime('now') WHERE id=?", [next, variantId])
}
export function cashExpected(db: Database, sessionId: string) {
  const session = query<{opening_float:number}>(db,'SELECT opening_float FROM register_sessions WHERE id=?',[sessionId])[0]
  const sums = query<{amount_in:number;amount_out:number}>(db,'SELECT COALESCE(SUM(amount_in),0) amount_in, COALESCE(SUM(amount_out),0) amount_out FROM cash_ledger WHERE register_session_id=?',[sessionId])[0]
  return (session?.opening_float ?? 0) + (sums?.amount_in ?? 0) - (sums?.amount_out ?? 0)
}
