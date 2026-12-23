export type SalePaymentMethod = 'cash' | 'card' | 'transfer' | 'credit'
export type RefundMethod = SalePaymentMethod | 'mixed'

export interface SalePaymentAllocation {
  method: Exclude<SalePaymentMethod, 'credit'>
  amount: number
}

export interface ReturnPricingLine {
  id: string
  quantity: number
  /** Exact gross line total from the invoice (not unitPrice * quantity). */
  total: number
  alreadyReturned?: number
}

export interface PricedReturnLine {
  id: string
  quantity: number
  totalCents: number
  total: number
  /** May carry sub-cent precision so quantity * unitPrice stays exact. */
  unitPrice: number
}

export interface RefundPortion {
  method: SalePaymentMethod
  amountCents: number
  amount: number
}

export interface PricedSaleReturn {
  totalCents: number
  total: number
  lines: PricedReturnLine[]
  portions: RefundPortion[]
  refundMethod: RefundMethod
}

import { toCents } from './money.js'

const cents = (value: unknown) => toCents(Number(value) || 0)

/**
 * Price a sale return from the invoice itself.
 *
 * - The gross value comes from each line's stored total, allocated
 *   cumulatively, so returning a whole dozen line refunds its exact pack
 *   price (1000) instead of 12 x a rounded per-piece price (999.96), and
 *   partial returns of the same line always add up to that exact total.
 * - The invoice discount is allocated across lines (largest remainder), so
 *   the refund is what the customer actually paid for those pieces, net of
 *   their discount share.
 * - The refund is split across the original payment allocations plus the
 *   unpaid remainder (credit): a card sale refunds to card, a half-paid
 *   sale refunds half to the original method and half off the balance.
 *   Portions are computed cumulatively against earlier returns so repeated
 *   partial returns cannot over-refund a method.
 * - Later customer payments allocated to THIS invoice (`laterPayments`)
 *   count as collected money by their own method: a credit invoice the
 *   customer has since settled refunds in cash/card, and only the part
 *   still owed on this invoice comes off the balance — a return must never
 *   swallow the debt of a different invoice. `priorRefunds` (the actual
 *   portions earlier returns paid out) anchors the cumulative math when a
 *   settlement landed between two partial returns.
 */
