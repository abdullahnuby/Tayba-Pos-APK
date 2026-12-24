'use client'

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'
import { RotateCcw, Eye, Search, ArrowRight, CheckCircle2 } from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP, formatDateTime } from '@/lib/format'
import { EmptyState } from '@/components/empty-state'
import { LoadMore } from '@/components/load-more'
import { openNumericPad } from '@/components/numeric-pad'
import { priceSaleReturn } from '@/lib/return-pricing'
import { stableIdempotencyKey } from '@/lib/idempotency'

interface SaleItem {
  id: string
  variantId: string
  quantity: number
  unitPrice: number
  total: number
  variant: { sku: string; size: string | null; color: string | null; product: { name: string } }
}
interface SaleReturnItem { saleItemId?: string; quantity: number }
interface SaleReturn { id: string; returnNo: string; date: string; total: number; reason: string | null; status: string; sale?: { invoiceNo: string } | null; customer?: { name: string } | null; items: { id: string; quantity: number; unitPrice: number; total: number; variant: { sku: string; product: { name: string } } }[] }
interface Sale { id: string; invoiceNo: string; date: string; subtotal?: number; discount?: number; total: number; paid?: number; status: string; paymentMethod?: RefundMethod; payments?: { method: 'cash'|'card'|'transfer'; amount: number }[]; customer?: { name: string; balance?: number } | null; items: SaleItem[]; returns?: { items: SaleReturnItem[] }[] }

type RefundMethod = 'cash' | 'card' | 'transfer' | 'credit' | 'mixed'
const REFUND_LABEL: Record<string, string> = { cash: 'نقدي من الدرج', card: 'رد على البطاقة', transfer: 'رد تحويل', credit: 'تخفيض رصيد العميل' }

