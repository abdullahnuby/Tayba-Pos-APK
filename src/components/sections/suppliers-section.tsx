'use client'

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Fragment, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Plus, Pencil, Trash2, Users, Wallet, Phone, ReceiptText, History } from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP } from '@/lib/format'
import { EmptyState } from '@/components/empty-state'
import { openNumericPad } from '@/components/numeric-pad'

interface Supplier {
  id: string
  name: string
  phone?: string | null
  address?: string | null
  notes?: string | null
  balance: number
  _count?: { purchases: number }
  totalPurchases?: number
  totalPaid?: number
  openRemaining?: number
  nextDueDate?: string | null
  overdueCount?: number
}

interface StatementEntry {
  date: string; type: string; label: string
  invoiceNo?: string | null; supplierInvoiceNo?: string | null; dueDate?: string | null
  debit: number; credit: number; balance: number
}
interface OpenInvoice {
  id: string; invoiceNo: string; supplierInvoiceNo?: string | null; date: string
  dueDate?: string | null; total: number; paid: number; returned: number
  remaining: number; overdue: boolean; dueInDays?: number | null
}
interface SupplierStatement {
  supplier: { id: string; name: string; balance: number }
  entries: StatementEntry[]; openInvoices: OpenInvoice[]
  totalPurchases: number; totalReturns: number; totalPaid: number; balance: number
}

const empty = { name: '', phone: '', address: '', notes: '' }

