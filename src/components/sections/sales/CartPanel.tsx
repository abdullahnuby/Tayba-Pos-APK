import { Button } from '@/components/ui/button'
import { openNumericPad } from '@/components/numeric-pad'
import { ReceiptText, Trash2, UserPlus, X, UserRound } from 'lucide-react'
import type { CartItem, Customer, SessionUser } from './sales-types'

type Props = {
  cart: CartItem[]
  setCart: (updater: CartItem[] | ((prev: CartItem[]) => CartItem[])) => void
  selectedCustomer: Customer | undefined
  customerPickerOpen: boolean
  setCustomerPickerOpen: (updater: boolean | ((prev: boolean) => boolean)) => void
  setCustomerDialog: (v: boolean) => void
  customerSearch: string
  setCustomerSearch: (v: string) => void
  customerId: string
  setCustomerId: (v: string) => void
  visibleCustomers: Customer[]
  lineKey: (x: { variantId: string; unit: string }) => string
  removeItem: (key: string) => void
  changeQty: (key: string, delta: number) => void
  money: (value: number) => string
  discount: number
  setDiscount: (v: number) => void
  subtotal: number
  total: number
  user: SessionUser
  saveSalePending: boolean
  setPaid: (v: number) => void
  setCheckout: (v: boolean) => void
}

