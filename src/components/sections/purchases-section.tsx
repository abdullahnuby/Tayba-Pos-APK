'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { escapeHtml } from '@/lib/utils'
import { stableIdempotencyKey } from '@/lib/idempotency'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { Plus, ShoppingCart, Eye, Trash2, Minus, X, Printer, Barcode, Search as SearchIcon } from 'lucide-react'
import { openNumericPad } from '@/components/numeric-pad'
import { toast } from 'sonner'
import { formatEGP, formatDateTime } from '@/lib/format'
import { EmptyState } from '@/components/empty-state'
import { LoadMore } from '@/components/load-more'
import { PrintPreviewDialog } from '@/components/print-preview-dialog'
import { unitLabel } from '@/lib/units'
import { activeLabelCalibration, buildBarcodeLabelsHtml, countBarcodeLabels, labelPrintHint, LABEL_SIZES, rollLabelPageMm, isScannableBarcodeLabel, MAX_LABELS_PER_PRINT, wholeLabelCopies, type BarcodeLabelItem, type LabelSizeId } from '@/lib/barcode-labels'
import { getDeviceConfig } from '@/lib/device-config'
import { labelJobSummary, printLabelsDirect, printLabelsViaDesktop } from '@/lib/label-direct-print'
import { BarcodeScannerDialog } from './sales/BarcodeScannerDialog'
import { findAllByBarcodeCode, normalizeBarcodeCode } from '@/lib/barcode-scan'
import { playSound, suppressToastSoundOnce } from '@/lib/sounds'

interface Variant { id: string; sku: string; barcode?: string | null; size: string | null; color: string | null; costPrice: number; sellPrice?: number; quantity: number; purchaseUnit?: string; purchaseUnitFactor?: number; baseUnit?: string; product: { name: string } }
interface Supplier { id: string; name: string; balance: number }
interface Category { id: string; name: string }
interface PurchaseProduct { id: string; name: string; categoryId?: string; category_id?: string; category?: Category | null; variants: Variant[] }
interface Purchase { id: string; invoiceNo: string; supplierInvoiceNo?: string | null; dueDate?: string | null; date: string; subtotal: number; discount: number; taxAmount: number; taxRate?: number; total: number; paid: number; returnedAmount?: number; remaining?: number; status: string; notes?: string | null; supplier?: { id?: string; name: string }; items?: { id: string; variantId: string; warehouseId?: string | null; warehouseName?: string | null; quantity: number; unitCost: number; grossUnitCost?: number; discountAmount?: number; total: number; enteredQuantity?: number | null; unit?: string | null; unitFactor?: number | null; variant: { sku: string; barcode?: string | null; size: string | null; color: string | null; sellPrice?: number; product: { name: string } } }[] | null }
interface LineItem { variantId: string; warehouseId?: string; quantity: number; unitCost: number; enteredQuantity: number; unit: string; unitFactor: number; productName?: string; sku?: string; barcode?: string | null; size?: string | null; color?: string | null; sellPrice?: number }

