'use client'

import { useMemo, useState } from 'react'
import { escapeHtml } from '@/lib/utils'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import { PrintPreviewDialog } from '@/components/print-preview-dialog'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow,
} from '@/components/ui/table'
import { Printer, Receipt, RefreshCw, Pencil, Trash2, Search, Plus, Minus, X } from 'lucide-react'
import { toast } from 'sonner'
import { openNumericPad } from '@/components/numeric-pad'
import {
  formatDate, formatDateTime, formatEGP, paymentMethodLabel,
  saleStatusBadgeVariant, saleStatusLabel, todayISO, daysAgoISO,
} from '@/lib/format'

function money(v: number) { return `${formatEGP(v)} ج.م` }

interface InvoiceRow {
  id: string; invoiceNo: string; date: string; status: string
  total: number; paid: number; discount: number; paymentMethod: string
  customer: { name: string; phone: string | null } | null
  user: { name: string } | null
  itemsCount: number
}

interface InvoiceItem {
  id: string; variantId: string; quantity: number; unitPrice: number; unitCost: number; total: number
  sku?: string; product_name?: string; warehouseName?: string | null; variant?: { sku?: string | null; size?: string | null; color?: string | null; product?: { name?: string | null } | null }
}

interface InvoiceDetail extends InvoiceRow {
  customerId: string | null
  items: InvoiceItem[]
}

type Period = 'today' | 'week' | 'month' | 'custom'

function periodRange(period: Period, customFrom: string, customTo: string) {
  if (period === 'today') return { from: todayISO(), to: todayISO() }
  if (period === 'week') return { from: daysAgoISO(6), to: todayISO() }
  if (period === 'month') return { from: daysAgoISO(29), to: todayISO() }
  return { from: customFrom, to: customTo }
}