export function SuppliersSection() {
  const qc = useQueryClient()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [editing, setEditing] = useState<Supplier | null>(null)
  const [form, setForm] = useState(empty)
  const [payDialog, setPayDialog] = useState<Supplier | null>(null)
  const [payAmount, setPayAmount] = useState(0)
  const [payMethod, setPayMethod] = useState('cash')
  const [statementEntity, setStatementEntity] = useState<Supplier | null>(null)
  const [search, setSearch] = useState('')
  const [detailColSpan, setDetailColSpan] = useState(() =>
    typeof window === 'undefined' ? 8 : window.innerWidth <= 767 ? 3 : window.innerWidth <= 1100 ? 5 : 8,
  )

  useEffect(() => {
    const update = () => setDetailColSpan(window.innerWidth <= 767 ? 3 : window.innerWidth <= 1100 ? 5 : 8)
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  const { data: suppliersData, isLoading } = useQuery<{ items: Supplier[]; total: number }>({
    queryKey: ['suppliers', search],
    queryFn: async () => {
      const { fetchAllPages } = await import('@/lib/pagination')
      return fetchAllPages<Supplier>(`/api/suppliers?q=${encodeURIComponent(search.trim())}`, { pageSize: 500 })
    },
  })

  const suppliers: Supplier[] = suppliersData?.items ?? []

  const filtered = suppliers.filter((s) =>
    !search || s.name.includes(search) || (s.phone || '').includes(search)
  )

  const { data: statementData, isLoading: statementLoading } = useQuery<SupplierStatement | null>({
    queryKey: ['supplier-statement', statementEntity?.id],
    queryFn: async () => {
      const res = await fetch('/api/suppliers/' + encodeURIComponent(statementEntity!.id) + '/statement')
      if (!res.ok) throw new Error('تعذر تحميل كشف الحساب')
      return res.json()
    },
    enabled: !!statementEntity,
  })

  const saveMutation = useMutation({
    mutationFn: async ({ id, data }: { id?: string; data: Record<string, string> }) => {
      const url = id ? `/api/suppliers/${id}` : '/api/suppliers'
      const method = id ? 'PATCH' : 'POST'
      const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      if (!res.ok) {
        const e = await res.json()
        throw new Error(e.error || 'خطأ')
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['suppliers'] })
      toast.success('تم الحفظ')
      setDialogOpen(false)
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/suppliers/${id}`, { method: 'DELETE' })
      if (!res.ok) throw new Error('فشل')
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['suppliers'] })
      toast.success('تم الحذف')
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const [payIdemKey, setPayIdemKey] = useState(() => crypto.randomUUID())
  const [payPurchaseId, setPayPurchaseId] = useState<string | null>(null)
  const payMutation = useMutation({
    mutationFn: async (data: { supplierId: string; amount: number; method: string; purchaseId?: string | null }) => {
      const send = async (confirmOverdraft: boolean) => {
        const res = await fetch('/api/supplier-payments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...data, idempotencyKey: payIdemKey, confirmOverdraft }),
        })
        return { res, j: await res.json().catch(() => ({})) }
      }
      let { res, j } = await send(false)
      if (!res.ok && j.code === 'CASH_OVERDRAFT_CONFIRM') {
        if (!confirm(j.error)) throw new Error('اتلغت الدفعة — رصيد الدرج مش مكفي')
        ;({ res, j } = await send(true))
      }
      if (!res.ok) throw new Error(j.error || 'خطأ')
    },
    onSuccess: () => {
      // Remaining/due figures live on purchases + statement + briefs, so
      // refresh every view that shows them, not just the supplier cards.
      for (const key of ['suppliers', 'supplier-statement', 'supplier-payments', 'purchases', 'dashboard-stats', 'reports', 'pnl', 'treasury'])
        qc.invalidateQueries({ queryKey: [key] })
      toast.success('تم تسجيل الدفعة وتحديث رصيد المورد والمتبقي على الفواتير')
      setPayDialog(null)
      setPayPurchaseId(null)
      setPayAmount(0)
      setPayMethod('cash')
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const totalOwed = suppliers.reduce((s, x) => s + Math.max(0, x.balance || 0), 0)
  const owingSuppliers = suppliers.filter((x) => x.balance > 0).length
  const overdueSuppliers = suppliers.filter((x) => (x.overdueCount || 0) > 0).length
  const filteredInvoices = filtered.reduce((sum, x) => sum + (x._count?.purchases || 0), 0)
  const filteredPurchases = filtered.reduce((sum, x) => sum + (x.totalPurchases || 0), 0)
  const filteredPaid = filtered.reduce((sum, x) => sum + (x.totalPaid || 0), 0)
  const filteredOwed = filtered.reduce((sum, x) => sum + Math.max(0, x.balance || 0), 0)
  const filteredOpenRemaining = filtered.reduce((sum, x) => sum + (x.openRemaining || 0), 0)

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button onClick={() => { setEditing(null); setForm(empty); setDialogOpen(true) }}>
          <Plus className="size-4" /> مورد جديد
        </Button>
      </div>

      {/* Summary strip */}
      <div className="flex flex-wrap gap-2 text-xs">
        <div className="rounded-xl border bg-card px-3 py-2">عدد الموردين <b className="kt-num">{suppliers.length}</b></div>
        <div className="rounded-xl border bg-card px-3 py-2">عليهم مستحق <b className="kt-num">{owingSuppliers}</b></div>
        <div className="rounded-xl border border-[#ffd9a0] bg-[#fff1d6] px-3 py-2 text-[#d97706]">إجمالي المستحق للموردين <b className="kt-num">{formatEGP(totalOwed)} ج.م</b></div>
        {overdueSuppliers > 0 && (
          <div className="rounded-xl border bg-card px-3 py-2 text-destructive">فيهم متأخر <b className="kt-num">{overdueSuppliers}</b></div>
        )}
      </div>

      {/* Search */}
      <div className="relative">
        <Input
          placeholder="ابحث باسم المورد أو الهاتف..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="h-11"
        />
      </div>

      {/* Suppliers tech table */}
      {isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-12 w-full" />)}
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState title="لا توجد موردين" description="أضف أول مورد" icon={Users} />
      ) : (
        <div className="overflow-hidden rounded-2xl border bg-card">
          <Table className="kayan-tech-table">
            <TableHeader>
              <TableRow>
                <TableHead>المورد</TableHead>
                <TableHead className="kt-hide-sm">الموبايل</TableHead>
                <TableHead className="kt-hide-md">الفواتير</TableHead>
                <TableHead className="kt-hide-sm">إجمالي الشراء</TableHead>
                <TableHead className="kt-hide-md">المدفوع</TableHead>
                <TableHead>المتبقي/المستحق</TableHead>
                <TableHead className="kt-hide-md">متبقي فواتير وأقرب استحقاق</TableHead>
                <TableHead>إجراءات</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((s, index) => (
                <Fragment key={s.id}>
                <TableRow className={index % 2 ? 'supplier-main-row-alt' : undefined}>
                  <TableCell>
                    <b className="whitespace-normal">{s.name}</b>
                  </TableCell>
                  <TableCell className="kt-hide-sm kt-num">
                    {s.phone ? (
                      <span className="flex items-center gap-1" dir="ltr"><Phone className="size-3" /> {s.phone}</span>
                    ) : '—'}
                  </TableCell>
                  <TableCell className="kt-hide-md kt-num">{s._count?.purchases || 0}</TableCell>
                  <TableCell className="kt-hide-sm kt-num"><b>{formatEGP(s.totalPurchases || 0)}</b> ج.م</TableCell>
                  <TableCell className="kt-hide-md kt-num">{formatEGP(s.totalPaid || 0)} ج.م</TableCell>
                  <TableCell className="kt-num">
                    {s.balance > 0 ? (
                      <Badge variant="destructive">مستحق: {formatEGP(s.balance)}</Badge>
                    ) : s.balance < 0 ? (
                      <Badge variant="secondary">رصيد دائن لنا: {formatEGP(-s.balance)}</Badge>
                    ) : (
                      <span className="text-muted-foreground">0 ج.م</span>
                    )}
                  </TableCell>
                  <TableCell className="kt-hide-md">
                    {(s.openRemaining || 0) > 0 ? (
                      <span className={`block whitespace-normal text-xs font-bold ${(s.overdueCount || 0) > 0 ? 'text-destructive' : 'text-muted-foreground'}`}>
                        متبقي على فواتير: <span className="kt-num">{formatEGP(s.openRemaining || 0)} ج.م</span>
                        {s.nextDueDate ? <span className="block font-normal">أقرب استحقاق {s.nextDueDate}</span> : null}
                        {(s.overdueCount || 0) > 0 ? <span className="block">{s.overdueCount} فاتورة متأخرة</span> : null}
                      </span>
                    ) : '—'}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      {s.balance > 0 && (
                        <Button size="sm" variant="default" className="h-9 px-2" onClick={() => { setPayDialog(s); setPayPurchaseId(null); setPayAmount(s.balance); setPayIdemKey(crypto.randomUUID()) }}>
                          <Wallet className="size-4" /> سداد <span className="kt-num hidden sm:inline">{formatEGP(s.balance)}</span>
                        </Button>
                      )}
                      <Button variant="outline" size="sm" className="h-9 px-2" aria-label={`كشف حساب ${s.name}`} onClick={() => setStatementEntity(s)}>
                        <ReceiptText className="size-4" /> <span className="hidden sm:inline">كشف</span>
                      </Button>
                      <Button variant="ghost" size="icon" className="size-9" onClick={() => { setEditing(s); setForm({ name: s.name, phone: s.phone || '', address: s.address || '', notes: s.notes || '' }); setDialogOpen(true) }} aria-label="تعديل">
                        <Pencil className="size-4" />
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button variant="ghost" size="icon" className="size-9 text-destructive" aria-label="حذف" disabled={s.balance > 0}>
                            <Trash2 className="size-4" />
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>حذف المورد؟</AlertDialogTitle>
                            <AlertDialogDescription>سيتم حذف "{s.name}".</AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>إلغاء</AlertDialogCancel>
                            <AlertDialogAction onClick={() => deleteMutation.mutate(s.id)}>حذف</AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  </TableCell>
                </TableRow>
                <TableRow className="supplier-details-row">
                  <TableCell colSpan={detailColSpan}>
                    <table className="supplier-details-table" aria-label={`تفاصيل ${s.name}`}>
                      <tbody>
                        <tr><th>الموبايل</th><td className="kt-num">{s.phone || '—'}</td></tr>
                        <tr><th>الفواتير</th><td className="kt-num">{s._count?.purchases || 0}</td></tr>
                        <tr><th>إجمالي الشراء</th><td className="kt-num">{formatEGP(s.totalPurchases || 0)} ج.م</td></tr>
                        <tr><th>المدفوع</th><td className="kt-num">{formatEGP(s.totalPaid || 0)} ج.م</td></tr>
                        <tr><th>متبقي فواتير</th><td className={`kt-num ${(s.overdueCount || 0) > 0 ? 'font-black text-destructive' : ''}`}>{formatEGP(s.openRemaining || 0)} ج.م</td></tr>
                        <tr><th>أقرب استحقاق</th><td className="kt-num">{s.nextDueDate || '—'}</td></tr>
                        <tr><th>فواتير متأخرة</th><td className={`kt-num ${(s.overdueCount || 0) > 0 ? 'font-black text-destructive' : ''}`}>{s.overdueCount || 0}</td></tr>
                        <tr className="supplier-details-wide"><th>العنوان</th><td>{s.address || '—'}</td></tr>
                        {s.notes && <tr className="supplier-details-wide"><th>ملاحظات</th><td>{s.notes}</td></tr>}
                      </tbody>
                    </table>
                  </TableCell>
                </TableRow>
                </Fragment>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow>
                <TableCell>الإجمالي ({filtered.length})</TableCell>
                <TableCell className="kt-hide-sm" />
                <TableCell className="kt-hide-md kt-num">{filteredInvoices}</TableCell>
                <TableCell className="kt-hide-sm kt-num">{formatEGP(filteredPurchases)} ج.م</TableCell>
                <TableCell className="kt-hide-md kt-num">{formatEGP(filteredPaid)} ج.م</TableCell>
                <TableCell className="kt-num">{formatEGP(filteredOwed)} ج.م</TableCell>
                <TableCell className="kt-hide-md kt-num">{formatEGP(filteredOpenRemaining)} ج.م</TableCell>
                <TableCell />
              </TableRow>
            </TableFooter>
          </Table>
        </div>
      )}

      <Dialog open={!!statementEntity} onOpenChange={(open) => !open && setStatementEntity(null)}>
        <DialogContent className="max-h-[90dvh] overflow-hidden p-0 sm:max-w-3xl">
          <DialogHeader className="border-b px-5 py-4">
            <DialogTitle className="flex items-center gap-2"><History className="size-5" /> كشف حساب مورد</DialogTitle>
            <p className="text-sm text-muted-foreground">{statementEntity?.name} — الرصيد الحالي: <span className="font-bold text-foreground">{formatEGP(statementEntity?.balance || 0)} ج.م</span></p>
          </DialogHeader>
          <div className="max-h-[60dvh] overflow-y-auto px-5 py-4">
            {statementLoading ? (
              <div className="space-y-3"><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /></div>
            ) : !statementData ? (
              <div className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">لا توجد حركات مسجلة حتى الآن.</div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
                  {[
                    ['إجمالي الشراء', statementData.totalPurchases],
                    ['مرتجعات', statementData.totalReturns],
                    ['المدفوع', statementData.totalPaid],
                    ['الرصيد', statementData.balance],
                  ].map(([label, value]) => (
                    <div key={label as string} className="rounded-xl border p-2">
                      <p className="text-[11px] text-muted-foreground">{label}</p>
                      <p className="text-sm font-bold">{formatEGP(value as number)} ج.م</p>
                    </div>
                  ))}
                </div>
                {statementData.openInvoices.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-sm font-bold">فواتير مفتوحة</p>
                    <div className="overflow-hidden rounded-2xl border">
                      <Table className="kayan-tech-table">
                        <TableHeader>
                          <TableRow>
                            <TableHead>الفاتورة</TableHead>
                            <TableHead className="kt-hide-sm">الاستحقاق</TableHead>
                            <TableHead className="kt-hide-md">الإجمالي</TableHead>
                            <TableHead className="kt-hide-md">المدفوع</TableHead>
                            <TableHead>المتبقي</TableHead>
                            <TableHead>الحالة</TableHead>
                            <TableHead>إجراءات</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {statementData.openInvoices.map((inv) => (
                            <TableRow key={inv.id} className={inv.overdue ? 'bg-destructive/5' : undefined}>
                              <TableCell>
                                <b className="kt-num">فاتورة {inv.invoiceNo}</b>
                                {inv.supplierInvoiceNo ? <span className="block text-[11px] text-muted-foreground">رقم المورد {inv.supplierInvoiceNo}</span> : null}
                                <span className="block text-[11px] text-muted-foreground kt-num">{inv.date}</span>
                              </TableCell>
                              <TableCell className="kt-hide-sm kt-num">{inv.dueDate || 'بلا تاريخ استحقاق'}</TableCell>
                              <TableCell className="kt-hide-md kt-num">{formatEGP(inv.total)} ج.م</TableCell>
                              <TableCell className="kt-hide-md kt-num">
                                {formatEGP(inv.paid)} ج.م
                                {inv.returned > 0 ? <span className="block text-[11px] text-muted-foreground">مرتجع {formatEGP(inv.returned)} ج.م</span> : null}
                              </TableCell>
                              <TableCell className="kt-num"><b>متبقي {formatEGP(inv.remaining)} ج.م</b></TableCell>
                              <TableCell>
                                {inv.overdue ? (
                                  <Badge variant="destructive">متأخرة {Math.abs(inv.dueInDays || 0)} يوم</Badge>
                                ) : inv.dueDate ? (
                                  <span className="text-xs text-muted-foreground">{inv.dueInDays != null ? `تستحق بعد ${inv.dueInDays} يوم` : inv.dueDate}</span>
                                ) : (
                                  <span className="text-xs text-muted-foreground">بلا تاريخ استحقاق</span>
                                )}
                              </TableCell>
                              <TableCell>
                                <Button size="sm" className="h-9 px-2" onClick={() => {
                                  const sup = suppliers.find((x) => x.id === statementData.supplier.id) || statementEntity
                                  if (!sup) return
                                  setPayDialog(sup); setPayPurchaseId(inv.id)
                                  setPayAmount(Math.min(inv.remaining, Math.max(0, sup.balance)))
                                  setPayIdemKey(crypto.randomUUID())
                                }}>سداد</Button>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                )}
                <div className="space-y-2">
                  <p className="text-sm font-bold">الحركات</p>
                  {!statementData.entries.length ? (
                    <div className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">لا توجد حركات مسجلة حتى الآن.</div>
                  ) : (
                    <div className="overflow-hidden rounded-2xl border">
                      <Table className="kayan-tech-table">
                        <TableHeader>
                          <TableRow>
                            <TableHead>التاريخ</TableHead>
                            <TableHead>البيان</TableHead>
                            <TableHead>مدين</TableHead>
                            <TableHead>دائن</TableHead>
                            <TableHead>الرصيد</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {statementData.entries.map((item, i) => (
                            <TableRow key={i}>
                              <TableCell className="kt-num">{item.date}</TableCell>
                              <TableCell>
                                <span className="font-medium whitespace-normal">{item.label}</span>
                                {(item.supplierInvoiceNo || item.dueDate) && (
                                  <span className="block text-[11px] text-muted-foreground">
                                    {item.supplierInvoiceNo ? `رقم المورد ${item.supplierInvoiceNo}` : ''}
                                    {item.supplierInvoiceNo && item.dueDate ? ' • ' : ''}
                                    {item.dueDate ? `استحقاق ${item.dueDate}` : ''}
                                  </span>
                                )}
                              </TableCell>
                              <TableCell className="kt-num">{item.debit > 0 ? <b className="text-destructive">+{formatEGP(item.debit)} ج.م</b> : '—'}</TableCell>
                              <TableCell className="kt-num">{item.credit > 0 ? <b className="text-emerald-600">−{formatEGP(item.credit)} ج.م</b> : '—'}</TableCell>
                              <TableCell className="kt-num">{formatEGP(item.balance)} ج.م</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="border-t px-5 py-4"><Button className="h-11 w-full sm:w-auto" onClick={() => setStatementEntity(null)}>إغلاق</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add/Edit dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editing ? 'تعديل مورد' : 'إضافة مورد'}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5"><Label>الاسم *</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="h-11" /></div>
            <div className="space-y-1.5"><Label>الهاتف</Label><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} dir="ltr" className="h-11" /></div>
            <div className="space-y-1.5"><Label>العنوان</Label><Input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className="h-11" /></div>
            <div className="space-y-1.5"><Label>ملاحظات</Label><Textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>إلغاء</Button>
            <Button onClick={() => saveMutation.mutate({ id: editing?.id, data: form })}>حفظ</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Payment dialog */}
      <Dialog open={!!payDialog} onOpenChange={(o) => !o && setPayDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>سداد دفعة للمورد</DialogTitle>
            <p className="text-sm text-muted-foreground">
              {payDialog?.name} — المستحق: {formatEGP(payDialog?.balance || 0)} ج.م
              {payPurchaseId ? ' · السداد موجه لفاتورة محددة أولًا ثم الأقدم استحقاقًا' : ' · السداد يتوزع على أقدم الفواتير استحقاقًا'}
            </p>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>المبلغ (ج.م)</Label>
              <button type="button" className="flex h-11 w-full items-center justify-center rounded-xl border bg-background font-black" onClick={() => openNumericPad({ value: String(payAmount), title: 'مبلغ دفعة المورد', min: 0.01, max: payDialog?.balance || 0, decimal: true, onCommit: v => setPayAmount(Number(v) || 0) })}>{payAmount || 0}</button>
            </div>
            <div className="space-y-1.5">
              <Label>طريقة الدفع</Label>
              <Select value={payMethod} onValueChange={setPayMethod}>
                <SelectTrigger className="h-11"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="cash">نقدي</SelectItem>
                  <SelectItem value="card">بطاقة</SelectItem>
                  <SelectItem value="transfer">تحويل</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPayDialog(null)}>إلغاء</Button>
            <Button disabled={payMutation.isPending} onClick={() => payDialog && !payMutation.isPending && payMutation.mutate({ supplierId: payDialog.id, amount: payAmount, method: payMethod, purchaseId: payPurchaseId })}>
              سداد {formatEGP(payAmount)} ج.م
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
