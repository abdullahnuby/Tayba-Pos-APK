'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import { CloudOff, RefreshCw, ShoppingBasket, Trash2, Wifi } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { openNumericPad } from '@/components/numeric-pad'
import { offlineView } from '@/lib/sellable'
import type { ConflictStrategy, QueuedSale } from '@/lib/offline/sale-queue'
import { HonestNote, PanelCard, StateBadge } from './status-bits'
import {
  catalogCache,
  OFFLINE_CHANGED_EVENT,
  enqueueOfflineSale,
  formatAge,
  newOfflineSaleKey,
  primeCatalogCache,
  saleQueue,
  syncNow,
  useOfflineStatus,
} from './offline-runtime'

const STATUS_LABEL: Record<QueuedSale['status'], string> = {
  pending: 'معلقة مزامنة',
  syncing: 'جارٍ الإرسال',
  synced: 'اتزامنت',
  conflict: 'تعارض — محتاج حل',
  failed: 'فشلت — هتتعاد',
  cancelled: 'ملغاة محليًا',
}

const CONFLICT_ACTIONS: Array<{ strategy: ConflictStrategy; label: string; hint: string }> = [
  { strategy: 'adjust-to-available', label: 'قلّص للمتاح', hint: 'ينقص الكمية للي موجود فعلًا، ويشيل الصنف اللي اتحذف، ولو السعر اتغير مع نقص المخزون ياخد سعر السيرفر، ويعيد حساب الإجمالي' },
  { strategy: 'accept-server-price', label: 'اقبل سعر السيرفر', hint: 'يثبت الكمية وياخد السعر/الضريبة الحاليين، ولو الإجمالي زاد عن اللي اتقبض ومفيش عميل الفرق بيتحسب خصم فرق سعر موثق والإجمالي يفضل قد المدفوع (فرق أكبر من 5% يحتاج مدير يزامن)' },
  { strategy: 'retry-as-is', label: 'أعد كما هي', hint: 'تجاوز صريح بالسعر والضريبة الأصليين وممكن المخزون يبقى سالب — يحتاج مدير أو مالك يزامن الفاتورة' },
  { strategy: 'cancel', label: 'إلغاء الفاتورة', hint: 'مش هتتبعت تاني أبدًا' },
]

interface DraftLine { variantId: string; label: string; unitPrice: number; quantity: number; available: number }

