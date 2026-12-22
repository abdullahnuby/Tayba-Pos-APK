'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { escapeHtml } from '@/lib/utils'
import { useMemo, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { Plus, ShoppingCart, Eye, Trash2, Minus, X, Check, Printer, Search as SearchIcon } from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP, formatDateTime } from '@/lib/format'
import { EmptyState } from '@/components/empty-state'
import { PrintPreviewDialog } from '@/components/print-preview-dialog'
import { unitLabel } from '@/lib/units'

interface Variant { id: string; sku: string; size: string | null; color: string | null; costPrice: number; quantity: number; purchaseUnit?: string; purchaseUnitFactor?: number; baseUnit?: string; product: { name: string } }
interface Supplier { id: string; name: string; balance: number }
interface Purchase { id: string; invoiceNo: string; date: string; subtotal: number; discount: number; taxAmount: number; total: number; paid: number; status: string; notes?: string | null; supplier?: { name: string }; items?: { id: string; variantId: string; quantity: number; unitCost: number; total: number; enteredQuantity?: number | null; unit?: string | null; unitFactor?: number | null; variant: { sku: string; size: string | null; color: string | null; product: { name: string } } }[] | null }
interface LineItem { variantId: string; quantity: number; unitCost: number; enteredQuantity: number; unit: string; unitFactor: number }

const QUICK_AMOUNTS = [0, 100, 200, 500, 1000, 2000]
function money(n: number) { return `${formatEGP(n)} ج.م` }
function clampMoney(n: number) { return Math.max(0, Math.round((Number(n) || 0) * 100) / 100) }

function TouchNumberPad({ value, onChange, onDone }: { value: number; onChange: (n: number) => void; onDone?: () => void }) {
  const [raw, setRaw] = useState(String(value || ''))
  function press(k: string) {
    let next = raw
    if (k === 'clear') next = ''
    else if (k === 'back') next = raw.slice(0, -1)
    else if (k === '.') next = raw.includes('.') ? raw : `${raw || '0'}.`
    else next = raw === '0' ? k : raw + k
    setRaw(next)
    onChange(clampMoney(Number(next) || 0))
  }
  return <div className="rounded-3xl border bg-muted/20 p-3 select-none touch-manipulation">
    <div className="mb-3 flex h-14 items-center justify-between rounded-2xl bg-background px-4 text-2xl font-black tabular-nums"><span>{raw || '0'}</span><span className="text-sm font-semibold text-muted-foreground">ج.م</span></div>
    <div dir="ltr" className="grid grid-cols-3 gap-2">
      {['1','2','3','4','5','6','7','8','9','.','0','back'].map(k => <Button key={k} type="button" variant="outline" className="h-14 rounded-2xl text-xl font-black" onClick={() => press(k)}>{k === 'back' ? '⌫' : k}</Button>)}
    </div>
    <div className="mt-2 grid grid-cols-2 gap-2"><Button type="button" variant="outline" className="h-12 rounded-2xl" onClick={() => press('clear')}>مسح</Button><Button type="button" className="h-12 rounded-2xl" onClick={onDone}><Check className="me-1"/> تم</Button></div>
  </div>
}

