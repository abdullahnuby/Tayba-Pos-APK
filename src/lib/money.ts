// Money is integer piastres (cents) everywhere it is stored or summed.
// Derived amounts (discount, tax, pack division) round HALF-UP — a half
// piastre goes up, symmetrically for negatives — computed on the decimal
// text, not the binary float: Math.round(1.005 * 100) is 100 because the
// float is 100.49999…, and Math.round(-2.675 * 100) is -267 (toward +∞),
// so the old rounding silently ate a piastre on exactly-half amounts and
// treated refunds differently from charges.
export function toCents(value: number | string | null | undefined): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n === 0) return 0
  const sign = n < 0 ? -1 : 1
  const abs = Math.abs(n)
  if (abs >= 1e15) return sign * Math.round(abs * 100)
  const [intPart, fracPart = ''] = abs.toFixed(10).split('.')
  let cents = Number(intPart) * 100 + Number(fracPart.slice(0, 2).padEnd(2, '0'))
  if (Number(fracPart[2] || '0') >= 5) cents += 1
  return sign * cents
}

export function fromCents(cents: number): number {
  return Math.round(Number(cents) || 0) / 100
}

export function roundMoney(value: number | string | null | undefined): number {
  return fromCents(toCents(value))
}

/** Tendered money (cash/card/transfer actually handed over) must be exact
 *  piastres. A sub-piastre payment is a data-entry error: rounding each
 *  split leg separately invented change (0.005 cash + 0.005 card on a
 *  0.01 bill became 0.01 paid + 0.01 change) and left half-piastre
 *  balances no exact payment could ever settle. */
export function isExactCents(value: unknown): boolean {
  const n = Number(value)
  return Number.isFinite(n) && Math.abs(n - fromCents(toCents(n))) < 1e-9
}

/** Split totalCents across weights (largest remainder) so the shares sum
 *  EXACTLY to the total. Per-line Math.round shares drifted: three 0.01
 *  purchase lines sharing a 0.02 discount allocated 0.03. */
export function allocateCents(totalCents: number, weights: number[]): number[] {
  const total = Math.round(totalCents)
  const weightSum = weights.reduce((sum, w) => sum + Math.max(0, w), 0)
  if (total === 0 || weightSum <= 0) return weights.map(() => 0)
  const shares = weights.map(w => {
    const exact = (Math.max(0, w) * total) / weightSum
    return { floor: Math.floor(exact), fraction: exact - Math.floor(exact) }
  })
  let assigned = shares.reduce((sum, s) => sum + s.floor, 0)
  for (const share of [...shares].sort((a, b) => b.fraction - a.fraction)) {
    if (assigned >= total) break
    share.floor += 1
    assigned += 1
  }
  return shares.map(s => s.floor)
}
