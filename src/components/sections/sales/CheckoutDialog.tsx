import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { openNumericPad } from '@/components/numeric-pad'
import type { Customer, PaymentMethod } from './sales-types'

export type CheckoutPayment = { method: Exclude<PaymentMethod, 'credit'>; amount: number }

type Props = {
  checkout: boolean
  saveSalePending: boolean
  setCheckout: (v: boolean) => void
  subtotal: number
  discount: number
  taxAmount?: number
  taxRate?: number
  taxInclusive?: boolean
  total: number
  selectedCustomer: Customer | undefined
  submit: (payments: CheckoutPayment[]) => void
  money: (value: number) => string
}

const METHODS: Array<{ method: CheckoutPayment['method']; label: string }> = [
  { method: 'cash', label: 'نقدي' },
  { method: 'card', label: 'بطاقة' },
  { method: 'transfer', label: 'تحويل' },
]

const cents = (value: number) => Math.round((Number(value) || 0) * 100)
const fromCents = (value: number) => value / 100

/**
 * Split / partial payment: the cashier enters how much arrived by each
 * method. Cash may overpay (change is returned); card/transfer may not
 * exceed the bill. Whatever is not covered goes on the selected customer's
 * account — partial payment without a customer is blocked here and again
 * on the server.
 */