export function CartPanel(props: Props) {
  const {
    cart, setCart, selectedCustomer, customerPickerOpen, setCustomerPickerOpen,
    setCustomerDialog, customerSearch, setCustomerSearch, customerId, setCustomerId,
    visibleCustomers, lineKey, removeItem, changeQty, money, discount, setDiscount,
    subtotal, total, user, saveSalePending, setPaid, setCheckout,
  } = props

  return (
    <div className="pos-cart min-h-0 flex shrink-0 flex-col overflow-hidden border-t border-border/80 bg-card lg:max-h-none lg:h-full lg:border-t-0 lg:border-r">
      <div className="pos-cart-header relative shrink-0 border-b border-border/80 bg-card px-2.5 py-1.5">
        <div className="flex items-center gap-1.5">
          <div className="flex shrink-0 items-center gap-1.5 text-[13px] font-black">
            <ReceiptText className="size-4 shrink-0 text-primary" />
            <span>الفاتورة</span>
            <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10px] font-black tabular-nums">{cart.length}</span>
          </div>
          <button
            type="button"
            onClick={() => setCustomerPickerOpen(o => !o)}
            className="invoice-line-control flex h-10 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border bg-background px-2 text-right transition hover:border-primary/35"
            aria-label="اختيار العميل"
          >
            <UserRound className="size-3.5 shrink-0 text-primary" />
            <span className="min-w-0 flex-1 truncate text-xs font-black">{selectedCustomer?.name || 'عميل نقدي'}</span>
          </button>
          <Button variant="outline" size="icon" className="invoice-line-btn size-10 shrink-0 rounded-lg" onClick={() => setCustomerDialog(true)} aria-label="عميل جديد">
            <UserPlus className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="invoice-line-btn size-10 shrink-0 rounded-lg text-destructive disabled:opacity-30"
            disabled={!cart.length}
            onClick={() => setCart([])}
            aria-label="تفريغ السلة"
          >
            <Trash2 className="size-4" />
          </Button>
        </div>

        <div className="relative">

          {customerPickerOpen && (
            <div className="pos-customer-picker absolute end-0 top-[44px] z-40 flex w-[min(360px,calc(100vw-1.5rem))] max-h-80 flex-col gap-2 overflow-hidden rounded-2xl border bg-popover p-2.5 shadow-2xl">
              <input value={customerSearch} onChange={e => setCustomerSearch(e.target.value)} aria-label="ابحث عن عميل بالاسم أو رقم التليفون" placeholder="ابحث بالاسم أو رقم التليفون..." className="h-10 w-full rounded-xl border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring/25" />
              <div className="flex flex-wrap gap-2 overflow-y-auto">
                <button type="button" onClick={() => { setCustomerId(''); setCustomerSearch(''); setCustomerPickerOpen(false) }} className={`min-w-max rounded-xl border px-3 py-2 text-xs font-bold ${!customerId ? 'border-primary bg-primary/10 text-primary' : 'bg-background'}`}>
                  عميل نقدي
                </button>
                {visibleCustomers.map(c => (
                  <button key={c.id} type="button" onClick={() => { setCustomerId(c.id); setCustomerSearch(''); setCustomerPickerOpen(false) }} className={`min-w-max rounded-xl border px-3 py-2 text-xs font-bold ${customerId === c.id ? 'border-primary bg-primary/10 text-primary' : 'bg-background'}`}>
                    {c.name}{c.phone ? ` · ${c.phone}` : ''}{c._count?.sales ? ` · ${c._count.sales} فاتورة` : ''}
                  </button>
                ))}
                {!visibleCustomers.length && <span className="w-full py-3 text-center text-xs text-muted-foreground">{customerSearch.trim().length < 2 ? 'اكتب حرفين على الأقل من الاسم أو الرقم' : 'لا يوجد عميل مطابق'}</span>}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="pos-cart-list invoice-lines min-h-0 flex-1 overflow-y-auto px-1.5 py-1">
        {cart.length === 0 ? (
          <div className="flex h-full items-center justify-center py-3">
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-border bg-background/70 px-3 py-2 text-center">
              <ReceiptText className="size-4 shrink-0 text-primary" />
              <span className="text-xs font-black">الفاتورة فاضية — اضغط أي صنف للإضافة</span>
            </div>
          </div>
        ) : (
          <div className="space-y-0.5">
            {cart.map((it) => {
              const key = lineKey(it)
              return (
                <div key={key} className="invoice-line flex items-center gap-1 rounded-lg border border-border/80 bg-background px-1 py-0.5">
                  <button type="button" onClick={() => removeItem(key)} className="invoice-line-btn flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-destructive/10 hover:text-destructive" aria-label="حذف البند">
                    <X className="size-3.5" />
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="line-clamp-2 text-[13px] font-black leading-4" title={it.name}>{it.name}</div>
                    <div className="truncate text-[11px] font-bold leading-4 text-muted-foreground">{it.packLabel ? <span className="text-primary">{it.packLabel}</span> : (it.size || 'مقاس عام')}{it.color ? ` · ${it.color}` : ''} · {money(it.price)}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1" dir="ltr">
                    <Button variant="outline" size="icon" className="invoice-line-btn size-10 rounded-md text-base font-black" onClick={() => changeQty(key, -1)} aria-label="إنقاص الكمية">−</Button>
                    <button type="button" className="invoice-qty-btn flex h-10 min-w-11 items-center justify-center rounded-md border border-primary/40 bg-primary/10 px-1.5 text-[13px] font-black tabular-nums text-primary transition active:scale-95" aria-label={`تعديل كمية ${it.name}`} title="اضغط لإدخال الكمية" onClick={() => { const maxQty = Math.max(1, Math.floor(it.max / it.factor)); openNumericPad({ value: String(it.quantity), title: `كمية ${it.name}${it.packLabel ? ` (${it.packLabel})` : ''}`, min: 1, max: maxQty, onCommit: v => { const q = Math.max(1, Math.min(maxQty, Math.floor(Number(v) || 1))); setCart(prev => prev.map(x => lineKey(x) === key ? { ...x, quantity: q } : x)) } }) }}>{it.quantity}</button>
                    <Button variant="outline" size="icon" className="invoice-line-btn size-10 rounded-md text-base font-black" onClick={() => changeQty(key, 1)} aria-label="زيادة الكمية">+</Button>
                  </div>
                  <div className="min-w-[48px] shrink-0 text-left text-xs font-black tabular-nums">{money(it.price * it.quantity)}</div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="pos-cart-footer shrink-0 border-t border-border/80 bg-card px-2 py-1.5 pb-[max(.5rem,env(safe-area-inset-bottom))]">
        <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
          <span className="font-bold text-muted-foreground">قبل الخصم <b className="text-foreground tabular-nums">{money(subtotal)}</b></span>
          <button type="button" className="flex min-h-10 items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1 font-black tabular-nums text-primary transition hover:bg-primary/10 active:scale-95" onClick={() => openNumericPad({ value: String(discount), title: 'قيمة الخصم', min: 0, max: subtotal, decimal: true, onCommit: v => setDiscount(Math.max(0, Math.min(subtotal, Number(v) || 0))) })}>
            <span className="text-[11px] font-bold text-muted-foreground">خصم{user.role === 'cashier' ? ' حتى 5%' : ''}</span>
            {money(discount)}
          </button>
        </div>
        <div className="flex items-stretch gap-2">
          <div className="kayan-cart-total flex min-w-0 flex-1 flex-col justify-center rounded-xl px-3 py-1.5">
            <span className="text-[11px] font-bold leading-3">المطلوب تحصيله</span>
            <span className="truncate text-xl font-black leading-6 tabular-nums">{money(total)}</span>
          </div>
          <Button type="button" className="pos-checkout-btn h-auto min-h-11 flex-1 rounded-xl text-base font-black shadow-lg shadow-primary/10" disabled={!cart.length || saveSalePending} onClick={() => { setPaid(total); setCheckout(true) }}>
            {saveSalePending ? 'جارٍ الحفظ...' : 'إتمام البيع'}
          </Button>
        </div>
      </div>
    </div>
  )
}