function money(n: number) { return `${formatEGP(n)} ج.م` }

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
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [taxRate, setTaxRate] = useState('')
  const [returnQtys, setReturnQtys] = useState<Record<string, number>>({})
  const [returnMethod, setReturnMethod] = useState('credit')
  const [items, setItems] = useState<LineItem[]>([])
  const [defaultWarehouseId, setDefaultWarehouseId] = useState('')
  const [productFilter, setProductFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [quickOpen, setQuickOpen] = useState(false)
  const [scannerOpen, setScannerOpen] = useState(false)
  const [quick, setQuick] = useState({ name: '', categoryId: '', newCategory: '', size: '', color: '', costPrice: '', sellPrice: '' })
  const [printPreview, setPrintPreview] = useState<{title:string;html:string;labelItems?:BarcodeLabelItem[]}|null>(null)
  const [invoicePrintPreview, setInvoicePrintPreview] = useState<{title:string;html:string}|null>(null)
  const [labelSize, setLabelSize] = useState<LabelSizeId>('35x25')
  const [savedPurchaseLabels, setSavedPurchaseLabels] = useState<{ invoiceNo: string; items: BarcodeLabelItem[] } | null>(null)
  const pendingPurchaseLabelsRef = useRef<BarcodeLabelItem[]>([])
  const draftNonceRef = useRef(crypto.randomUUID())

  const storeSettings = useQuery<any>({ queryKey: ['store-settings'], queryFn: async () => { const r = await fetch('/api/store-settings'); return r.ok ? r.json() : {} } })
  const storeName = String(storeSettings.data?.storeName || 'طيبه ستور')
  const labelSizeTouchedRef = useRef(false)
  useEffect(() => {
    const preferred = storeSettings.data?.barcodeLabelSize
    if (!labelSizeTouchedRef.current && LABEL_SIZES.some(x => x.id === preferred))
      setLabelSize(preferred as LabelSizeId)
  }, [storeSettings.data?.barcodeLabelSize])
  const [purchasesPage, setPurchasesPage] = useState(1)
  const { data: purchasesData, isLoading } = useQuery<{ items: Purchase[]; total: number; hasMore: boolean }>({ queryKey: ['purchases', purchasesPage, search, supplierFilter, statusFilter, fromDate, toDate], queryFn: async () => { const { fetchPagesUpTo } = await import('@/lib/pagination'); const qs = new URLSearchParams({ q: search.trim(), supplier: supplierFilter === 'all' ? '' : supplierFilter, status: statusFilter === 'all' ? '' : statusFilter, from: fromDate, to: toDate }); return fetchPagesUpTo<Purchase>('/api/purchases?' + qs, purchasesPage, 100) } })
  const purchases = Array.isArray(purchasesData?.items) ? purchasesData.items : []
  const { data: productsData } = useQuery<{ items: PurchaseProduct[]; total: number }>({ queryKey: ['products-for-purchases'], queryFn: async () => { const { fetchAllPages } = await import('@/lib/pagination'); return fetchAllPages<PurchaseProduct>('/api/products', { pageSize: 500 }) } })
  const { data: warehousesData } = useQuery<{items:Array<{id:string;name:string;active:boolean}>}>({ queryKey: ['warehouses'], queryFn: async () => { const r = await fetch('/api/warehouses'); return r.ok ? r.json() : { items: [] } } })
  const warehouseOptions = (warehousesData?.items ?? []).filter(w => w.active)
  const { data: categories = [] } = useQuery<Category[]>({ queryKey: ['categories'], queryFn: async () => { const j = await (await fetch('/api/categories')).json().catch(() => []); return Array.isArray(j) ? j : (Array.isArray(j?.items) ? j.items : []) } })
  const { data: suppliers = [] } = useQuery<Supplier[]>({ queryKey: ['suppliers', 'all'], queryFn: async () => (await (await import('@/lib/pagination')).fetchAllPages<Supplier>('/api/suppliers', { pageSize: 500 })).items })
  const allVariants = useMemo(() => (Array.isArray(productsData?.items) ? productsData.items : []).flatMap(p => (Array.isArray(p.variants) ? p.variants : []).map(v => ({ ...v, productName: p.name, categoryId: p.categoryId || p.category_id || p.category?.id || '', categoryName: p.category?.name || 'بدون تصنيف' }))), [productsData])
  const products = useMemo(() => {
    const q = productFilter.trim().toLowerCase()
    return allVariants.filter(v => (categoryFilter === 'all' || v.categoryId === categoryFilter) && (!q || v.productName.toLowerCase().includes(q) || v.categoryName.toLowerCase().includes(q) || v.sku.toLowerCase().includes(q) || String((v as any).barcode || '').includes(q) || String(v.size || '').toLowerCase().includes(q) || String(v.color || '').toLowerCase().includes(q))).slice(0, 120)
  }, [allVariants, productFilter, categoryFilter])
  const filteredPurchases = purchases
  const subtotal = items.reduce((s, i) => s + i.enteredQuantity * i.unitCost, 0)
  const shopTaxRate = String(storeSettings.data?.vatEnabled) === 'true' ? Number(storeSettings.data?.vatRate || 0) : 0
  const effectiveTaxRate = taxRate === '' ? shopTaxRate : Math.max(0, Number(taxRate) || 0)
  const taxAmount = Math.round(Math.max(0, subtotal - discount) * effectiveTaxRate) / 100
  const total = Math.max(0, subtotal - discount) + taxAmount
  const remaining = Math.max(0, total - paid)

  const createMutation = useMutation({ mutationFn: async (data: any) => { const send = async (confirmOverdraft: boolean) => { const r = await fetch('/api/purchases', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...data, confirmOverdraft }) }); return { r, j: await r.json().catch(() => ({})) } }; let { r, j } = await send(false); if (!r.ok && j.code === 'CASH_OVERDRAFT_CONFIRM') { if (!confirm(j.error)) throw new Error('اتلغت الفاتورة — رصيد الدرج مش مكفي للدفع النقدي'); ({ r, j } = await send(true)) } if (!r.ok) throw new Error(j.error || 'فشل حفظ الفاتورة'); return j }, onSuccess: (result: any) => { qc.invalidateQueries({ queryKey: ['purchases'] }); qc.invalidateQueries({ queryKey: ['products'] }); qc.invalidateQueries({ queryKey: ['products-for-purchases'] }); qc.invalidateQueries({ queryKey: ['print-products'] }); qc.invalidateQueries({ queryKey: ['suppliers'] }); qc.invalidateQueries({ queryKey: ['dashboard-stats'] }); toast.success('تم تسجيل فاتورة الشراء وتحديث المخزون'); setOpen(false); reset(); if (pendingPurchaseLabelsRef.current.length) setSavedPurchaseLabels({ invoiceNo: String(result?.invoiceNo || result?.invoice_no || 'الجديدة'), items: pendingPurchaseLabelsRef.current }); pendingPurchaseLabelsRef.current = [] }, onError: (e: Error) => { pendingPurchaseLabelsRef.current = []; toast.error(e.message) } })
  const voidMutation = useMutation({ mutationFn: async (purchaseId: string) => { const r = await fetch(`/api/purchases/${purchaseId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'void', voidReason: 'إلغاء من شاشة المشتريات' }) }); if (!r.ok) throw new Error((await r.json()).error || 'فشل إلغاء الفاتورة'); return r.json() }, onSuccess: (data: any) => { qc.invalidateQueries({ queryKey: ['purchases'] }); qc.invalidateQueries({ queryKey: ['products'] }); qc.invalidateQueries({ queryKey: ['suppliers'] }); toast.success(data?.draft ? 'اتلغت المسودة — المخزون ما اتلمسش' : 'تم إلغاء فاتورة الشراء وإرجاع المخزون'); setViewing(null) }, onError: (e: Error) => toast.error(e.message) })
  const returnMutation = useMutation({ mutationFn: async (data: any) => { const r = await fetch('/api/purchase-returns', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }); if (!r.ok) throw new Error((await r.json()).error || 'فشل مرتجع الشراء'); return r.json() }, onSuccess: (result: any) => { for (const key of ['purchases','products','products-for-purchases','suppliers','supplier-statement','dashboard-stats','reports','treasury']) qc.invalidateQueries({ queryKey: [key] }); toast.success(`تم تسجيل مرتجع الشراء ${result?.returnNo || result?.return_no || ''} بقيمة ${money(Number(result?.total || 0))}`); setReturnQtys({}); setViewing(null) }, onError: (e: Error) => toast.error(e.message) })
  const quickCreateMutation = useMutation({
    mutationFn: async () => {
      const name = quick.name.trim()
      const costPrice = Number(quick.costPrice)
      const sellPrice = Number(quick.sellPrice || 0)
      let categoryId = quick.categoryId
      let categoryName = categories.find(c => c.id === categoryId)?.name || ''
      if (categoryId === '__new__') {
        categoryName = quick.newCategory.trim()
        const cr = await fetch('/api/categories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: categoryName }) })
        const createdCategory = await cr.json().catch(() => ({}))
        if (!cr.ok || !createdCategory.id) throw new Error(createdCategory.error || 'فشل إنشاء التصنيف')
        categoryId = createdCategory.id
        categoryName = createdCategory.name || categoryName
      }
      const pr = await fetch('/api/products', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, categoryId, variants: [{ size: quick.size.trim() || null, color: quick.color.trim() || null, costPrice, sellPrice, quantity: 0, minQuantity: 5, reorderQty: 10, baseUnit: 'piece', purchaseUnit: 'piece', purchaseUnitFactor: 1, saleUnit: 'piece', saleUnitFactor: 1 }] }) })
      const created = await pr.json().catch(() => ({}))
      if (!pr.ok) throw new Error(created.error || 'فشل إنشاء الصنف')
      let variant = Array.isArray(created.variants) ? created.variants[0] : null
      if (!variant?.id && created.id) {
        const list = await import('@/lib/pagination').then(m => m.fetchAllPages<any>('/api/products', { pageSize: 500 })).catch(() => null)
        variant = (Array.isArray(list?.items) ? list.items : []).find((x: any) => x.id === created.id)?.variants?.[0]
      }
      if (!variant?.id) throw new Error('اتعمل الصنف، لكن تعذّرت إضافته تلقائيًا للفاتورة. ابحث عنه واضغطه')
      return { ...variant, productName: name, categoryId, categoryName, barcode: variant.barcode || null, sellPrice: Number(variant.sellPrice ?? variant.sell_price ?? sellPrice), costPrice: Number(variant.costPrice ?? variant.cost_price ?? costPrice), purchaseUnit: variant.purchaseUnit || variant.purchase_unit || 'piece', purchaseUnitFactor: Number(variant.purchaseUnitFactor || variant.purchase_unit_factor || 1) }
    },
    onSuccess: (variant) => {
      qc.invalidateQueries({ queryKey: ['categories'] })
      qc.invalidateQueries({ queryKey: ['products'] })
      qc.invalidateQueries({ queryKey: ['products-for-purchases'] })
      setCategoryFilter(variant.categoryId)
      setProductFilter('')
      add(variant)
      setQuick({ name: '', categoryId: variant.categoryId, newCategory: '', size: '', color: '', costPrice: '', sellPrice: '' })
      setQuickOpen(false)
      toast.success('تم إنشاء الصنف وإضافته لفاتورة الشراء')
    },
    onError: (e: Error) => toast.error(e.message),
  })
  function reset() { draftNonceRef.current = crypto.randomUUID(); setSupplierId(''); setDiscount(0); setPaid(0); setPaymentMethod('cash'); setNotes(''); setSupplierInvoiceNo(''); setDueDate(''); setTaxRate(''); setItems([]); setProductFilter(''); setCategoryFilter('all'); setQuickOpen(false); }
  function add(v: any) { setItems(prev => { const wh = defaultWarehouseId || warehouseOptions[0]?.id || ''; const ex = prev.findIndex(i => i.variantId === v.id && (i.warehouseId || '') === wh); if (ex >= 0) { const q = prev[ex].enteredQuantity + 1; return prev.map((x, idx) => idx === ex ? { ...x, enteredQuantity: q, quantity: q * x.unitFactor } : x) } const unit = v.purchaseUnit || 'piece'; const factor = Number(v.purchaseUnitFactor) || 1; return [...prev, { variantId: v.id, warehouseId: wh || undefined, quantity: factor, enteredQuantity: 1, unitCost: (v.costPrice || 0) * factor, unit, unitFactor: factor, productName: v.productName || v.product?.name || 'منتج', sku: v.sku || '', barcode: v.barcode || null, size: v.size || null, color: v.color || null, sellPrice: Number(v.sellPrice ?? v.sell_price ?? 0) }] }) }
  // Same reader as sales: scan a label and the line is added at once;
  // the scanner closes right after. A shared factory barcode across
  // sizes filters the grid so the buyer taps the size in hand.
  function scanPurchaseBarcode(rawCode: string): boolean {
    const code = normalizeBarcodeCode(rawCode)
    if (!code) return false
    const matches = findAllByBarcodeCode(allVariants, code, v => (v as any).barcode, v => v.sku)
    if (!matches.length) { playSound('scanError'); suppressToastSoundOnce(); toast.error(`اتقرأ الباركود ${code} بس مش موجود في المنتجات`); return false }
    if (matches.length > 1) { playSound('barcode'); suppressToastSoundOnce(); setProductFilter(code); toast.info('الباركود ده على أكتر من مقاس — اضغط المقاس اللي في إيدك'); return true }
    playSound('barcode'); suppressToastSoundOnce()
    add(matches[0])
    toast.success(`اتضاف ${matches[0].productName} لفاتورة الشراء`)
    return true
  }
  function update(i: number, patch: Partial<LineItem>) { setItems(prev => prev.map((x, idx) => idx === i ? { ...x, ...patch } : x)) }
  function remove(i: number) { setItems(prev => prev.filter((_, idx) => idx !== i)) }
  function draftPurchaseLabelItems(): BarcodeLabelItem[] {
    return items.map(i => {
      const v = allVariants.find(x => x.id === i.variantId)
      return {
        productName: i.productName || v?.productName || 'منتج',
        sku: i.sku || v?.sku || '',
        barcode: i.barcode ?? v?.barcode ?? null,
        size: i.size ?? v?.size ?? null,
        color: i.color ?? v?.color ?? null,
        sellPrice: Number(i.sellPrice ?? v?.sellPrice ?? (v as any)?.sell_price ?? 0),
        // quantity is already base pieces: 2 dozen = 24 labels, not 2.
        copies: wholeLabelCopies(i.quantity),
      }
    }).filter(item => item.copies > 0)
  }
  function savedPurchaseLabelItems(purchase: Purchase): BarcodeLabelItem[] {
    return (purchase.items || []).map(it => {
      const v = allVariants.find(x => x.id === it.variantId)
      return {
        productName: it.variant.product.name || v?.productName || 'منتج',
        sku: it.variant.sku || v?.sku || '',
        barcode: it.variant.barcode ?? v?.barcode ?? null,
        size: it.variant.size ?? v?.size ?? null,
        color: it.variant.color ?? v?.color ?? null,
        sellPrice: Number(it.variant.sellPrice ?? v?.sellPrice ?? (v as any)?.sell_price ?? 0),
        copies: wholeLabelCopies(it.quantity),
      }
    }).filter(item => item.copies > 0)
  }
  function openPurchaseLabels(invoiceNo: string, labelItems: BarcodeLabelItem[]) {
    const totalLabels = countBarcodeLabels(labelItems)
    if (!totalLabels) return toast.error('لا توجد كمية في فاتورة الشراء لطباعة باركودها')
    if (totalLabels > MAX_LABELS_PER_PRINT) return toast.error(`عدد الملصقات ${totalLabels} أكبر من حد الطبعة الواحدة ${MAX_LABELS_PER_PRINT} — اطبع على دفعات`)
    setPrintPreview({ title: `باركود كمية فاتورة الشراء ${invoiceNo} (${totalLabels} ملصق)`, html: buildBarcodeLabelsHtml(labelItems, labelSize, activeLabelCalibration(storeSettings.data?.barcodeLabelCalibration, labelSize)), labelItems })
  }
  function submit() { if (!supplierId) return toast.error('اختر المورد'); if (!items.length) return toast.error('أضف صنفًا واحدًا على الأقل'); if (items.some(i => i.enteredQuantity <= 0 || i.unitCost <= 0)) return toast.error('راجع الكميات والأسعار'); if (discount > subtotal) return toast.error('الخصم أكبر من إجمالي الفاتورة'); if (paid > total) return toast.error('المدفوع أكبر من الإجمالي'); pendingPurchaseLabelsRef.current = draftPurchaseLabelItems(); const payload = { supplierId, discount: Number(discount) || 0, paid: Number(paid) || 0, paymentMethod, notes, supplierInvoiceNo: supplierInvoiceNo.trim() || undefined, dueDate: dueDate || undefined, taxRate: taxRate === '' ? undefined : Number(taxRate), status: 'completed', items: items.map(i => ({ variantId: i.variantId, warehouseId: i.warehouseId || undefined, quantity: i.quantity, unitCost: i.unitCost, enteredQuantity: i.enteredQuantity, unit: i.unit, unitFactor: i.unitFactor })) }; createMutation.mutate({ ...payload, idempotencyKey: stableIdempotencyKey('purchase', draftNonceRef.current, payload) }) }

  function openQuick() {
    setQuick(q => ({ ...q, categoryId: q.categoryId || (categoryFilter !== 'all' ? categoryFilter : (categories[0]?.id || '__new__')) }))
    setQuickOpen(true)
  }
  function submitQuick() {
    const costPrice = Number(quick.costPrice)
    const sellPrice = Number(quick.sellPrice || 0)
    if (!quick.name.trim()) return toast.error('اكتب اسم الصنف')
    if (!quick.categoryId || (quick.categoryId === '__new__' && !quick.newCategory.trim())) return toast.error('اختر التصنيف أو اكتب تصنيفًا جديدًا')
    if (!Number.isFinite(costPrice) || costPrice <= 0) return toast.error('اكتب سعر تكلفة أكبر من صفر')
    if (!Number.isFinite(sellPrice) || sellPrice < 0) return toast.error('سعر البيع غير صالح')
    if (sellPrice > 0 && sellPrice < costPrice && !confirm('سعر البيع أقل من التكلفة. أكمل إنشاء الصنف؟')) return
    quickCreateMutation.mutate()
  }

  function printPurchase(p: Purchase) {
    const rows=(p.items||[]).map(it=>`<tr><td>${escapeHtml(it.variant.product.name)}<div class="muted">${escapeHtml(it.variant.sku)}${it.variant.size?` · ${escapeHtml(it.variant.size)}`:''}${it.variant.color?` · ${escapeHtml(it.variant.color)}`:''}</div></td><td>${it.enteredQuantity||it.quantity} ${unitLabel(it.unit||'piece')}</td><td>${money((it.enteredQuantity||it.quantity) ? it.total/(it.enteredQuantity||it.quantity) : it.unitCost)}</td><td>${money(it.total)}</td></tr>`).join('')
    const html = `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>فاتورة شراء ${escapeHtml(p.invoiceNo)}</title><style>body{font-family:Arial;margin:0;padding:24px}.sheet{max-width:800px;margin:auto}.head{text-align:center;border-bottom:1px dashed #999;padding-bottom:14px}.title{font-size:24px;font-weight:800}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{padding:8px;border-bottom:1px solid #eee;text-align:right;font-size:13px}th{background:#f4f4f4}.muted{font-size:10px;color:#777;margin-top:3px}.totals{margin-top:18px;margin-right:auto;width:280px}.row{display:flex;justify-content:space-between;padding:6px 0}@media print{@page{margin:8mm}body{padding:0}.sheet{max-width:none}}</style></head><body><div class="sheet"><div class="head"><div class="title">${escapeHtml(storeName)}</div><div>فاتورة شراء</div><div style="font-size:12px;color:#666">${escapeHtml(p.invoiceNo)} · ${escapeHtml(formatDateTime(p.date))} · المورد: ${escapeHtml(p.supplier?.name||'—')}</div></div><table><thead><tr><th>الصنف</th><th>الكمية</th><th>سعر التكلفة</th><th>الإجمالي</th></tr></thead><tbody>${rows}</tbody></table><div class="totals"><div class="row"><span>الخصم</span><b>${money(p.discount)}</b></div><div class="row"><span>الضريبة</span><b>${money(p.taxAmount)}</b></div><div class="row" style="font-size:17px;font-weight:800;border-top:1px solid #222;padding-top:10px"><span>الإجمالي</span><b>${money(p.total)}</b></div><div class="row"><span>المدفوع</span><b>${money(p.paid)}</b></div><div class="row"><span>المتبقي</span><b>${money(Math.max(0,p.remaining ?? (p.total-(p.returnedAmount||0)-p.paid)))}</b></div></div></div></body></html>`
    // Separate from barcode-label preview: invoice paper must not inherit
    // label size, calibration, direct-print, or TSPL job settings. The
    // stable preview also avoids the old auto-closing print window.
    setInvoicePrintPreview({ title: `فاتورة شراء ${p.invoiceNo}`, html })
  }

  return <div className="space-y-4 pb-28">
    <div className="flex items-center justify-between gap-2"><Button className="h-10 rounded-xl px-4 text-sm font-black" onClick={() => { reset(); setOpen(true) }}><Plus className="me-1 size-4"/> فاتورة شراء</Button></div>
    <div className="flex flex-wrap items-center gap-1.5"><div className="relative min-w-40 flex-1"><SearchIcon className="absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/><input value={search} onChange={e=>{setSearch(e.target.value);setPurchasesPage(1)}} placeholder="رقم الفاتورة / المورد" className="h-9 w-full rounded-lg border bg-card px-8 text-right text-sm"/></div><select aria-label="المورد" value={supplierFilter} onChange={e=>{setSupplierFilter(e.target.value);setPurchasesPage(1)}} className="h-9 rounded-lg border bg-card px-2 text-sm"><option value="all">كل الموردين</option>{(Array.isArray(suppliers)?suppliers:[]).map(s=><option key={s.id} value={s.name}>{s.name}</option>)}</select><select aria-label="الحالة" value={statusFilter} onChange={e=>{setStatusFilter(e.target.value);setPurchasesPage(1)}} className="h-9 rounded-lg border bg-card px-2 text-sm"><option value="all">كل الحالات</option><option value="completed">مكتملة</option><option value="draft">مسودة إعادة شراء</option><option value="voided">ملغاة</option></select><Input aria-label="من تاريخ" type="date" value={fromDate} onChange={e=>{setFromDate(e.target.value);setPurchasesPage(1)}} className="h-9 min-w-0 flex-1 text-xs sm:flex-none sm:w-[8.5rem]"/><Input aria-label="إلى تاريخ" type="date" value={toDate} onChange={e=>{setToDate(e.target.value);setPurchasesPage(1)}} className="h-9 min-w-0 flex-1 text-xs sm:flex-none sm:w-[8.5rem]"/></div>
    {isLoading ? <div className="space-y-2">{Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-16 rounded-2xl"/>)}</div> : filteredPurchases.length === 0 ? <EmptyState title="لا توجد فواتير شراء" description="غيّر البحث أو الفلاتر أو أنشئ فاتورة جديدة" icon={ShoppingCart}/> : <><div className="space-y-1.5 md:hidden">{filteredPurchases.map(p=>{const rem=Math.max(0,p.remaining ?? (p.total-(p.returnedAmount||0)-p.paid));return <div key={p.id} className="rounded-xl border bg-card px-3 py-2"><div className="flex items-center justify-between gap-2"><div className="min-w-0"><div className="truncate text-sm font-black">{p.supplier?.name||'بدون مورد'}</div><div className="text-[11px] text-muted-foreground"><span dir="ltr">{p.invoiceNo}</span> · {formatDateTime(p.date)} · {p.items?.length||0} صنف</div></div><div className="shrink-0 text-left"><div className="text-sm font-black text-[#d97706]">{money(p.total)}</div><div className="text-[11px] text-muted-foreground">{p.status==='voided'?'ملغاة':rem>0?`متبقي ${money(rem)}`:'مدفوعة'}</div></div></div><div className="mt-1.5 flex gap-1.5"><Button variant="outline" size="sm" className="h-8 flex-1" onClick={()=>setViewing(p)}><Eye className="me-1 size-3.5"/>عرض</Button><Button variant="outline" size="sm" className="h-8 flex-1" onClick={()=>printPurchase(p)}><Printer className="me-1 size-3.5"/>طباعة</Button><Button variant="outline" size="sm" className="h-8 flex-1" disabled={p.status==='voided'} onClick={()=>openPurchaseLabels(p.invoiceNo, savedPurchaseLabelItems(p))}><Barcode className="me-1 size-3.5"/>باركود الكمية</Button></div></div>})}</div><Card className="hidden md:block"><CardContent className="p-0"><div className="overflow-x-auto"><table className="w-full min-w-[760px] text-sm"><thead><tr className="border-b bg-muted/40"><th className="p-3 text-right">الفاتورة</th><th className="p-3 text-right">التاريخ</th><th className="p-3 text-right">المورد</th><th className="p-3 text-right">الأصناف</th><th className="p-3 text-right">الإجمالي</th><th className="p-3 text-right">المدفوع</th><th className="p-3 text-right">المتبقي</th><th className="p-3 text-right">الحالة</th><th className="p-3 text-right">إجراء</th></tr></thead><tbody>{filteredPurchases.map(p=>{const rem=Math.max(0,p.remaining ?? (p.total-(p.returnedAmount||0)-p.paid));return <tr key={p.id} className="border-b hover:bg-muted/20"><td className="p-3 font-mono text-xs font-bold whitespace-nowrap" dir="ltr">{p.invoiceNo}</td><td className="p-3 whitespace-nowrap">{formatDateTime(p.date)}</td><td className="p-3">{p.supplier?.name||'بدون مورد'}</td><td className="p-3">{p.items?.length||0}</td><td className="p-3 font-bold">{money(p.total)}</td><td className="p-3">{money(p.paid)}</td><td className="p-3">{money(rem)}</td><td className="p-3"><Badge variant={p.status==='voided'?'destructive':rem>0?'outline':'default'}>{p.status==='voided'?'ملغاة':rem>0?'متبقي':'مدفوعة'}</Badge></td><td className="p-3"><div className="flex gap-2"><Button variant="outline" size="sm" onClick={()=>setViewing(p)}><Eye className="me-1 size-4"/>عرض</Button><Button variant="outline" size="sm" onClick={()=>printPurchase(p)}><Printer className="me-1 size-4"/>طباعة</Button><Button variant="outline" size="sm" disabled={p.status==='voided'} onClick={()=>openPurchaseLabels(p.invoiceNo, savedPurchaseLabelItems(p))}><Barcode className="me-1 size-4"/>باركود الكمية</Button></div></td></tr>})}</tbody></table></div></CardContent></Card></>}
    <LoadMore loaded={purchases.length} total={purchasesData?.total ?? purchases.length} hasMore={Boolean(purchasesData?.hasMore)} onLoadMore={() => setPurchasesPage(p => p + 1)} />

    <Dialog open={open} onOpenChange={setOpen}><DialogContent showCloseButton={false} className="purchase-invoice-dialog h-[100dvh] w-screen max-w-none rounded-none p-0 overflow-hidden sm:h-[96dvh] sm:w-[calc(100vw-2rem)] sm:max-w-6xl sm:rounded-2xl"><div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b bg-card px-3 py-2">
        <DialogTitle className="shrink-0 text-base font-black">شراء</DialogTitle>
        <select aria-label="المورد" value={supplierId} onChange={e=>setSupplierId(e.target.value)} className={`h-9 w-0 min-w-0 flex-1 rounded-lg border px-2 text-sm font-bold ${supplierId?'bg-card':'border-[#f59e0b] bg-[#fff7e8]'}`}><option value="">اختر المورد…</option>{(Array.isArray(suppliers)?suppliers:[]).map(s=><option key={s.id} value={s.id}>{s.name}{s.balance>0?` · له ${money(s.balance)}`:''}</option>)}</select>
        <Button variant="ghost" size="icon" aria-label="إغلاق" className="size-9 shrink-0 rounded-lg" onClick={() => setOpen(false)}><X className="size-5"/></Button>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 border-b bg-card px-3 py-2">
        <div className="relative min-w-0 flex-1"><SearchIcon className="absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/><input value={productFilter} onChange={e=>setProductFilter(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();const code=e.currentTarget.value.trim();if(code&&scanPurchaseBarcode(code))setProductFilter('')}}} aria-label="ابحث عن صنف لإضافته لفاتورة الشراء" placeholder="ابحث أو امسح باركود الصنف…" className="h-9 w-full rounded-lg border bg-background px-8 text-right text-sm font-bold"/></div>
        <Button type="button" variant="outline" size="icon" className="size-9 shrink-0 rounded-lg" onClick={() => setScannerOpen(true)} aria-label="مسح باركود بالكاميرا"><Barcode className="size-5"/></Button><select aria-label="تصنيف الأصناف" value={categoryFilter} onChange={e=>setCategoryFilter(e.target.value)} className="h-9 w-32 shrink-0 rounded-lg border bg-background px-2 text-sm font-bold sm:w-40"><option value="all">كل التصنيفات</option>{categories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select>
        <Button type="button" variant="outline" className="h-9 shrink-0 rounded-lg px-2.5 text-xs font-black" onClick={openQuick}><Plus className="size-4"/><span className="hidden sm:inline">صنف جديد</span><span className="sm:hidden">جديد</span></Button>
      </div>
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1.65fr)_minmax(340px,1fr)]">
        <div className="min-h-0 min-w-0 overflow-y-auto p-2">
          {products.length===0 ? <div className="py-10 text-center"><div className="text-sm text-muted-foreground">لا أصناف مطابقة للبحث أو التصنيف</div><Button type="button" variant="outline" className="mt-3 h-9 rounded-lg font-black" onClick={openQuick}><Plus className="me-1 size-4"/>إنشاء صنف جديد</Button></div> :
          <div className="purchase-product-grid grid gap-1.5" style={{gridTemplateColumns:"repeat(auto-fill,minmax(104px,1fr))"}}>{products.map(v => { const line = items.find(i=>i.variantId===v.id); return <button key={v.id} type="button" onClick={() => add(v)} className={`relative min-h-16 min-w-0 overflow-hidden rounded-xl border px-2 py-1.5 text-right transition active:scale-[.98] ${line ? 'border-[#15803d] bg-[#e8f7ee]' : 'bg-card'}`}>
            {line && <span className="absolute left-1 top-1 flex size-5 items-center justify-center rounded-full bg-[#15803d] text-[11px] font-black text-white">{line.enteredQuantity}</span>}
            <div className="line-clamp-2 text-[12.5px] font-bold leading-snug" title={v.productName}>{v.productName}</div>
            <div className="mt-0.5 truncate text-[10px] text-muted-foreground">{v.categoryName} · {v.size || 'مقاس عام'}{v.color ? ` · ${v.color}` : ''}</div>
            <div className="mt-1 text-xs font-black text-[#92400e]">{money((v.costPrice || 0) * (v.purchaseUnitFactor || 1))}<span className="font-semibold text-muted-foreground"> / {unitLabel(v.purchaseUnit || 'piece')}</span></div>
          </button>})}</div>}
        </div>
        <aside className="flex max-h-[46dvh] min-h-0 min-w-0 flex-col border-t bg-card lg:max-h-none lg:border-s lg:border-t-0">
          <div className="flex shrink-0 items-center justify-between gap-2 px-2.5 py-1 text-[13px] font-black"><span>الفاتورة</span>{warehouseOptions.length > 1 && <label className="flex items-center gap-1 text-[11px] font-black text-muted-foreground">المخزن الافتراضي<select aria-label="المخزن الافتراضي للبنود" value={defaultWarehouseId || warehouseOptions[0]?.id || ''} onChange={e=>setDefaultWarehouseId(e.target.value)} className="h-8 rounded-md border bg-primary/5 px-1 text-[11px] font-black text-primary">{warehouseOptions.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></label>}<span className="text-xs font-bold text-muted-foreground">{items.length} صنف</span></div>
          <div className="invoice-lines min-h-0 flex-1 overflow-y-auto px-1.5">
            {items.length===0 ? <div className="py-6 text-center text-sm text-muted-foreground">اضغط أي صنف فوق لإضافته هنا</div> :
            <div className="space-y-1 pb-1">{items.map((it,i)=>{ const v=allVariants.find(x=>x.id===it.variantId); const perPiece=it.unitCost/(it.unitFactor||1); return <div key={`${it.variantId}-${it.warehouseId || ''}-${i}`} className="invoice-line rounded-lg border px-1.5 py-1">
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1 truncate text-xs font-black leading-4">{v?.productName||'منتج'} <span className="text-[10px] font-semibold text-muted-foreground">{v?.categoryName||'بدون تصنيف'} · {v?.size||'مقاس عام'}{v?.color?` · ${v.color}`:''}</span></div>
                <div className="shrink-0 text-left text-xs font-black leading-4 text-[#d97706] tabular-nums">{money(it.enteredQuantity*it.unitCost)}</div>
                <button type="button" aria-label="حذف الصنف" className="invoice-line-btn flex size-7 shrink-0 items-center justify-center rounded-md text-destructive active:bg-muted" onClick={()=>remove(i)}><Trash2 className="size-3.5"/></button>
              </div>
              <div className="mt-0.5 flex min-w-0 items-center gap-1">
                <div className="flex items-center rounded-lg border">
                  <button type="button" aria-label="إنقاص" className="invoice-line-btn flex size-7 items-center justify-center" onClick={()=>{const q=Math.max(1,it.enteredQuantity-1);update(i,{enteredQuantity:q,quantity:q*it.unitFactor})}}><Minus className="size-3.5"/></button>
                  <button type="button" className="invoice-qty-btn h-7 min-w-9 px-1.5 text-center text-[13px] font-black tabular-nums text-primary" aria-label="تعديل الكمية" title="اضغط لإدخال الكمية" onClick={()=>openNumericPad({ value: String(it.enteredQuantity), title: `كمية ${v?.productName||'الصنف'} (${unitLabel(it.unit)})`, min: 1, onCommit: val => { const q = Math.max(1, Math.floor(Number(val) || 1)); update(i, { enteredQuantity: q, quantity: q * it.unitFactor }) } })}>{it.enteredQuantity}</button>
                  <button type="button" aria-label="زيادة" className="invoice-line-btn flex size-7 items-center justify-center" onClick={()=>{const q=it.enteredQuantity+1;update(i,{enteredQuantity:q,quantity:q*it.unitFactor})}}><Plus className="size-3.5"/></button>
                </div>
                {warehouseOptions.length > 1 && <select aria-label="مخزن البند" value={it.warehouseId || warehouseOptions[0]?.id || ''} onChange={e=>update(i,{warehouseId:e.target.value})} className="invoice-line-control h-7 max-w-[110px] rounded-md border bg-primary/5 px-1 text-[11px] font-black text-primary">{warehouseOptions.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select>}
                <select aria-label="وحدة الشراء" value={it.unitFactor} onChange={e=>{const f=Number(e.target.value);const code=f===12?'dozen':f===6?'half-dozen':f===3?'quarter-dozen':'piece';update(i,{unit:code,unitFactor:f,unitCost:Math.round(perPiece*f*100)/100,quantity:it.enteredQuantity*f})}} className="invoice-line-control h-7 rounded-md border bg-card px-1 text-[11px] font-bold"><option value={1}>قطعة</option><option value={3}>ربع دستة</option><option value={6}>نصف دستة</option><option value={12}>دستة</option></select>
                <button type="button" className="invoice-line-control flex h-7 min-w-0 flex-1 items-center justify-between gap-1 rounded-md border px-1.5 text-[11px]" onClick={()=>openNumericPad({ value: String(it.unitCost), title: `تكلفة ${unitLabel(it.unit)} — ${v?.productName||'الصنف'}`, min: 0, decimal: true, onCommit: val => update(i, { unitCost: Math.max(0, Math.round((Number(val) || 0) * 100) / 100) }) })}><span className="text-muted-foreground">تكلفة {unitLabel(it.unit)}</span><b className="whitespace-nowrap tabular-nums">{money(it.unitCost)}</b></button>
              </div>
            </div>})}</div>}
          </div>
          <div className="purchase-invoice-footer shrink-0 space-y-1 border-t px-2 py-1.5">
            <div className="grid grid-cols-2 gap-1 text-[11px] sm:grid-cols-4">
              <span className="whitespace-nowrap rounded-md bg-muted/60 px-1 py-1 text-center">قبل الخصم <b className="tabular-nums">{money(subtotal)}</b></span>
              <button type="button" className="invoice-line-control whitespace-nowrap rounded-md border px-1 py-1 text-center" onClick={()=>openNumericPad({ value: String(discount), title: 'قيمة الخصم', min: 0, max: subtotal, decimal: true, onCommit: val => setDiscount(Math.max(0, Math.min(subtotal, Number(val) || 0))) })}>خصم <b className="tabular-nums">{money(discount)}</b></button>
              <button type="button" className="invoice-line-control whitespace-nowrap rounded-md border px-1 py-1 text-center" onClick={()=>openNumericPad({ value: String(paid), title: 'المدفوع', min: 0, decimal: true, onCommit: val => setPaid(Math.max(0, Number(val) || 0)) })}>مدفوع <b className="tabular-nums">{money(paid)}</b></button>
              <span className="whitespace-nowrap rounded-md bg-muted/60 px-1 py-1 text-center">متبقي <b className="tabular-nums">{money(remaining)}</b></span>
            </div>
            <div className="flex min-w-0 items-center gap-1.5">
              <div className="flex shrink-0 overflow-hidden rounded-lg border">{[['cash','نقدي'],['card','بطاقة'],['transfer','تحويل']].map(([id,label])=><button key={id} type="button" onClick={()=>setPaymentMethod(id)} className={`invoice-line-control h-7 px-2 text-[11px] font-bold ${paymentMethod===id?'bg-[#0b2a5b] text-white':'bg-card text-muted-foreground'}`}>{label}</button>)}</div>
              <input value={notes} onChange={e=>setNotes(e.target.value)} aria-label="ملاحظة على فاتورة الشراء" placeholder="ملاحظة (اختياري)" className="invoice-line-control h-7 min-w-0 flex-1 rounded-md border bg-background px-2 text-right text-[11px]"/>
            </div>
            <div className="grid grid-cols-3 gap-1 text-[11px]">
              <input value={supplierInvoiceNo} onChange={e=>setSupplierInvoiceNo(e.target.value)} placeholder="رقم فاتورة المورد" aria-label="رقم فاتورة المورد" className="invoice-line-control h-8 min-w-0 rounded-md border bg-background px-2 text-right"/>
              <label className="flex items-center gap-1 rounded-md border px-1.5">استحقاق<input type="date" value={dueDate} onChange={e=>setDueDate(e.target.value)} aria-label="تاريخ الاستحقاق" className="h-7 min-w-0 flex-1 bg-transparent"/></label>
              <label className="flex items-center gap-1 rounded-md border px-1.5">ضريبة %<input inputMode="decimal" value={taxRate} onChange={e=>setTaxRate(e.target.value.replace(/[^0-9.]/g,''))} placeholder={String(shopTaxRate || 0)} aria-label="نسبة الضريبة" className="h-7 min-w-0 flex-1 bg-transparent text-center font-bold"/></label>
            </div>
            {taxAmount > 0 && <p className="text-[11px] font-bold text-muted-foreground">الضريبة {effectiveTaxRate}% = {money(taxAmount)} · الخصم بيتوزع على تكلفة الأصناف</p>}
          </div>
        </aside>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t bg-card p-2.5">
        <div className="shrink-0 px-1"><div className="text-[10px] font-bold text-muted-foreground">الإجمالي</div><div className="text-lg font-black leading-none tabular-nums">{money(total)}</div></div>
        <Button className="h-11 flex-1 rounded-xl bg-[#f59e0b] text-base font-black text-white hover:bg-[#d97706]" onClick={submit} disabled={createMutation.isPending || !items.length || !supplierId}>{createMutation.isPending ? 'جارٍ الحفظ...' : !supplierId ? 'اختر المورد أولاً' : !items.length ? 'أضف صنفًا' : 'حفظ الفاتورة'}</Button>
      </div>
    </div></DialogContent></Dialog>

    <Dialog open={quickOpen} onOpenChange={setQuickOpen}><DialogContent className="w-[calc(100vw-1rem)] max-w-md rounded-3xl p-4">
      <DialogHeader><DialogTitle>صنف جديد في فاتورة الشراء</DialogTitle><DialogDescription>الاسم والتصنيف والتكلفة بس، وهيتضاف للفاتورة على طول</DialogDescription></DialogHeader>
      <div className="space-y-2.5">
        <label className="block text-xs font-black">اسم الصنف *<input autoFocus value={quick.name} onChange={e=>setQuick({...quick,name:e.target.value})} placeholder="مثال: بيجامة قطيفة" className="mt-1 h-10 w-full rounded-xl border bg-background px-3 text-right text-sm font-bold"/></label>
        <label className="block text-xs font-black">التصنيف *<select value={quick.categoryId} onChange={e=>setQuick({...quick,categoryId:e.target.value})} className="mt-1 h-10 w-full rounded-xl border bg-background px-3 text-sm font-bold"><option value="">اختر التصنيف…</option>{categories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}<option value="__new__">+ تصنيف جديد…</option></select></label>
        {quick.categoryId==='__new__' && <label className="block text-xs font-black">اسم التصنيف الجديد *<input autoFocus value={quick.newCategory} onChange={e=>setQuick({...quick,newCategory:e.target.value})} placeholder="مثال: بيجامات شتوي" className="mt-1 h-10 w-full rounded-xl border bg-background px-3 text-right text-sm font-bold"/></label>}
        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs font-black">المقاس (اختياري)<input value={quick.size} onChange={e=>setQuick({...quick,size:e.target.value})} placeholder="M / 4 / عام" className="mt-1 h-10 w-full rounded-xl border bg-background px-3 text-right text-sm font-bold"/></label>
          <label className="block text-xs font-black">اللون (اختياري)<input value={quick.color} onChange={e=>setQuick({...quick,color:e.target.value})} placeholder="أحمر" className="mt-1 h-10 w-full rounded-xl border bg-background px-3 text-right text-sm font-bold"/></label>
          <div className="block text-xs font-black">سعر التكلفة *<button type="button" aria-label="سعر التكلفة" onClick={()=>openNumericPad({ value: quick.costPrice, title: 'سعر التكلفة', min: 0, decimal: true, onCommit: val => setQuick(q => ({...q, costPrice: val})) })} className="mt-1 flex h-10 w-full items-center justify-center rounded-xl border bg-background px-3 text-sm font-black tabular-nums">{quick.costPrice || '0'}</button></div>
          <div className="block text-xs font-black">سعر البيع<button type="button" aria-label="سعر البيع" onClick={()=>openNumericPad({ value: quick.sellPrice, title: 'سعر البيع', min: 0, decimal: true, onCommit: val => setQuick(q => ({...q, sellPrice: val})) })} className="mt-1 flex h-10 w-full items-center justify-center rounded-xl border bg-background px-3 text-sm font-black tabular-nums">{quick.sellPrice || '0'}</button></div>
        </div>
        <div className="flex gap-2 pt-1"><Button type="button" variant="outline" className="h-11 flex-1 rounded-xl font-black" onClick={()=>setQuickOpen(false)}>إلغاء</Button><Button type="button" className="h-11 flex-[2] rounded-xl bg-[#f59e0b] font-black text-white hover:bg-[#d97706]" disabled={quickCreateMutation.isPending} onClick={submitQuick}>{quickCreateMutation.isPending ? 'جارٍ الإنشاء...' : 'إنشاء وإضافة للفاتورة'}</Button></div>
      </div>
    </DialogContent></Dialog>


    <BarcodeScannerDialog open={scannerOpen} onOpenChange={setScannerOpen} onScan={scanPurchaseBarcode} successLabel="اتضاف لفاتورة الشراء" hint="وجّه الكاميرا لباركود الصنف — أول ما يتقرأ هيتضاف للفاتورة والماسح هيقفل" />
    <Dialog open={!!viewing} onOpenChange={() => setViewing(null)}><DialogContent className="w-[calc(100vw-1rem)] max-w-2xl rounded-3xl"><DialogHeader><DialogTitle className="flex items-center gap-2">فاتورة {viewing?.invoiceNo}{viewing?.status === 'voided' && <Badge variant="destructive">ملغاة</Badge>}{viewing?.status === 'draft' && <Badge variant="outline">مسودة إعادة شراء — ما دخلتش مخزون</Badge>}</DialogTitle><DialogDescription>{viewing?.supplier?.name} · {viewing && formatDateTime(viewing.date)}{viewing?.supplierInvoiceNo ? ` · رقم المورد ${viewing.supplierInvoiceNo}` : ''}{viewing?.dueDate ? ` · استحقاق ${String(viewing.dueDate).slice(0,10)}` : ''}</DialogDescription></DialogHeader>{viewing && <div className="max-h-[60vh] space-y-2 overflow-y-auto">{(viewing.items || []).map(it => <div key={it.id} className="rounded-lg border px-2 py-1.5"><div className="text-[13px] font-bold leading-4">{it.variant.product.name}</div><div className="text-xs text-muted-foreground">{it.variant.sku}{it.variant.size ? ` · ${it.variant.size}` : ''}{it.variant.color ? ` · ${it.variant.color}` : ''}{it.warehouseName ? ` · مخزن ${it.warehouseName}` : ''}</div><div className="mt-0.5 flex justify-between text-xs"><span>{it.enteredQuantity || it.quantity} {unitLabel(it.unit || 'piece')}{(it.unitFactor || 1) > 1 ? ` = ${wholeLabelCopies(it.quantity)} قطعة / ملصق` : ''}</span><b>{money(it.total)}</b></div>{(it.discountAmount || 0) > 0 && <div className="text-[11px] text-muted-foreground">تكلفة فعالة بعد الخصم: {money(it.unitCost)} للقطعة</div>}{viewing.status === 'completed' && <label className="mt-1 flex items-center justify-between gap-2 text-xs font-bold">كمية مرتجع (قطعة)<input type="number" min={0} max={it.quantity} value={returnQtys[it.id] || ''} onChange={e=>setReturnQtys(prev=>({ ...prev, [it.id]: Math.max(0, Math.min(it.quantity, Math.floor(Number(e.target.value) || 0))) }))} className="h-9 w-24 rounded-lg border bg-background px-2 text-center" aria-label="كمية المرتجع"/></label>}</div>)}<div className="flex flex-wrap gap-2"><Button variant="outline" className="h-11 min-w-40 flex-1 rounded-2xl" onClick={()=>printPurchase(viewing)}><Printer className="me-2 size-4"/>طباعة فاتورة الشراء</Button>{viewing.status !== 'voided' && <><select aria-label="مقاس ملصق باركود الشراء" className="h-11 rounded-2xl border bg-background px-3 text-sm font-bold" value={labelSize} onChange={e=>{labelSizeTouchedRef.current=true;setLabelSize(e.target.value as LabelSizeId)}}>{LABEL_SIZES.map(x=><option key={x.id} value={x.id}>{x.label}</option>)}</select><Button className="h-11 min-w-48 flex-1 rounded-2xl bg-[#15803d] font-black text-white hover:bg-[#166534]" onClick={()=>openPurchaseLabels(viewing.invoiceNo, savedPurchaseLabelItems(viewing))}><Barcode className="me-2 size-4"/>طباعة باركود كمية الفاتورة ({countBarcodeLabels(savedPurchaseLabelItems(viewing))})</Button></>}</div><div className="rounded-2xl bg-muted/50 p-4"><div className="flex justify-between"><span>الإجمالي</span><b>{money(viewing.total)}</b></div>{(viewing.taxAmount || 0) > 0 && <div className="mt-1 flex justify-between"><span>منها ضريبة{viewing.taxRate ? ` ${viewing.taxRate}%` : ''}</span><b>{money(viewing.taxAmount)}</b></div>}{(viewing.returnedAmount || 0) > 0 && <div className="mt-1 flex justify-between"><span>مرتجعات سابقة</span><b>{money(viewing.returnedAmount || 0)}</b></div>}<div className="mt-1 flex justify-between"><span>المدفوع</span><b>{money(viewing.paid)}</b></div><div className="mt-1 flex justify-between"><span>المتبقي</span><b>{money(Math.max(0, viewing.remaining ?? (viewing.total-(viewing.returnedAmount||0)-viewing.paid)))}</b></div></div>{viewing.status === 'completed' && <div className="flex flex-wrap items-center gap-2"><select aria-label="طريقة رد مرتجع الشراء" value={returnMethod} onChange={e=>setReturnMethod(e.target.value)} className="h-11 rounded-2xl border bg-background px-3 text-sm font-bold"><option value="credit">خصم من المستحق</option><option value="cash">رد نقدي من المورد</option><option value="card">رد بطاقة</option><option value="transfer">رد تحويل</option></select><Button variant="outline" className="h-11 min-w-44 flex-1 rounded-2xl font-black" disabled={returnMutation.isPending || !Object.values(returnQtys).some(q=>q>0)} onClick={() => returnMutation.mutate({ purchaseId: viewing.id, supplierId: viewing.supplier?.id, refundMethod: returnMethod, idempotencyKey: crypto.randomUUID(), items: Object.entries(returnQtys).filter(([,q])=>q>0).map(([purchaseItemId, quantity])=>({ purchaseItemId, quantity })) })}>{returnMutation.isPending ? 'جارٍ تسجيل المرتجع...' : 'تسجيل مرتجع جزئي'}</Button></div>}{viewing.status === 'draft' && <Button variant="destructive" className="h-12 w-full rounded-2xl" disabled={voidMutation.isPending} onClick={() => { if (confirm('إلغاء مسودة إعادة الشراء دي؟ هي ما دخلتش مخزون أصلًا، فالمخزون مش هيتغيّر.')) voidMutation.mutate(viewing.id) }}><Trash2 className="me-2 size-4"/> {voidMutation.isPending ? 'جارٍ الإلغاء...' : 'إلغاء المسودة'}</Button>}{viewing.status === 'completed' && <Button variant="destructive" className="h-12 w-full rounded-2xl" disabled={voidMutation.isPending} onClick={() => { if (confirm('هل تريد إلغاء فاتورة الشراء دي؟ هيتم رجوع المخزون اللي دخل بيها.')) voidMutation.mutate(viewing.id) }}><Trash2 className="me-2 size-4"/> {voidMutation.isPending ? 'جارٍ الإلغاء...' : 'إلغاء الفاتورة'}</Button>}</div>}</DialogContent></Dialog>
    <Dialog open={!!savedPurchaseLabels} onOpenChange={open => !open && setSavedPurchaseLabels(null)}><DialogContent className="w-[calc(100vw-1rem)] max-w-md rounded-3xl p-4">
      <DialogHeader><DialogTitle>اتحفظت فاتورة الشراء {savedPurchaseLabels?.invoiceNo}</DialogTitle><DialogDescription>تطبع باركود كمية المشتريات دي لوحدها؟ هيتطبع {savedPurchaseLabels ? countBarcodeLabels(savedPurchaseLabels.items) : 0} ملصق، بعدد القطع اللي دخلت في الفاتورة بس، مش كل المخزون.</DialogDescription></DialogHeader>
      {savedPurchaseLabels && <div className="space-y-3">
        <div className="max-h-44 space-y-1.5 overflow-y-auto">{savedPurchaseLabels.items.map((item, index) => <div key={`${item.sku}-${index}`} className="flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-sm"><span className="min-w-0 truncate font-bold">{item.productName}{item.size ? ` · ${item.size}` : ''}{item.color ? ` · ${item.color}` : ''}</span><b className="shrink-0">{item.copies} ملصق</b></div>)}</div>
        {savedPurchaseLabels.items.some(item => !isScannableBarcodeLabel(item.barcode, labelSize) || item.sellPrice <= 0) && <div className="rounded-xl bg-amber-100 px-3 py-2 text-xs font-black text-amber-900">فيه صنف باركوده لا يُطبع قابلًا للمسح أو سعر بيعه صفر؛ راجعه قبل الطباعة.</div>}
        <label className="block text-xs font-black">مقاس الملصق<select aria-label="مقاس ملصق باركود الشراء الجديد" className="mt-1 h-11 w-full rounded-xl border bg-background px-3 text-sm font-bold" value={labelSize} onChange={e=>{labelSizeTouchedRef.current=true;setLabelSize(e.target.value as LabelSizeId)}}>{LABEL_SIZES.map(x=><option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
        <div className="flex gap-2"><Button type="button" variant="outline" className="h-11 flex-1 rounded-xl font-black" onClick={() => setSavedPurchaseLabels(null)}>مش دلوقتي</Button><Button type="button" className="h-11 flex-[2] rounded-xl bg-[#15803d] font-black text-white hover:bg-[#166534]" onClick={() => { const saved = savedPurchaseLabels; setSavedPurchaseLabels(null); openPurchaseLabels(saved.invoiceNo, saved.items) }}><Barcode className="me-2 size-4"/>معاينة وطباعة الباركود</Button></div>
      </div>}
    </DialogContent></Dialog>

    <PrintPreviewDialog open={!!invoicePrintPreview} title={invoicePrintPreview?.title || 'معاينة'} html={invoicePrintPreview?.html || ''} onOpenChange={open=>!open&&setInvoicePrintPreview(null)} />
    <PrintPreviewDialog open={!!printPreview} title={printPreview?.title || 'معاينة'} html={printPreview?.html || ''} hint={labelPrintHint(labelSize)} pageMm={labelSize !== 'a4' ? rollLabelPageMm(labelSize, activeLabelCalibration(storeSettings.data?.barcodeLabelCalibration, labelSize)) : undefined} onOpenChange={open=>!open&&setPrintPreview(null)} onDirectPrint={printPreview?.labelItems && labelSize !== 'a4' ? () => {
      const desktopPrinter = getDeviceConfig(storeSettings.data?.deviceConfig).labelPrinter
      if (typeof window !== 'undefined' && window.taybaDevices?.printTspl && desktopPrinter) {
        return printLabelsViaDesktop(desktopPrinter, printPreview.labelItems!, labelSize, activeLabelCalibration(storeSettings.data?.barcodeLabelCalibration, labelSize).rotation === 180)
      }
      return printLabelsDirect(printPreview.labelItems!, labelSize, activeLabelCalibration(storeSettings.data?.barcodeLabelCalibration, labelSize).rotation === 180)
    } : undefined}
      jobSummary={labelSize !== 'a4' ? labelJobSummary(rollLabelPageMm(labelSize, activeLabelCalibration(storeSettings.data?.barcodeLabelCalibration, labelSize)).w, rollLabelPageMm(labelSize, activeLabelCalibration(storeSettings.data?.barcodeLabelCalibration, labelSize)).h, countBarcodeLabels(printPreview?.labelItems || []) || 1) : undefined} />
  </div>
}
