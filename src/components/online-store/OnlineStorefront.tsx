'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2, MapPin, MessageCircle, Minus, Phone, Plus, Search,
  ShoppingBag, Store, Trash2, Truck, X,
} from 'lucide-react'
import { formatMoney } from '@/lib/format'
import {
  cartTotals, isDeliveryFeeUnknown, orderWhatsappText, parseOnlineStoreSettings, validateCheckout, whatsappLink,
  type OnlineStoreSettings,
} from '@/lib/online-store'
import { cn } from '@/lib/utils'
import { ProductImage } from './ProductImage'

interface ShopVariant { id: string; size: string | null; color: string | null; price: number; quantity: number }
interface ShopProduct {
  id: string; name: string; description: string | null; image: string | null
  category: string; brand: string | null; variants: ShopVariant[]
}
interface ShopData {
  open: boolean
  store: { name: string; slug: string; phone: string | null; address: string | null; currency: string }
  settings: OnlineStoreSettings
  categories: string[]
  products: ShopProduct[]
}
interface CartEntry { product: ShopProduct; variant: ShopVariant; quantity: number }

const variantLabel = (v: ShopVariant) => [v.size, v.color].filter(Boolean).join(' · ') || 'قطعة'

export function OnlineStorefront({ slug }: { slug: string }) {
  const [data, setData] = useState<ShopData | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [selected, setSelected] = useState<Record<string, string>>({})
  const [cart, setCart] = useState<Record<string, CartEntry>>({})
  const [cartOpen, setCartOpen] = useState(false)
  const [fulfillment, setFulfillment] = useState<'delivery' | 'pickup'>('delivery')
  const [form, setForm] = useState({ name: '', phone: '', city: '', address: '', notes: '' })
  const [placing, setPlacing] = useState(false)
  const [placed, setPlaced] = useState<{ orderNo: string; total: number; whatsappText: string; deliveryFeeUnknown: boolean } | null>(null)
  const idempotencyKey = useRef(crypto.randomUUID())

  useEffect(() => {
    document.title = 'متجر إلكتروني — كيان'
    let cancelled = false
    fetch(`/api/shop/${slug}`)
      .then(async r => {
        const j = await r.json().catch(() => null)
        if (!r.ok) throw new Error(j?.error || 'تعذر تحميل المتجر')
        return j as ShopData
      })
      .then(j => {
        if (cancelled) return
        setData({ ...j, settings: parseOnlineStoreSettings(j.settings as any) })
        document.title = `${j.store.name} — متجر إلكتروني`
        if (!j.settings?.deliveryEnabled && j.settings?.pickupEnabled) setFulfillment('pickup')
      })
      .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : 'تعذر تحميل المتجر') })
    return () => { cancelled = true }
  }, [slug])

  const products = useMemo(() => {
    const all = data?.products ?? []
    const q = query.trim()
    return all.filter(p =>
      (!category || p.category === category) &&
      (!q || p.name.includes(q) || p.category.includes(q)))
  }, [data, query, category])

  const cartLines = Object.values(cart)
  const settings = data?.settings
  const totals = settings
    ? cartTotals(cartLines.map(l => ({ variantId: l.variant.id, quantity: l.quantity, unitPrice: l.variant.price })), fulfillment, settings)
    : { subtotal: 0, deliveryFee: 0, total: 0 }
  const cartCount = cartLines.reduce((sum, l) => sum + l.quantity, 0)
  const deliveryFeeUnknown = settings
    ? isDeliveryFeeUnknown(totals.subtotal, fulfillment, settings) : false

  function addToCart(product: ShopProduct) {
    const variant = product.variants.find(v => v.id === selected[product.id])
      ?? product.variants.find(v => v.quantity > 0) ?? product.variants[0]
    if (!variant || variant.quantity <= 0) return
    setCart(prev => {
      const current = prev[variant.id]
      const quantity = Math.min(variant.quantity, (current?.quantity ?? 0) + 1)
      return { ...prev, [variant.id]: { product, variant, quantity } }
    })
  }
  function setQty(variantId: string, quantity: number) {
    setCart(prev => {
      const entry = prev[variantId]
      if (!entry) return prev
      if (quantity <= 0) { const next = { ...prev }; delete next[variantId]; return next }
      return { ...prev, [variantId]: { ...entry, quantity: Math.min(entry.variant.quantity, quantity) } }
    })
  }

  async function placeOrder() {
    if (!data || placing) return
    const lines = cartLines.map(l => ({ variantId: l.variant.id, quantity: l.quantity, unitPrice: l.variant.price }))
    const invalid = validateCheckout({ ...form, fulfillment, lines }, data.settings)
    if (invalid) { setError(invalid); return }
    setPlacing(true); setError('')
    try {
      const r = await fetch(`/api/shop/${slug}/orders`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: form.name, customerPhone: form.phone, fulfillment,
          city: form.city, address: form.address, notes: form.notes,
          items: lines.map(({ variantId, quantity }) => ({ variantId, quantity })),
          idempotencyKey: idempotencyKey.current,
        }),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok) throw new Error(j?.error || 'تعذر إرسال الطلب، حاول تاني')
      setPlaced({
        orderNo: j.orderNo, total: Number(j.total), deliveryFeeUnknown,
        whatsappText: orderWhatsappText({
          orderNo: j.orderNo, total: Number(j.total),
          customerName: form.name, customerPhone: form.phone, fulfillment,
          city: form.city, address: form.address, notes: form.notes, deliveryFeeUnknown,
          lines: cartLines.map(l => ({
            name: l.product.name, variant: variantLabel(l.variant),
            quantity: l.quantity, unitPrice: l.variant.price,
          })),
        }),
      })
      setCart({}); setCartOpen(false)
      idempotencyKey.current = crypto.randomUUID()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر إرسال الطلب')
    } finally { setPlacing(false) }
  }

  if (!data && !error) {
    return <div dir="rtl" className="flex min-h-screen items-center justify-center bg-[#f5f3ff]"><div className="size-9 animate-pulse rounded-full bg-[#7c3aed]/30" /></div>
  }
  if (!data) {
    return (
      <div dir="rtl" className="flex min-h-screen items-center justify-center bg-[#f5f3ff] p-6">
        <div className="w-full max-w-md rounded-3xl border border-[#e9e2ff] bg-white p-8 text-center shadow-sm">
          <Store className="mx-auto size-10 text-[#7c3aed]" />
          <h1 className="mt-3 text-xl font-black text-[#2e1065]">المتجر مش متاح</h1>
          <p className="mt-2 text-sm text-[#6d6390]">{error}</p>
        </div>
      </div>
    )
  }

  const wa = whatsappLink(data.settings.whatsapp || data.store.phone || '',
    placed ? placed.whatsappText : `أهلًا ${data.store.name}، عندي استفسار عن منتج في المتجر`)

  return (
    <div dir="rtl" className="min-h-screen bg-[#f5f3ff] pb-28 text-[#2e1065]">
      <header className="sticky top-0 z-30 border-b border-[#e9e2ff] bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-[#8b5cf6] via-[#c026d3] to-[#f59e0b] text-white">
            <Store className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-black leading-6">{data.store.name}</h1>
            <p className="truncate text-[11px] font-bold text-[#6d6390]">
              {data.settings.tagline || 'متجر إلكتروني — اطلب والدفع عند الاستلام'}
            </p>
          </div>
          {wa && (
            <a href={wa} target="_blank" rel="noreferrer" aria-label="واتساب المحل"
              className="grid size-10 shrink-0 place-items-center rounded-full border border-[#e9e2ff] bg-[#faf8ff] text-[#15803d]">
              <MessageCircle className="size-5" />
            </a>
          )}
          <button type="button" onClick={() => setCartOpen(true)} aria-label="فتح السلة"
            className="relative grid size-10 shrink-0 place-items-center rounded-full bg-[#7c3aed] text-white">
            <ShoppingBag className="size-5" />
            {cartCount > 0 && (
              <span className="absolute -top-1 -start-1 grid min-w-5 place-items-center rounded-full bg-[#f59e0b] px-1 text-[10px] font-black text-white">{cartCount}</span>
            )}
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4">
        <section className="mt-4 rounded-3xl bg-gradient-to-l from-[#7c3aed] via-[#a21caf] to-[#f59e0b] p-5 text-white shadow-sm">
          <h2 className="text-2xl font-black leading-8">اطلب من {data.store.name} وانت في مكانك</h2>
          <p className="mt-1 text-sm font-bold text-white/85">
            منتجات من مخزون المحل الحقيقي · الدفع عند الاستلام
            {data.settings.freeDeliveryAbove > 0 && ` · توصيل مجاني فوق ${formatMoney(data.settings.freeDeliveryAbove)}`}
          </p>
          {(data.store.address || data.store.phone) && (
            <div className="mt-3 flex flex-wrap gap-2 text-[11px] font-black">
              {data.store.address && <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1"><MapPin className="size-3.5" />{data.store.address}</span>}
              {data.store.phone && <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1" dir="ltr"><Phone className="size-3.5" />{data.store.phone}</span>}
            </div>
          )}
        </section>

        {placed && (
          <section className="mt-4 rounded-3xl border border-[#bbe6c9] bg-[#e8f7ee] p-5 text-center">
            <CheckCircle2 className="mx-auto size-9 text-[#15803d]" />
            <h2 className="mt-2 text-lg font-black text-[#14532d]">وصلنا طلبك، شكرًا ليك</h2>
            <p className="mt-1 text-sm font-bold text-[#166534]">
              رقم الطلب <b dir="ltr">{placed.orderNo}</b> · {placed.deliveryFeeUnknown
                ? `إجمالي المنتجات ${formatMoney(placed.total)} عند الاستلام، والتوصيل يُحسب عند التأكيد.`
                : `الإجمالي ${formatMoney(placed.total)} عند الاستلام.`}
              المحل هيتواصل معاك للتأكيد.
            </p>
            {wa && <a href={wa} target="_blank" rel="noreferrer" className="mt-3 inline-flex h-10 items-center gap-2 rounded-full bg-[#15803d] px-4 text-xs font-black text-white"><MessageCircle className="size-4" /> ابعت تفاصيل الطلب واتساب للمحل</a>}
          </section>
        )}

        {!data.open ? (
          <section className="mt-4 rounded-3xl border border-[#e9e2ff] bg-white p-8 text-center">
            <Store className="mx-auto size-9 text-[#7c3aed]" />
            <h2 className="mt-2 text-lg font-black">المتجر مقفول مؤقتًا</h2>
            <p className="mt-1 text-sm text-[#6d6390]">ارجع لنا قريب، أو كلمنا واتساب.</p>
          </section>
        ) : (
          <>
            <div className="sticky top-[68px] z-20 -mx-4 bg-[#f5f3ff]/95 px-4 py-3 backdrop-blur">
              <label className="flex h-11 items-center gap-2 rounded-full border border-[#e9e2ff] bg-white px-4">
                <Search className="size-4 shrink-0 text-[#7c3aed]" />
                <input value={query} onChange={e => setQuery(e.target.value)} placeholder="دور على منتج…"
                  className="min-w-0 flex-1 bg-transparent text-sm font-bold outline-none placeholder:text-[#9a8fc0]" />
                {query && <button type="button" onClick={() => setQuery('')} aria-label="مسح البحث"><X className="size-4 text-[#6d6390]" /></button>}
              </label>
              <div className="mt-2 flex gap-1.5 overflow-x-auto pb-1">
                {['', ...data.categories].map(c => (
                  <button key={c || 'all'} type="button" onClick={() => setCategory(c)}
                    className={cn('shrink-0 rounded-full border px-3 py-1.5 text-[11px] font-black',
                      category === c ? 'border-[#7c3aed] bg-[#7c3aed] text-white' : 'border-[#e9e2ff] bg-white text-[#6d6390]')}>
                    {c || 'الكل'}
                  </button>
                ))}
              </div>
            </div>

            {products.length === 0 ? (
              <section className="rounded-3xl border border-dashed border-[#d8ccff] bg-white p-10 text-center">
                <ShoppingBag className="mx-auto size-9 text-[#a78bfa]" />
                <h2 className="mt-2 font-black">مفيش منتجات متاحة دلوقتي</h2>
                <p className="mt-1 text-sm text-[#6d6390]">جرّب تصنيف تاني أو كلمنا واتساب وهنساعدك.</p>
              </section>
            ) : (
              <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" aria-label="منتجات المتجر">
                {products.map(product => {
                  const variant = product.variants.find(v => v.id === selected[product.id])
                    ?? product.variants.find(v => v.quantity > 0) ?? product.variants[0]
                  const inCart = cart[variant.id]?.quantity ?? 0
                  const soldOut = variant.quantity <= 0
                  const allSoldOut = product.variants.every(v => v.quantity <= 0)
                  return (
                    <article key={product.id} className="flex flex-col overflow-hidden rounded-3xl border border-[#e9e2ff] bg-white shadow-sm">
                      <div className="relative">
                        <ProductImage product={product} showBadge className={cn('aspect-[4/3] w-full', allSoldOut && 'opacity-70 grayscale')} />
                        {allSoldOut && (
                          <span className="absolute top-2 start-2 rounded-full bg-[#dc2626] px-2.5 py-1 text-[11px] font-black text-white shadow-sm">نفذت</span>
                        )}
                      </div>
                      <div className="flex flex-1 flex-col p-3">
                        <span className="text-[10px] font-black text-[#a21caf]">{product.category}</span>
                        <h3 className="mt-0.5 line-clamp-2 min-h-10 text-sm font-black leading-5">{product.name}</h3>
                        {product.variants.length > 1 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {product.variants.map(v => (
                              <button key={v.id} type="button" onClick={() => setSelected(prev => ({ ...prev, [product.id]: v.id }))}
                                aria-label={v.quantity <= 0 ? `${variantLabel(v)} — نفذت` : variantLabel(v)}
                                className={cn('rounded-full border px-2 py-1 text-[10px] font-black',
                                  variant.id === v.id ? 'border-[#7c3aed] bg-[#ede9fe] text-[#5b21b6]' : 'border-[#e9e2ff] text-[#6d6390]',
                                  v.quantity <= 0 && 'line-through opacity-60')}>
                                {variantLabel(v)}{v.quantity <= 0 ? ' · نفذت' : ''}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="mt-auto pt-2">
                          <div className="flex items-end justify-between gap-2">
                            <b className="text-base font-black text-[#7c3aed]">{formatMoney(variant.price)}</b>
                            <span className={cn('rounded-full px-2 py-0.5 text-[10px] font-black',
                              soldOut ? 'bg-[#fef2f2] text-[#dc2626]'
                                : variant.quantity <= 3 ? 'bg-[#fff1d6] text-[#b45309]' : 'bg-[#e8f7ee] text-[#15803d]')}>
                              {soldOut ? 'نفذت' : variant.quantity <= 3 ? `باقي ${variant.quantity} بس` : 'متاح'}
                            </span>
                          </div>
                          <button type="button" onClick={() => addToCart(product)} disabled={soldOut}
                            aria-label={soldOut ? `${product.name} — نفذت ومش متاحة للطلب` : `ضيف ${product.name} للسلة`}
                            className={cn('mt-2 flex h-10 w-full items-center justify-center gap-1.5 rounded-2xl text-xs font-black text-white',
                              soldOut ? 'cursor-not-allowed bg-[#c9c2e0]' : 'bg-gradient-to-l from-[#8b5cf6] to-[#f59e0b]')}>
                            {soldOut ? 'نفذت' : <><Plus className="size-4" /> {inCart ? `في السلة (${inCart}) — زوّد` : 'ضيف للسلة'}</>}
                          </button>
                        </div>
                      </div>
                    </article>
                  )
                })}
              </section>
            )}
          </>
        )}

        <footer className="py-8 text-center text-[11px] font-bold text-[#9a8fc0]">
          متجر {data.store.name} الإلكتروني · شغال بنظام كيان
        </footer>
      </main>

      {cartCount > 0 && !cartOpen && (
        <button type="button" onClick={() => setCartOpen(true)}
          className="fixed inset-x-4 bottom-4 z-40 flex h-14 items-center justify-between rounded-3xl bg-[#2e1065] px-5 font-black text-white shadow-2xl sm:inset-x-auto sm:start-1/2 sm:w-[480px] sm:-translate-x-1/2">
          <span className="inline-flex items-center gap-2"><ShoppingBag className="size-5" /> السلة ({cartCount})</span>
          <span>{formatMoney(totals.subtotal)}</span>
        </button>
      )}

      {cartOpen && (
        <div className="fixed inset-0 z-50 bg-[#2e1065]/50" role="dialog" aria-modal="true" aria-label="سلة التسوق">
          <div className="absolute inset-x-0 bottom-0 max-h-[92dvh] overflow-y-auto rounded-t-[2rem] bg-white p-5 sm:inset-x-auto sm:start-1/2 sm:w-[560px] sm:-translate-x-1/2">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-black">سلة التسوق</h2>
              <button type="button" onClick={() => setCartOpen(false)} aria-label="قفل السلة" className="grid size-9 place-items-center rounded-full bg-[#f5f3ff]"><X className="size-5" /></button>
            </div>

            {cartLines.length === 0 ? (
              <p className="py-10 text-center text-sm font-bold text-[#6d6390]">السلة فاضية، ضيف منتجات الأول.</p>
            ) : (
              <>
                <div className="mt-3 space-y-2">
                  {cartLines.map(line => (
                    <div key={line.variant.id} className="flex items-center gap-3 rounded-2xl border border-[#e9e2ff] p-3">
                      <ProductImage product={line.product} className="size-14 shrink-0 rounded-2xl" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-black">{line.product.name}</div>
                        <div className="text-[11px] font-bold text-[#6d6390]">{variantLabel(line.variant)} · {formatMoney(line.variant.price)}</div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button type="button" aria-label="نقص الكمية" onClick={() => setQty(line.variant.id, line.quantity - 1)} className="grid size-8 place-items-center rounded-full bg-[#f5f3ff]"><Minus className="size-4" /></button>
                        <b className="min-w-7 text-center">{line.quantity}</b>
                        <button type="button" aria-label="زوّد الكمية" onClick={() => setQty(line.variant.id, line.quantity + 1)} className="grid size-8 place-items-center rounded-full bg-[#ede9fe] text-[#7c3aed]"><Plus className="size-4" /></button>
                      </div>
                      <b className="min-w-16 text-end text-sm text-[#7c3aed]">{formatMoney(line.variant.price * line.quantity)}</b>
                      <button type="button" aria-label="احذف من السلة" onClick={() => setQty(line.variant.id, 0)} className="text-[#dc2626]"><Trash2 className="size-4" /></button>
                    </div>
                  ))}
                </div>

                <div className="mt-4 grid grid-cols-2 gap-2">
                  <button type="button" disabled={!data.settings.deliveryEnabled} onClick={() => setFulfillment('delivery')}
                    className={cn('flex h-12 items-center justify-center gap-2 rounded-2xl border text-sm font-black disabled:opacity-40',
                      fulfillment === 'delivery' ? 'border-[#7c3aed] bg-[#ede9fe] text-[#5b21b6]' : 'border-[#e9e2ff] text-[#6d6390]')}>
                    <Truck className="size-4" /> توصيل
                  </button>
                  <button type="button" disabled={!data.settings.pickupEnabled} onClick={() => setFulfillment('pickup')}
                    className={cn('flex h-12 items-center justify-center gap-2 rounded-2xl border text-sm font-black disabled:opacity-40',
                      fulfillment === 'pickup' ? 'border-[#7c3aed] bg-[#ede9fe] text-[#5b21b6]' : 'border-[#e9e2ff] text-[#6d6390]')}>
                    <Store className="size-4" /> استلام من المحل
                  </button>
                </div>

                <div className="mt-3 grid gap-2">
                  <input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="اسمك *"
                    className="box-border h-12 w-full min-w-0 rounded-2xl border border-[#e9e2ff] bg-[#faf8ff] px-4 text-sm font-bold outline-none focus:border-[#7c3aed]" />
                  <input value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} placeholder="رقم التليفون (واتساب) *" inputMode="tel" dir="ltr"
                    className="box-border h-12 w-full min-w-0 rounded-2xl border border-[#e9e2ff] bg-[#faf8ff] px-4 text-end text-sm font-bold outline-none focus:border-[#7c3aed]" />
                  {fulfillment === 'delivery' && (
                    <>
                      <input value={form.city} onChange={e => setForm({ ...form, city: e.target.value })} placeholder="المدينة / المنطقة"
                        className="box-border h-12 w-full min-w-0 rounded-2xl border border-[#e9e2ff] bg-[#faf8ff] px-4 text-sm font-bold outline-none focus:border-[#7c3aed]" />
                      <input value={form.address} onChange={e => setForm({ ...form, address: e.target.value })} placeholder="العنوان بالتفصيل *"
                        className="box-border h-12 w-full min-w-0 rounded-2xl border border-[#e9e2ff] bg-[#faf8ff] px-4 text-sm font-bold outline-none focus:border-[#7c3aed]" />
                    </>
                  )}
                  <input value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} placeholder="ملاحظات (اختياري)"
                    className="box-border h-12 w-full min-w-0 rounded-2xl border border-[#e9e2ff] bg-[#faf8ff] px-4 text-sm font-bold outline-none focus:border-[#7c3aed]" />
                </div>

                <dl className="mt-4 space-y-1.5 rounded-2xl bg-[#faf8ff] p-4 text-sm font-bold">
                  <div className="flex justify-between"><dt className="text-[#6d6390]">المنتجات</dt><dd>{formatMoney(totals.subtotal)}</dd></div>
                  <div className="flex justify-between"><dt className="text-[#6d6390]">التوصيل</dt><dd>{fulfillment === 'pickup' ? 'استلام من المحل' : totals.deliveryFee > 0 ? formatMoney(totals.deliveryFee) : deliveryFeeUnknown ? 'يُحسب عند التأكيد' : 'مجاني'}</dd></div>
                  <div className="flex justify-between border-t border-dashed border-[#e9e2ff] pt-2 text-base font-black"><dt>الإجمالي عند الاستلام</dt><dd className="text-[#7c3aed]">{formatMoney(totals.total)}{deliveryFeeUnknown ? ' + التوصيل' : ''}</dd></div>
                </dl>

                {error && <p className="mt-3 rounded-2xl bg-[#fef2f2] p-3 text-center text-sm font-black text-[#dc2626]">{error}</p>}
                <button type="button" onClick={placeOrder} disabled={placing}
                  className="mt-3 flex h-14 w-full items-center justify-center gap-2 rounded-3xl bg-gradient-to-l from-[#8b5cf6] via-[#c026d3] to-[#f59e0b] font-black text-white disabled:opacity-50">
                  <ShoppingBag className="size-5" /> {placing ? 'بنبعت الطلب…' : 'أكّد الطلب — الدفع عند الاستلام'}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
