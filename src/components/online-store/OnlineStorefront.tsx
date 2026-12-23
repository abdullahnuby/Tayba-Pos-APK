'use client'

import { useEffect, useRef, useState } from 'react'
import {
  CheckCircle2, MapPin, MessageCircle, Minus, Phone, Plus, Search,
  ShoppingBag, Store, Trash2, Truck, X,
} from 'lucide-react'
import { formatMoney } from '@/lib/format'
import {
  arabicIncludes, cartTotals, isDeliveryFeeUnknown, orderWhatsappText,
  parseOnlineStoreSettings, reconcileCart, validateCheckout, whatsappLink,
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
  branches?: { id: string; name: string; address: string | null }[]
  total?: number
  hasMore?: boolean
}
interface CartEntry { product: ShopProduct; variant: ShopVariant; quantity: number }

const variantLabel = (v: ShopVariant) => [v.size, v.color].filter(Boolean).join(' · ') || 'قطعة'

export function OnlineStorefront({ slug }: { slug: string }) {
  const [data, setData] = useState<ShopData | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [page, setPage] = useState(1)
  const [loadingMore, setLoadingMore] = useState(false)
  const [selected, setSelected] = useState<Record<string, string>>({})
  const [cart, setCart] = useState<Record<string, CartEntry>>({})
  const [cartOpen, setCartOpen] = useState(false)
  const [fulfillment, setFulfillment] = useState<'delivery' | 'pickup'>('delivery')
  const [form, setForm] = useState({ name: '', phone: '', city: '', address: '', notes: '', website: '' })
  const [pickupBranchId, setPickupBranchId] = useState('')
  const [notice, setNotice] = useState('')
  const restoredRef = useRef(false)
  const [placing, setPlacing] = useState(false)
  const placedRef = useRef<HTMLElement | null>(null)
  const cartStorageKey = `kayan-shop-cart:${slug}`
  const [placed, setPlaced] = useState<{ orderNo: string; total: number; whatsappText: string; deliveryFeeUnknown: boolean } | null>(null)
  const idempotencyKey = useRef(crypto.randomUUID())

  async function fetchCatalog(pageNo = 1, q = query, cat = category): Promise<ShopData> {
    const qs = new URLSearchParams({ page: String(pageNo), pageSize: '60' })
    if (q.trim()) qs.set('q', q.trim())
    if (cat) qs.set('category', cat)
    const r = await fetch(`/api/shop/${slug}?${qs}`)
    const j = await r.json().catch(() => null)
    if (!r.ok) throw new Error(j?.error || 'تعذر تحميل المتجر')
    return { ...j, settings: parseOnlineStoreSettings(j.settings as any) } as ShopData
  }

  /** Rebuild cart entries from fresh catalog data, clamping/dropping lines
   *  whose stock moved — a stale cart never traps the customer. */
  function reconcileWithCatalog(
    fresh: ShopData,
    saved: { variantId: string; quantity: number }[],
    fallback: Record<string, CartEntry> = {},
  ): { nextCart: Record<string, CartEntry>; changed: boolean } {
    const byVariant = new Map<string, { product: ShopProduct; variant: ShopVariant }>()
    for (const product of fresh.products)
      for (const variant of product.variants) byVariant.set(variant.id, { product, variant })
    // Lines whose variant is not on this catalog page (shop > 500 products)
    // keep their snapshot entry; the server re-checks stock/price at order.
    const known = saved.filter(l => byVariant.has(l.variantId))
    const unknown = saved.filter(l => !byVariant.has(l.variantId) && fallback[l.variantId])
    const available = new Map([...byVariant.entries()].map(([id, x]) => [id, x.variant.quantity]))
    const { lines, dropped, clamped } = reconcileCart(known, available)
    const nextCart: Record<string, CartEntry> = {}
    for (const line of lines) {
      const hit = byVariant.get(line.variantId)!
      nextCart[line.variantId] = { product: hit.product, variant: hit.variant, quantity: line.quantity }
    }
    for (const line of unknown)
      nextCart[line.variantId] = { ...fallback[line.variantId], quantity: line.quantity }
    return { nextCart, changed: dropped.length > 0 || clamped.length > 0 }
  }

  useEffect(() => {
    document.title = 'متجر إلكتروني — كيان'
    let cancelled = false
    const timer = window.setTimeout(() => {
    const qs = new URLSearchParams({ page: String(page), pageSize: '60' })
    if (query.trim()) qs.set('q', query.trim())
    if (category) qs.set('category', category)
    fetch(`/api/shop/${slug}?${qs}`)
      .then(async r => {
        const j = await r.json().catch(() => null)
        if (!r.ok) throw new Error(j?.error || 'تعذر تحميل المتجر')
        return { ...j, settings: parseOnlineStoreSettings(j.settings as any) } as ShopData
      })
      .then(j => {
        if (cancelled) return
        setData(prev => ({
          ...j,
          // Load-more appends; a new search/category (page 1) replaces.
          products: page > 1 && prev ? [...prev.products, ...j.products.filter((np: ShopProduct) => !prev.products.some(op => op.id === np.id))] : j.products,
        }))
        setLoadingMore(false)
        if (restoredRef.current) return
        restoredRef.current = true
        document.title = `${j.store.name} — متجر إلكتروني`
        if (!j.settings?.deliveryEnabled && j.settings?.pickupEnabled) setFulfillment('pickup')
        if (j.branches?.length) setPickupBranchId(j.branches[0].id)
        // Restore the saved cart/form, reconciled against live stock/prices.
        try {
          const raw = localStorage.getItem(cartStorageKey)
          if (raw) {
            const saved = JSON.parse(raw)
            if (Array.isArray(saved?.lines) && saved.lines.length) {
              const fallback: Record<string, CartEntry> = {}
              for (const e of saved.entries || [])
                if (e?.variant?.id && e?.product) fallback[e.variant.id] = e
              const { nextCart, changed } = reconcileWithCatalog(j, saved.lines, fallback)
              setCart(nextCart)
              if (changed) setNotice('حدّثنا سلتك حسب المخزون الحالي — فيه أصناف نفذت أو كميتها قلت.')
            }
            if (saved?.form) setForm(f => ({ ...f, ...saved.form, website: '' }))
            if (saved?.fulfillment === 'pickup' || saved?.fulfillment === 'delivery')
              setFulfillment(saved.fulfillment)
            if (saved?.pickupBranchId && j.branches?.some(b => b.id === saved.pickupBranchId))
              setPickupBranchId(saved.pickupBranchId)
          }
        } catch { /* saved cart is best-effort */ }
      })
      .catch(e => { if (!cancelled) { setError(e instanceof Error ? e.message : 'تعذر تحميل المتجر'); setLoadingMore(false) } })
    }, page === 1 && query ? 350 : 0)
    return () => { cancelled = true; window.clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, query, category, page])

  // Persist cart + form so a refresh / closed tab loses nothing.
  useEffect(() => {
    if (!data) return
    try {
      const lines = Object.values(cart).map(l => ({ variantId: l.variant.id, quantity: l.quantity }))
      if (!lines.length) { localStorage.removeItem(cartStorageKey); return }
      const { website: _website, ...savedForm } = form
      localStorage.setItem(cartStorageKey, JSON.stringify({
        lines, entries: Object.values(cart),
        form: savedForm, fulfillment, pickupBranchId,
      }))
    } catch { /* storage full/blocked — cart still works in memory */ }
  }, [cart, form, fulfillment, pickupBranchId, data, cartStorageKey])

  async function refreshCatalog(): Promise<ShopData | null> {
    try {
      const fresh = await fetchCatalog(1, '', '')
      setData(prev => prev && (prev.products.length > fresh.products.length)
        ? { ...fresh, products: [...fresh.products,
            ...prev.products.filter(p => !fresh.products.some(f => f.id === p.id))] }
        : fresh)
      const saved = Object.values(cart).map(l => ({ variantId: l.variant.id, quantity: l.quantity }))
      if (saved.length) {
        const { nextCart, changed } = reconcileWithCatalog(fresh, saved, cart)
        setCart(nextCart)
        if (changed) setNotice('حدّثنا سلتك حسب المخزون الحالي — فيه أصناف نفذت أو كميتها قلت.')
      }
      return fresh
    } catch { return null }
  }


  function openCart() {
    setCartOpen(true)
    void refreshCatalog()
  }

  const products = data?.products ?? []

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
          pickupBranchId: fulfillment === 'pickup' ? pickupBranchId || undefined : undefined,
          website: form.website,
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
      setCart({}); setCartOpen(false); setNotice('')
      try { localStorage.removeItem(cartStorageKey) } catch { /* ignore */ }
      idempotencyKey.current = crypto.randomUUID()
      // Make sure the success banner is actually seen.
      requestAnimationFrame(() =>
        placedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر إرسال الطلب')
      // Stock moved under us: refresh + clamp the cart so retry can succeed.
      await refreshCatalog()
    } finally { setPlacing(false) }
  }

  if (!data && !error) {
    return <div dir="rtl" className="flex min-h-screen items-center justify-center bg-white"><div className="size-9 animate-pulse rounded-full bg-[#111827]/20" /></div>
  }
  if (!data) {
    return (
      <div dir="rtl" className="flex min-h-screen items-center justify-center bg-white p-6 text-[#111827]">
        <div className="w-full max-w-md rounded-[8px] border border-[#e5e0d8] bg-white p-8 text-center">
          <Store className="mx-auto size-10 text-[#111827]" />
          <h1 className="mt-3 text-xl font-black">المتجر مش متاح</h1>
          <p className="mt-2 text-sm text-[#6b7280]">{error}</p>
        </div>
      </div>
    )
  }

  const wa = whatsappLink(data.settings.whatsapp || data.store.phone || '',
    placed ? placed.whatsappText : `أهلًا ${data.store.name}، عندي استفسار عن منتج في المتجر`)
  const trustItems = [
    'الدفع عند الاستلام',
    data.settings.deliveryEnabled && data.settings.pickupEnabled
      ? 'توصيل أو استلام'
      : data.settings.deliveryEnabled ? 'توصيل لحد البيت' : 'استلام من المحل',
    ...(wa ? ['طلب واتساب'] : []),
  ]

  return (
    <div dir="rtl" className="storefront min-h-screen bg-white pb-28 text-[#111827]">
      <header className="sticky top-0 z-30 border-b border-[#e5e0d8] bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3">
          {data.settings.image ? (
            <img src={data.settings.image} alt={data.store.name}
              className="size-10 shrink-0 rounded-[10px] bg-white object-contain" />
          ) : (
            <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-[#111827] text-white">
              <Store className="size-5" />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-xl font-black leading-6">{data.store.name}</h1>
            <p className="truncate text-[11px] font-bold text-[#6b7280]">
              {data.settings.tagline || 'ملابس بيتي (حريمي - أطفال - رجالي)'}
            </p>
          </div>
          {wa && (
            <a href={wa} target="_blank" rel="noreferrer" aria-label="واتساب المحل"
              className="grid size-10 shrink-0 place-items-center rounded-full border border-[#e5e0d8] bg-white text-[#15803d]">
              <MessageCircle className="size-5" />
            </a>
          )}
          <button type="button" onClick={openCart} aria-label="فتح السلة"
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-[#111827] px-4 text-[13px] font-black text-white">
            <ShoppingBag className="size-4" /> السلة · {cartCount}
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4">
        <label className="mt-3.5 flex h-12 items-center gap-2 rounded-full border border-[#e5e0d8] bg-white px-4">
          <Search className="size-4 shrink-0 text-[#6b7280]" />
          <input value={query} onChange={e => { setQuery(e.target.value); setPage(1) }}
            placeholder="ابحثي عن ملابس بيتي حريمي أو أطفال أو رجالي…"
            className="min-w-0 flex-1 bg-transparent text-sm font-bold outline-none placeholder:text-[#6b7280]" />
          {query && <button type="button" onClick={() => { setQuery(''); setPage(1) }} aria-label="مسح البحث"><X className="size-4 text-[#6b7280]" /></button>}
        </label>

        <section className="relative mt-3 h-[250px] overflow-hidden rounded-[8px] sm:h-[340px]">
          <img src="/store/hero.webp" alt="" className="h-full w-full object-cover" />
          <div className="absolute inset-0 flex flex-col justify-end bg-gradient-to-t from-black/70 via-black/20 to-transparent p-5 text-white sm:p-8">
            <h2 className="max-w-md text-[25px] sm:max-w-xl font-black leading-snug sm:text-4xl">راحة بسيطة… بشكل عصري</h2>
            <p className="mt-1 max-w-md text-[13px] font-bold text-white/90 sm:text-sm">
              {data.settings.tagline || 'ملابس بيتي (حريمي - أطفال - رجالي)، والدفع عند الاستلام'}
              {data.settings.freeDeliveryAbove > 0 && ` · توصيل مجاني فوق ${formatMoney(data.settings.freeDeliveryAbove)}`}
            </p>
            <a href="#store-products"
              className="mt-3 inline-flex h-10 w-fit items-center rounded-full bg-[#111827] px-5 text-sm font-black text-white">
              تسوقي دلوقتي
            </a>
          </div>
        </section>

        <div className="mt-3.5 flex items-center justify-around gap-2 rounded-2xl bg-[#f3f4f6] px-2 py-3 text-center text-[11.5px] font-black sm:text-[13px]">
          {trustItems.map(item => <span key={item}>{item}</span>)}
        </div>

        {notice && (
          <p className="mt-4 rounded-[8px] border border-[#fde68a] bg-[#fffbeb] p-3 text-center text-sm font-black text-[#92400e]">{notice}</p>
        )}
        {error && !cartOpen && (
          <p className="mt-4 rounded-[8px] bg-[#fef2f2] p-3 text-center text-sm font-black text-[#c0392b]">{error}</p>
        )}
        {placed && (
          <section ref={placedRef} className="mt-4 scroll-mt-24 rounded-[8px] border border-[#bbe6c9] bg-[#e8f7ee] p-5 text-center">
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
          <section className="mt-4 rounded-[8px] border border-[#e5e0d8] bg-white p-8 text-center">
            <Store className="mx-auto size-9 text-[#111827]" />
            <h2 className="mt-2 text-lg font-black">المتجر مقفول مؤقتًا</h2>
            <p className="mt-1 text-sm text-[#6b7280]">ارجع لنا قريب، أو كلمنا واتساب.</p>
          </section>
        ) : (
          <>
            <h2 className="mt-5 text-lg font-black">تصنيفات المحل</h2>
            <div className="mt-2.5 flex gap-2 overflow-x-auto pb-1">
              {['', ...data.categories].map(c => (
                <button key={c || 'all'} type="button" onClick={() => { setCategory(c); setPage(1) }}
                  className={cn('shrink-0 rounded-full border px-4 py-2 text-[13px] font-black',
                    category === c ? 'border-[#111827] bg-[#111827] text-white' : 'border-[#e5e0d8] bg-white text-[#374151]')}>
                  {c || 'الكل'}
                </button>
              ))}
            </div>

            <h2 id="store-products" className="mt-4 scroll-mt-24 text-lg font-black">
              {query.trim() ? 'نتائج البحث' : category || 'منتجات مختارة'}
            </h2>

            {products.length === 0 ? (
              <section className="mt-3 rounded-[8px] border border-dashed border-[#e5e0d8] bg-white p-10 text-center">
                <ShoppingBag className="mx-auto size-9 text-[#6b7280]" />
                <h3 className="mt-2 font-black">مفيش منتجات متاحة دلوقتي</h3>
                <p className="mt-1 text-sm text-[#6b7280]">جرّب تصنيف تاني أو كلمنا واتساب وهنساعدك.</p>
              </section>
            ) : (
              <section className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" aria-label="منتجات المتجر">
                {products.map(product => {
                  const variant = product.variants.find(v => v.id === selected[product.id])
                    ?? product.variants.find(v => v.quantity > 0) ?? product.variants[0]
                  const inCart = cart[variant.id]?.quantity ?? 0
                  const soldOut = variant.quantity <= 0
                  const allSoldOut = product.variants.every(v => v.quantity <= 0)
                  return (
                    <article key={product.id} className="flex flex-col overflow-hidden rounded-[8px] border border-[#e5e0d8] bg-white">
                      <div className="relative">
                        <ProductImage product={product} showBadge className={cn('aspect-[6/5] w-full', allSoldOut && 'opacity-70 grayscale')} />
                        <span className={cn('absolute top-2 start-2 rounded-full px-2.5 py-1 text-[11px] font-black text-white',
                          allSoldOut ? 'bg-[#c0392b]' : soldOut ? 'bg-[#c0392b]'
                            : variant.quantity <= 3 ? 'bg-[#b45309]' : 'bg-[#2e7d52]')}>
                          {soldOut ? 'نفذت' : variant.quantity <= 3 ? `باقي ${variant.quantity} بس` : 'متاح'}
                        </span>
                      </div>
                      <div className="flex flex-1 flex-col p-3">
                        <span className="text-[11px] font-bold text-[#6b7280]">{product.category}</span>
                        <h3 className="mt-0.5 line-clamp-2 min-h-10 text-[14.5px] font-black leading-5">{product.name}</h3>
                        {product.variants.length > 1 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {product.variants.map(v => (
                              <button key={v.id} type="button" onClick={() => setSelected(prev => ({ ...prev, [product.id]: v.id }))}
                                aria-label={v.quantity <= 0 ? `${variantLabel(v)} — نفذت` : variantLabel(v)}
                                className={cn('rounded-full border px-2 py-1 text-[11px] font-black',
                                  variant.id === v.id ? 'border-[#111827] bg-[#111827] text-white' : 'border-[#e5e0d8] text-[#6b7280]',
                                  v.quantity <= 0 && 'line-through opacity-60')}>
                                {variantLabel(v)}{v.quantity <= 0 ? ' · نفذت' : ''}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="mt-auto pt-2">
                          <b className="text-[15px] font-black text-[#111827]">{formatMoney(variant.price)}</b>
                          <button type="button" onClick={() => addToCart(product)} disabled={soldOut}
                            aria-label={soldOut ? `${product.name} — نفذت ومش متاحة للطلب` : `أضف ${product.name} للسلة`}
                            className={cn('mt-2 flex h-11 w-full items-center justify-center gap-1.5 rounded-xl text-sm font-black text-white',
                              soldOut ? 'cursor-not-allowed bg-[#9ca3af]' : 'bg-[#111827]')}>
                            {soldOut ? 'نفذت' : <><Plus className="size-4" /> {inCart ? `في السلة (${inCart}) — زوّد` : 'أضف للسلة'}</>}
                          </button>
                        </div>
                      </div>
                    </article>
                  )
                })}
              </section>
            )}
            {data.hasMore && (
              <div className="mt-4 text-center">
                <p className="mb-2 text-xs font-bold text-[#6b7280]">ظاهر {products.length} من {data.total ?? products.length} منتج</p>
                <button type="button" disabled={loadingMore}
                  onClick={() => { setLoadingMore(true); setPage(pg => pg + 1) }}
                  className="h-11 rounded-full border border-[#e5e0d8] bg-white px-6 text-sm font-black text-[#111827] disabled:opacity-50">
                  {loadingMore ? 'بنحمّل…' : 'عرض منتجات أكتر'}
                </button>
              </div>
            )}
            <p className="mt-4 text-center text-[11.5px] font-bold text-[#6b7280]">
              الصور العامة توضيحية — صورة المنتج الحقيقية تحل محلها عند رفعها
            </p>
          </>
        )}
      </main>

      <footer className="mt-8 bg-[#f3f4f6] px-4 pb-32 pt-6 text-[13px] font-bold leading-8 text-[#374151]">
        <div className="mx-auto max-w-6xl">
          <b className="text-base font-black text-[#111827]">{data.store.name}</b>
          {data.store.address && (
            <div className="flex items-center gap-1.5"><MapPin className="size-4 shrink-0" />{data.store.address}</div>
          )}
          {(data.settings.whatsapp || data.store.phone) && (
            <div className="flex items-center gap-1.5">
              <Phone className="size-4 shrink-0" />
              واتساب: <span dir="ltr">{data.settings.whatsapp || data.store.phone}</span>
            </div>
          )}
          <div className="text-[11px] text-[#6b7280]">متجر {data.store.name} الإلكتروني · شغال بنظام كيان</div>
        </div>
      </footer>

      {cartCount > 0 && !cartOpen && (
        <button type="button" onClick={openCart}
          className="fixed inset-x-3.5 bottom-3.5 z-40 flex h-14 items-center justify-between rounded-2xl bg-[#111827] px-5 font-black text-white shadow-[0_10px_30px_rgba(0,0,0,0.25)] sm:inset-x-auto sm:start-1/2 sm:w-[480px] sm:-translate-x-1/2">
          <span>إتمام الطلب</span>
          <span className="text-sm">{cartCount} منتج في السلة · {formatMoney(totals.subtotal)}</span>
        </button>
      )}

      {cartOpen && (
        <div className="fixed inset-0 z-50 bg-black/50" role="dialog" aria-modal="true" aria-label="سلة التسوق">
          <div className="absolute inset-x-0 bottom-0 max-h-[92dvh] overflow-y-auto rounded-t-[2rem] bg-white p-5 sm:inset-x-auto sm:start-1/2 sm:w-[560px] sm:-translate-x-1/2">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-black">سلة التسوق</h2>
              <button type="button" onClick={() => setCartOpen(false)} aria-label="قفل السلة" className="grid size-9 place-items-center rounded-full bg-[#f3f4f6]"><X className="size-5" /></button>
            </div>

            {cartLines.length === 0 ? (
              <p className="py-10 text-center text-sm font-bold text-[#6b7280]">السلة فاضية، ضيف منتجات الأول.</p>
            ) : (
              <>
                <div className="mt-3 space-y-2">
                  {cartLines.map(line => (
                    <div key={line.variant.id} className="flex items-center gap-3 rounded-[8px] border border-[#e5e0d8] p-3">
                      <ProductImage product={line.product} className="size-14 shrink-0 rounded-[8px]" />
                      <div className="min-w-0 flex-1">
                        <div className="line-clamp-2 break-words text-sm font-black leading-5">{line.product.name}</div>
                        <div className="text-[11px] font-bold text-[#6b7280]">{variantLabel(line.variant)} · {formatMoney(line.variant.price)}</div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button type="button" aria-label="نقص الكمية" onClick={() => setQty(line.variant.id, line.quantity - 1)} className="grid size-10 place-items-center rounded-full bg-[#f3f4f6]"><Minus className="size-4" /></button>
                        <b className="min-w-7 text-center">{line.quantity}</b>
                        <button type="button" aria-label="زوّد الكمية" onClick={() => setQty(line.variant.id, line.quantity + 1)} className="grid size-10 place-items-center rounded-full bg-[#111827] text-white"><Plus className="size-4" /></button>
                      </div>
                      <b className="min-w-16 text-end text-sm">{formatMoney(line.variant.price * line.quantity)}</b>
                      <button type="button" aria-label="احذف من السلة" onClick={() => setQty(line.variant.id, 0)} className="grid size-10 shrink-0 place-items-center text-[#c0392b]"><Trash2 className="size-4" /></button>
                    </div>
                  ))}
                </div>

                <div className="mt-4 grid grid-cols-2 gap-2">
                  <button type="button" disabled={!data.settings.deliveryEnabled} onClick={() => setFulfillment('delivery')}
                    className={cn('flex h-12 items-center justify-center gap-2 rounded-xl border text-sm font-black disabled:opacity-40',
                      fulfillment === 'delivery' ? 'border-[#111827] bg-[#111827] text-white' : 'border-[#e5e0d8] text-[#6b7280]')}>
                    <Truck className="size-4" /> توصيل
                  </button>
                  <button type="button" disabled={!data.settings.pickupEnabled} onClick={() => setFulfillment('pickup')}
                    className={cn('flex h-12 items-center justify-center gap-2 rounded-xl border text-sm font-black disabled:opacity-40',
                      fulfillment === 'pickup' ? 'border-[#111827] bg-[#111827] text-white' : 'border-[#e5e0d8] text-[#6b7280]')}>
                    <Store className="size-4" /> استلام من المحل
                  </button>
                </div>

                {fulfillment === 'pickup' && (data.branches?.length ?? 0) > 1 && (
                  <label className="mt-3 grid gap-1 text-[12px] font-black text-[#374151]">
                    فرع الاستلام
                    <select value={pickupBranchId} onChange={e => setPickupBranchId(e.target.value)}
                      className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]">
                      {data.branches!.map(b => (
                        <option key={b.id} value={b.id}>{b.name}{b.address ? ` — ${b.address}` : ''}</option>
                      ))}
                    </select>
                  </label>
                )}
                {fulfillment === 'pickup' && data.branches?.length === 1 && (
                  <p className="mt-3 rounded-[8px] bg-[#f3f4f6] p-3 text-center text-sm font-black text-[#374151]">
                    الاستلام من فرع {data.branches[0].name}{data.branches[0].address ? ` — ${data.branches[0].address}` : ''}
                  </p>
                )}
                <div className="mt-3 grid gap-2">
                  <input value={form.website} onChange={e => setForm({ ...form, website: e.target.value })}
                    tabIndex={-1} autoComplete="off" aria-hidden="true"
                    className="absolute -left-[9999px] h-px w-px opacity-0" />
                  <input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="اسمك *"
                    className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]" />
                  <input value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} placeholder="رقم التليفون (واتساب) *" inputMode="tel" dir="ltr"
                    className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-end text-sm font-bold outline-none focus:border-[#111827]" />
                  {fulfillment === 'delivery' && (
                    <>
                      <input value={form.city} onChange={e => setForm({ ...form, city: e.target.value })} placeholder="المدينة / المنطقة"
                        className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]" />
                      <input value={form.address} onChange={e => setForm({ ...form, address: e.target.value })} placeholder="العنوان بالتفصيل *"
                        className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]" />
                    </>
                  )}
                  <input value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} placeholder="ملاحظات (اختياري)"
                    className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]" />
                </div>

                <dl className="mt-4 space-y-1.5 rounded-[8px] bg-[#f3f4f6] p-4 text-sm font-bold">
                  <div className="flex justify-between"><dt className="text-[#6b7280]">المنتجات</dt><dd>{formatMoney(totals.subtotal)}</dd></div>
                  <div className="flex justify-between"><dt className="text-[#6b7280]">التوصيل</dt><dd>{fulfillment === 'pickup' ? 'استلام من المحل' : totals.deliveryFee > 0 ? formatMoney(totals.deliveryFee) : deliveryFeeUnknown ? 'يُحسب عند التأكيد' : 'مجاني'}</dd></div>
                  <div className="flex justify-between border-t border-dashed border-[#e5e0d8] pt-2 text-base font-black"><dt>الإجمالي عند الاستلام</dt><dd>{formatMoney(totals.total)}{deliveryFeeUnknown ? ' + التوصيل' : ''}</dd></div>
                </dl>

                {error && <p className="mt-3 rounded-[8px] bg-[#fef2f2] p-3 text-center text-sm font-black text-[#c0392b]">{error}</p>}
                <button type="button" onClick={placeOrder} disabled={placing}
                  className="mt-3 flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-[#111827] font-black text-white disabled:opacity-50">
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