export function PurchasesSection() {
  const qc = useQueryClient()
  const [search, setSearch] = useState('')
  const [supplierFilter, setSupplierFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [open, setOpen] = useState(false)
  const [viewing, setViewing] = useState<Purchase | null>(null)
  const [supplierId, setSupplierId] = useState('')
  const [discount, setDiscount] = useState(0)
  const [paid, setPaid] = useState(0)
  const [paymentMethod, setPaymentMethod] = useState('cash')
  const [notes, setNotes] = useState('')
  const [items, setItems] = useState<LineItem[]>([])
  const [productFilter, setProductFilter] = useState('')
  const [moneyEditor, setMoneyEditor] = useState<'discount'|'paid'|'price'|'qty'|null>(null)
  const [editingLine, setEditingLine] = useState<number | null>(null)
  const [printPreview, setPrintPreview] = useState<{title:string;html:string}|null>(null)

  const storeSettings = useQuery<any>({ queryKey: ['store-settings'], queryFn: async () => { const r = await fetch('/api/store-settings'); return r.ok ? r.json() : {} } })
  const storeName = String(storeSettings.data?.storeName || 'طيبه ستور')
  const { data: purchasesData, isLoading } = useQuery<{ items: Purchase[] }>({ queryKey: ['purchases'], queryFn: async () => (await fetch('/api/purchases?pageSize=100')).json() })
  const purchases = Array.isArray(purchasesData?.items) ? purchasesData.items : []
  const { data: productsData } = useQuery<{ items: { id: string; name: string; variants: Variant[] }[] }>({ queryKey: ['products-for-purchases'], queryFn: async () => (await fetch('/api/products?pageSize=500')).json() })
  const { data: suppliers = [] } = useQuery<Supplier[]>({ queryKey: ['suppliers'], queryFn: async () => (await fetch('/api/suppliers')).json() })
  const allVariants = useMemo(() => (Array.isArray(productsData?.items) ? productsData.items : []).flatMap(p => (Array.isArray(p.variants) ? p.variants : []).map(v => ({ ...v, productName: p.name }))), [productsData])
  const products = useMemo(() => {
    const q = productFilter.trim().toLowerCase()
    return allVariants.filter(v => !q || v.productName.toLowerCase().includes(q) || v.sku.toLowerCase().includes(q) || String((v as any).barcode || '').includes(q) || String(v.size || '').toLowerCase().includes(q) || String(v.color || '').toLowerCase().includes(q)).slice(0, 120)
  }, [allVariants, productFilter])
  const filteredPurchases = purchases.filter(p => { const q=search.trim().toLowerCase(); const okSearch=!q||p.invoiceNo.toLowerCase().includes(q)||String(p.supplier?.name||'').toLowerCase().includes(q); const okSupplier=supplierFilter==='all'||p.supplier?.name===supplierFilter; const okStatus=statusFilter==='all'||p.status===statusFilter; const d=String(p.date||'').slice(0,10); const okFrom=!fromDate||d>=fromDate; const okTo=!toDate||d<=toDate; return okSearch&&okSupplier&&okStatus&&okFrom&&okTo })
  const subtotal = items.reduce((s, i) => s + i.enteredQuantity * i.unitCost, 0)
  const total = Math.max(0, subtotal - discount)
  const remaining = Math.max(0, total - paid)

  const createMutation = useMutation({ mutationFn: async (data: any) => { const r = await fetch('/api/purchases', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }); if (!r.ok) throw new Error((await r.json()).error || 'فشل حفظ الفاتورة'); return r.json() }, onSuccess: () => { qc.invalidateQueries({ queryKey: ['purchases'] }); qc.invalidateQueries({ queryKey: ['products'] }); qc.invalidateQueries({ queryKey: ['suppliers'] }); qc.invalidateQueries({ queryKey: ['dashboard-stats'] }); toast.success('تم تسجيل فاتورة الشراء وتحديث المخزون'); setOpen(false); reset() }, onError: (e: Error) => toast.error(e.message) })
  const voidMutation = useMutation({ mutationFn: async (purchaseId: string) => { const r = await fetch(`/api/purchases/${purchaseId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'void', voidReason: 'إلغاء من شاشة المشتريات' }) }); if (!r.ok) throw new Error((await r.json()).error || 'فشل إلغاء الفاتورة'); return r.json() }, onSuccess: () => { qc.invalidateQueries({ queryKey: ['purchases'] }); qc.invalidateQueries({ queryKey: ['products'] }); qc.invalidateQueries({ queryKey: ['suppliers'] }); toast.success('تم إلغاء فاتورة الشراء وإرجاع المخزون'); setViewing(null) }, onError: (e: Error) => toast.error(e.message) })
  function reset() { setSupplierId(''); setDiscount(0); setPaid(0); setPaymentMethod('cash'); setNotes(''); setItems([]); setProductFilter(''); setMoneyEditor(null); setEditingLine(null) }
  function add(v: any) { const ex = items.findIndex(i => i.variantId === v.id); if (ex >= 0) { const q = items[ex].enteredQuantity + 1; update(ex, { enteredQuantity: q, quantity: q * items[ex].unitFactor }); return } const unit = v.purchaseUnit || 'piece'; const factor = Number(v.purchaseUnitFactor) || 1; setItems([...items, { variantId: v.id, quantity: factor, enteredQuantity: 1, unitCost: (v.costPrice || 0) * factor, unit, unitFactor: factor }]); }
  function update(i: number, patch: Partial<LineItem>) { setItems(items.map((x, idx) => idx === i ? { ...x, ...patch } : x)) }
  function remove(i: number) { setItems(items.filter((_, idx) => idx !== i)) }
  function submit() { if (!supplierId) return toast.error('اختر المورد'); if (!items.length) return toast.error('أضف صنفًا واحدًا على الأقل'); if (items.some(i => i.enteredQuantity <= 0 || i.unitCost <= 0)) return toast.error('راجع الكميات والأسعار'); if (discount > subtotal) return toast.error('الخصم أكبر من إجمالي الفاتورة'); if (paid > total) return toast.error('المدفوع أكبر من الإجمالي'); createMutation.mutate({ idempotencyKey: crypto.randomUUID(), supplierId, discount: Number(discount) || 0, paid: Number(paid) || 0, paymentMethod, notes, status: 'completed', items: items.map(i => ({ variantId: i.variantId, quantity: i.quantity, unitCost: i.unitCost, enteredQuantity: i.enteredQuantity, unit: i.unit, unitFactor: i.unitFactor })) }) }

  function printPurchase(p: Purchase) {
    const win=window.open('','_blank','width=900,height=900'); if(!win)return toast.error('اسمح بفتح نافذة الطباعة')
    const rows=(p.items||[]).map(it=>`<tr><td>${escapeHtml(it.variant.product.name)}<div class="muted">${escapeHtml(it.variant.sku)}${it.variant.size?` · ${it.variant.size}`:''}${it.variant.color?` · ${it.variant.color}`:''}</div></td><td>${it.enteredQuantity||it.quantity} ${unitLabel(it.unit||'piece')}</td><td>${money((it.enteredQuantity||it.quantity) ? it.total/(it.enteredQuantity||it.quantity) : it.unitCost)}</td><td>${money(it.total)}</td></tr>`).join('')
    win.document.write(`<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>فاتورة شراء ${escapeHtml(p.invoiceNo)}</title><style>body{font-family:Arial;margin:0;padding:24px}.sheet{max-width:800px;margin:auto}.head{text-align:center;border-bottom:1px dashed #999;padding-bottom:14px}.title{font-size:24px;font-weight:800}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{padding:8px;border-bottom:1px solid #eee;text-align:right;font-size:13px}th{background:#f4f4f4}.muted{font-size:10px;color:#777;margin-top:3px}.totals{margin-top:18px;margin-right:auto;width:280px}.row{display:flex;justify-content:space-between;padding:6px 0}@media print{@page{margin:8mm}body{padding:0}.sheet{max-width:none}}</style></head><body><div class="sheet"><div class="head"><div class="title">${escapeHtml(storeName)}</div><div>فاتورة شراء</div><div style="font-size:12px;color:#666">${escapeHtml(p.invoiceNo)} · ${escapeHtml(formatDateTime(p.date))} · المورد: ${escapeHtml(p.supplier?.name||'—')}</div></div><table><thead><tr><th>الصنف</th><th>الكمية</th><th>سعر التكلفة</th><th>الإجمالي</th></tr></thead><tbody>${rows}</tbody></table><div class="totals"><div class="row"><span>الخصم</span><b>${money(p.discount)}</b></div><div class="row"><span>الضريبة</span><b>${money(p.taxAmount)}</b></div><div class="row" style="font-size:17px;font-weight:800;border-top:1px solid #222;padding-top:10px"><span>الإجمالي</span><b>${money(p.total)}</b></div><div class="row"><span>المدفوع</span><b>${money(p.paid)}</b></div><div class="row"><span>المتبقي</span><b>${money(Math.max(0,p.total-p.paid))}</b></div></div></div><script>window.onload=()=>{window.print();setTimeout(()=>window.close(),500)}</script></body></html>`);win.document.close()
  }

  return <div className="space-y-4 pb-28">
    <div className="flex items-center justify-between gap-2"><h2 className="text-lg font-black">فواتير الشراء</h2><Button className="h-10 rounded-xl px-4 text-sm font-black" onClick={() => { reset(); setOpen(true) }}><Plus className="me-1 size-4"/> فاتورة شراء</Button></div>
    <div className="flex flex-wrap items-center gap-1.5"><div className="relative min-w-40 flex-1"><SearchIcon className="absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="رقم الفاتورة / المورد" className="h-9 w-full rounded-lg border bg-card px-8 text-right text-sm"/></div><select aria-label="المورد" value={supplierFilter} onChange={e=>setSupplierFilter(e.target.value)} className="h-9 rounded-lg border bg-card px-2 text-sm"><option value="all">كل الموردين</option>{(Array.isArray(suppliers)?suppliers:[]).map(s=><option key={s.id} value={s.name}>{s.name}</option>)}</select><select aria-label="الحالة" value={statusFilter} onChange={e=>setStatusFilter(e.target.value)} className="h-9 rounded-lg border bg-card px-2 text-sm"><option value="all">كل الحالات</option><option value="completed">مكتملة</option><option value="voided">ملغاة</option></select><Input aria-label="من تاريخ" type="date" value={fromDate} onChange={e=>setFromDate(e.target.value)} className="h-9 min-w-0 flex-1 text-xs sm:flex-none sm:w-[8.5rem]"/><Input aria-label="إلى تاريخ" type="date" value={toDate} onChange={e=>setToDate(e.target.value)} className="h-9 min-w-0 flex-1 text-xs sm:flex-none sm:w-[8.5rem]"/></div>
    {isLoading ? <div className="space-y-2">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-16 rounded-2xl"/>)}</div> : filteredPurchases.length === 0 ? <EmptyState title="لا توجد فواتير شراء" description="غيّر البحث أو الفلاتر أو أنشئ فاتورة جديدة" icon={ShoppingCart}/> : <><div className="space-y-1.5 md:hidden">{filteredPurchases.map(p=>{const rem=Math.max(0,p.total-p.paid);return <div key={p.id} className="rounded-xl border bg-card px-3 py-2"><div className="flex items-center justify-between gap-2"><div className="min-w-0"><div className="truncate text-sm font-black">{p.supplier?.name||'بدون مورد'}</div><div className="text-[11px] text-muted-foreground"><span dir="ltr">{p.invoiceNo}</span> · {formatDateTime(p.date)} · {p.items?.length||0} صنف</div></div><div className="shrink-0 text-left"><div className="text-sm font-black text-[#d97706]">{money(p.total)}</div><div className="text-[11px] text-muted-foreground">{p.status==='voided'?'ملغاة':rem>0?`متبقي ${money(rem)}`:'مدفوعة'}</div></div></div><div className="mt-1.5 flex gap-1.5"><Button variant="outline" size="sm" className="h-8 flex-1" onClick={()=>setViewing(p)}><Eye className="me-1 size-3.5"/>عرض</Button><Button variant="outline" size="sm" className="h-8 flex-1" onClick={()=>printPurchase(p)}><Printer className="me-1 size-3.5"/>طباعة</Button></div></div>})}</div><Card className="hidden md:block"><CardContent className="p-0"><div className="overflow-x-auto"><table className="w-full min-w-[760px] text-sm"><thead><tr className="border-b bg-muted/40"><th className="p-3 text-right">الفاتورة</th><th className="p-3 text-right">التاريخ</th><th className="p-3 text-right">المورد</th><th className="p-3 text-right">الأصناف</th><th className="p-3 text-right">الإجمالي</th><th className="p-3 text-right">المدفوع</th><th className="p-3 text-right">المتبقي</th><th className="p-3 text-right">الحالة</th><th className="p-3 text-right">إجراء</th></tr></thead><tbody>{filteredPurchases.map(p=>{const rem=Math.max(0,p.total-p.paid);return <tr key={p.id} className="border-b hover:bg-muted/20"><td className="p-3 font-mono text-xs font-bold whitespace-nowrap" dir="ltr">{p.invoiceNo}</td><td className="p-3 whitespace-nowrap">{formatDateTime(p.date)}</td><td className="p-3">{p.supplier?.name||'بدون مورد'}</td><td className="p-3">{p.items?.length||0}</td><td className="p-3 font-bold">{money(p.total)}</td><td className="p-3">{money(p.paid)}</td><td className="p-3">{money(rem)}</td><td className="p-3"><Badge variant={p.status==='voided'?'destructive':rem>0?'outline':'default'}>{p.status==='voided'?'ملغاة':rem>0?'متبقي':'مدفوعة'}</Badge></td><td className="p-3"><div className="flex gap-2"><Button variant="outline" size="sm" onClick={()=>setViewing(p)}><Eye className="me-1 size-4"/>عرض</Button><Button variant="outline" size="sm" onClick={()=>printPurchase(p)}><Printer className="me-1 size-4"/>طباعة</Button></div></td></tr>})}</tbody></table></div></CardContent></Card></>}

    <Dialog open={open} onOpenChange={setOpen}><DialogContent showCloseButton={false} className="h-[100dvh] w-screen max-w-none rounded-none p-0 overflow-hidden sm:h-[96dvh] sm:w-[calc(100vw-2rem)] sm:max-w-6xl sm:rounded-2xl"><div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b bg-card px-3 py-2">
        <DialogTitle className="shrink-0 text-base font-black">شراء</DialogTitle>
        <select aria-label="المورد" value={supplierId} onChange={e=>setSupplierId(e.target.value)} className={`h-9 w-0 min-w-0 flex-1 rounded-lg border px-2 text-sm font-bold ${supplierId?'bg-card':'border-[#f59e0b] bg-[#fff7e8]'}`}><option value="">اختر المورد…</option>{(Array.isArray(suppliers)?suppliers:[]).map(s=><option key={s.id} value={s.id}>{s.name}{s.balance>0?` · له ${money(s.balance)}`:''}</option>)}</select>
        <Button variant="ghost" size="icon" aria-label="إغلاق" className="size-9 shrink-0 rounded-lg" onClick={() => setOpen(false)}><X className="size-5"/></Button>
      </div>
      <div className="relative shrink-0 border-b bg-card px-3 py-2"><SearchIcon className="absolute right-5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/><input value={productFilter} onChange={e=>setProductFilter(e.target.value)} placeholder="ابحث واضغط الصنف لإضافته…" className="h-9 w-full rounded-lg border bg-background px-8 text-right text-sm font-bold"/></div>
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="min-h-0 min-w-0 overflow-y-auto p-2">
          {products.length===0 ? <div className="py-10 text-center text-sm text-muted-foreground">لا أصناف مطابقة للبحث</div> :
          <div className="grid gap-1.5" style={{gridTemplateColumns:"repeat(auto-fill,minmax(104px,1fr))"}}>{products.map(v => { const line = items.find(i=>i.variantId===v.id); return <button key={v.id} type="button" onClick={() => add(v)} className={`relative min-h-16 min-w-0 overflow-hidden rounded-xl border px-2 py-1.5 text-right transition active:scale-[.98] ${line ? 'border-[#15803d] bg-[#e8f7ee]' : 'bg-card'}`}>
            {line && <span className="absolute left-1 top-1 flex size-5 items-center justify-center rounded-full bg-[#15803d] text-[11px] font-black text-white">{line.enteredQuantity}</span>}
            <div className="line-clamp-2 text-[11px] font-bold leading-tight">{v.productName}</div>
            <div className="mt-0.5 truncate text-[10px] text-muted-foreground">{v.size || 'مقاس عام'}{v.color ? ` · ${v.color}` : ''}</div>
            <div className="mt-1 text-[11px] font-black text-[#d97706]">{money((v.costPrice || 0) * (v.purchaseUnitFactor || 1))}<span className="font-semibold text-muted-foreground"> / {unitLabel(v.purchaseUnit || 'piece')}</span></div>
          </button>})}</div>}
        </div>
        <aside className="flex max-h-[46dvh] min-h-0 min-w-0 flex-col border-t bg-card lg:max-h-none lg:border-s lg:border-t-0">
          <div className="flex shrink-0 items-center justify-between px-3 py-1.5 text-sm font-black"><span>الفاتورة</span><span className="text-xs font-bold text-muted-foreground">{items.length} صنف</span></div>
          <div className="min-h-0 flex-1 overflow-y-auto px-2">
            {items.length===0 ? <div className="py-6 text-center text-sm text-muted-foreground">اضغط أي صنف فوق لإضافته هنا</div> :
            <div className="space-y-1.5 pb-1">{items.map((it,i)=>{ const v=allVariants.find(x=>x.id===it.variantId); const perPiece=it.unitCost/(it.unitFactor||1); return <div key={it.variantId} className="rounded-xl border px-2 py-1.5">
              <div className="flex items-center gap-1.5">
                <div className="min-w-0 flex-1"><div className="truncate text-[13px] font-black">{v?.productName||'منتج'}</div><div className="truncate text-[10px] text-muted-foreground">{v?.size||'مقاس عام'}{v?.color?` · ${v.color}`:''}</div></div>
                <div className="text-left"><div className="text-[13px] font-black text-[#d97706]">{money(it.enteredQuantity*it.unitCost)}</div></div>
                <button type="button" aria-label="حذف الصنف" className="flex size-8 shrink-0 items-center justify-center rounded-lg text-destructive active:bg-muted" onClick={()=>remove(i)}><Trash2 className="size-4"/></button>
              </div>
              <div className="mt-1 flex min-w-0 items-center gap-1.5">
                <div className="flex items-center rounded-lg border">
                  <button type="button" aria-label="إنقاص" className="flex size-8 items-center justify-center" onClick={()=>{const q=Math.max(1,it.enteredQuantity-1);update(i,{enteredQuantity:q,quantity:q*it.unitFactor})}}><Minus className="size-3.5"/></button>
                  <button type="button" className="min-w-8 text-center text-sm font-black tabular-nums" onClick={()=>{setEditingLine(i);setMoneyEditor('qty')}}>{it.enteredQuantity}</button>
                  <button type="button" aria-label="زيادة" className="flex size-8 items-center justify-center" onClick={()=>{const q=it.enteredQuantity+1;update(i,{enteredQuantity:q,quantity:q*it.unitFactor})}}><Plus className="size-3.5"/></button>
                </div>
                <select aria-label="وحدة الشراء" value={it.unitFactor} onChange={e=>{const f=Number(e.target.value);const code=f===12?'dozen':f===6?'half-dozen':f===3?'quarter-dozen':'piece';update(i,{unit:code,unitFactor:f,unitCost:Math.round(perPiece*f*100)/100,quantity:it.enteredQuantity*f})}} className="h-8 rounded-lg border bg-card px-1 text-xs font-bold"><option value={1}>قطعة</option><option value={3}>ربع دستة</option><option value={6}>نصف دستة</option><option value={12}>دستة</option></select>
                <button type="button" className="flex h-8 min-w-0 flex-1 items-center justify-between gap-1 rounded-lg border px-2 text-xs" onClick={()=>{setEditingLine(i);setMoneyEditor('price')}}><span className="text-muted-foreground">تكلفة {unitLabel(it.unit)}</span><b className="whitespace-nowrap tabular-nums">{money(it.unitCost)}</b></button>
              </div>
            </div>})}</div>}
          </div>
          <div className="shrink-0 space-y-1.5 border-t px-3 py-2">
            <div className="grid grid-cols-4 gap-1 text-[11px]">
              <span className="whitespace-nowrap rounded-lg bg-muted/60 px-1.5 py-1.5 text-center">قبل الخصم <b className="tabular-nums">{money(subtotal)}</b></span>
              <button type="button" className="whitespace-nowrap rounded-lg border px-1.5 py-1.5 text-center" onClick={()=>setMoneyEditor('discount')}>خصم <b className="tabular-nums">{money(discount)}</b></button>
              <button type="button" className="whitespace-nowrap rounded-lg border px-1.5 py-1.5 text-center" onClick={()=>setMoneyEditor('paid')}>مدفوع <b className="tabular-nums">{money(paid)}</b></button>
              <span className="whitespace-nowrap rounded-lg bg-muted/60 px-1.5 py-1.5 text-center">متبقي <b className="tabular-nums">{money(remaining)}</b></span>
            </div>
            <div className="flex min-w-0 items-center gap-1.5">
              <div className="flex shrink-0 overflow-hidden rounded-lg border">{[['cash','نقدي'],['card','بطاقة'],['transfer','تحويل']].map(([id,label])=><button key={id} type="button" onClick={()=>setPaymentMethod(id)} className={`h-8 px-2.5 text-xs font-bold ${paymentMethod===id?'bg-[#0b2a5b] text-white':'bg-card text-muted-foreground'}`}>{label}</button>)}</div>
              <input value={notes} onChange={e=>setNotes(e.target.value)} placeholder="ملاحظة (اختياري)" className="h-8 min-w-0 flex-1 rounded-lg border bg-background px-2 text-right text-xs"/>
            </div>
          </div>
        </aside>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t bg-card p-2.5">
        <div className="shrink-0 px-1"><div className="text-[10px] font-bold text-muted-foreground">الإجمالي</div><div className="text-lg font-black leading-none tabular-nums">{money(total)}</div></div>
        <Button className="h-11 flex-1 rounded-xl bg-[#f59e0b] text-base font-black text-white hover:bg-[#d97706]" onClick={submit} disabled={createMutation.isPending || !items.length || !supplierId}>{createMutation.isPending ? 'جارٍ الحفظ...' : !supplierId ? 'اختر المورد أولاً' : !items.length ? 'أضف صنفًا' : 'حفظ الفاتورة'}</Button>
      </div>
    </div></DialogContent></Dialog>

    <Dialog open={!!moneyEditor} onOpenChange={() => { setMoneyEditor(null); setEditingLine(null) }}><DialogContent className="w-[calc(100vw-1rem)] max-w-md rounded-3xl p-4"><DialogHeader><DialogTitle>{moneyEditor === 'price' ? 'تعديل سعر الوحدة' : moneyEditor === 'qty' ? 'إدخال الكمية' : moneyEditor === 'discount' ? 'إدخال الخصم' : 'إدخال المدفوع'}</DialogTitle><DialogDescription>لوحة أرقام Touch — لا تحتاج لوحة مفاتيح الجهاز</DialogDescription></DialogHeader><TouchNumberPad value={moneyEditor === 'price' && editingLine !== null ? items[editingLine]?.unitCost || 0 : moneyEditor === 'qty' && editingLine !== null ? items[editingLine]?.enteredQuantity || 0 : moneyEditor === 'discount' ? discount : paid} onChange={n => { if (moneyEditor === 'price' && editingLine !== null) update(editingLine, { unitCost: n }); else if (moneyEditor === 'qty' && editingLine !== null) { const q = Math.max(1, Math.round(n)); update(editingLine, { enteredQuantity: q, quantity: q * items[editingLine].unitFactor }) } else if (moneyEditor === 'discount') setDiscount(n); else if (moneyEditor === 'paid') setPaid(n) }} onDone={() => { setMoneyEditor(null); setEditingLine(null) }}/></DialogContent></Dialog>

    <Dialog open={!!viewing} onOpenChange={() => setViewing(null)}><DialogContent className="w-[calc(100vw-1rem)] max-w-2xl rounded-3xl"><DialogHeader><DialogTitle className="flex items-center gap-2">فاتورة {viewing?.invoiceNo}{viewing?.status === 'voided' && <Badge variant="destructive">ملغاة</Badge>}</DialogTitle><DialogDescription>{viewing?.supplier?.name} · {viewing && formatDateTime(viewing.date)}</DialogDescription></DialogHeader>{viewing && <div className="max-h-[60vh] space-y-2 overflow-y-auto">{(viewing.items || []).map(it => <div key={it.id} className="rounded-2xl border p-3"><div className="font-bold">{it.variant.product.name}</div><div className="text-xs text-muted-foreground">{it.variant.sku}{it.variant.size ? ` · ${it.variant.size}` : ''}{it.variant.color ? ` · ${it.variant.color}` : ''}</div><div className="mt-2 flex justify-between text-sm"><span>{it.enteredQuantity || it.quantity} {unitLabel(it.unit || 'piece')}</span><b>{money(it.total)}</b></div></div>)}<Button variant="outline" className="h-11 w-full rounded-2xl" onClick={()=>printPurchase(viewing)}><Printer className="me-2 size-4"/>طباعة فاتورة الشراء</Button><div className="rounded-2xl bg-muted/50 p-4"><div className="flex justify-between"><span>الإجمالي</span><b>{money(viewing.total)}</b></div><div className="mt-1 flex justify-between"><span>المدفوع</span><b>{money(viewing.paid)}</b></div><div className="mt-1 flex justify-between"><span>المتبقي</span><b>{money(Math.max(0, viewing.total - viewing.paid))}</b></div></div>{viewing.status === 'completed' && <Button variant="destructive" className="h-12 w-full rounded-2xl" disabled={voidMutation.isPending} onClick={() => { if (confirm('هل تريد إلغاء فاتورة الشراء دي؟ هيتم رجوع المخزون اللي دخل بيها.')) voidMutation.mutate(viewing.id) }}><Trash2 className="me-2 size-4"/> {voidMutation.isPending ? 'جارٍ الإلغاء...' : 'إلغاء الفاتورة'}</Button>}</div>}</DialogContent></Dialog>
  </div>
}
