'use client'

import { Fragment, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Check, ChevronDown, Copy, ExternalLink, Globe, ImagePlus, PackageCheck, Phone, RefreshCw, ShoppingBag } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { LoadMore } from '@/components/load-more'
import { Input } from '@/components/ui/input'
import { formatMoney } from '@/lib/format'
import {
  onlineOrderNextFor, ONLINE_ORDER_STATUS_LABELS, parseOnlineStoreSettings,
  type OnlineOrderStatus,
} from '@/lib/online-store'
import { cn } from '@/lib/utils'
import { hasRealImage, isValidProductImage } from '@/lib/product-images'
import { ProductImage } from '@/components/online-store/ProductImage'
import { PanelCard, StateBadge } from './status-bits'

interface OnlineOrder {
  id: string; orderNo: string; status: OnlineOrderStatus; fulfillment: 'delivery' | 'pickup'
  customerName: string; customerPhone: string; city: string | null; address: string | null
  notes: string | null; subtotal: number; deliveryFee: number; total: number
  taxAmount?: number; taxInclusive?: boolean
  branchName: string | null; createdAt: string; deliveredAt?: string | null; updatedAt?: string
  saleId?: string | null; saleInvoiceNo?: string | null
  pickupBranchName?: string | null; reservationExpiresAt?: string | null
  cancelReason?: string | null; returnedAt?: string | null
  allocations?: { branchId: string; branchName: string; productName: string; quantity: number }[]
  items: { id: string; productName: string; size: string | null; color: string | null; quantity: number; unitPrice: number; total: number }[]
}

const STATUS_TONE: Record<OnlineOrderStatus, string> = {
  new: 'bg-[#ede9fe] text-[#5b21b6]',
  confirmed: 'bg-[#e0f2fe] text-[#0369a1]',
  preparing: 'bg-[#fff1d6] text-[#b45309]',
  ready: 'bg-[#e8f7ee] text-[#15803d]',
  shipped: 'bg-[#fae8ff] text-[#a21caf]',
  delivered: 'bg-[#dcfce7] text-[#166534]',
  cancelled: 'bg-[#fef2f2] text-[#dc2626]',
  returned: 'bg-[#fff1d6] text-[#b45309]',
}

async function fetchJson(url: string, init?: RequestInit) {
  const r = await fetch(url, init)
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(j?.error || 'تعذر تنفيذ الطلب')
  return j
}

function Toggle({ checked, disabled, onChange, label }: { checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" data-slot="switch" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative shrink-0 rounded-full transition-colors disabled:opacity-50 ${checked ? 'bg-[#7c3aed]' : 'bg-[#d8cff5]'}`} style={{ width: 48, height: 28, minWidth: 48, minHeight: 28 }}>
      <span className={`absolute top-1 size-5 rounded-full bg-white shadow transition-all ${checked ? 'right-6' : 'right-1'}`} />
    </button>
  )
}