export function priceSaleReturn(input: {
  subtotal: number
  discount: number
  total: number
  paid: number
  paymentMethod: string
  payments?: SalePaymentAllocation[] | null
  laterPayments?: SalePaymentAllocation[] | null
  priorRefunds?: Array<{ method: SalePaymentMethod; amount: number }> | null
  lines: ReturnPricingLine[]
  requested: Record<string, number>
}): PricedSaleReturn {
  const saleTotalCents = Math.max(0, cents(input.total))
  const grossLines = input.lines.map(line => ({
    ...line,
    quantity: Math.max(0, Math.trunc(Number(line.quantity) || 0)),
    alreadyReturned: Math.max(0, Math.trunc(Number(line.alreadyReturned) || 0)),
    grossCents: Math.max(0, cents(line.total)),
  }))
  const grossTotalCents = grossLines.reduce((sum, line) => sum + line.grossCents, 0)

  // Net (after-discount) value of every line; largest remainder keeps the
  // line nets summing exactly to the invoice total.
  const netByLine = new Map<string, number>()
  if (grossTotalCents > 0 && saleTotalCents > 0) {
    const shares = grossLines.map(line => {
      const exact = (line.grossCents * saleTotalCents) / grossTotalCents
      return { id: line.id, floor: Math.floor(exact), fraction: exact - Math.floor(exact) }
    })
    let assigned = shares.reduce((sum, share) => sum + share.floor, 0)
    for (const share of [...shares].sort((a, b) => b.fraction - a.fraction)) {
      if (assigned >= saleTotalCents) break
      share.floor += 1
      assigned += 1
    }
    for (const share of shares) netByLine.set(share.id, share.floor)
  } else {
    for (const line of grossLines) netByLine.set(line.id, 0)
  }

  const cumulativeNet = (line: (typeof grossLines)[number], returnedQty: number) => {
    if (line.quantity <= 0) return 0
    const qty = Math.min(line.quantity, Math.max(0, returnedQty))
    if (qty >= line.quantity) return netByLine.get(line.id) || 0
    return Math.round(((netByLine.get(line.id) || 0) * qty) / line.quantity)
  }

  let priorNetCents = 0
  let totalCents = 0
  const lines: PricedReturnLine[] = []
  for (const line of grossLines) {
    priorNetCents += cumulativeNet(line, line.alreadyReturned)
    const requested = Math.trunc(Number(input.requested[line.id]) || 0)
    if (requested < 0) throw new Error('كمية مرتجع غير صحيحة')
    if (requested === 0) continue
    if (line.alreadyReturned + requested > line.quantity) {
      throw new Error('كمية المرتجع تتجاوز الكمية المباعة')
    }
    const lineTotalCents =
      cumulativeNet(line, line.alreadyReturned + requested) -
      cumulativeNet(line, line.alreadyReturned)
    totalCents += lineTotalCents
    lines.push({
      id: line.id,
      quantity: requested,
      totalCents: lineTotalCents,
      total: lineTotalCents / 100,
      unitPrice: lineTotalCents / requested / 100,
    })
  }

  // Payment buckets: what was actually taken, per method, plus the unpaid
  // remainder as credit. A legacy single-method sale derives its bucket
  // from paid; a credit sale has no paid bucket at all.
  const buckets: Array<{ method: SalePaymentMethod; weightCents: number }> = []
  const addToBucket = (method: SalePaymentMethod, amountCents: number) => {
    if (amountCents <= 0) return
    const existing = buckets.find(bucket => bucket.method === method)
    if (existing) existing.weightCents += amountCents
    else buckets.push({ method, weightCents: amountCents })
  }
  const allocations = (input.payments || []).filter(
    payment => payment && ['cash', 'card', 'transfer'].includes(payment.method) && cents(payment.amount) > 0,
  )
  if (allocations.length) {
    for (const payment of allocations) addToBucket(payment.method, cents(payment.amount))
  } else if (input.paymentMethod !== 'credit') {
    const method = (['cash', 'card', 'transfer'].includes(input.paymentMethod)
      ? input.paymentMethod
      : 'cash') as SalePaymentMethod
    const paidCents = Math.min(saleTotalCents, Math.max(0, cents(input.paid)))
    addToBucket(method, paidCents)
  }
  // Settlements collected after the sale, allocated to this invoice: they
  // shrink the credit bucket below and refund by the method they arrived in.
  for (const payment of input.laterPayments || []) {
    if (payment && ['cash', 'card', 'transfer'].includes(payment.method))
      addToBucket(payment.method, cents(payment.amount))
  }
  const allocatedCents = buckets.reduce((sum, bucket) => sum + bucket.weightCents, 0)
  const unpaidCents = Math.max(0, saleTotalCents - allocatedCents)
  if (unpaidCents > 0 || !buckets.length) buckets.push({ method: 'credit', weightCents: unpaidCents })

  const cumulativePortions = (netCents: number) => {
    if (saleTotalCents <= 0 || netCents <= 0) return buckets.map(() => 0)
    const portions: number[] = []
    let assigned = 0
    buckets.forEach((bucket, index) => {
      if (index === buckets.length - 1) {
        portions.push(netCents - assigned)
      } else {
        const portion = Math.round((netCents * bucket.weightCents) / saleTotalCents)
        portions.push(portion)
        assigned += portion
      }
    })
    return portions
  }

  // Desired split: cumulative under today's collected/owed mix (keeps
  // repeated partial returns summing exactly). But earlier returns may
  // have paid out under a different mix — e.g. a credit portion before
  // the customer settled the rest in cash. Each method is therefore
  // capped at what is actually left to refund through it: collected
  // methods at collected-minus-already-refunded, credit at the balance
  // still owed on THIS invoice. Overflow moves to methods with room
  // (collected first), so a settled invoice refunds cash instead of
  // swallowing another invoice's debt.
  const before = cumulativePortions(priorNetCents)
  const after = cumulativePortions(priorNetCents + totalCents)
  const priorByMethod = new Map<SalePaymentMethod, number>()
  if (input.priorRefunds) {
    for (const refund of input.priorRefunds)
      priorByMethod.set(refund.method,
        (priorByMethod.get(refund.method) || 0) + Math.max(0, cents(refund.amount)))
  } else {
    buckets.forEach((bucket, index) =>
      priorByMethod.set(bucket.method, (priorByMethod.get(bucket.method) || 0) + before[index]))
  }
  const caps = buckets.map(bucket =>
    Math.max(0, bucket.weightCents - (priorByMethod.get(bucket.method) || 0)))
  const amounts = buckets.map((bucket, index) =>
    Math.min(caps[index], Math.max(0, after[index] - before[index])))
  let overflow = totalCents - amounts.reduce((sum, amount) => sum + amount, 0)
  const fillOrder = buckets
    .map((bucket, index) => index)
    .sort((a, b) => Number(buckets[a].method === 'credit') - Number(buckets[b].method === 'credit'))
  for (const index of fillOrder) {
    if (overflow <= 0) break
    const room = caps[index] - amounts[index]
    const take = Math.min(room, overflow)
    if (take > 0) { amounts[index] += take; overflow -= take }
  }
  if (overflow > 0 && amounts.length) amounts[fillOrder[0]] += overflow
  const portions: RefundPortion[] = buckets
    .map((bucket, index) => ({
      method: bucket.method,
      amountCents: amounts[index],
      amount: amounts[index] / 100,
    }))
    .filter(portion => portion.amountCents > 0)

  return {
    totalCents,
    total: totalCents / 100,
    lines,
    portions,
    refundMethod:
      portions.length === 1 ? portions[0].method : portions.length > 1 ? 'mixed' : 'credit',
  }
}