export function OfflineQueuePanel() {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const status = useOfflineStatus()
  const view = offlineView({ online: status.online, serverMode })
  const [busy, setBusy] = useState('')
  const [queue, setQueue] = useState<QueuedSale[]>(() => saleQueue.list())
  const [query, setQuery] = useState('')
  const [lines, setLines] = useState<DraftLine[]>([])
  const [payment, setPayment] = useState('cash')
  // One stable idempotency key per physical invoice draft: generated once,
  // reused if enqueue is retried, rotated only after a successful enqueue.
  const [draftKey, setDraftKey] = useState(() => newOfflineSaleKey())

  const refresh = () => setQueue(saleQueue.list())
  // Background sync (online event / periodic) changes queue state
  // without this panel acting: keep the list as fresh as the stats.
  useEffect(() => {
    const onChange = () => setQueue(saleQueue.list())
    window.addEventListener(OFFLINE_CHANGED_EVENT, onChange)
    const interval = window.setInterval(onChange, 10_000)
    return () => {
      window.removeEventListener(OFFLINE_CHANGED_EVENT, onChange)
      window.clearInterval(interval)
    }
  }, [])
  const results = useMemo(() => (query.trim().length >= 2 ? catalogCache.search(query, 20) : []), [query, status.catalog?.ageMs])
  const subtotal = lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0)
  // VAT terms primed with the catalog. The customer pays this total; the
  // queued sale carries the same terms so sync does not add VAT on top.
  // A pre-tax-terms snapshot (tax absent) queues explicit 0 — the total
  // shown/taken here — instead of "unknown", which sync taxed by fallback.
  const tax = useMemo(
    () => catalogCache.load({ allowStale: true })?.tax ?? { rate: 0, inclusive: false },
    [status.catalog?.ageMs],
  )
  const taxAmount = tax.rate > 0
    ? (tax.inclusive
      ? Math.round((subtotal - subtotal / (1 + tax.rate / 100)) * 100) / 100
      : Math.round(subtotal * tax.rate) / 100)
    : 0
  const total = tax.inclusive ? subtotal : Math.round((subtotal + taxAmount) * 100) / 100

  async function prime() {
    setBusy('prime')
    const r = await primeCatalogCache(true)
    setBusy('')
    if (r.ok) toast.success(`اتعبّى كاش الكتالوج: ${r.productCount} منتج / ${r.variantCount} صنف`)
    else toast.error(`تعذر تعبئة الكاش: ${r.error}`)
    refresh()
  }

  async function sync() {
    setBusy('sync')
    const r = await syncNow()
    setBusy('')
    refresh()
    if (r.skippedOffline) toast.error('غير متصل — المزامنة هتشتغل لوحدها لما النت يرجع')
    else if (r.nothingDue && !r.errorsRemaining) toast.success('مفيش حاجة مستنية مزامنة')
    else if (r.summary?.error) toast.error(`المزامنة اتأجلت (${r.summary.error}) — الفواتير محفوظة في الطابور وهتتعاد بنفس المفتاح.`)
    else toast.success(`اتزامن ${r.summary?.applied ?? 0}، مكرر ${r.summary?.duplicates ?? 0}، تعارض ${r.summary?.conflicts ?? 0}`)
    if (r.errorsRemaining) toast.info(`تقارير أخطاء لسه مستنية إرسال: ${r.errorsRemaining}`)
  }

  function addLine(productName: string, variant: { id: string; size: string | null; color: string | null; sellPrice: number; quantity: number }) {
    setLines(prev => {
      const existing = prev.find(l => l.variantId === variant.id)
      if (existing) return prev.map(l => (l.variantId === variant.id ? { ...l, quantity: l.quantity + 1 } : l))
      return [...prev, { variantId: variant.id, label: `${productName}${variant.size ? ` — ${variant.size}` : ''}${variant.color ? ` — ${variant.color}` : ''}`, unitPrice: variant.sellPrice, quantity: 1, available: variant.quantity }]
    })
  }

  function enqueue() {
    if (!lines.length) return
    try {
      const { deduped } = enqueueOfflineSale({
        idempotencyKey: draftKey,
        // The branch whose catalog priced this sale, stamped now: sync
        // must not re-home it to whatever branch is selected later.
        branchId: catalogCache.load({ allowStale: true })?.scope?.branchId ?? null,
        paymentMethod: payment,
        paid: total,
        taxRate: tax.rate,
        taxInclusive: tax.inclusive,
        items: lines.map(l => ({ variantId: l.variantId, quantity: l.quantity, unitPrice: l.unitPrice })),
      })
      toast.success(deduped ? 'الفاتورة دي موجودة أصلًا في الطابور بنفس المفتاح — ما اتكررتش' : 'اتحفظت الفاتورة في طابور الأوفلاين — معلقة مزامنة، مش نجاح نهائي')
      setLines([])
      setQuery('')
      setDraftKey(newOfflineSaleKey())
      refresh()
      if (navigator.onLine) void sync()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر حفظ الفاتورة أوفلاين')
    }
  }

  function resolve(sale: QueuedSale, strategy: ConflictStrategy) {
    if (strategy === 'retry-as-is' && !window.confirm('إعادة كما هي بالسعر والضريبة الأصليين وممكن تخلي المخزون سالب على السيرفر، ولازم مدير أو مالك يزامنها. متأكد؟')) return
    if (strategy === 'cancel' && !window.confirm('إلغاء الفاتورة محليًا نهائيًا ومش هتتبعت؟')) return
    const paidTaken = sale.payload.payments?.reduce((sum, pay) => sum + pay.amount, 0)
      ?? sale.payload.paid ?? null
    const riseWithoutCustomer = strategy === 'accept-server-price'
      && !sale.payload.customerId && paidTaken != null
      && sale.conflicts.some(c => c.reason === 'tax_changed'
        || (c.serverPrice != null && c.clientPrice != null && c.serverPrice > c.clientPrice))
    if (riseWithoutCustomer && !window.confirm(
      'السعر/الضريبة على السيرفر أعلى من اللي العميل دفعه ومفيش عميل يتحمل الفرق. الفرق هيتحسب خصم فرق سعر موثق والإجمالي هيفضل قد المدفوع فعلًا، ولو الفرق أكبر من 5% لازم مدير يزامن الفاتورة. أكمل؟')) return
    try {
      const resolved = saleQueue.resolveConflict(sale.idempotencyKey, strategy)
      const honored = resolved.payload.honorPaidTotal
        && paidTaken != null && resolved.payload.total > paidTaken
        && (resolved.payload.total - paidTaken) / resolved.payload.total > 0.05
      if (honored) toast.warning('اتسجل الحل — فرق السعر أكبر من 5%، لازم مدير أو مالك يسجل دخوله ويزامن الفاتورة عشان تتطبق')
      else toast.success('اتسجل الحل — الفاتورة رجعت لطابور المزامنة بنفس المفتاح')
      refresh()
      if (navigator.onLine) void sync()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر حل التعارض')
    }
  }

  const active = queue.filter(s => s.status !== 'synced' && s.status !== 'cancelled')
  const done = queue.filter(s => s.status === 'synced' || s.status === 'cancelled')

  return (
    <PanelCard
      icon={status.online ? <Wifi className="size-4" /> : <CloudOff className="size-4" />}
      title="الأوفلاين والمزامنة"
      description="كاش كتالوج على الجهاز، طابور فواتير بمفتاح ثابت، ومزامنة عند رجوع الشبكة. الفاتورة المعلقة مش نجاح نهائي لحد ما السيرفر يأكدها."
      badge={
        <StateBadge
          state={status.stats.conflict ? 'needs-approval' : status.stats.pending || status.stats.failed ? 'unknown' : status.online ? 'ready' : 'needs-server'}
          label={status.stats.conflict ? `${status.stats.conflict} تعارض` : status.stats.pending + status.stats.failed ? `${status.stats.pending + status.stats.failed} معلقة` : view.label}
        />
      }
    >
      <div className="grid gap-2 sm:grid-cols-4">
        <div className="rounded-2xl border bg-card p-3">
          <div className="text-[11px] text-muted-foreground">الاتصال</div>
          <div className="mt-1 text-sm font-black">{status.online ? 'متصل' : 'غير متصل'}</div>
        </div>
        <div className="rounded-2xl border bg-card p-3">
          <div className="text-[11px] text-muted-foreground">كاش الكتالوج</div>
          <div className="mt-1 text-sm font-black">{status.catalog ? `${status.catalog.productCount} منتج · ${formatAge(status.catalog.ageMs)}${status.catalog.stale ? ' (قديم)' : ''}` : 'فاضي'}</div>
        </div>
        <div className="rounded-2xl border bg-card p-3">
          <div className="text-[11px] text-muted-foreground">فواتير معلقة / تعارض</div>
          <div className="mt-1 text-sm font-black">{status.stats.pending + status.stats.failed} / {status.stats.conflict}</div>
        </div>
        <div className="rounded-2xl border bg-card p-3">
          <div className="text-[11px] text-muted-foreground">تقارير أخطاء محلية</div>
          <div className="mt-1 text-sm font-black">{status.pendingErrors}</div>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button variant="outline" className="h-11 rounded-xl" onClick={() => void prime()} disabled={busy === 'prime' || !status.online}>
          <RefreshCw className={`size-4 ${busy === 'prime' ? 'animate-spin' : ''}`} /> تعبئة كاش الكتالوج دلوقتي
        </Button>
        <Button className="h-11 rounded-xl font-black" onClick={() => void sync()} disabled={busy === 'sync'}>
          <RefreshCw className={`size-4 ${busy === 'sync' ? 'animate-spin' : ''}`} /> مزامنة دلوقتي
        </Button>
        {done.length > 0 && (
          <Button variant="ghost" className="h-11 rounded-xl text-xs" onClick={() => { saleQueue.prune(0); refresh(); toast.success('اتنضف المتزامن والملغي من الطابور') }}>
            <Trash2 className="size-4" /> تنضيف المنتهي ({done.length})
          </Button>
        )}
      </div>
      <HonestNote>
        {serverMode
          ? 'المزامنة مربوطة بالسيرفر: الفاتورة المعلقة بتتبعت بمفتاحها الثابت عند رجوع الشبكة، والسيرفر بيعيد حساب الأسعار ويرجع تعارض بدل خصم جزئي. نقطة البيع نفسها بتحفظ الفاتورة في الطابور تلقائيًا لو الشبكة قطعت وقت الدفع، والبيع الطارئ تحت مسار إضافي من كاش الكتالوج.'
          : 'في الوضع المحلي البيانات على الجهاز أصلًا؛ طابور المزامنة يخص وضع السيرفر.'}
      </HonestNote>

      {!status.queuePersistence.ok && (
        <div className="rounded-2xl border border-red-300 bg-red-50 p-3 text-sm font-black text-red-800" role="alert">
          تخزين الجهاز مليان أو غير متاح — فواتير الأوفلاين مش محفوظة على الجهاز وممكن تضيع لو التطبيق اتقفل.
          فضّي مساحة على الجهاز، وما تقفلش التطبيق، وحاول الحفظ/المزامنة تاني.
          {status.queuePersistence.error ? ` (${status.queuePersistence.error})` : ''}
        </div>
      )}

      <div className="rounded-2xl border bg-muted/30 p-3">
        <div className="flex items-center gap-2 text-sm font-black"><ShoppingBasket className="size-4 text-[#0b2a5b]" /> بيع أوفلاين طارئ من الكاش</div>
        <p className="mt-1 text-[11px] leading-4 text-muted-foreground">الأسعار والمخزون من آخر كاش{status.catalog ? ` (${formatAge(status.catalog.ageMs)})` : ''} — التعارض الحقيقي بيتحسم عند المزامنة. مفتاح الفاتورة ثابت: <span dir="ltr" className="font-mono">{draftKey.slice(0, 18)}…</span></p>
        <Input value={query} onChange={e => setQuery(e.target.value)} placeholder={status.catalog ? 'ابحث في الكاش بالاسم أو SKU أو الباركود' : 'الكاش فاضي — عبّيه وانت متصل الأول'} disabled={!status.catalog} className="mt-2 h-11 rounded-xl bg-card" />
        {results.length > 0 && (
          <div className="mt-2 max-h-52 space-y-1 overflow-auto rounded-2xl border bg-card p-1.5">
            {results.flatMap(p => p.variants.map(v => (
              <button key={v.id} type="button" className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-start text-xs font-bold hover:bg-muted/60" onClick={() => addLine(p.name, v)}>
                <span className="truncate">{p.name}{v.size ? ` — ${v.size}` : ''}{v.color ? ` — ${v.color}` : ''}</span>
                <span className="shrink-0 text-muted-foreground">{v.sellPrice} ج · آخر مخزون {v.quantity}</span>
              </button>
            )))}
          </div>
        )}
        {lines.length > 0 && (
          <div className="mt-2 space-y-1.5">
            {lines.map(l => (
              <div key={l.variantId} className="flex items-center gap-2 rounded-2xl border bg-card p-2.5 text-xs">
                <span className="min-w-0 flex-1 truncate font-black">{l.label}</span>
                <span className="text-muted-foreground">{l.unitPrice} ج</span>
                <button type="button" aria-label="الكمية" title="اضغط لإدخال الكمية" onClick={() => openNumericPad({ value: String(l.quantity), title: `كمية ${l.label}`, min: 1, onCommit: val => setLines(prev => prev.map(x => x.variantId === l.variantId ? { ...x, quantity: Math.max(1, Math.floor(Number(val) || 1)) } : x)) })} className="h-9 w-16 rounded-lg border text-center font-black tabular-nums" dir="ltr">{l.quantity}</button>
                <Button variant="ghost" size="icon" aria-label="حذف السطر" onClick={() => setLines(prev => prev.filter(x => x.variantId !== l.variantId))}><Trash2 className="size-4" /></Button>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-2">
              <Label className="text-xs">الدفع</Label>
              <select className="h-11 rounded-xl border bg-card px-3 text-sm font-bold" value={payment} onChange={e => setPayment(e.target.value)}>
                <option value="cash">كاش</option>
                <option value="card">فيزا</option>
                <option value="transfer">تحويل / إنستا باي / محفظة</option>
              </select>
              <span className="text-sm font-black">الإجمالي {total.toLocaleString('ar-EG')} ج{tax.rate > 0 ? ` (شامل ضريبة ${tax.rate}%${tax.inclusive ? ' ضمن السعر' : ''}: ${taxAmount.toLocaleString('ar-EG')} ج)` : ''}</span>
              <Button className="ms-auto h-11 rounded-xl font-black" onClick={enqueue}>حفظ في طابور الأوفلاين</Button>
            </div>
          </div>
        )}
      </div>

      {active.length > 0 && (
        <div className="space-y-2">
          <div className="text-sm font-black">طابور الفواتير ({active.length})</div>
          <div className="overflow-x-auto rounded-2xl border">
            <table className="kayan-tech-table">
              <thead><tr><th>الإجمالي</th><th>الحالة</th><th className="kt-hide-sm">الوقت</th><th className="kt-hide-md">المفتاح</th><th>البنود</th><th className="kt-hide-sm">الدفع</th><th>المحاولات</th><th /></tr></thead>
              <tbody>
                {active.map(sale => (
                  <Fragment key={sale.idempotencyKey}>
                    <tr className={sale.status === 'conflict' ? 'bg-[#fff1d6]/60' : ''}>
                      <td className="kt-num font-black">{sale.payload.total.toLocaleString('ar-EG')} ج</td>
                      <td><span className="rounded-full bg-[#eef3fb] px-2 py-0.5 text-[11px] font-black text-[#0b2a5b]">{STATUS_LABEL[sale.status]}</span></td>
                      <td className="kt-hide-sm text-muted-foreground">{new Date(sale.payload.createdAt).toLocaleString('ar-EG')}</td>
                      <td className="kt-hide-md font-mono text-[10px] text-muted-foreground" dir="ltr">{sale.idempotencyKey.slice(0, 20)}…</td>
                      <td className="kt-num">{sale.payload.items.length} سطر</td>
                      <td className="kt-hide-sm">{sale.payload.paymentMethod}</td>
                      <td className="kt-num">{sale.attempts}</td>
                      <td>{sale.status === 'failed' && (
                        <Button variant="outline" size="sm" className="h-9 rounded-lg text-[11px]" onClick={() => { try { saleQueue.requeue(sale.idempotencyKey) } catch (e) { toast.error(e instanceof Error ? e.message : 'تعذر حفظ الفاتورة على الجهاز') } refresh(); if (navigator.onLine) void sync() }}>
                          إعادة للطابور
                        </Button>
                      )}</td>
                    </tr>
                    {(sale.lastError || sale.status === 'conflict' || sale.resolutions.length > 0) && (
                      <tr key={sale.idempotencyKey + '-detail'} className={sale.status === 'conflict' ? 'bg-[#fff1d6]/60' : ''}>
                        <td colSpan={8} className="text-xs">
                          {sale.lastError && <p className="text-muted-foreground">آخر خطأ: {sale.lastError}</p>}
                          {sale.status === 'conflict' && (
                            <div className="mt-1 space-y-2">
                              {sale.conflicts.map((c, i) => (
                                <p key={i} className="font-bold text-[#92400e]">
                                  {c.reason === 'insufficient_stock' ? 'مخزون غير كافٍ' : c.reason === 'price_changed' ? 'السعر اتغير' : c.reason === 'unknown_variant' ? 'صنف اتحذف أو مش موجود على السيرفر' : c.reason === 'tax_changed' ? `الضريبة اتغيرت على السيرفر (بقت ${c.serverTaxRate ?? '؟'}%${c.serverTaxInclusive ? ' ضمن السعر' : ''})` : c.reason}: مطلوب {c.requested}، متاح {c.available ?? '؟'}{c.serverPrice != null ? `، سعر السيرفر ${c.serverPrice} ج` : ''}
                                </p>
                              ))}
                              <div className="flex flex-wrap gap-1.5">
                                {CONFLICT_ACTIONS.map(a => (
                                  <Button key={a.strategy} variant="outline" size="sm" className="h-10 rounded-xl text-[11px]" title={a.hint} onClick={() => resolve(sale, a.strategy)}>
                                    {a.label}
                                  </Button>
                                ))}
                              </div>
                            </div>
                          )}
                          {sale.resolutions.length > 0 && <p className="mt-1 text-[11px] text-muted-foreground">حلول مسجلة: {sale.resolutions.map(r => r.strategy).join('، ')}</p>}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </PanelCard>
  )
}
