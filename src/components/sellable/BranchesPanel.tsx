'use client'

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeftRight, BarChart3, Plus, Store, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { aggregateSales, readJson, validateTransferDraft, writeJson, SELLABLE_KEYS, type TransferDraft } from '@/lib/sellable'
import { HonestNote, PanelCard, StateBadge } from './status-bits'
import { useBranches } from './use-branches'

const money = (n: number) => `${n.toLocaleString('ar-EG', { maximumFractionDigits: 2 })} ج`

export function BranchesPanel({ role }: { role: string }) {
  const { serverMode, branches, selected, select, addLocalBranch, refresh, apiError } = useBranches()
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)

  const [drafts, setDrafts] = useState<TransferDraft[]>(() => readJson(SELLABLE_KEYS.transferDrafts, []))
  const [fromId, setFromId] = useState('')
  const [toId, setToId] = useState('')
  const [productQuery, setProductQuery] = useState('')
  const [picked, setPicked] = useState<{ variantId: string; label: string; quantity: number } | null>(null)
  const [qty, setQty] = useState('1')

  const products = useQuery<Array<{ variantId: string; label: string; quantity: number }>>({
    queryKey: ['transfer-products', productQuery, fromId, selected?.id],
    queryFn: async () => {
      const fromBranch = fromId || selected?.id || ''
      const branchParam = /^[0-9a-f-]{36}$/i.test(fromBranch) ? `&branchId=${fromBranch}` : ''
      const r = await fetch(`/api/products?pageSize=50${branchParam}${productQuery ? `&q=${encodeURIComponent(productQuery)}` : ''}`)
      if (!r.ok) return []
      const data = await r.json()
      const items = Array.isArray(data) ? data : data.items || []
      return items.flatMap((p: any) =>
        (p.variants || []).map((v: any) => ({
          variantId: String(v.id),
          label: `${p.name}${v.size ? ` — ${v.size}` : ''}${v.color ? ` — ${v.color}` : ''}`,
          quantity: Number(v.quantity || 0),
        })),
      )
    },
    enabled: productQuery.trim().length >= 2,
    retry: false,
  })

  const summary = useQuery<any>({
    queryKey: ['branches-summary'],
    queryFn: async () => {
      const r = await fetch('/api/reports/branches-summary')
      if (!r.ok) return null
      return r.json()
    },
    enabled: serverMode,
    retry: false,
  })
  const sales = useQuery({
    queryKey: ['aggregate-sales'],
    queryFn: async () => {
      const { fetchAllPages } = await import('@/lib/pagination')
      const { items } = await fetchAllPages<any>('/api/sales?status=completed', { pageSize: 500 })
      return aggregateSales(items)
    },
    enabled: !serverMode || summary.isError,
    retry: false,
  })
  const transfers = useQuery<any>({
    queryKey: ['stock-transfers'],
    queryFn: async () => {
      const r = await fetch('/api/stock-transfers')
      if (!r.ok) return null
      return r.json()
    },
    enabled: serverMode,
    retry: false,
  })
  const [transferKey, setTransferKey] = useState(() => `transfer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const [transferBusy, setTransferBusy] = useState(false)

  async function executeTransfer(fromBranchId: string, toBranchId: string, items: Array<{ variantId: string; quantity: number }>, key: string) {
    const r = await fetch('/api/stock-transfers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromBranchId, toBranchId, items, idempotencyKey: key }),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(data.error || 'تعذر تنفيذ التحويل')
    return data
  }

  const errors = useMemo(
    () =>
      validateTransferDraft({
        fromBranchId: fromId || selected?.id || '',
        toBranchId: toId,
        productLabel: picked?.label || '',
        quantity: Number(qty),
        availableQuantity: picked?.quantity ?? null,
      }),
    [fromId, toId, picked, qty, selected],
  )

  async function createBranch() {
    const cleanCode = code.trim().toUpperCase()
    if (!/^[A-Z0-9]{2,8}$/.test(cleanCode) || !name.trim()) {
      toast.error('كود الفرع (حروف/أرقام إنجليزية 2–8) واسم الفرع مطلوبان')
      return
    }
    setBusy(true)
    try {
      if (serverMode && !apiError) {
        const r = await fetch('/api/branches', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: cleanCode, name: name.trim() }),
        })
        const data = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(data.error || 'تعذر إنشاء الفرع')
        toast.success('اتعمل الفرع على السيرفر')
        refresh()
      } else {
        addLocalBranch({ id: `local-${cleanCode}`, code: cleanCode, name: name.trim(), localOnly: true })
        toast.success('اتحفظت مسودة فرع محلية على هذا الجهاز فقط')
      }
      setCode('')
      setName('')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر إنشاء الفرع')
    } finally {
      setBusy(false)
    }
  }

  async function saveDraft() {
    if (errors.length) return
    const fromBranchId = fromId || selected?.id || ''
    if (serverMode && /^[0-9a-f-]{36}$/i.test(fromBranchId) && /^[0-9a-f-]{36}$/i.test(toId) && picked) {
      setTransferBusy(true)
      try {
        const data = await executeTransfer(fromBranchId, toId, [{ variantId: picked.variantId, quantity: Number(qty) }], transferKey)
        toast.success(data.duplicate ? 'التحويل ده اتنفذ قبل كده بنفس المفتاح — ما اتكررش' : 'اتنفذ التحويل واتخصم من فرع واتضاف للتاني')
        setTransferKey(`transfer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
        setPicked(null); setProductQuery('')
        transfers.refetch(); summary.refetch()
      } catch (e) {
        toast.error(e instanceof Error ? e.message : 'تعذر تنفيذ التحويل')
      } finally { setTransferBusy(false) }
      return
    }
    const draft: TransferDraft = {
      id: `tr-${Date.now()}`,
      fromBranchId: fromId || selected?.id || '',
      toBranchId: toId,
      productLabel: picked!.label,
      variantId: picked!.variantId,
      quantity: Number(qty),
      createdAt: new Date().toISOString(),
      status: 'draft-needs-server',
    }
    const next = [draft, ...drafts]
    setDrafts(next)
    writeJson(SELLABLE_KEYS.transferDrafts, next)
    toast.success('اتحفظت مسودة تحويل محلية — التنفيذ الفعلي في وضع السيرفر')
  }

  const branchName = (id: string) => branches.find(b => b.id === id)?.name || id

  return (
    <div className="space-y-4">
      <PanelCard
        icon={<Store className="size-4" />}
        title="الفروع"
        description="اختر الفرع اللي بتعرضه، وأضف فرعًا جديدًا. كل فرع له مخزونه في قاعدة البيانات."
        badge={<StateBadge state={branches.length > 1 ? 'unknown' : 'needs-server'} label={branches.length ? `${branches.length} فرع` : 'لا فروع ظاهرة'} />}
      >
        {apiError && <HonestNote>تعذر قراءة الفروع من السيرفر الآن؛ اللي ظاهر تحت مسودات محلية على هذا الجهاز فقط.</HonestNote>}
        <div className="overflow-x-auto rounded-2xl border">
          <table className="kayan-tech-table">
            <thead><tr><th>الفرع</th><th>الكود</th><th className="kt-hide-sm">العنوان</th><th>الحالة</th></tr></thead>
            <tbody>
              {branches.map(b => (
                <tr key={b.id} onClick={() => select(b.id)} aria-selected={selected?.id === b.id}
                  className={`cursor-pointer ${selected?.id === b.id ? 'bg-[#fff1d6]/70 font-black' : ''}`}>
                  <td className="font-black">{b.name}</td>
                  <td dir="ltr" className="kt-num">{b.code}</td>
                  <td className="kt-hide-sm text-muted-foreground">{b.address || '—'}</td>
                  <td>{b.localOnly ? 'مسودة محلية — لا تفصل المخزون لوحدها' : selected?.id === b.id ? 'الفرع المختار للعرض' : 'اضغط للاختيار'}</td>
                </tr>
              ))}
              {!branches.length && <tr><td colSpan={4} className="py-6 text-center text-muted-foreground">لا توجد فروع ظاهرة بعد — أضف أول فرع تحت.</td></tr>}
            </tbody>
          </table>
        </div>

        <div className="grid gap-2 rounded-2xl border bg-muted/30 p-3 sm:grid-cols-[1fr_2fr_auto]">
          <div className="space-y-1">
            <Label htmlFor="branch-code" className="text-xs">كود الفرع</Label>
            <Input id="branch-code" value={code} onChange={e => setCode(e.target.value.toUpperCase())} placeholder="BR2" dir="ltr" className="h-11 rounded-xl" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="branch-name" className="text-xs">اسم الفرع</Label>
            <Input id="branch-name" value={name} onChange={e => setName(e.target.value)} placeholder="مثال: فرع الأقصر الثاني" className="h-11 rounded-xl" />
          </div>
          <Button className="h-11 self-end rounded-xl font-black" onClick={() => void createBranch()} disabled={busy || role !== 'admin'}>
            <Plus className="size-4" /> إضافة فرع
          </Button>
        </div>
        {role !== 'admin' && <p className="text-[11px] text-muted-foreground">إضافة فرع للمدير العام فقط.</p>}
        <HonestNote>
          اختيار الفرع بيُستخدم هنا في بحث التحويل والتقارير (الـAPI بيقبل branchId وبيتحقق من صلاحيتك على الفرع). نقطة البيع نفسها لسه على فرع المستخدم المسجل لحد ما يتربط اختيار الفرع فيها — مش هنوهمك إنه اتبدل هناك وهو ما اتبدلش.
        </HonestNote>
      </PanelCard>

      <PanelCard
        icon={<ArrowLeftRight className="size-4" />}
        title="تحويلات بين الفروع"
        description="صنف واقف هنا ومطلوب هناك: في وضع السيرفر التحويل بيتنفذ فورًا بمفتاح ثابت ضد التكرار، وفي الوضع المحلي بيتحفظ كمسودة."
        badge={<StateBadge state={serverMode ? 'ready' : 'unknown'} label={serverMode ? 'تنفيذ فعلي على السيرفر' : 'مسودات محلية'} />}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label className="text-xs">من فرع</Label>
            <select className="h-11 w-full rounded-xl border bg-background px-3 text-sm font-bold" value={fromId || selected?.id || ''} onChange={e => setFromId(e.target.value)}>
              <option value="">اختر…</option>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">إلى فرع</Label>
            <select className="h-11 w-full rounded-xl border bg-background px-3 text-sm font-bold" value={toId} onChange={e => setToId(e.target.value)}>
              <option value="">اختر…</option>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label className="text-xs">الصنف (ابحث بالاسم)</Label>
            <Input value={productQuery} onChange={e => { setProductQuery(e.target.value); setPicked(null) }} placeholder="مثال: بيجامة قطن" className="h-11 rounded-xl" />
            {picked && <p className="text-xs font-bold text-[#15803d]">المختار: {picked.label} — المتاح في فرعك: {picked.quantity}</p>}
            {!picked && (products.data?.length ?? 0) > 0 && (
              <div className="max-h-44 space-y-1 overflow-auto rounded-2xl border p-1.5">
                {products.data!.slice(0, 30).map(p => (
                  <button key={p.variantId} type="button" className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-start text-xs font-bold hover:bg-muted/60" onClick={() => setPicked(p)}>
                    <span className="truncate">{p.label}</span>
                    <span className="shrink-0 text-muted-foreground">متاح {p.quantity}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="space-y-1">
            <Label className="text-xs">الكمية</Label>
            <Input value={qty} onChange={e => setQty(e.target.value.replace(/[^0-9.]/g, ''))} inputMode="decimal" dir="ltr" className="h-11 rounded-xl text-center font-black" />
          </div>
          <Button className="h-11 self-end rounded-xl font-black" disabled={errors.length > 0 || transferBusy} onClick={() => void saveDraft()}>
            {transferBusy ? 'جارٍ التنفيذ…' : serverMode ? 'تنفيذ التحويل' : 'حفظ مسودة تحويل'}
          </Button>
        </div>
        {errors.length > 0 && <p className="text-[11px] font-bold text-[#d97706]">{errors[0]}</p>}
        {drafts.length > 0 && (
          <div className="overflow-x-auto rounded-2xl border">
            <table className="kayan-tech-table">
              <thead><tr><th>الصنف</th><th>الكمية</th><th>من ← إلى</th><th className="kt-hide-sm">التاريخ</th><th>الحالة</th><th /></tr></thead>
              <tbody>
                {drafts.map(d => (
                  <tr key={d.id}>
                    <td className="font-black">{d.productLabel}</td>
                    <td className="kt-num">{d.quantity}</td>
                    <td>{branchName(d.fromBranchId)} ← {branchName(d.toBranchId)}</td>
                    <td className="kt-hide-sm text-muted-foreground">{new Date(d.createdAt).toLocaleString('ar-EG')}</td>
                    <td>مسودة لم تُنفذ على المخزون</td>
                    <td><Button variant="ghost" size="icon" aria-label="حذف المسودة" onClick={() => { const next = drafts.filter(x => x.id !== d.id); setDrafts(next); writeJson(SELLABLE_KEYS.transferDrafts, next) }}><Trash2 className="size-4" /></Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </PanelCard>

      <PanelCard
        icon={<BarChart3 className="size-4" />}
        title="تقرير مجمّع للفروع"
        description="مبيعات ومرتجعات ومصروفات وقيمة مخزون كل فرع، والإجمالي المجمّع — من تقرير السيرفر مباشرة."
        badge={<StateBadge state={summary.data ? 'ready' : 'unknown'} label={summary.data ? 'من السيرفر — كل الفروع' : 'فرعك الحالي فقط'} />}
      >
        <div className="overflow-x-auto rounded-2xl border">
          <table className="kayan-tech-table min-w-[560px]">
            <thead>
              <tr className="border-b bg-muted/40 text-xs text-muted-foreground">
                <th className="p-3 text-start font-bold">الفرع</th>
                <th className="p-3 text-start font-bold">فواتير</th>
                <th className="p-3 text-start font-bold">صافي المبيعات</th>
                <th className="p-3 text-start font-bold">مرتجعات</th>
                <th className="p-3 text-start font-bold">مصروفات</th>
                <th className="p-3 text-start font-bold">قيمة المخزون</th>
              </tr>
            </thead>
            <tbody>
              {summary.data?.branches?.length ? summary.data.branches.map((b: any) => (
                <tr key={b.id} className="border-b last:border-0">
                  <td className="p-3 font-black">{b.name} <span className="text-[11px] text-muted-foreground" dir="ltr">{b.code}</span></td>
                  <td className="p-3">{b.salesCount}</td>
                  <td className="p-3 font-black">{money(Number(b.netSales))}</td>
                  <td className="p-3">{money(Number(b.returnsTotal))}</td>
                  <td className="p-3">{money(Number(b.expensesTotal))}</td>
                  <td className="p-3">{money(Number(b.inventoryValue))}</td>
                </tr>
              )) : (
                <tr className="border-b last:border-0">
                  <td className="p-3 font-black">فرعك الحالي</td>
                  <td className="p-3">{sales.data ? sales.data.invoices : sales.isLoading ? '…' : 'غير متاح'}</td>
                  <td className="p-3 font-black">{sales.data ? money(sales.data.total) : '—'}</td>
                  <td className="p-3 text-xs text-muted-foreground" colSpan={3}>التقرير المجمّع الكامل في وضع السيرفر</td>
                </tr>
              )}
              {summary.data?.totals && (
                <tr className="bg-[#eef3fb] font-black">
                  <td className="p-3">الإجمالي المجمّع</td>
                  <td className="p-3">{summary.data.totals.salesCount}</td>
                  <td className="p-3">{money(Number(summary.data.totals.netSales))}</td>
                  <td className="p-3">{money(Number(summary.data.totals.returnsTotal))}</td>
                  <td className="p-3">{money(Number(summary.data.totals.expensesTotal))}</td>
                  <td className="p-3">{money(Number(summary.data.totals.inventoryValue))}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {transfers.data?.items?.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-sm font-black">آخر التحويلات المنفذة</div>
            {transfers.data.items.slice(0, 10).map((t: any) => (
              <div key={t.id} className="rounded-2xl border bg-card p-3 text-xs">
                <b>{t.fromName || t.fromCode} ← {t.toName || t.toCode}</b> · {t.itemsCount} صنف / {t.totalQuantity} قطعة · {t.status} · {new Date(t.createdAt).toLocaleString('ar-EG')}
              </div>
            ))}
          </div>
        )}
      </PanelCard>
    </div>
  )
}