export function CheckoutDialog({ checkout, saveSalePending, setCheckout, subtotal, discount, taxAmount = 0, taxRate = 0, taxInclusive = false, total, selectedCustomer, submit, money }: Props) {
  const [amounts, setAmounts] = useState<Record<CheckoutPayment['method'], number>>({ cash: 0, card: 0, transfer: 0 })
  const wasOpen = useRef(false)

  useEffect(() => {
    if (checkout && !wasOpen.current) {
      // Fast path stays one tap: full cash, confirm.
      setAmounts({ cash: total, card: 0, transfer: 0 })
    }
    wasOpen.current = checkout
  }, [checkout, total])

  const totalCents = cents(total)
  const cashCents = cents(amounts.cash)
  const cardCents = cents(amounts.card)
  const transferCents = cents(amounts.transfer)
  const nonCashCents = cardCents + transferCents
  const nonCashOver = nonCashCents > totalCents
  const cashKeptCents = Math.max(0, Math.min(cashCents, totalCents - nonCashCents))
  const changeCents = Math.max(0, cashCents - cashKeptCents)
  const coveredCents = cashKeptCents + Math.min(nonCashCents, totalCents)
  const remainingCents = Math.max(0, totalCents - coveredCents)
  const needsCustomer = remainingCents > 0 && !selectedCustomer
  const canSubmit = !saveSalePending && !nonCashOver && !needsCustomer

  // Send the cash actually tendered: the excess over the bill is the
  // customer's change and must be recorded as such, not trimmed away.
  const payments: CheckoutPayment[] = [
    { method: 'cash' as const, amount: fromCents(cashCents) },
    { method: 'card' as const, amount: fromCents(cardCents) },
    { method: 'transfer' as const, amount: fromCents(transferCents) },
  ].filter(payment => payment.amount > 0)

  function payAll(method: CheckoutPayment['method'] | 'credit') {
    setAmounts({
      cash: method === 'cash' ? total : 0,
      card: method === 'card' ? total : 0,
      transfer: method === 'transfer' ? total : 0,
    })
  }

  function fillRemaining(method: CheckoutPayment['method']) {
    if (remainingCents <= 0) return
    setAmounts(current => ({ ...current, [method]: fromCents(cents(current[method]) + remainingCents) }))
  }

  return (
    <Dialog open={checkout} onOpenChange={v => !saveSalePending && setCheckout(v)}>
      <DialogContent className="max-h-[92dvh] w-[calc(100vw-1rem)] max-w-md overflow-y-auto rounded-3xl p-4">
        <DialogHeader>
          <DialogTitle>تأكيد البيع</DialogTitle>
        </DialogHeader>

        <div className="rounded-2xl border bg-muted/30 p-3 text-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span>الإجمالي قبل الخصم</span>
            <span className="tabular-nums">{money(subtotal)}</span>
          </div>
          {discount > 0 && (
            <div className="mt-1 flex items-center justify-between text-destructive">
              <span>الخصم</span>
              <span className="tabular-nums">− {money(discount)}</span>
            </div>
          )}
          {taxAmount > 0 && (
            <div className="mt-1 flex items-center justify-between text-muted-foreground">
              <span>ضريبة القيمة المضافة {taxRate}%{taxInclusive ? ' (شاملة في السعر)' : ''}</span>
              <span className="tabular-nums">{taxInclusive ? '' : '+ '}{money(taxAmount)}</span>
            </div>
          )}
          <div className="mt-2 flex items-center justify-between border-t pt-2 text-base font-black">
            <span>الصافي المطلوب</span>
            <span className="tabular-nums text-primary">{money(total)}</span>
          </div>
        </div>

        <div className="grid grid-cols-4 gap-1.5">
          {([...METHODS.map(m => [m.method, m.label] as const), ['credit', 'آجل'] as const]).map(([method, label]) => {
            const active = method === 'credit'
              ? coveredCents === 0
              : amounts[method] > 0 && METHODS.every(other => other.method === method || amounts[other.method] === 0)
            return (
              <button
                key={method}
                type="button"
                onClick={() => payAll(method)}
                className={`min-h-14 rounded-xl border p-1.5 font-black active:scale-[.98] ${
                  active ? 'border-primary bg-primary/10 ring-1 ring-primary/20' : 'bg-card'
                }`}
              >
                {label}
              </button>
            )
          })}
        </div>

        <div className="mt-2 space-y-2">
          <Label>المستلم بكل طريقة — ينفع تقسيم كاش + بطاقة، أو دفع جزئي والباقي على العميل</Label>
          {METHODS.map(({ method, label }) => (
            <div key={method} className="flex items-center gap-2">
              <span className="w-14 shrink-0 text-sm font-black">{label}</span>
              <button
                type="button"
                className="flex h-12 flex-1 items-center justify-center rounded-xl border bg-background text-xl font-black tabular-nums"
                onClick={() =>
                  openNumericPad({
                    value: String(amounts[method] || ''),
                    title: `المستلم ${label}`,
                    min: 0,
                    decimal: true,
                    onCommit: v => setAmounts(current => ({ ...current, [method]: Math.max(0, Number(v) || 0) })),
                  })
                }
              >
                {amounts[method] || 0}
              </button>
              <Button
                type="button"
                variant="outline"
                className="h-12 shrink-0 rounded-xl px-2 text-xs font-black"
                disabled={remainingCents <= 0}
                onClick={() => fillRemaining(method)}
              >
                كمّل الباقي
              </Button>
            </div>
          ))}
        </div>

        <div className="mt-2 rounded-xl bg-muted p-3 text-sm">
          {nonCashOver ? (
            <span className="font-black text-destructive">
              البطاقة/التحويل أكبر من الفاتورة بـ{money(fromCents(nonCashCents - totalCents))} — مفيش باقي يرجع من بطاقة، قلّل المبلغ.
            </span>
          ) : changeCents > 0 ? (
            <>الباقي للعميل: <b className="text-primary">{money(fromCents(changeCents))}</b></>
          ) : remainingCents > 0 ? (
            selectedCustomer ? (
              <>المتبقي على حساب {selectedCustomer.name}: <b>{money(fromCents(remainingCents))}</b></>
            ) : (
              <span className="font-black text-destructive">
                متبقي {money(fromCents(remainingCents))} — اختر عميلًا من شاشة البيع عشان يتسجل عليه، أو كمّل الدفع.
              </span>
            )
          ) : (
            'المبلغ مكتمل'
          )}
        </div>

        <Button className="mt-2 h-14 w-full rounded-2xl text-base font-black" disabled={!canSubmit} onClick={() => submit(payments)}>
          {saveSalePending ? 'جارٍ الحفظ...' : 'تأكيد البيع'}
        </Button>
      </DialogContent>
    </Dialog>
  )
}
