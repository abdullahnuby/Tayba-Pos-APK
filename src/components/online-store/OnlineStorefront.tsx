'use client'

import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight, CheckCircle2, MapPin, MessageCircle, Minus, Phone, Plus, Search,
  ShoppingBag, Store, Trash2, Truck, X,
} from 'lucide-react'
import { formatMoney } from '@/lib/format'
import {
  arabicIncludes, availabilityCap, cartFingerprint, cartTotals, clampCartLine,
  isDeliveryFeeUnknown, orderWhatsappText,
  parseOnlineStoreSettings, reconcileCart, resolveOrderKey, validateCheckout, whatsappLink,
  type OnlineStoreSettings, type SavedOrderKey,
} from '@/lib/online-store'
import { cn } from '@/lib/utils'
import { ProductImage } from './ProductImage'

interface ShopVariant { id: string; size: string | null; color: string | null; price: number; inStock: boolean; availability: 'in_stock' | 'low' | 'out' }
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
  branches?: { key: string; name: string; address: string | null }[]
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
  const [openProductId, setOpenProductId] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('product'))
  const [detailQty, setDetailQty] = useState(1)
  const [sort, setSort] = useState<'featured' | 'price-asc' | 'price-desc' | 'name'>('featured')
  const [onlyAvailable, setOnlyAvailable] = useState(false)
  const [cart, setCart] = useState<Record<string, CartEntry>>({})
  const [cartOpen, setCartOpen] = useState(false)
  const [fulfillment, setFulfillment] = useState<'delivery' | 'pickup'>('delivery')
  const [form, setForm] = useState({ name: '', phone: '', city: '', address: '', notes: '', website: '' })
  const [pickupBranchKey, setPickupBranchKey] = useState('')
  const [notice, setNotice] = useState('')
  const restoredRef = useRef(false)
  const [placing, setPlacing] = useState(false)
  const placedRef = useRef<HTMLElement | null>(null)
  const cartPanelRef = useRef<HTMLDivElement | null>(null)
  const cartOpenerRef = useRef<HTMLElement | null>(null)
  const cartStorageKey = `kayan-shop-cart:${slug}`
  const [placed, setPlaced] = useState<{ orderNo: string; total: number; whatsappText: string; deliveryFeeUnknown: boolean } | null>(null)
  // Checkout idempotency key persisted WITH the cart and bound to its
  // fingerprint: a reload after a lost response reuses it (no duplicate
  // order / double stock reservation); changing the cart rotates it.
  const [orderKey, setOrderKey] = useState<SavedOrderKey>(() =>
    ({ key: crypto.randomUUID(), fingerprint: '' }))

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
    const available = new Map([...byVariant.entries()].map(([id, x]) => [id, availabilityCap(x.variant.availability)]))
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
        if (j.branches?.length) setPickupBranchKey(j.branches[0].key)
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
            if (saved?.pickupBranchKey && j.branches?.some(b => b.key === saved.pickupBranchKey))
              setPickupBranchKey(saved.pickupBranchKey)
            if (saved?.orderKey?.key && typeof saved.orderKey.fingerprint === 'string')
              setOrderKey(saved.orderKey)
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
      const fingerprint = cartFingerprint(lines, fulfillment, pickupBranchKey, form)
      const bound = resolveOrderKey(orderKey, fingerprint, () => crypto.randomUUID())
      if (bound.key !== orderKey.key || bound.fingerprint !== orderKey.fingerprint)
        setOrderKey(bound)
      localStorage.setItem(cartStorageKey, JSON.stringify({
        lines, entries: Object.values(cart),
        form: savedForm, fulfillment, pickupBranchKey, orderKey: bound,
      }))
    } catch { /* storage full/blocked — cart still works in memory */ }
  }, [cart, form, fulfillment, pickupBranchKey, data, cartStorageKey, orderKey])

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


  function openProduct(product: ShopProduct) {
    setOpenProductId(product.id)
    setDetailQty(1)
    const url = new URL(window.location.href)
    url.searchParams.set('product', product.id)
    window.history.pushState({ product: product.id }, '', url)
    document.title = `${product.name} — ${data?.store.name ?? 'المتجر'}`
    window.scrollTo({ top: 0 })
  }
  function closeProduct() {
    setOpenProductId(null)
    const url = new URL(window.location.href)
    url.searchParams.delete('product')
    window.history.pushState({}, '', url)
    if (data) document.title = `${data.store.name} — متجر إلكتروني`
    window.scrollTo({ top: 0 })
  }
  useEffect(() => {
    const onPop = () => setOpenProductId(new URLSearchParams(window.location.search).get('product'))
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function openCart() {
    cartOpenerRef.current = document.activeElement as HTMLElement | null
    setCartOpen(true)
    void refreshCatalog()
  }

  // Cart dialog: initial focus inside, Escape closes, Tab stays trapped,
  // and focus returns to the button that opened it.
  useEffect(() => {
    if (!cartOpen) return
    const panel = cartPanelRef.current
    const focusables = () => panel
      ? [...panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([tabindex="-1"]), select, a[href]')]
          .filter(el => el.offsetParent !== null)
      : []
    ;(focusables()[0] ?? panel)?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); setCartOpen(false); return }
      if (e.key !== 'Tab') return
      const items = focusables()
      if (!items.length) return
      const first = items[0], last = items[items.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
      cartOpenerRef.current?.focus?.()
    }
  }, [cartOpen])

  const allProducts = data?.products ?? []
  const openProductData = openProductId ? allProducts.find(p => p.id === openProductId) ?? null : null
  const products = allProducts
    .filter(p => !onlyAvailable || p.variants.some(v => v.inStock))
    .slice()
    .sort((a, b) => {
      const price = (p: ShopProduct) => Math.min(...p.variants.map(v => v.price))
      if (sort === 'price-asc') return price(a) - price(b)
      if (sort === 'price-desc') return price(b) - price(a)
      if (sort === 'name') return a.name.localeCompare(b.name, 'ar')
      return 0
    })

  const cartLines = Object.values(cart)
  const settings = data?.settings
  const totals = settings
    ? cartTotals(cartLines.map(l => ({ variantId: l.variant.id, quantity: l.quantity, unitPrice: l.variant.price })), fulfillment, settings)
    : { subtotal: 0, deliveryFee: 0, taxAmount: 0, total: 0 }
  const cartCount = cartLines.reduce((sum, l) => sum + l.quantity, 0)
  const deliveryFeeUnknown = settings
    ? isDeliveryFeeUnknown(totals.subtotal, fulfillment, settings) : false

  function addToCart(product: ShopProduct, amount = 1) {
    const variant = product.variants.find(v => v.id === selected[product.id])
      ?? product.variants.find(v => v.inStock) ?? product.variants[0]
    if (!variant || !variant.inStock) return
    setCart(prev => {
      const current = prev[variant.id]
      const quantity = Math.min(availabilityCap(variant.availability), (current?.quantity ?? 0) + amount)
      return { ...prev, [variant.id]: { product, variant, quantity } }
    })
  }
  function setQty(variantId: string, quantity: number) {
    setCart(prev => {
      const entry = prev[variantId]
      if (!entry) return prev
      if (quantity <= 0) { const next = { ...prev }; delete next[variantId]; return next }
      return { ...prev, [variantId]: { ...entry, quantity: Math.min(availabilityCap(entry.variant.availability), quantity) } }
    })
  }

  async function placeOrder() {
    if (!data || placing) return
    const lines = cartLines.map(l => ({ variantId: l.variant.id, quantity: l.quantity, unitPrice: l.variant.price }))
    const invalid = validateCheckout({ ...form, fulfillment, pickupBranchKey, lines }, data.settings)
    if (invalid) { setError(invalid); return }
    setPlacing(true); setError('')
    let stockCorrected = false
    try {
      const r = await fetch(`/api/shop/${slug}/orders`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerName: form.name, customerPhone: form.phone, fulfillment,
          pickupBranchKey: fulfillment === 'pickup' ? pickupBranchKey || undefined : undefined,
          website: form.website,
          city: form.city, address: form.address, notes: form.notes,
          // The prices/total the buyer just saw: the server refuses with
          // PRICE_CHANGED if they moved, instead of silently charging more.
          items: lines.map(({ variantId, quantity, unitPrice }) =>
            ({ variantId, quantity, expectedUnitPrice: unitPrice })),
          expectedTotal: totals.total,
          idempotencyKey: resolveOrderKey(orderKey,
            cartFingerprint(lines, fulfillment, pickupBranchKey, form),
            () => orderKey.key).key,
        }),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok && j?.code === 'INSUFFICIENT_STOCK' && j?.variantId) {
        // Correct the cart to what is actually available (clamp/drop the
        // line) so the next submit is not the same doomed quantity.
        const corrected = clampCartLine(
          cartLines.map(l => ({ variantId: l.variant.id, quantity: l.quantity })),
          j.variantId, Number(j.available) || 0)
        if (corrected.changed) {
          setCart(prev => {
            const next = { ...prev }
            const line = corrected.lines.find(l => l.variantId === j.variantId)
            if (!line) delete next[j.variantId]
            else if (next[j.variantId]) next[j.variantId] = { ...next[j.variantId], quantity: line.quantity }
            return next
          })
          setNotice('حدّثنا كمية الصنف في سلتك حسب المخزون المتاح — راجع السلة وأكّد الطلب تاني.')
        }
        stockCorrected = true
        throw new Error(j?.error || 'المخزون لا يكفي')
      }
      if (!r.ok && j?.code === 'PRICE_CHANGED') {
        // Refresh below pulls the new prices/fees into the cart; the
        // buyer reviews the new total and confirms again explicitly.
        setNotice('الأسعار أو رسوم التوصيل اتغيرت وانت بتطلب — حدّثنا سلتك بالإجمالي الجديد، راجعه وأكّد الطلب تاني.')
        throw new Error(j?.error || 'الأسعار اتغيرت — راجع الإجمالي الجديد')
      }
      if (!r.ok || j?.status === 'cancelled' || j?.status === 'returned') {
        // Cancelled order under the same key: rotate so the next submit
        // is a genuinely new order, never a phantom success.
        if (j?.code === 'ORDER_CANCELLED' || j?.status === 'cancelled' || j?.status === 'returned')
          setOrderKey({ key: crypto.randomUUID(), fingerprint: '' })
        throw new Error(j?.error || 'الطلب السابق اتلغى — ابعت طلبًا جديدًا')
      }
      setPlaced({
        orderNo: j.orderNo, total: Number(j.total), deliveryFeeUnknown,
        whatsappText: orderWhatsappText({
          orderNo: j.orderNo, total: Number(j.total),
          customerName: form.name, customerPhone: form.phone, fulfillment,
          city: form.city, address: form.address, notes: form.notes, deliveryFeeUnknown,
          // Server-confirmed lines, not the cart snapshot: their prices
          // always add up to the server total in the WhatsApp message.
          lines: Array.isArray(j.items) && j.items.length
            ? j.items.map((i: any) => ({
                name: i.productName,
                variant: [i.size, i.color].filter(Boolean).join(' · ') || undefined,
                quantity: i.quantity, unitPrice: i.unitPrice,
              }))
            : cartLines.map(l => ({
                name: l.product.name, variant: variantLabel(l.variant),
                quantity: l.quantity, unitPrice: l.variant.price,
              })),
        }),
      })
      setCart({}); setCartOpen(false); setNotice(''); setOpenProductId(null)
      try { const u = new URL(window.location.href); u.searchParams.delete('product'); window.history.replaceState({}, '', u) } catch { /* ignore */ }
      try { localStorage.removeItem(cartStorageKey) } catch { /* ignore */ }
      setOrderKey({ key: crypto.randomUUID(), fingerprint: '' })
      // Make sure the success banner is actually seen.
      requestAnimationFrame(() =>
        placedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر إرسال الطلب')
      // Stock moved under us: refresh + clamp the cart so retry can
      // succeed — unless the INSUFFICIENT_STOCK correction above already
      // clamped it (refreshing from the stale cart would undo that).
      if (!stockCorrected) await refreshCatalog()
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
            <img src={data.settings.image} alt={`لوجو ${data.store.name}`}
              className="size-12 shrink-0 rounded-full bg-white object-cover ring-1 ring-[#e5e0d8]" />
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
              className="grid size-11 shrink-0 place-items-center rounded-full border border-[#e5e0d8] bg-white text-[#15803d]">
              <MessageCircle className="size-5" />
            </a>
          )}
          <button type="button" onClick={openCart} aria-label="فتح السلة"
            className="flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-[#111827] px-4 text-[13px] font-black text-white">
            <ShoppingBag className="size-4" /> السلة · {cartCount}
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4">
        {openProductId && !openProductData && data.open && (
          <section className="mt-6 rounded-[8px] border border-[#e5e0d8] bg-white p-8 text-center">
            <h2 className="text-lg font-black">المنتج ده مش ظاهر في القائمة الحالية</h2>
            <p className="mt-1 text-sm font-bold text-[#6b7280]">ممكن يكون نفذ أو اتشال من المتجر.</p>
            <button type="button" onClick={closeProduct} className="mt-4 h-11 rounded-full bg-[#111827] px-6 text-sm font-black text-white">رجوع للمنتجات</button>
          </section>
        )}
        {openProductData ? (() => {
          const product = openProductData
          const variant = product.variants.find(v => v.id === selected[product.id])
            ?? product.variants.find(v => v.inStock) ?? product.variants[0]
          const soldOut = !variant.inStock
          const inCart = cart[variant.id]?.quantity ?? 0
          const related = allProducts.filter(p => p.id !== product.id && p.category === product.category).slice(0, 4)
          const productWa = whatsappLink(data.settings.whatsapp || data.store.phone || '',
            `أهلًا ${data.store.name}، عندي استفسار عن منتج: ${product.name}${variantLabel(variant) !== 'قطعة' ? ` (${variantLabel(variant)})` : ''} — ${formatMoney(variant.price)}`)
          return (
            <article className="mt-4">
              <button type="button" onClick={closeProduct}
                className="flex h-11 items-center gap-1.5 rounded-full border border-[#e5e0d8] bg-white px-4 text-sm font-black">
                <ArrowRight className="size-4" /> رجوع للمنتجات
              </button>
              <div className="mt-3 grid gap-5 rounded-[12px] border border-[#e5e0d8] bg-white p-4 sm:p-6 lg:grid-cols-2">
                <div className="relative overflow-hidden rounded-[10px]">
                  <ProductImage product={product} showBadge className="aspect-square w-full" />
                  <span className={cn('absolute top-3 start-3 rounded-full px-3 py-1 text-xs font-black text-white',
                    soldOut ? 'bg-[#b91c1c]' : variant.availability === 'low' ? 'bg-[#b45309]' : 'bg-[#2e7d52]')}>
                    {soldOut ? 'نفذت' : variant.availability === 'low' ? 'باقي كمية قليلة' : 'متاح'}
                  </span>
                </div>
                <div className="flex flex-col">
                  <span className="text-xs font-black text-[#6b7280]">{product.category}{product.brand ? ` · ${product.brand}` : ''}</span>
                  <h2 className="mt-1 text-2xl font-black leading-snug sm:text-3xl">{product.name}</h2>
                  <b className="mt-3 text-3xl font-black">{formatMoney(variant.price)}</b>
                  {product.description && (
                    <p className="mt-3 whitespace-pre-line text-sm font-bold leading-7 text-[#374151]">{product.description}</p>
                  )}
                  {product.variants.length > 1 && (
                    <div className="mt-5">
                      <h3 className="text-sm font-black">اختاري المقاس / اللون</h3>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {product.variants.map(v => (
                          <button key={v.id} type="button" onClick={() => setSelected(prev => ({ ...prev, [product.id]: v.id }))}
                            aria-label={!v.inStock ? `${variantLabel(v)} — نفذت` : variantLabel(v)}
                            className={cn('flex min-h-11 items-center rounded-full border px-4 py-2 text-[13px] font-black',
                              variant.id === v.id ? 'border-[#111827] bg-[#111827] text-white' : 'border-[#e5e0d8] text-[#4b5563]',
                              !v.inStock && 'line-through')}>
                            {variantLabel(v)}{!v.inStock ? ' · نفذت' : ''}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="mt-6 flex items-center gap-3">
                    <span className="text-sm font-black">الكمية</span>
                    <div className="flex items-center gap-1">
                      <button type="button" aria-label="نقص الكمية" onClick={() => setDetailQty(q => Math.max(1, q - 1))}
                        className="grid size-11 place-items-center rounded-full bg-[#f3f4f6]"><Minus className="size-4" /></button>
                      <b className="min-w-8 text-center">{detailQty}</b>
                      <button type="button" aria-label="زوّد الكمية" onClick={() => setDetailQty(q => Math.min(availabilityCap(variant.availability), q + 1))}
                        className="grid size-11 place-items-center rounded-full bg-[#111827] text-white"><Plus className="size-4" /></button>
                    </div>
                  </div>
                  <button type="button" disabled={soldOut} onClick={() => addToCart(product, detailQty)}
                    aria-label={soldOut ? `${product.name} — نفذت ومش متاحة للطلب` : `أضف ${product.name} للسلة`}
                    className={cn('mt-4 flex h-14 w-full items-center justify-center gap-2 rounded-2xl text-base font-black text-white',
                      soldOut ? 'cursor-not-allowed bg-[#6b7280]' : 'bg-[#111827]')}>
                    {soldOut ? 'نفذت' : <><Plus className="size-5" /> {inCart ? `في السلة (${inCart}) — زوّد ${detailQty}` : 'أضف للسلة'}</>}
                  </button>
                  {productWa && (
                    <a href={productWa} target="_blank" rel="noreferrer"
                      className="mt-2.5 flex h-12 w-full items-center justify-center gap-2 rounded-2xl border border-[#bbe6c9] bg-[#e8f7ee] text-sm font-black text-[#15803d]">
                      <MessageCircle className="size-4" /> اسألي عن المنتج واتساب
                    </a>
                  )}
                  <ul className="mt-5 space-y-1.5 text-[13px] font-bold text-[#374151]">
                    <li>الدفع عند الاستلام</li>
                    <li>{data.settings.deliveryEnabled && data.settings.pickupEnabled ? 'توصيل أو استلام من المحل' : data.settings.deliveryEnabled ? 'توصيل لحد البيت' : 'استلام من المحل'}</li>
                    {data.settings.freeDeliveryAbove > 0 && <li>توصيل مجاني فوق {formatMoney(data.settings.freeDeliveryAbove)}</li>}
                  </ul>
                </div>
              </div>
              {related.length > 0 && (
                <>
                  <h3 className="mt-6 text-lg font-black">منتجات من نفس التصنيف</h3>
                  <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                    {related.map(p => {
                      const v = p.variants.find(x => x.inStock) ?? p.variants[0]
                      return (
                        <button key={p.id} type="button" onClick={() => openProduct(p)}
                          className="overflow-hidden rounded-[8px] border border-[#e5e0d8] bg-white text-start">
                          <ProductImage product={p} className="aspect-[6/5] w-full" />
                          <span className="block p-3">
                            <span className="line-clamp-2 min-h-10 text-[13.5px] font-black leading-5">{p.name}</span>
                            <b className="mt-1 block text-sm font-black">{formatMoney(v.price)}</b>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </>
              )}
            </article>
          )
        })() : (<>
        <label className="mt-3.5 flex h-12 items-center gap-2 rounded-full border border-[#e5e0d8] bg-white px-4">
          <Search className="size-4 shrink-0 text-[#6b7280]" />
          <input value={query} onChange={e => { setQuery(e.target.value); setPage(1) }}
            aria-label="ابحثي في منتجات المتجر"
            placeholder="ابحثي عن ملابس بيتي حريمي أو أطفال أو رجالي…"
            className="min-w-0 flex-1 bg-transparent text-sm font-bold outline-none placeholder:text-[#6b7280]" />
          {query && <button type="button" onClick={() => { setQuery(''); setPage(1) }} aria-label="مسح البحث" className="grid size-9 shrink-0 place-items-center"><X className="size-4 text-[#6b7280]" /></button>}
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
              className="mt-3 inline-flex h-11 w-fit items-center rounded-full bg-[#111827] px-5 text-sm font-black text-white">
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
                  className={cn('flex min-h-10 shrink-0 items-center rounded-full border px-4 py-2 text-[13px] font-black',
                    category === c ? 'border-[#111827] bg-[#111827] text-white' : 'border-[#e5e0d8] bg-white text-[#374151]')}>
                  {c || 'الكل'}
                </button>
              ))}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <h2 id="store-products" className="scroll-mt-24 text-lg font-black">
                {query.trim() ? 'نتائج البحث' : category || 'منتجات مختارة'}
              </h2>
              <span className="text-xs font-black text-[#6b7280]">{products.length} منتج</span>
              <span className="flex-1" />
              <button type="button" onClick={() => setOnlyAvailable(v => !v)} aria-pressed={onlyAvailable}
                className={cn('flex h-10 items-center rounded-full border px-3.5 text-[12.5px] font-black',
                  onlyAvailable ? 'border-[#111827] bg-[#111827] text-white' : 'border-[#e5e0d8] bg-white text-[#374151]')}>
                المتاح بس
              </button>
              <label className="flex h-10 items-center gap-1.5 rounded-full border border-[#e5e0d8] bg-white px-3.5 text-[12.5px] font-black text-[#374151]">
                ترتيب
                <select value={sort} onChange={e => setSort(e.target.value as typeof sort)} aria-label="ترتيب المنتجات"
                  className="bg-transparent font-black outline-none">
                  <option value="featured">المختارة</option>
                  <option value="price-asc">السعر: من الأقل</option>
                  <option value="price-desc">السعر: من الأعلى</option>
                  <option value="name">الاسم</option>
                </select>
              </label>
            </div>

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
                    ?? product.variants.find(v => v.inStock) ?? product.variants[0]
                  const inCart = cart[variant.id]?.quantity ?? 0
                  const soldOut = !variant.inStock
                  const allSoldOut = product.variants.every(v => !v.inStock)
                  return (
                    <article key={product.id} className="flex flex-col overflow-hidden rounded-[8px] border border-[#e5e0d8] bg-white transition hover:shadow-[0_8px_24px_rgba(0,0,0,0.08)]">
                      <div className="relative">
                        <button type="button" onClick={() => openProduct(product)} aria-label={`افتح صفحة ${product.name}`}
                          className="block w-full cursor-pointer">
                          <ProductImage product={product} showBadge className={cn('aspect-[6/5] w-full', allSoldOut && 'opacity-70 grayscale')} />
                        </button>
                        <span className={cn('absolute top-2 start-2 rounded-full px-2.5 py-1 text-[11px] font-black text-white',
                          allSoldOut ? 'bg-[#b91c1c]' : soldOut ? 'bg-[#b91c1c]'
                            : variant.availability === 'low' ? 'bg-[#b45309]' : 'bg-[#2e7d52]')}>
                          {soldOut ? 'نفذت' : variant.availability === 'low' ? 'باقي كمية قليلة' : 'متاح'}
                        </span>
                      </div>
                      <div className="flex flex-1 flex-col p-3">
                        <span className="text-[11px] font-bold text-[#6b7280]">{product.category}</span>
                        <button type="button" onClick={() => openProduct(product)} className="text-start">
                          <h3 className="mt-0.5 line-clamp-2 min-h-10 text-[14.5px] font-black leading-5">{product.name}</h3>
                        </button>
                        {product.variants.length > 1 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {product.variants.map(v => (
                              <button key={v.id} type="button" onClick={() => setSelected(prev => ({ ...prev, [product.id]: v.id }))}
                                aria-label={!v.inStock ? `${variantLabel(v)} — نفذت` : variantLabel(v)}
                                className={cn('flex min-h-9 items-center rounded-full border px-3 py-1 text-[11.5px] font-black',
                                  variant.id === v.id ? 'border-[#111827] bg-[#111827] text-white' : 'border-[#e5e0d8] text-[#4b5563]',
                                  !v.inStock && 'line-through')}>
                                {variantLabel(v)}{!v.inStock ? ' · نفذت' : ''}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="mt-auto pt-2">
                          <b className="text-[15px] font-black text-[#111827]">{formatMoney(variant.price)}</b>
                          <button type="button" onClick={() => addToCart(product)} disabled={soldOut}
                            aria-label={soldOut ? `${product.name} — نفذت ومش متاحة للطلب` : `أضف ${product.name} للسلة`}
                            className={cn('mt-2 flex h-11 w-full items-center justify-center gap-1.5 rounded-xl text-sm font-black text-white',
                              soldOut ? 'cursor-not-allowed bg-[#6b7280]' : 'bg-[#111827]')}>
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
        </>)}
      </main>

      <footer className="mt-8 bg-[#f3f4f6] px-4 pb-32 pt-6 text-[13px] font-bold leading-8 text-[#374151]">
        <div className="mx-auto max-w-6xl">
          <div className="flex items-center gap-2.5">
            {data.settings.image && (
              <img src={data.settings.image} alt={`لوجو ${data.store.name}`}
                className="size-11 rounded-full bg-white object-cover ring-1 ring-[#e5e0d8]" />
            )}
            <b className="text-base font-black text-[#111827]">{data.store.name}</b>
          </div>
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
          className="fixed inset-x-3.5 bottom-3.5 z-40 flex h-14 items-center justify-between rounded-2xl bg-[#111827] px-5 font-black text-white shadow-[0_10px_30px_rgba(0,0,0,0.25)] sm:inset-x-auto sm:left-1/2 sm:w-[480px] sm:max-w-[calc(100vw-2rem)] sm:-translate-x-1/2">
          <span>إتمام الطلب</span>
          <span className="text-sm">{cartCount} منتج في السلة · {formatMoney(totals.subtotal)}</span>
        </button>
      )}

      {cartOpen && (
        <div className="fixed inset-0 z-50 bg-black/50" role="dialog" aria-modal="true" aria-labelledby="kayan-cart-title"
          onClick={e => { if (e.target === e.currentTarget) setCartOpen(false) }}>
          <div ref={cartPanelRef} tabIndex={-1} className="absolute inset-x-0 bottom-0 max-h-[92dvh] overflow-y-auto rounded-t-[2rem] bg-white p-5 outline-none sm:inset-x-auto sm:left-1/2 sm:w-[560px] sm:max-w-[calc(100vw-2rem)] sm:-translate-x-1/2">
            <div className="flex items-center justify-between">
              <h2 id="kayan-cart-title" className="text-lg font-black">سلة التسوق</h2>
              <button type="button" onClick={() => setCartOpen(false)} aria-label="قفل السلة" className="grid size-11 shrink-0 place-items-center rounded-full bg-[#f3f4f6]"><X className="size-5" /></button>
            </div>

            {cartLines.length === 0 ? (
              <p className="py-10 text-center text-sm font-bold text-[#6b7280]">السلة فاضية، ضيف منتجات الأول.</p>
            ) : (
              <>
                <div className="mt-3 space-y-2">
                  {cartLines.map(line => (
                    <div key={line.variant.id} className="grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 rounded-[8px] border border-[#e5e0d8] p-3 sm:flex sm:flex-wrap">
                      <ProductImage product={line.product} className="size-14 shrink-0 rounded-[8px]" />
                      <div className="min-w-0 flex-1">
                        <div className="line-clamp-2 break-words text-sm font-black leading-5">{line.product.name}</div>
                        <div className="text-[11px] font-bold text-[#6b7280]">{variantLabel(line.variant)} · {formatMoney(line.variant.price)}</div>
                      </div>
                      <div className="col-start-2 flex items-center gap-1 sm:col-auto">
                        <button type="button" aria-label="نقص الكمية" onClick={() => setQty(line.variant.id, line.quantity - 1)} className="grid size-11 place-items-center rounded-full bg-[#f3f4f6]"><Minus className="size-4" /></button>
                        <b className="min-w-7 text-center">{line.quantity}</b>
                        <button type="button" aria-label="زوّد الكمية" onClick={() => setQty(line.variant.id, line.quantity + 1)} className="grid size-11 place-items-center rounded-full bg-[#111827] text-white"><Plus className="size-4" /></button>
                      </div>
                      <b className="col-start-3 row-start-2 ms-auto min-w-16 text-end text-sm sm:row-auto">{formatMoney(line.variant.price * line.quantity)}</b>
                      <button type="button" aria-label="احذف من السلة" onClick={() => setQty(line.variant.id, 0)} className="col-start-3 row-start-1 grid size-11 shrink-0 place-items-center text-[#b91c1c] sm:row-auto"><Trash2 className="size-4" /></button>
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
                    <select value={pickupBranchKey} onChange={e => setPickupBranchKey(e.target.value)}
                      className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]">
                      {data.branches!.map(b => (
                        <option key={b.key} value={b.key}>{b.name}{b.address ? ` — ${b.address}` : ''}</option>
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
                  <label className="grid gap-1 text-[12px] font-black text-[#374151]">اسمك *
                    <input value={form.name} maxLength={120} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="مثال: أم مازن" autoComplete="name" required
                      className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]" />
                  </label>
                  <label className="grid gap-1 text-[12px] font-black text-[#374151]">رقم التليفون (واتساب) *
                    <input value={form.phone} onChange={e => setForm({ ...form, phone: e.target.value })} placeholder="01xxxxxxxxx" inputMode="tel" dir="ltr" autoComplete="tel" required
                      className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-end text-sm font-bold outline-none focus:border-[#111827]" />
                  </label>
                  {fulfillment === 'delivery' && (
                    <>
                      <label className="grid gap-1 text-[12px] font-black text-[#374151]">المدينة / المنطقة
                    <input value={form.city} maxLength={80} onChange={e => setForm({ ...form, city: e.target.value })} placeholder="مثال: الأقصر — الكرنك" autoComplete="address-level2"
                      className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]" />
                  </label>
                      <label className="grid gap-1 text-[12px] font-black text-[#374151]">العنوان بالتفصيل *
                    <input value={form.address} maxLength={300} onChange={e => setForm({ ...form, address: e.target.value })} placeholder="الشارع ورقم العمارة والشقة" autoComplete="street-address" required
                      className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]" />
                  </label>
                    </>
                  )}
                  <label className="grid gap-1 text-[12px] font-black text-[#374151]">ملاحظات (اختياري)
                    <input value={form.notes} maxLength={500} onChange={e => setForm({ ...form, notes: e.target.value })} placeholder="أي تفاصيل تساعدنا في التوصيل"
                      className="box-border h-12 w-full min-w-0 rounded-xl border border-[#e5e0d8] bg-white px-4 text-sm font-bold outline-none focus:border-[#111827]" />
                  </label>
                </div>

                <dl className="mt-4 space-y-1.5 rounded-[8px] bg-[#f3f4f6] p-4 text-sm font-bold">
                  <div className="flex justify-between"><dt className="text-[#6b7280]">المنتجات</dt><dd>{formatMoney(totals.subtotal)}</dd></div>
                  {totals.taxAmount > 0 && (
                    <div className="flex justify-between"><dt className="text-[#6b7280]">ضريبة القيمة المضافة{settings?.vatInclusive ? ' (شاملة الأسعار)' : ''}</dt><dd>{formatMoney(totals.taxAmount)}</dd></div>
                  )}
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