export function SalesInvoicesSection() {
  const qc = useQueryClient()
  const [period, setPeriod] = useState<Period>('today')
  const [customFrom, setCustomFrom] = useState(daysAgoISO(7))
  const [customTo, setCustomTo] = useState(todayISO())
  const [search, setSearch] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [editMode, setEditMode] = useState(false)
  const [editDate, setEditDate] = useState('')
  const [editDiscount, setEditDiscount] = useState(0)
  const [editItems, setEditItems] = useState<Array<{ variantId: string; quantity: number; price: number; name: string; sku: string }>>([])
  const [voidReason, setVoidReason] = useState('')
  const [confirmVoid, setConfirmVoid] = useState(false)
  const [printPreview, setPrintPreview] = useState<{ title: string; html: string } | null>(null)

  const { from, to } = periodRange(period, customFrom, customTo)

  const storeSettings = useQuery<any>({ queryKey: ['store-settings'], queryFn: async () => { const r = await fetch('/api/store-settings'); return r.ok ? r.json() : {} } })
  const storeName = String(storeSettings.data?.storeName || 'طيبه ستور')
  const listQuery = useQuery<{ items: InvoiceRow[]; total: number }>({
    queryKey: ['sales-invoices', from, to, search],
    queryFn: async () => {
      const params = new URLSearchParams({ status: 'completed', from, to })
      if (search.trim()) params.set('search', search.trim())
      // Every page: period totals below must cover the whole period,
      // not a silently capped first 500 invoices.
      const { fetchAllPages } = await import('@/lib/pagination')
      return fetchAllPages<InvoiceRow>(`/api/sales?${params.toString()}`, { pageSize: 500 })
    },
  })

  const detailQuery = useQuery<InvoiceDetail>({
    queryKey: ['sale-detail', openId],
    queryFn: async () => {
      const r = await fetch(`/api/sales/${openId}`)
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'تعذر تحميل الفاتورة')
      return j
    },
    enabled: !!openId,
  })

  const items: InvoiceRow[] = (Array.isArray(listQuery.data?.items) ? listQuery.data.items : []).map((r: any) => ({
    ...r,
    invoiceNo: r.invoiceNo || r.invoice_no || '—',
    paymentMethod: r.paymentMethod || r.payment_method || 'cash',
  }))
  const totals = useMemo(() => {
    const totalSales = items.reduce((s, r) => s + Number(r.total || 0), 0)
    const totalDiscount = items.reduce((s, r) => s + Number(r.discount || 0), 0)
    return { count: items.length, totalSales, totalDiscount, avg: items.length ? totalSales / items.length : 0 }
  }, [items])

  function openInvoice(id: string) {
    setOpenId(id); setEditMode(false); setVoidReason(''); setConfirmVoid(false)
  }

  function startEdit(d: InvoiceDetail) {
    setEditDate(d.date?.slice(0, 10) || todayISO())
    setEditDiscount(Number(d.discount || 0))
    setEditItems((Array.isArray(d.items)?d.items:[]).map(i => ({ variantId: i.variantId, quantity: Number(i.quantity), price: Number(i.unitPrice), name: i.product_name || '', sku: i.sku || '' })))
    setEditMode(true)
  }

  const editMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/sales/${openId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'edit',
          date: editDate || undefined,
          discount: editDiscount,
          items: editItems.map(i => ({ variantId: i.variantId, quantity: i.quantity, price: i.price })),
        }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'فشل تعديل الفاتورة')
      return j
    },
    onSuccess: () => {
      toast.success('تم تعديل الفاتورة')
      setEditMode(false)
      qc.invalidateQueries({ queryKey: ['sales-invoices'] })
      qc.invalidateQueries({ queryKey: ['sale-detail', openId] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const voidMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/sales/${openId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'void', voidReason: voidReason || 'حذف من صفحة الفواتير' }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'فشل حذف الفاتورة')
      return j
    },
    onSuccess: () => {
      toast.success('تم حذف الفاتورة وإرجاع المخزون')
      setOpenId(null)
      qc.invalidateQueries({ queryKey: ['sales-invoices'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })

  function updateItemQty(idx: number, delta: number) {
    setEditItems(prev => prev.map((it, i) => i === idx ? { ...it, quantity: Math.max(1, it.quantity + delta) } : it))
  }
  function updateItemPrice(idx: number, value: string) {
    const v = Number(value)
    setEditItems(prev => prev.map((it, i) => i === idx ? { ...it, price: Number.isFinite(v) ? v : it.price } : it))
  }
  const editTotal = editItems.reduce((s, i) => s + i.quantity * i.price, 0) - editDiscount

  function printInvoice(d: InvoiceDetail) {
    const win = window.open('', '_blank', 'width=900,height=900')
    if (!win) return toast.error('اسمح بفتح نافذة الطباعة')
    const itemsHtml = (Array.isArray(d.items)?d.items:[]).map(it => `<tr><td>${escapeHtml(it.product_name || 'صنف')}<div class="muted">${escapeHtml(it.sku || '')}${it.variant?.size ? ` · ${escapeHtml(it.variant.size)}` : ''}${it.variant?.color ? ` · ${escapeHtml(it.variant.color)}` : ''}</div></td><td>${it.quantity}</td><td>${formatEGP(it.unitPrice)} ج.م</td><td>${formatEGP(it.total)} ج.م</td></tr>`).join('')
    win.document.write(`<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>فاتورة ${escapeHtml(d.invoiceNo)}</title><style>body{font-family:Arial,sans-serif;margin:0;padding:24px;color:#111}.sheet{max-width:780px;margin:auto}.head{text-align:center;border-bottom:1px dashed #999;padding-bottom:14px}.title{font-size:26px;font-weight:800}.meta{font-size:12px;color:#555;margin-top:6px}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{padding:9px 6px;border-bottom:1px solid #eee;text-align:right;font-size:13px}th{background:#f5f5f5}.muted{font-size:10px;color:#777;margin-top:3px}.totals{margin-top:18px;margin-right:auto;width:300px}.row{display:flex;justify-content:space-between;padding:6px 0}.grand{font-size:18px;font-weight:800;border-top:1px solid #222;margin-top:6px;padding-top:10px}@media print{@page{margin:8mm}body{padding:0}.sheet{max-width:none}}</style></head><body><div class="sheet"><div class="head"><div class="title">${escapeHtml(storeName)}</div><div>فاتورة مبيعات</div><div class="meta">رقم الفاتورة: ${escapeHtml(d.invoiceNo)} · ${escapeHtml(formatDateTime(d.date))} · ${escapeHtml(d.user?.name || '')}</div><div class="meta">العميل: ${escapeHtml(d.customer?.name || 'عميل نقدي')} · الدفع: ${escapeHtml(paymentMethodLabel(d.paymentMethod))}</div></div><table><thead><tr><th>الصنف</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th></tr></thead><tbody>${itemsHtml}</tbody></table><div class="totals"><div class="row"><span>الخصم</span><b>${formatEGP(d.discount)} ج.م</b></div><div class="row grand"><span>الإجمالي</span><b>${formatEGP(d.total)} ج.م</b></div><div class="row"><span>المدفوع</span><b>${formatEGP(d.paid)} ج.م</b></div><div class="row"><span>الباقي</span><b>${formatEGP(Math.max(0,d.total-d.paid))} ج.م</b></div></div><p style="text-align:center;margin-top:28px;font-size:11px;color:#666">شكرًا لتعاملكم مع ${escapeHtml(storeName)}</p></div></body></html>`)
    win.document.close()
    // Print from the opener: inline <script> is blocked by CSP script-src 'self'.
    win.focus(); win.print(); setTimeout(() => win.close(), 500)
  }

  const d = detailQuery.data

  return (
    <div className="space-y-5">
      <Card>
        <CardContent className="flex flex-wrap items-end gap-2 p-4">
          <div className="flex gap-1 rounded-xl bg-muted p-1">
            {([['today', 'اليوم'], ['week', 'أسبوع'], ['month', 'شهر'], ['custom', 'فترة مخصصة']] as [Period, string][]).map(([k, l]) => (
              <Button key={k} type="button" size="sm" variant={period === k ? 'default' : 'ghost'} className="h-9" onClick={() => setPeriod(k)}>{l}</Button>
            ))}
          </div>
          {period === 'custom' && <>
            <div><label className="text-xs">من</label><Input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)} className="mt-1 h-10" /></div>
            <div><label className="text-xs">إلى</label><Input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)} className="mt-1 h-10" /></div>
          </>}
          <div className="relative min-w-[180px] flex-1">
            <Search className="absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input placeholder="بحث برقم الفاتورة أو اسم العميل" value={search} onChange={e => setSearch(e.target.value)} className="h-10 pr-9" />
          </div>
          <Button variant="outline" className="h-10" onClick={() => listQuery.refetch()} disabled={listQuery.isFetching}>
            <RefreshCw className={listQuery.isFetching ? 'animate-spin' : ''} /> تحديث
          </Button>
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4 lg:gap-3">
        <Card><CardContent className="p-3 lg:p-4"><small className="text-[11px] font-bold text-muted-foreground">عدد الفواتير</small><div className="mt-0.5 text-base font-black leading-tight lg:text-xl">{totals.count}</div></CardContent></Card>
        <Card><CardContent className="p-3 lg:p-4"><small className="text-[11px] font-bold text-muted-foreground">إجمالي المبيعات</small><div className="mt-0.5 text-base font-black leading-tight lg:text-xl">{money(totals.totalSales)}</div></CardContent></Card>
        <Card><CardContent className="p-3 lg:p-4"><small className="text-[11px] font-bold text-muted-foreground">إجمالي الخصومات</small><div className="mt-0.5 text-base font-black leading-tight lg:text-xl">{money(totals.totalDiscount)}</div></CardContent></Card>
        <Card><CardContent className="p-3 lg:p-4"><small className="text-[11px] font-bold text-muted-foreground">متوسط الفاتورة</small><div className="mt-0.5 text-base font-black leading-tight lg:text-xl">{money(totals.avg)}</div></CardContent></Card>
      </div>

      <Card>
        <CardContent className="p-0">
          {listQuery.isLoading ? (
            <div className="p-8 text-center text-muted-foreground">جارٍ التحميل...</div>
          ) : items.length === 0 ? (
            <div className="p-8 text-center text-muted-foreground">لا توجد فواتير في هذه الفترة</div>
          ) : (
            <div className="kayan-scroll-x overflow-x-auto">
              <Table className="kayan-tech-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>رقم الفاتورة</TableHead>
                    <TableHead>التاريخ والوقت</TableHead>
                    <TableHead>العميل</TableHead>
                    <TableHead className="kt-hide-md">الأصناف</TableHead>
                    <TableHead className="kt-hide-md">قبل الخصم</TableHead>
                    <TableHead className="kt-hide-sm">الخصم</TableHead>
                    <TableHead>الإجمالي</TableHead>
                    <TableHead className="kt-hide-sm">المدفوع</TableHead>
                    <TableHead>المتبقي</TableHead>
                    <TableHead className="kt-hide-sm">الدفع</TableHead>
                    <TableHead className="kt-hide-md">الكاشير</TableHead>
                    <TableHead>الحالة</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map(row => (
                    <TableRow key={row.id} className="cursor-pointer" onClick={() => openInvoice(row.id)}>
                      <TableCell className="kt-num break-all font-bold">{row.invoiceNo}</TableCell>
                      <TableCell className="kt-num whitespace-normal leading-tight">{formatDateTime(row.date)}</TableCell>
                      <TableCell className="whitespace-normal break-words">{row.customer?.name || 'عميل نقدي'}</TableCell>
                      <TableCell className="kt-hide-md kt-num">{row.itemsCount}</TableCell>
                      <TableCell className="kt-hide-md kt-num">{money(Number(row.total || 0) + Number(row.discount || 0))}</TableCell>
                      <TableCell className="kt-hide-sm kt-num">{money(row.discount)}</TableCell>
                      <TableCell className="kt-num font-black">{money(row.total)}</TableCell>
                      <TableCell className="kt-hide-sm kt-num">{money(row.paid)}</TableCell>
                      <TableCell className={`kt-num ${Number(row.total || 0) - Number(row.paid || 0) > 0 ? 'font-black text-destructive' : 'text-muted-foreground'}`}>{money(Number(row.total || 0) - Number(row.paid || 0))}</TableCell>
                      <TableCell className="kt-hide-sm whitespace-normal">{paymentMethodLabel(row.paymentMethod)}</TableCell>
                      <TableCell className="kt-hide-md whitespace-normal">{row.user?.name || '—'}</TableCell>
                      <TableCell><Badge variant={saleStatusBadgeVariant(row.status)}>{saleStatusLabel(row.status)}</Badge></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow>
                    <TableCell className="whitespace-normal">إجمالي الفترة</TableCell>
                    <TableCell />
                    <TableCell className="kt-num whitespace-normal">{totals.count} فاتورة</TableCell>
                    <TableCell className="kt-hide-md kt-num">{items.reduce((sum, r) => sum + Number(r.itemsCount || 0), 0)}</TableCell>
                    <TableCell className="kt-hide-md kt-num">{money(totals.totalSales + totals.totalDiscount)}</TableCell>
                    <TableCell className="kt-hide-sm kt-num">{money(totals.totalDiscount)}</TableCell>
                    <TableCell className="kt-num">{money(totals.totalSales)}</TableCell>
                    <TableCell className="kt-hide-sm kt-num">{money(items.reduce((sum, r) => sum + Number(r.paid || 0), 0))}</TableCell>
                    <TableCell className="kt-num">{money(items.reduce((sum, r) => sum + (Number(r.total || 0) - Number(r.paid || 0)), 0))}</TableCell>
                    <TableCell className="kt-hide-sm" />
                    <TableCell className="kt-hide-md" />
                    <TableCell />
                  </TableRow>
                </TableFooter>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!openId} onOpenChange={v => { if (!v) setOpenId(null) }}>
        <DialogContent className="max-h-[92dvh] w-[calc(100vw-1rem)] overflow-x-hidden overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex min-w-0 items-center gap-2"><Receipt className="size-5 shrink-0" /> <span className="min-w-0 break-all">فاتورة {d?.invoiceNo}</span></DialogTitle>
            <DialogDescription>{d && formatDateTime(d.date)} — {d && paymentMethodLabel(d.paymentMethod)}</DialogDescription>
          </DialogHeader>

          {detailQuery.isLoading && <div className="p-6 text-center text-muted-foreground">جارٍ التحميل...</div>}

          {d && !editMode && (
            <div className="min-w-0 space-y-3">
              <div className="flex min-w-0 items-center justify-between gap-3 rounded-xl border p-3 text-sm">
                <span className="shrink-0">العميل</span><b className="min-w-0 break-words text-end">{d.customer?.name || 'عميل نقدي'}</b>
              </div>
              <div className="kayan-scroll-x overflow-x-auto rounded-xl border">
                <Table className="kayan-tech-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>الصنف</TableHead>
                      <TableHead>المخزن</TableHead>
                      <TableHead>الكمية</TableHead>
                      <TableHead>السعر</TableHead>
                      <TableHead>الإجمالي</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(Array.isArray(d.items)?d.items:[]).map(it => (
                      <TableRow key={it.id}>
                        <TableCell className="whitespace-normal">
                          <b className="break-words">{it.product_name || it.variant?.product?.name || 'صنف'}</b>
                          <div className="text-[11px] text-muted-foreground">{it.sku || it.variant?.sku || '—'}{it.variant?.size ? ` · ${it.variant.size}` : ''}{it.variant?.color ? ` · ${it.variant.color}` : ''}</div>
                        </TableCell>
                        <TableCell className="whitespace-normal">{it.warehouseName || '—'}</TableCell>
                        <TableCell className="kt-num">{it.quantity}</TableCell>
                        <TableCell className="kt-num">{money(it.unitPrice)}</TableCell>
                        <TableCell className="kt-num font-black">{money(it.total)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <Separator />
              <div className="space-y-1 text-sm">
                <div className="flex justify-between gap-3"><span>الخصم</span><b className="shrink-0">{money(d.discount)}</b></div>
                <div className="flex justify-between gap-3 text-base"><span>الإجمالي</span><b className="shrink-0">{money(d.total)}</b></div>
                <div className="flex justify-between gap-3"><span>المدفوع</span><b className="shrink-0">{money(d.paid)}</b></div>
              </div>

              {d.status === 'completed' ? (
                <div className="mt-2 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:justify-start">
                  <Button type="button" className="min-w-0 w-full sm:w-auto" onClick={() => startEdit(d)}><Pencil className="size-4 shrink-0" /> تعديل الفاتورة</Button><Button type="button" variant="outline" className="min-w-0 w-full sm:w-auto" onClick={() => d && printInvoice(d)}><Printer className="size-4 shrink-0" /> طباعة الفاتورة</Button>
                  {!confirmVoid ? (
                    <Button type="button" variant="destructive" className="col-span-2 min-w-0 w-full sm:w-auto" onClick={() => setConfirmVoid(true)}><Trash2 className="size-4 shrink-0" /> حذف الفاتورة</Button>
                  ) : (
                    <div className="col-span-2 min-w-0 w-full space-y-2 rounded-xl border border-destructive/40 p-3">
                      <p className="break-words text-sm font-bold text-destructive">تأكيد الحذف: سيتم إلغاء الفاتورة وإرجاع الأصناف للمخزون.</p>
                      <Input className="min-w-0" placeholder="سبب الحذف (اختياري)" value={voidReason} onChange={e => setVoidReason(e.target.value)} />
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" variant="destructive" className="min-w-0 flex-1" disabled={voidMutation.isPending} onClick={() => voidMutation.mutate()}>تأكيد الحذف</Button>
                        <Button type="button" variant="outline" className="min-w-0 flex-1 sm:flex-none" onClick={() => setConfirmVoid(false)}>إلغاء</Button>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <p className="rounded-xl bg-muted p-3 text-center text-sm text-muted-foreground">هذه الفاتورة {saleStatusLabel(d.status)} ولا يمكن تعديلها.</p>
              )}
            </div>
          )}

          {d && editMode && (
            <div className="min-w-0 space-y-3">
              <div>
                <Label className="text-xs">تاريخ الفاتورة</Label>
                <Input type="date" value={editDate} onChange={e => setEditDate(e.target.value)} className="mt-1 h-10" />
              </div>
              <div className="kayan-scroll-x overflow-x-auto rounded-xl border">
                <Table className="kayan-tech-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>الصنف</TableHead>
                      <TableHead>الكمية</TableHead>
                      <TableHead>السعر</TableHead>
                      <TableHead>الإجمالي</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {editItems.map((it, idx) => (
                      <TableRow key={it.variantId + idx}>
                        <TableCell className="whitespace-normal">
                          <b className="break-words">{it.name}</b>
                          <div className="text-[11px] text-muted-foreground">{it.sku}</div>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1">
                            <Button type="button" size="icon" variant="outline" className="size-9 shrink-0" aria-label="إنقاص الكمية" onClick={() => updateItemQty(idx, -1)}><Minus className="size-3" /></Button>
                            <button type="button" className="flex h-9 min-w-11 items-center justify-center rounded-md border border-primary/40 bg-primary/10 px-2 font-black tabular-nums text-primary active:scale-95" aria-label={`تعديل كمية ${it.name}`} title="اضغط لإدخال الكمية" onClick={() => openNumericPad({ value: String(it.quantity), title: `كمية ${it.name}`, min: 1, onCommit: v => { const q = Math.max(1, Math.floor(Number(v) || 1)); setEditItems(prev => prev.map((x, i) => i === idx ? { ...x, quantity: q } : x)) } })}>{it.quantity}</button>
                            <Button type="button" size="icon" variant="outline" className="size-9 shrink-0" aria-label="زيادة الكمية" onClick={() => updateItemQty(idx, 1)}><Plus className="size-3" /></Button>
                          </div>
                        </TableCell>
                        <TableCell><Input type="number" value={it.price} onChange={e => updateItemPrice(idx, e.target.value)} className="h-9 w-24 min-w-0" /></TableCell>
                        <TableCell className="kt-num font-black">{money(it.quantity * it.price)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <div>
                <Label className="text-xs">الخصم</Label>
                <Input type="number" value={editDiscount} onChange={e => setEditDiscount(Number(e.target.value) || 0)} className="mt-1 h-10" />
              </div>
              <div className="flex justify-between gap-3 rounded-xl bg-muted p-3 font-bold"><span>الإجمالي بعد التعديل</span><span className="shrink-0">{money(Math.max(0, editTotal))}</span></div>
              <DialogFooter className="gap-2 sm:justify-start">
                <Button type="button" disabled={editMutation.isPending} onClick={() => editMutation.mutate()}>حفظ التعديل</Button>
                <Button type="button" variant="outline" onClick={() => setEditMode(false)}>تراجع</Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <PrintPreviewDialog open={!!printPreview} title={printPreview?.title || 'معاينة'} html={printPreview?.html || ''} onOpenChange={open => !open && setPrintPreview(null)} />
    </div>
  )
}