export function OnlineStorePanel({ mode = 'full' }: { mode?: 'full' | 'orders' | 'settings' } = {}) {
  const qc = useQueryClient()
  const [status, setStatus] = useState('')
  const [ordersPage, setOrdersPage] = useState(1)
  const [copied, setCopied] = useState(false)
  const [draft, setDraft] = useState<Record<string, string> | null>(null)
  const [imageEdit, setImageEdit] = useState<{ id: string; value: string } | null>(null)
  const [feeEdit, setFeeEdit] = useState<{ id: string; value: string } | null>(null)
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null)

  const store = useQuery({
    queryKey: ['online-store'],
    queryFn: () => fetchJson('/api/online-store'),
    retry: false,
  })
  const products = useQuery<{ items: { id: string; name: string; image?: string | null; category?: { name: string } | null; onlineVisible?: boolean; online_visible?: boolean }[] }>({
    queryKey: ['online-store-products'],
    queryFn: async () => { const { fetchAllPages } = await import('@/lib/pagination'); return fetchAllPages('/api/products', { pageSize: 500 }) },
    retry: false,
  })
  const orders = useQuery<{ items: OnlineOrder[]; total: number; hasMore: boolean }>({
    queryKey: ['online-orders', status, ordersPage],
    queryFn: async () => { const { fetchPagesUpTo } = await import('@/lib/pagination'); return fetchPagesUpTo<OnlineOrder>(`/api/online-orders${status ? `?status=${status}` : ''}`, ordersPage, 100) },
    retry: false,
    refetchInterval: 60_000,
  })

  const settings = parseOnlineStoreSettings(store.data?.settings as any)
  const values = draft ?? {
    onlineStoreTagline: settings.tagline,
    onlineDeliveryFee: String(settings.deliveryFee || ''),
    onlineFreeDeliveryAbove: String(settings.freeDeliveryAbove || ''),
    onlineWhatsapp: settings.whatsapp,
    onlineStoreImage: settings.image,
    onlineStoreDomain: settings.domain,
  }
  const shopUrl = store.data?.path ? `${window.location.origin}${store.data.path}` : ''

  const saveSettings = useMutation({
    mutationFn: (patch: Record<string, string>) => fetchJson('/api/store-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: patch }),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['online-store'] })
      setDraft(null)
      toast.success('إعدادات المتجر الإلكتروني اتحفظت')
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const setOrderStatus = useMutation({
    mutationFn: ({ id, next }: { id: string; next: OnlineOrderStatus }) =>
      fetchJson(`/api/online-orders/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: next }),
      }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['online-orders'] })
      qc.invalidateQueries({ queryKey: ['online-store'] })
      qc.invalidateQueries({ queryKey: ['products'] })
      qc.invalidateQueries({ queryKey: ['sales'] })
      qc.invalidateQueries({ queryKey: ['dashboard'] })
      toast.success(vars.next === 'cancelled'
        ? 'الطلب اتلغى والمخزون رجع مكانه'
        : vars.next === 'returned'
          ? 'المرتجع اتسجل: المخزون رجع والفاتورة اتلغت والنقدية اتخصمت'
          : vars.next === 'delivered'
            ? 'الطلب اتنفذ واتسجل في المبيعات والخزنة، ولسه ظاهر مكتوب عليه «تم التنفيذ»'
            : `الطلب بقى «${ONLINE_ORDER_STATUS_LABELS[vars.next]}»`)
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const setDeliveryFee = useMutation({
    mutationFn: ({ id, fee }: { id: string; fee: number }) =>
      fetchJson(`/api/online-orders/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deliveryFee: fee }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['online-orders'] })
      setFeeEdit(null)
      toast.success('رسوم التوصيل اتحدثت وإجمالي الطلب اتظبط')
    },
    onError: (e: Error) => toast.error(e.message),
  })

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shopUrl)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch { toast.error('انسخ الرابط يدويًا من الخانة') }
  }

  const toggle = (key: string, value: boolean) => saveSettings.mutate({ [key]: String(value) })
  const setVisibility = useMutation({
    mutationFn: ({ id, visible }: { id: string; visible: boolean }) =>
      fetchJson(`/api/products/${id}/online-visibility`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ onlineVisible: visible }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['online-store-products'] }),
    onError: (e: Error) => toast.error(e.message),
  })
  const setImage = useMutation({
    mutationFn: ({ id, image }: { id: string; image: string | null }) =>
      fetchJson(`/api/products/${id}/image`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image }),
      }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['online-store-products'] })
      qc.invalidateQueries({ queryKey: ['products'] })
      setImageEdit(null)
      toast.success(vars.image ? 'الصورة الحقيقية اتحفظت وهتظهر في المتجر' : 'رجعنا للصورة العامة حسب التصنيف')
    },
    onError: (e: Error) => toast.error(e.message),
  })

  return (
    <PanelCard
      icon={<Globe className="size-4" />}
      title={mode === 'orders' ? 'طلبات المتجر الإلكتروني' : 'المتجر الإلكتروني — رابط محلك وإعداداته'}
      description="المنتجات بتظهر من مخزونك الحقيقي، والطلب بيحجز المخزون فورًا عشان ما يتباعش مرتين، وبيوصلك هنا لتأكيده وتجهيزه. الدفع عند الاستلام."
      badge={store.data
        ? <StateBadge state={settings.enabled ? 'ready' : 'unknown'}
            label={settings.enabled ? `شغال · ${store.data.counts.new} طلب جديد` : 'مقفول'} />
        : <StateBadge state="needs-server" label="بيتحمل…" />}
    >
      {store.isError ? (
        <p className="rounded-2xl bg-[#fff1d6] p-3 text-xs font-bold leading-5 text-[#92400e]">
          المتجر الإلكتروني بيشتغل على النسخة السحابية (kayan-pos) لأن الرابط والطلبات لازم يكونوا على السيرفر.
        </p>
      ) : (
        <>
          {mode !== 'orders' && (<>
          <div className="flex flex-col gap-2 rounded-3xl border border-[#e9e2ff] bg-[#faf8ff] p-3 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-black text-muted-foreground">رابط متجرك — ابعته لعملائك وحطه على صفحتك</div>
              <div dir="ltr" className="truncate text-start text-sm font-black text-[#5b21b6]">{shopUrl || '…'}</div>
            </div>
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="h-10 rounded-2xl text-xs font-black" onClick={copyLink} disabled={!shopUrl}>
                {copied ? <Check className="me-1.5 size-4 text-[#15803d]" /> : <Copy className="me-1.5 size-4" />}
                {copied ? 'اتنسخ' : 'انسخ الرابط'}
              </Button>
              <Button type="button" className="h-10 rounded-2xl bg-[#7c3aed] text-xs font-black text-white hover:bg-[#6d28d9]"
                onClick={() => window.open(shopUrl, '_blank', 'noopener')} disabled={!shopUrl}>
                <ExternalLink className="me-1.5 size-4" /> افتح المتجر
              </Button>
            </div>
          </div>

          {settings.domain && (
            <div className="flex flex-col gap-2 rounded-3xl border border-[#bbe6c9] bg-[#f2fbf5] p-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-black text-muted-foreground">دومين متجرك الخاص — يشتغل بعد ربطه بالمشروع على Vercel، وبيفتح المتجر على طول ومعاينته باسم محلك</div>
                <div dir="ltr" className="truncate text-start text-sm font-black text-[#15803d]">https://{settings.domain}/</div>
              </div>
              <Button type="button" variant="outline" className="h-10 rounded-2xl text-xs font-black"
                onClick={() => navigator.clipboard.writeText(`https://${settings.domain}/`).then(() => toast.success('رابط الدومين اتنسخ')).catch(() => toast.error('انسخ الرابط يدويًا'))}>
                <Copy className="me-1.5 size-4" /> انسخ رابط الدومين
              </Button>
            </div>
          )}

          <div className="grid gap-2 sm:grid-cols-3">
            {([
              ['onlineStoreEnabled', 'المتجر مفتوح للطلبات', settings.enabled],
              ['onlineDeliveryEnabled', 'توصيل للبيت', settings.deliveryEnabled],
              ['onlinePickupEnabled', 'استلام من المحل', settings.pickupEnabled],
            ] as const).map(([key, label, value]) => (
              <label key={key} className="flex cursor-pointer items-center justify-between gap-2 rounded-2xl border bg-card p-3">
                <span className="text-xs font-black">{label}</span>
                <Toggle checked={value} disabled={saveSettings.isPending} label={label}
                  onChange={v => toggle(key, v)} />
              </label>
            ))}
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <label className="grid gap-1 text-[11px] font-black text-muted-foreground">جملة تعريفية
              <Input value={values.onlineStoreTagline} placeholder="ملابس بيتي (حريمي - أطفال - رجالي)"
                onChange={e => setDraft({ ...values, onlineStoreTagline: e.target.value })} className="h-10 rounded-2xl" />
            </label>
            <label className="grid gap-1 text-[11px] font-black text-muted-foreground">رسوم التوصيل (ج.م)
              <Input value={values.onlineDeliveryFee} inputMode="decimal" placeholder="0"
                onChange={e => setDraft({ ...values, onlineDeliveryFee: e.target.value })} className="h-10 rounded-2xl" />
            </label>
            <label className="grid gap-1 text-[11px] font-black text-muted-foreground">توصيل مجاني فوق (ج.م)
              <Input value={values.onlineFreeDeliveryAbove} inputMode="decimal" placeholder="0 = مفيش"
                onChange={e => setDraft({ ...values, onlineFreeDeliveryAbove: e.target.value })} className="h-10 rounded-2xl" />
            </label>
            <label className="grid gap-1 text-[11px] font-black text-muted-foreground">واتساب المحل
              <Input value={values.onlineWhatsapp} inputMode="tel" dir="ltr" placeholder="01xxxxxxxxx"
                onChange={e => setDraft({ ...values, onlineWhatsapp: e.target.value })} className="h-10 rounded-2xl text-end" />
            </label>
            <label className="grid gap-1 text-[11px] font-black text-muted-foreground">صورة المتجر عند مشاركة الرابط (لوجو/غلاف)
              <Input value={values.onlineStoreImage} dir="ltr" placeholder="https://… رابط صورة"
                onChange={e => setDraft({ ...values, onlineStoreImage: e.target.value })} className="h-10 rounded-2xl text-end" />
            </label>
            <label className="grid gap-1 text-[11px] font-black text-muted-foreground">دومين خاص بالمتجر (اختياري)
              <Input value={values.onlineStoreDomain} dir="ltr" placeholder="tayba-store.vercel.app"
                onChange={e => setDraft({ ...values, onlineStoreDomain: e.target.value })} className="h-10 rounded-2xl text-end" />
            </label>
          </div>
          <p className="text-[11px] font-bold leading-4 text-muted-foreground">
            لما تبعت رابط المتجر واتساب أو فيسبوك هيظهر باسم محلك وصورته مش باسم كيان.
            الدومين الخاص لازم يتربط بالمشروع على Vercel الأول وبعدين يتكتب هنا، والرابط الحالي يفضل شغال زي ما هو.
          </p>
          {draft && (
            <Button type="button" className="h-10 rounded-2xl bg-[#7c3aed] text-xs font-black text-white hover:bg-[#6d28d9]"
              disabled={saveSettings.isPending} onClick={() => saveSettings.mutate(values)}>
              احفظ إعدادات المتجر
            </Button>
          )}

          <details className="rounded-3xl border bg-card p-3">
            <summary className="cursor-pointer text-sm font-black">
              منتجات ظاهرة في المتجر ({(products.data?.items ?? []).filter(p => (p.onlineVisible ?? p.online_visible) !== false).length} من {products.data?.items.length ?? 0})
            </summary>
            <p className="mt-1 text-[11px] font-bold leading-4 text-muted-foreground">
              اللي مخزونه صفر أو سعره صفر مش بيظهر للعميل تلقائيًا. اقفل أي منتج مش عاوزه أونلاين من غير ما يختفي من نقطة البيع.
              المنتج اللي من غير صورة بيظهر بصورة عامة نظيفة حسب تصنيفه لحد ما تحط صورته الحقيقية من زرار الصورة.
            </p>
            <div className="mt-2 grid max-h-96 gap-1.5 overflow-y-auto sm:grid-cols-2">
              {(products.data?.items ?? []).map(product => {
                const visible = (product.onlineVisible ?? product.online_visible) !== false
                const generic = !hasRealImage(product.image)
                const editing = imageEdit?.id === product.id
                return (
                  <div key={product.id} className="rounded-2xl bg-[#faf8ff] px-2.5 py-2">
                    <div className="flex items-center gap-2">
                      <ProductImage product={{ name: product.name, category: product.category?.name, image: product.image }}
                        className="size-11 shrink-0 rounded-xl border border-[#e9e2ff]" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-black">{product.name}</span>
                        <span className={cn('mt-0.5 inline-block rounded-full px-1.5 py-px text-[9px] font-black',
                          generic ? 'bg-[#fff1d6] text-[#b45309]' : 'bg-[#e8f7ee] text-[#15803d]')}>
                          {generic ? 'صورة عامة' : 'صورة حقيقية'}
                        </span>
                      </span>
                      <button type="button" aria-label={`صورة ${product.name}`}
                        onClick={() => setImageEdit(editing ? null : { id: product.id, value: product.image || '' })}
                        className="grid size-9 shrink-0 place-items-center rounded-full border border-[#e9e2ff] bg-white text-[#7c3aed]">
                        <ImagePlus className="size-4" />
                      </button>
                      <Toggle checked={visible} disabled={setVisibility.isPending} label={product.name}
                        onChange={v => setVisibility.mutate({ id: product.id, visible: v })} />
                    </div>
                    {editing && (
                      <div className="mt-2 grid gap-1.5">
                        <Input value={imageEdit.value} dir="ltr" placeholder="https://… رابط صورة المنتج الحقيقية"
                          onChange={e => setImageEdit({ id: product.id, value: e.target.value })}
                          className="h-10 rounded-2xl text-end text-xs" />
                        <div className="flex gap-1.5">
                          <Button type="button" disabled={setImage.isPending}
                            className="h-9 flex-1 rounded-2xl bg-[#7c3aed] text-[11px] font-black text-white hover:bg-[#6d28d9]"
                            onClick={() => {
                              const value = imageEdit.value.trim()
                              if (!isValidProductImage(value)) { toast.error('الصق رابط صورة صحيح يبدأ بـ https'); return }
                              setImage.mutate({ id: product.id, image: value })
                            }}>
                            احفظ الصورة الحقيقية
                          </Button>
                          {!generic && (
                            <Button type="button" variant="outline" disabled={setImage.isPending}
                              className="h-9 rounded-2xl text-[11px] font-black"
                              onClick={() => setImage.mutate({ id: product.id, image: null })}>
                              ارجع للعامة
                            </Button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </details>

          </>)}
          {mode !== 'settings' && (<>
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="me-1 inline-flex items-center gap-1.5 text-sm font-black">
              <ShoppingBag className="size-4 text-[#7c3aed]" /> طلبات المتجر
            </span>
            {(['', 'new', 'confirmed', 'preparing', 'ready', 'shipped', 'delivered', 'cancelled', 'returned'] as const).map(s => (
              <button key={s || 'all'} type="button" onClick={() => { setStatus(s); setOrdersPage(1) }}
                className={cn('flex min-h-10 items-center rounded-full border px-3 py-1 text-[11.5px] font-black',
                  status === s ? 'border-[#7c3aed] bg-[#7c3aed] text-white' : 'border-border text-muted-foreground')}>
                {s ? ONLINE_ORDER_STATUS_LABELS[s] : 'الكل'}
              </button>
            ))}
            <button type="button" aria-label="تحديث الطلبات" onClick={() => orders.refetch()}
              className="ms-auto grid size-10 shrink-0 place-items-center rounded-full border text-muted-foreground">
              <RefreshCw className={cn('size-4', orders.isFetching && 'animate-spin')} />
            </button>
          </div>

          {orders.isError ? (
            <p className="rounded-2xl bg-[#fef2f2] p-3 text-xs font-bold text-[#dc2626]">تعذر تحميل الطلبات.</p>
          ) : !orders.data?.items.length ? (
            <p className="rounded-2xl border border-dashed p-6 text-center text-sm font-bold text-muted-foreground">
              لسه مفيش طلبات{status ? ' بالحالة دي' : ''}. ابعت رابط متجرك لعملائك وأول طلب هيظهر هنا.
            </p>
          ) : (
            <div className="space-y-2">
              <div className="kayan-scroll-x overflow-x-auto rounded-2xl border">
                <table className="kayan-tech-table">
                  <thead>
                    <tr>
                      <th>رقم الطلب</th>
                      <th>العميل</th>
                      <th className="kt-hide-sm">التاريخ</th>
                      <th className="kt-hide-sm">الأصناف</th>
                      <th>الإجمالي</th>
                      <th className="kt-hide-sm">التوصيل/الاستلام</th>
                      <th>الحالة</th>
                      <th>إجراءات</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orders.data.items.map(order => {
                      const expanded = expandedOrderId === order.id
                      return (
                      <Fragment key={order.id}>
                      <tr className="cursor-pointer" style={order.status === 'delivered' ? { background: '#f0fdf4' } : undefined}
                        onClick={() => setExpandedOrderId(expanded ? null : order.id)}>
                        <td className="kt-num font-black">
                          <span className="inline-flex items-center gap-1">
                            <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-180')} />
                            <b dir="ltr">{order.orderNo}</b>
                          </span>
                        </td>
                        <td className="whitespace-normal break-words font-bold">{order.customerName}</td>
                        <td className="kt-hide-sm kt-num whitespace-normal leading-tight">{new Date(order.createdAt).toLocaleString('ar-EG', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                        <td className="kt-hide-sm kt-num">{order.items.reduce((sum, item) => sum + item.quantity, 0)} قطعة</td>
                        <td className="kt-num font-black text-[#7c3aed]">{formatMoney(order.total)}</td>
                        <td className="kt-hide-sm">
                          <span className="rounded-full bg-muted px-2.5 py-1 text-[11px] font-black text-muted-foreground">
                            {order.fulfillment === 'delivery' ? 'توصيل' : 'استلام من المحل'}
                          </span>
                        </td>
                        <td>
                          <span className={cn('inline-block whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-black', STATUS_TONE[order.status])}>
                            {ONLINE_ORDER_STATUS_LABELS[order.status]}
                          </span>
                        </td>
                        <td>
                          {onlineOrderNextFor(order.status, order.fulfillment).length > 0 ? (
                            <div className="flex flex-wrap gap-1.5" onClick={e => e.stopPropagation()}>
                              {onlineOrderNextFor(order.status, order.fulfillment).map(next => (
                                <Button key={next} type="button" disabled={setOrderStatus.isPending}
                                  variant={next === 'cancelled' || next === 'returned' ? 'outline' : 'default'}
                                  className={cn('h-9 rounded-2xl text-xs font-black',
                                    next !== 'cancelled' && next !== 'returned' && 'bg-[#7c3aed] text-white hover:bg-[#6d28d9]',
                                    next === 'cancelled' && 'border-[#fecaca] text-[#dc2626]',
                                    next === 'returned' && 'border-[#fde68a] text-[#b45309]')}
                                  onClick={() => {
                                    if (next === 'cancelled' && !window.confirm('إلغاء الطلب هيرجع المخزون مكانه. متأكد؟')) return
                                    if (next === 'returned' && !window.confirm('تسجيل مرتجع: المخزون هيرجع، فاتورة البيع هتتلغي، والقيمة هتتخصم من الخزنة. متأكد؟')) return
                                    setOrderStatus.mutate({ id: order.id, next })
                                  }}>
                                  {next === 'delivered' && <PackageCheck className="me-1.5 size-4" />}
                                  {next === 'cancelled' ? 'إلغاء وإرجاع المخزون'
                                    : next === 'returned' ? 'مرتجع / تراجع عن التنفيذ'
                                    : ONLINE_ORDER_STATUS_LABELS[next]}
                                </Button>
                              ))}
                            </div>
                          ) : <span className="text-muted-foreground">—</span>}
                        </td>
                      </tr>
                      {expanded && (
                      <tr style={order.status === 'delivered' ? { background: '#f0fdf4' } : undefined}>
                        <td colSpan={8} className="whitespace-normal">
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-bold text-muted-foreground">
                    <span className="min-w-0 break-words">{order.customerName}</span>
                    <a href={`tel:${order.customerPhone}`} dir="ltr" className="inline-flex items-center gap-1 py-1 text-[#5b21b6]">
                      <Phone className="size-3.5" />{order.customerPhone}
                    </a>
                    {(order.city || order.address) && <span className="min-w-0 break-words">{[order.city, order.address].filter(Boolean).join('، ')}</span>}
                    <span>{new Date(order.createdAt).toLocaleString('ar-EG', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                    <span>{order.fulfillment === 'delivery' ? 'توصيل' : 'استلام من المحل'}</span>
                  </div>
                  <ul className="mt-2 space-y-1 rounded-2xl bg-[#faf8ff] p-2.5 text-xs font-bold">
                    {order.items.map(item => (
                      <li key={item.id} className="flex justify-between gap-2">
                        <span className="min-w-0 break-words">{item.productName}{[item.size, item.color].filter(Boolean).length ? ` (${[item.size, item.color].filter(Boolean).join(' · ')})` : ''} × {item.quantity}</span>
                        <span className="shrink-0 whitespace-nowrap">{formatMoney(item.total)}</span>
                      </li>
                    ))}
                    {(order.taxAmount ?? 0) > 0 && (
                      <li className="flex justify-between gap-2 text-muted-foreground"><span>ضريبة القيمة المضافة{order.taxInclusive ? ' (شاملة الأسعار)' : ''}</span><span className="shrink-0 whitespace-nowrap">{formatMoney(order.taxAmount!)}</span></li>
                    )}
                    {order.deliveryFee > 0 && (
                      <li className="flex justify-between gap-2 text-muted-foreground"><span>التوصيل</span><span className="shrink-0 whitespace-nowrap">{formatMoney(order.deliveryFee)}</span></li>
                    )}
                  </ul>
                  {order.notes && <p className="mt-2 break-words text-xs font-bold text-muted-foreground">ملاحظة العميل: {order.notes}</p>}
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] font-bold text-muted-foreground">
                    {order.fulfillment === 'pickup' && (
                      <span>فرع الاستلام: {order.pickupBranchName || order.branchName || '—'}</span>
                    )}
                    {!!order.allocations?.length && (
                      <span>الحجز من: {[...new Map(order.allocations.map(a =>
                        [a.branchName, (order.allocations!.filter(x => x.branchName === a.branchName)
                          .reduce((sum, x) => sum + x.quantity, 0))])).entries()]
                        .map(([name, qty]) => `${name} (${qty} قطعة)`).join(' · ')}</span>
                    )}
                    {order.status === 'new' && order.reservationExpiresAt && (
                      <span>الحجز ينتهي تلقائيًا {new Date(order.reservationExpiresAt).toLocaleString('ar-EG', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' })} لو ما اتأكدش</span>
                    )}
                    {order.status === 'cancelled' && order.cancelReason && <span>سبب الإلغاء: {order.cancelReason}</span>}
                    {order.saleInvoiceNo && <span>فاتورة البيع: <b dir="ltr">{order.saleInvoiceNo}</b></span>}
                  </div>
                  {!['delivered', 'cancelled', 'returned'].includes(order.status) && order.fulfillment === 'delivery' && (
                    feeEdit?.id === order.id ? (
                      <div className="mt-2 flex items-center gap-1.5">
                        <Input value={feeEdit.value} inputMode="decimal" aria-label="رسوم التوصيل"
                          onChange={e => setFeeEdit({ id: order.id, value: e.target.value })}
                          className="h-9 w-28 rounded-2xl text-xs" />
                        <Button type="button" disabled={setDeliveryFee.isPending}
                          className="h-9 rounded-2xl bg-[#7c3aed] text-[11px] font-black text-white hover:bg-[#6d28d9]"
                          onClick={() => {
                            const fee = Number(feeEdit.value)
                            if (!Number.isFinite(fee) || fee < 0) { toast.error('اكتب رسوم توصيل صحيحة'); return }
                            setDeliveryFee.mutate({ id: order.id, fee })
                          }}>
                          احفظ رسوم التوصيل
                        </Button>
                        <Button type="button" variant="outline" className="h-9 rounded-2xl text-[11px] font-black"
                          onClick={() => setFeeEdit(null)}>إلغاء</Button>
                      </div>
                    ) : (
                      <button type="button" className="mt-1 inline-flex min-h-10 items-center text-[11.5px] font-black text-[#5b21b6] underline-offset-2 hover:underline"
                        onClick={() => setFeeEdit({ id: order.id, value: String(order.deliveryFee || '') })}>
                        {order.deliveryFee > 0 ? 'تعديل رسوم التوصيل' : 'تحديد رسوم التوصيل (تُحسب عند التأكيد)'}
                      </button>
                    )
                  )}
                  {order.status === 'delivered' && (
                    <p className="mt-2 flex items-center gap-1.5 rounded-2xl bg-[#dcfce7] px-3 py-2 text-xs font-black text-[#166534]">
                      <PackageCheck className="size-4" />
                      تم التنفيذ{(order.deliveredAt || order.updatedAt) ? ` — ${new Date(order.deliveredAt || order.updatedAt!).toLocaleString('ar-EG', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}
                      {order.saleInvoiceNo ? ' · متسجل في المبيعات والخزنة' : ''}
                    </p>
                  )}
                  {order.status === 'delivered' && !order.saleId && (
                    <Button type="button" disabled={setOrderStatus.isPending}
                      className="mt-2 h-auto min-h-11 whitespace-normal rounded-2xl bg-[#15803d] py-2 text-start text-xs font-black leading-5 text-white hover:bg-[#166534]"
                      onClick={() => setOrderStatus.mutate({ id: order.id, next: 'delivered' })}>
                      تسجيل الطلب في المبيعات والخزنة (من غير خصم مخزون تاني)
                    </Button>
                  )}
                  {order.status === 'returned' && (
                    <p className="mt-2 rounded-2xl bg-[#fff1d6] px-3 py-2 text-xs font-black text-[#92400e]">
                      مرتجع{order.returnedAt ? ` — ${new Date(order.returnedAt).toLocaleString('ar-EG', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}` : ''} · المخزون رجع والفاتورة اتلغت
                    </p>
                  )}
                        </td>
                      </tr>
                      )}
                      </Fragment>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <LoadMore loaded={orders.data.items.length} total={orders.data.total ?? orders.data.items.length} hasMore={Boolean(orders.data.hasMore)} loading={orders.isFetching} onLoadMore={() => setOrdersPage(p => p + 1)} />
            </div>
          )}
          </>)}
        </>
      )}
    </PanelCard>
  )
}