export function ReturnsSection() {
  const qc = useQueryClient()
  const [search, setSearch] = useState('')
  const [returnsPage, setReturnsPage] = useState(1)
  const [salesPage, setSalesPage] = useState(1)
  const [viewing, setViewing] = useState<SaleReturn | null>(null)
  const [newDialogOpen, setNewDialogOpen] = useState(false)
  const [selectedSale, setSelectedSale] = useState<Sale | null>(null)
  const [loadingSale, setLoadingSale] = useState(false)
  const [returnItems, setReturnItems] = useState<{ saleItemId: string; variantId: string; quantity: number; unitPrice: number }[]>([])
  const [reason, setReason] = useState('')
  const [draftNonce, setDraftNonce] = useState('')
  const [managerUsername, setManagerUsername] = useState('')
  const [managerPin, setManagerPin] = useState('')

  const { data: returnsData, isLoading, isFetching: returnsFetching } = useQuery<{ items: SaleReturn[]; total: number; hasMore: boolean }>({
    queryKey: ['sale-returns', search, returnsPage],
    queryFn: async () => { const { fetchPagesUpTo } = await import('@/lib/pagination'); return fetchPagesUpTo<SaleReturn>(`/api/sale-returns?q=${encodeURIComponent(search.trim())}`, returnsPage, 50) },
  })
  const returns = Array.isArray(returnsData?.items) ? returnsData.items : []
  const { data: salesData, isFetching: salesFetching } = useQuery<{ items: Sale[]; total: number; hasMore: boolean }>({
    queryKey: ['sales-for-returns', search, salesPage],
    queryFn: async () => { const { fetchPagesUpTo } = await import('@/lib/pagination'); return fetchPagesUpTo<Sale>(`/api/sales?status=completed&q=${encodeURIComponent(search.trim())}`, salesPage, 50) },
  })
  const sales = Array.isArray(salesData?.items) ? salesData.items : []
  const filteredReturns = returns.filter((r) => !search || r.returnNo.includes(search) || r.sale?.invoiceNo.includes(search) || r.customer?.name?.includes(search))
  const filteredSales = sales.filter((s) => !search || s.invoiceNo.includes(search) || s.customer?.name?.includes(search))

  const createReturn = useMutation({
    mutationFn: async (data: Record<string, unknown>) => {
      const res = await fetch('/api/sale-returns', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      if (!res.ok) { const e = await res.json(); throw new Error(e.error || 'خطأ') }
      return res.json()
    },
    onSuccess: () => {
      ['sale-returns','sales','dashboard-stats','sales-for-returns','pos-products','products','register-sessions','customers','sales-invoices'].forEach(k=>qc.invalidateQueries({ queryKey: [k] }))
      toast.success('تم تسجيل المرتجع وإرجاع الكميات للمخزون')
      closeNewReturn()
    },
    onError: (e: Error) => toast.error(e.message),
  })

  async function openNewReturn(sale: Sale) {
    setLoadingSale(true)
    try {
      const res = await fetch(`/api/sales/${sale.id}`)
      if (!res.ok) throw new Error('تعذر تحميل تفاصيل الفاتورة')
      const detail: Sale = await res.json()
      const alreadyReturned = new Map<string, number>()
      ;(detail.returns || []).forEach((ret) => ret.items.forEach((item) => {
        if (item.saleItemId) alreadyReturned.set(item.saleItemId, (alreadyReturned.get(item.saleItemId) || 0) + item.quantity)
      }))
      setSelectedSale(detail)
      setDraftNonce(crypto.randomUUID())
      setManagerUsername('')
      setManagerPin('')
      setReturnItems((Array.isArray(detail.items) ? detail.items : []).map((it) => ({
        saleItemId: it.id,
        variantId: it.variantId,
        quantity: 0,
        unitPrice: it.unitPrice,
      })))
    } catch (e) { toast.error(e instanceof Error ? e.message : 'تعذر تحميل الفاتورة') }
    finally { setLoadingSale(false) }
  }

  const remainingByItem = useMemo(() => {
    const map = new Map<string, number>()
    if (!selectedSale) return map
    selectedSale.items.forEach((it) => map.set(it.id, it.quantity))
    ;(selectedSale.returns || []).forEach((ret) => ret.items.forEach((item) => {
      if (item.saleItemId) map.set(item.saleItemId, Math.max(0, (map.get(item.saleItemId) || 0) - item.quantity))
    }))
    return map
  }, [selectedSale])

  const hasItems = returnItems.some((item) => item.quantity > 0)
  // Priced exactly like the server: stored line totals, discount share,
  // refund split by the original payment allocations.
  const priced = useMemo(() => {
    if (!selectedSale || !hasItems) return null
    const already = new Map<string, number>()
    ;(selectedSale.returns || []).forEach((ret) => ret.items.forEach((item) => {
      if (item.saleItemId) already.set(item.saleItemId, (already.get(item.saleItemId) || 0) + item.quantity)
    }))
    try {
      const result = priceSaleReturn({
        subtotal: Number(selectedSale.subtotal ?? selectedSale.total),
        discount: Number(selectedSale.discount || 0),
        total: Number(selectedSale.total),
        paid: Number(selectedSale.paid ?? (selectedSale.paymentMethod === 'credit' ? 0 : selectedSale.total)),
        paymentMethod: selectedSale.paymentMethod || 'cash',
        payments: selectedSale.payments || [],
        laterPayments: (selectedSale as any).laterPayments || [],
        priorRefunds: (selectedSale as any).priorRefunds || [],
        lines: selectedSale.items.map((it) => ({ id: it.id, quantity: it.quantity, total: it.total, alreadyReturned: already.get(it.id) || 0 })),
        requested: Object.fromEntries(returnItems.filter((i) => i.quantity > 0).map((i) => [i.saleItemId, i.quantity])),
      })
      // Credit portion is capped at this invoice's remaining debt by
      // priceSaleReturn; the balance cap mirrors the server guard.
      let portions = result.portions.map((portion) => ({ method: portion.method, amount: portion.amount }))
      const credit = portions.find((portion) => portion.method === 'credit')?.amount || 0
      if (credit > 0) {
        const balance = Math.max(0, Number(selectedSale.customer?.balance || 0))
        const applied = Math.min(credit, balance)
        const excess = Math.round((credit - applied) * 100) / 100
        if (excess > 0) {
          portions = portions.filter((portion) => portion.method !== 'credit')
          if (applied > 0) portions.push({ method: 'credit', amount: applied })
          const cash = portions.find((portion) => portion.method === 'cash')
          if (cash) cash.amount = Math.round((cash.amount + excess) * 100) / 100
          else portions.push({ method: 'cash', amount: excess })
        }
      }
      portions = portions.filter((portion) => portion.amount > 0).sort((a, b) => b.amount - a.amount)
      return { total: result.total, portions, refundMethod: (portions.length === 1 ? portions[0].method : 'mixed') as RefundMethod }
    } catch { return null }
  }, [selectedSale, returnItems, hasItems])
  const returnTotal = priced?.total || 0
  // Manager threshold is on the whole refund (every method), not cash only.
  const needsManager = returnTotal > 200

  function closeNewReturn() { setNewDialogOpen(false); setSelectedSale(null); setReturnItems([]); setReason(''); setDraftNonce(''); setManagerUsername(''); setManagerPin('') }
  function submitReturn() {
    const valid = returnItems.filter((i) => i.quantity > 0)
    if (!selectedSale || valid.length === 0) return toast.error('حدد صنفًا واحدًا على الأقل')
    if (needsManager && (!managerUsername.trim() || !/^\d{4}$|^\d{6}$/.test(managerPin))) {
      return toast.error('المرتجع أكبر من 200 — أدخل اسم المدير وPIN للموافقة')
    }
    const payload: Record<string, unknown> = {
      saleId: selectedSale.id,
      reason: reason.trim() || null,
      refundMethod: priced?.refundMethod,
      items: valid.map((item) => ({
        saleItemId: item.saleItemId,
        variantId: item.variantId,
        quantity: item.quantity,
      })),
    }
    if (needsManager) {
      payload.managerApproved = true
      payload.managerUsername = managerUsername.trim()
      payload.managerPin = managerPin
    }
    // Same draft + same payload retries with the same key after a network
    // failure instead of recording the return twice.
    payload.idempotencyKey = stableIdempotencyKey('return', draftNonce || selectedSale.id, payload)
    createReturn.mutate(payload)
  }

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        
        <Button className="min-h-11 w-full sm:w-auto" onClick={() => setNewDialogOpen(true)}><RotateCcw className="size-4" /> مرتجع جديد</Button>
      </div>

      <Card><CardContent className="p-3"><div className="relative"><Search className="pointer-events-none absolute right-3 top-3 size-4 text-muted-foreground" /><Input className="h-11 pr-9" placeholder="ابحث برقم الفاتورة أو العميل أو المرتجع..." value={search} onChange={(e) => { setSearch(e.target.value); setReturnsPage(1); setSalesPage(1) }} /></div></CardContent></Card>

      <Card>
        <CardHeader><CardTitle className="text-base">المرتجعات ({returnsData?.total ?? filteredReturns.length})</CardTitle></CardHeader>
        <CardContent className="p-3 sm:p-6">
          {isLoading ? <div className="space-y-2">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-14 w-full" />)}</div> : filteredReturns.length === 0 ? <EmptyState title="لا توجد مرتجعات" description="ابدأ من زر مرتجع جديد واختر الفاتورة" icon={RotateCcw} /> : (
            <div className="max-h-[60vh] overflow-auto rounded-md border">
              <Table className="kayan-tech-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>رقم المرتجع</TableHead>
                    <TableHead>الفاتورة</TableHead>
                    <TableHead>العميل</TableHead>
                    <TableHead className="kt-hide-sm">التاريخ</TableHead>
                    <TableHead>القيمة</TableHead>
                    <TableHead className="kt-hide-md">السبب</TableHead>
                    <TableHead>عرض</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredReturns.map((r) => (
                    <TableRow key={r.id} className="cursor-pointer" onClick={() => setViewing(r)}>
                      <TableCell className="kt-num font-mono font-bold">{r.returnNo}</TableCell>
                      <TableCell className="kt-num font-mono">{r.sale?.invoiceNo || '—'}</TableCell>
                      <TableCell className="whitespace-normal break-words">{r.customer?.name || 'عميل نقدي'}</TableCell>
                      <TableCell className="kt-hide-sm kt-num whitespace-normal leading-tight">{formatDateTime(r.date)}</TableCell>
                      <TableCell className="kt-num font-black"><Badge>{formatEGP(r.total)} ج.م</Badge></TableCell>
                      <TableCell className="kt-hide-md whitespace-normal break-words">{r.reason || 'بدون سبب'}</TableCell>
                      <TableCell><Button variant="ghost" size="icon" className="size-10" aria-label={`عرض المرتجع ${r.returnNo}`} onClick={() => setViewing(r)}><Eye className="size-4" /></Button></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <LoadMore loaded={returns.length} total={returnsData?.total ?? returns.length} hasMore={Boolean(returnsData?.hasMore)} loading={returnsFetching} onLoadMore={() => setReturnsPage(p => p + 1)} />
        </CardContent>
      </Card>

      <Dialog open={newDialogOpen} onOpenChange={(open) => { if (!open) closeNewReturn(); else setNewDialogOpen(true) }}>
        <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[820px]">
          <DialogHeader className="shrink-0 border-b px-4 py-4 text-right sm:px-6"><DialogTitle>مرتجع بيع جديد</DialogTitle><DialogDescription>ابحث عن الفاتورة ثم حدد الأصناف والكميات المتاحة للإرجاع.</DialogDescription></DialogHeader>
          {!selectedSale ? <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-6">
            <div className="mb-3 rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">يمكنك البحث برقم الفاتورة أو اسم العميل. يتم تحميل تفاصيل الفاتورة قبل اختيار الكميات لضمان عرض المتبقي الحقيقي.</div>
            {filteredSales.length === 0 ? <EmptyState title="لا توجد فواتير" description="جرّب تغيير البحث" icon={Search} /> : <div className="overflow-x-auto rounded-md border"><Table className="kayan-tech-table"><TableHeader><TableRow><TableHead>رقم الفاتورة</TableHead><TableHead>العميل</TableHead><TableHead className="kt-hide-sm">التاريخ</TableHead><TableHead>الإجمالي</TableHead><TableHead /></TableRow></TableHeader><TableBody>{filteredSales.map((s) => <TableRow key={s.id} className={loadingSale ? 'opacity-50' : 'cursor-pointer'} onClick={() => { if (!loadingSale) openNewReturn(s) }}><TableCell className="kt-num font-mono font-bold">{s.invoiceNo}</TableCell><TableCell className="whitespace-normal break-words">{s.customer?.name || 'عميل نقدي'}</TableCell><TableCell className="kt-hide-sm kt-num whitespace-normal leading-tight">{formatDateTime(s.date)}</TableCell><TableCell className="kt-num font-black">{formatEGP(s.total)} ج.م</TableCell><TableCell><ArrowRight className="size-4" /></TableCell></TableRow>)}</TableBody></Table></div>}
            <LoadMore loaded={sales.length} total={salesData?.total ?? sales.length} hasMore={Boolean(salesData?.hasMore)} loading={salesFetching} onLoadMore={() => setSalesPage(p => p + 1)} label="تحميل فواتير أقدم" />
          </div> : <>
            <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-6">
              <button className="mb-3 flex min-h-11 items-center gap-2 text-sm font-medium text-muted-foreground" onClick={() => setSelectedSale(null)}><ArrowRight className="size-4" /> اختيار فاتورة أخرى</button>
              <div className="rounded-xl border bg-muted/20 p-3"><div className="flex flex-wrap items-center gap-2 text-sm"><span className="font-mono font-semibold">{selectedSale.invoiceNo}</span><span>·</span><span>{selectedSale.customer?.name || 'عميل نقدي'}</span><span className="font-bold">{formatEGP(selectedSale.total)} ج.م</span></div></div>

              <div className="mt-3 overflow-x-auto rounded-md border">
                <Table className="kayan-tech-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>المنتج</TableHead>
                      <TableHead>المقاس واللون</TableHead>
                      <TableHead className="kt-hide-sm">SKU</TableHead>
                      <TableHead className="kt-hide-sm">مباعة</TableHead>
                      <TableHead>متبقي</TableHead>
                      <TableHead>المرتجع</TableHead>
                      <TableHead>السعر</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(selectedSale.items || []).map((it) => { const remaining = remainingByItem.get(it.id) ?? Number(it.quantity || 0); const ret = returnItems.find((r) => r.saleItemId === it.id); const qty = ret?.quantity || 0; return (
                      <TableRow key={it.id}>
                        <TableCell className="whitespace-normal break-words font-medium">{it.variant.product.name}</TableCell>
                        <TableCell className="whitespace-normal">{it.variant.size || 'بدون مقاس'} · {it.variant.color || 'بدون لون'}</TableCell>
                        <TableCell className="kt-hide-sm font-mono">{it.variant.sku}</TableCell>
                        <TableCell className="kt-hide-sm kt-num">{it.quantity}</TableCell>
                        <TableCell className="kt-num font-black">{remaining}</TableCell>
                        <TableCell><button type="button" disabled={remaining === 0} onClick={() => openNumericPad({ value: String(qty), title: `كمية مرتجع ${it.variant.product.name}`, min: 0, max: remaining, onCommit: v => { const next = Math.min(remaining, Math.max(0, Math.floor(Number(v) || 0))); setReturnItems(items => items.map(r => r.saleItemId === it.id ? { ...r, quantity: next } : r)) } })} className="flex h-11 w-16 items-center justify-center rounded-xl border font-semibold disabled:opacity-40 sm:w-20">{qty}</button></TableCell>
                        <TableCell className="kt-num font-semibold">{formatEGP(it.unitPrice)} ج.م</TableCell>
                      </TableRow>
                    ) })}
                  </TableBody>
                </Table>
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-2"><div className="space-y-1.5"><Label htmlFor="reason">سبب المرتجع <span className="text-muted-foreground">(اختياري)</span></Label><Input id="reason" className="h-11" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="مقاس غير مناسب، عيب، تبديل..." /></div><div className="space-y-1.5"><Label>طريقة الرد — زي ما العميل دفع بالظبط</Label><div className="flex min-h-11 flex-wrap items-center gap-1.5 rounded-xl border bg-muted/30 px-3 py-2">{priced ? priced.portions.map((portion) => <Badge key={portion.method} variant="secondary">{REFUND_LABEL[portion.method]}: {formatEGP(portion.amount)} ج.م</Badge>) : <span className="text-xs text-muted-foreground">حدد كمية المرتجع عشان يظهر الرد</span>}</div>{selectedSale.discount ? <div className="text-[11px] text-muted-foreground">المبلغ صافي بعد نصيب الأصناف من خصم الفاتورة ({formatEGP(selectedSale.discount)} ج.م)</div> : null}</div></div>
              {needsManager && <div className="mt-3 grid gap-3 rounded-xl border border-amber-300 bg-amber-50 p-3 sm:grid-cols-2"><div className="space-y-1.5"><Label>موافقة المدير — المرتجع أكبر من 200</Label><Input className="h-11" value={managerUsername} onChange={(e) => setManagerUsername(e.target.value)} placeholder="اسم مستخدم المدير" /></div><div className="space-y-1.5"><Label>PIN المدير</Label><button type="button" className="flex h-11 w-full items-center justify-center rounded-xl border bg-background font-black" onClick={() => openNumericPad({ value: managerPin, title: 'PIN المدير', maxLength: 6, password: true, onCommit: setManagerPin })}>{managerPin ? '•'.repeat(managerPin.length) : 'أدخل PIN المدير'}</button></div></div>}
            </div>
            <DialogFooter className="shrink-0 border-t bg-background p-3 sm:p-6"><div className="flex w-full items-center justify-between gap-3"><div><div className="text-xs text-muted-foreground">إجمالي المرتجع</div><div className="text-xl font-bold">{formatEGP(returnTotal)} ج.م</div></div><Button className="min-h-12 flex-1 sm:flex-none sm:min-w-40" onClick={submitReturn} disabled={!hasItems || createReturn.isPending}>{createReturn.isPending ? 'جارٍ الحفظ...' : 'تأكيد المرتجع'}</Button></div></DialogFooter>
          </>}
        </DialogContent>
      </Dialog>

      <Dialog open={!!viewing} onOpenChange={(o) => !o && setViewing(null)}><DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-[600px]">{viewing && <><DialogHeader><DialogTitle>تفاصيل المرتجع {viewing.returnNo}</DialogTitle><DialogDescription>الفاتورة: {viewing.sale?.invoiceNo || '—'} · {formatDateTime(viewing.date)}</DialogDescription></DialogHeader><div className="overflow-x-auto rounded-md border"><Table className="kayan-tech-table"><TableHeader><TableRow><TableHead>المنتج</TableHead><TableHead className="kt-hide-sm">SKU</TableHead><TableHead>الكمية</TableHead><TableHead>السعر</TableHead><TableHead>الإجمالي</TableHead></TableRow></TableHeader><TableBody>{(Array.isArray(viewing.items) ? viewing.items : []).map((it) => <TableRow key={it.id}><TableCell className="whitespace-normal break-words font-medium">{it.variant.product.name}</TableCell><TableCell className="kt-hide-sm font-mono">{it.variant.sku}</TableCell><TableCell className="kt-num">{it.quantity}</TableCell><TableCell className="kt-num">{formatEGP(it.unitPrice)}</TableCell><TableCell className="kt-num font-black">{formatEGP(it.total)} ج.م</TableCell></TableRow>)}</TableBody></Table></div><div className="rounded-xl border bg-muted/30 p-4"><div className="flex justify-between font-bold"><span>إجمالي المرتجع</span><span>{formatEGP(viewing.total)} ج.م</span></div>{viewing.reason && <div className="mt-2 text-xs text-muted-foreground">السبب: {viewing.reason}</div>}<div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground"><CheckCircle2 className="size-4" /> تم تسجيل العملية</div></div></>}</DialogContent></Dialog>
    </div>
  )
}
