'use client'

import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Barcode, FileText, Printer, RefreshCw, Search, Eye, Settings2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { formatDateTime, formatEGP, paymentMethodLabel, todayISO } from '@/lib/format'
import { PrintPreviewDialog } from '@/components/print-preview-dialog'
import { barcodeBits, buildBarcodeLabelsHtml, countBarcodeLabels, defaultLabelCalibration, labelPrintHint, LABEL_SIZES, isScannableBarcodeLabel, MAX_LABELS_PER_PRINT, mergeLabelCalibrationProfiles, parseLabelCalibrationProfiles, rollLabelPageMm, wholeLabelCopies, type BarcodeLabelItem, type LabelCalibration, type LabelCalibrationProfiles, type LabelSizeId } from '@/lib/barcode-labels'
import { getDeviceConfig } from '@/lib/device-config'
import { toast } from 'sonner'
import { LabelCalibrationPanel } from '@/components/sections/label-calibration-panel'
import { escapeHtml } from '@/lib/utils'
import { labelJobSummary, printLabelsDirect, printLabelsViaDesktop } from '@/lib/label-direct-print'
import { buildReceiptHtml } from '@/lib/receipt'

type Variant = { id: string; sku: string; barcode?: string | null; size?: string | null; color?: string | null; sellPrice: number; quantity: number; productName: string }
type Product = { id: string; name: string; variants?: Array<Omit<Variant, 'productName'>> }
type SaleList = { id: string; invoiceNo: string; date: string; total: number; customer?: { name?: string | null } | null }
type SaleDetail = SaleList & { paid: number; returnedAmount?: number; discount: number; subtotal?: number; taxRate?: number; taxAmount?: number; taxInclusive?: boolean; change?: number; payments?: Array<{method:string;amount:number}>; paymentMethod: string; user?: { name?: string | null } | null; items: Array<{ product_name?: string; sku?: string; quantity: number; unitPrice: number; unitCost?: number; total: number; variant?: { product?: { name?: string | null } | null; size?: string | null; color?: string | null; sku?: string | null } }> }

function EanSvg({ code: rawCode }: { code: string }) {
  const { code, bits } = barcodeBits(rawCode)
  if (!bits) return <div className="font-mono text-xs">بدون باركود صالح</div>
  return <svg xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 ${bits.length} 45`} className="h-14 w-full bg-white" preserveAspectRatio="none" shapeRendering="crispEdges" role="img" aria-label={`باركود ${code}`}>
    {bits.split('').map((b,i) => b === '1' ? <rect key={i} x={i} y={0} width={1} height={38} fill="#000" /> : null)}
    <text x={bits.length/2} y={44} fontSize="7" textAnchor="middle" fill="#000">{code}</text>
  </svg>
}

export function PrintCenterSection() {
  const [active, setActive] = useState<'invoice' | 'labels' | 'label-settings' | 'report'>('invoice')
  const [saleId, setSaleId] = useState('')
  const [labelQty, setLabelQty] = useState(1)
  const [labelMode, setLabelMode] = useState<'fixed' | 'stock'>('fixed')
  const [labelSize, setLabelSize] = useState<LabelSizeId>('35x25')
  const [search, setSearch] = useState('')
  const [reportFrom, setReportFrom] = useState(todayISO())
  const [reportTo, setReportTo] = useState(todayISO())
  const [preview, setPreview] = useState<{ title: string; html: string; hint?: string; labelItems?: BarcodeLabelItem[]; pageMm?: { w: number; h: number } } | null>(null)
  const [selectedLabels, setSelectedLabels] = useState<Set<string>>(new Set())

  const queryClient = useQueryClient()
  const storeSettings = useQuery<any>({ queryKey: ['store-settings'], queryFn: async () => { const r = await fetch('/api/store-settings'); return r.ok ? r.json() : {} } })
  const [calibrationProfiles, setCalibrationProfiles] = useState<LabelCalibrationProfiles | null>(null)
  const [calibration, setCalibration] = useState<LabelCalibration>(() => defaultLabelCalibration('35x25'))
  const [calibrationTouched, setCalibrationTouched] = useState(false)
  const [savingCalibration, setSavingCalibration] = useState(false)
  const [calibrationMessage, setCalibrationMessage] = useState('')
  useEffect(() => {
    if (calibrationTouched || storeSettings.data === undefined) return
    const parsed = parseLabelCalibrationProfiles(storeSettings.data?.barcodeLabelCalibration, (LABEL_SIZES.some(x => x.id === storeSettings.data?.barcodeLabelSize) ? storeSettings.data.barcodeLabelSize : labelSize) as LabelSizeId)
    setCalibrationProfiles(parsed)
    setCalibration(parsed.profiles[parsed.active])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeSettings.data?.barcodeLabelCalibration])
  const storeName = String(storeSettings.data?.storeName || 'طيبه ستور')
  const [labelSizeTouched, setLabelSizeTouched] = useState(false)
  useEffect(() => {
    const preferred = storeSettings.data?.barcodeLabelSize
    // A saved size is the shop's choice (50×30 included) and sticks.
    if (!labelSizeTouched && LABEL_SIZES.some(x => x.id === preferred)) setLabelSize(preferred as LabelSizeId)
  }, [storeSettings.data?.barcodeLabelSize, labelSizeTouched])
  const sales = useQuery<{ items: SaleList[]; total: number }>({ queryKey: ['print-sales'], queryFn: async () => { const { fetchAllPages } = await import('@/lib/pagination'); return fetchAllPages<SaleList>('/api/sales?status=completed', { pageSize: 500 }) } })
  const selectedSaleList = useMemo(() => sales.data?.items?.find(x => x.id === saleId) || sales.data?.items?.[0], [sales.data, saleId])
  const detail = useQuery<SaleDetail>({ queryKey: ['print-sale-detail', selectedSaleList?.id], queryFn: async () => { const r = await fetch(`/api/sales/${selectedSaleList!.id}`); const j = await r.json(); if (!r.ok) throw new Error(j.error || 'تعذر تحميل تفاصيل الفاتورة'); return {...j,items:Array.isArray(j.items)?j.items:[]} }, enabled: !!selectedSaleList?.id })
  const products = useQuery<{ items: Product[]; total: number }>({ queryKey: ['print-products'], queryFn: async () => { const { fetchAllPages } = await import('@/lib/pagination'); return fetchAllPages<Product>('/api/products', { pageSize: 500 }) } })
  const report = useQuery<any>({ queryKey: ['print-report', reportFrom, reportTo], queryFn: async () => { const r = await fetch(`/api/reports?from=${reportFrom}&to=${reportTo}`); const j = await r.json(); if (!r.ok) throw new Error(j.error || 'تعذر تحميل التقرير'); return j }, enabled: active === 'report' && reportFrom <= reportTo })
  const allVariants = useMemo(() => (products.data?.items || []).flatMap(p => (p.variants || []).map(v => ({ ...v, productName: p.name }))), [products.data])
  const variants = useMemo(() => allVariants.filter(v => !search.trim() || v.productName.toLowerCase().includes(search.trim().toLowerCase()) || v.sku.toLowerCase().includes(search.trim().toLowerCase()) || String(v.barcode || '').includes(search.trim()) || String(v.size || '').toLowerCase().includes(search.trim().toLowerCase()) || String(v.color || '').toLowerCase().includes(search.trim().toLowerCase())), [allVariants, search])
  const labelVariants = useMemo(() => allVariants.filter(v => selectedLabels.has(v.id)), [allVariants, selectedLabels])
  const labelItems = useMemo<BarcodeLabelItem[]>(() => labelVariants.map(v => ({
    productName: v.productName,
    sku: v.sku,
    barcode: v.barcode,
    size: v.size,
    color: v.color,
    sellPrice: Number(v.sellPrice || 0),
    copies: labelMode === 'stock' ? wholeLabelCopies(v.quantity) : labelQty,
  })), [labelVariants, labelMode, labelQty])
  const totalLabels = countBarcodeLabels(labelItems)
  const zeroStockSelected = labelMode === 'stock' ? labelVariants.filter(v => wholeLabelCopies(v.quantity) === 0).length : 0
  const invalidLabels = labelItems.filter(item => item.copies > 0 && !isScannableBarcodeLabel(item.barcode, labelSize)).length

  const buildInvoiceHtml = (d: SaleDetail) => buildReceiptHtml(d as any, storeSettings.data || {}, 'a4')

  const buildReportHtml = (r: any) => `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;margin:0;padding:24px;color:#111}.sheet{max-width:900px;margin:auto}h1{text-align:center;margin:0 0 4px}.meta{text-align:center;color:#666;font-size:12px}.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:20px 0}.kpi{border:1px solid #ddd;padding:10px}.kpi b{display:block;font-size:16px;margin-top:5px}table{width:100%;border-collapse:collapse;margin-top:16px}th,td{padding:8px;border:1px solid #ddd;text-align:right;font-size:12px}th{background:#f5f5f5}@media screen and (max-width:640px){body{padding:8px}.sheet{zoom:.42}}@media print{@page{size:A4;margin:8mm}}</style></head><body><div class="sheet"><h1>تقرير المبيعات والربحية</h1><div class="meta">${escapeHtml(reportFrom)} إلى ${escapeHtml(reportTo)}</div><div class="kpis"><div class="kpi">الفواتير<b>${r.salesCount ?? 0}</b></div><div class="kpi">صافي المبيعات<b>${formatEGP(r.netSales)} ج.م</b></div><div class="kpi">الربح الإجمالي<b>${formatEGP(r.grossProfit)} ج.م</b></div><div class="kpi">الربح الصافي<b>${formatEGP(r.netProfit)} ج.م</b></div></div><table><thead><tr><th>التاريخ</th><th>المبيعات</th><th>المرتجعات</th><th>الربح</th></tr></thead><tbody>${(r.dailyTrend||[]).map((x:any)=>`<tr><td>${escapeHtml(x.date)}</td><td>${formatEGP(x.sales)} ج</td><td>${formatEGP(x.returns)} ج</td><td>${formatEGP(x.profit)} ج</td></tr>`).join('')}</tbody></table><h3>الأصناف الأكثر مبيعًا</h3><table><thead><tr><th>الصنف</th><th>SKU</th><th>الكمية</th><th>الإيراد</th><th>الربح</th></tr></thead><tbody>${(r.bestSelling||[]).slice(0,25).map((x:any)=>`<tr><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.sku)}</td><td>${x.qty}</td><td>${formatEGP(x.revenue)} ج</td><td>${formatEGP(x.profit)} ج</td></tr>`).join('')}</tbody></table></div></body></html>`

  const openInvoicePreview = () => {
    if (!detail.data) return
    setPreview({ title: `فاتورة ${detail.data.invoiceNo}`, html: buildInvoiceHtml(detail.data) })
  }
  const openReportPreview = () => {
    if (!report.data) return
    setPreview({ title: 'تقرير المبيعات والربحية', html: buildReportHtml(report.data) })
  }
  const openLabelsPreview = () => {
    if (!totalLabels || totalLabels > MAX_LABELS_PER_PRINT) return
    setPreview({
      title: labelMode === 'stock' ? `باركود كمية المخزون (${totalLabels} ملصق)` : `باركود وملصقات (${totalLabels})`,
      html: buildBarcodeLabelsHtml(labelItems, labelSize, calibration),
      hint: labelPrintHint(labelSize),
      labelItems,
      pageMm: rollLabelPageMm(labelSize, calibration),
    })
  }

  /**
   * Desktop build (Electron): print the label straight to the configured
   * label printer with the page size in the job itself, so no Chrome
   * dialog can pick the driver's paper and centre the label on it. In a
   * browser there is no such bridge and the normal print window opens.
   */
  const printLabelsToConfiguredPrinter = async (printPreviewFrame: () => void) => {
    const api = typeof window !== 'undefined' ? window.taybaDevices : undefined
    const printer = getDeviceConfig(storeSettings.data?.deviceConfig).labelPrinter
    if (!api || !printer || !preview?.pageMm) { printPreviewFrame(); return }
    try {
      await api.printHtml(printer, preview.html, 'label', preview.pageMm)
      toast.success('تم إرسال الملصق للطابعة')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'فشل إرسال الملصق للطابعة')
      printPreviewFrame()
    }
  }

  const calibrationSample: BarcodeLabelItem = labelItems[0] || { productName: 'دفاية رجالي مونتاليزا', sku: 'TAY-20261010-0006-D2', barcode: '2010000000236', size: 'XL', color: null, sellPrice: 590, copies: 1 }
  const openTestLabelPreview = () => setPreview({
    title: 'ملصق اختبار واحد — تظبيط الباركود',
    html: buildBarcodeLabelsHtml([{ ...calibrationSample, copies: 1 }], labelSize, calibration, { testPattern: true }),
    hint: labelPrintHint(labelSize),
    labelItems: [{ ...calibrationSample, copies: 1 }],
    pageMm: rollLabelPageMm(labelSize, calibration),
  })
  const saveCalibration = async (profileName: string) => {
    setSavingCalibration(true); setCalibrationMessage('')
    try {
      // Merge into the RAW saved blob: spreading the parsed profiles
      // would erase other label sizes' calibrations (they parse as
      // defaults for this size).
      const merged = mergeLabelCalibrationProfiles(
        storeSettings.data?.barcodeLabelCalibration, labelSize, profileName, calibration)
      const next = parseLabelCalibrationProfiles(merged, labelSize)
      const r = await fetch('/api/store-settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { barcodeLabelSize: labelSize, barcodeLabelCalibration: merged } }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || 'تعذر حفظ إعدادات الملصق')
      setCalibrationProfiles(next)
      setCalibrationMessage(`اتحفظت إعدادات «${profileName}» للمحل ده.`)
      await queryClient.invalidateQueries({ queryKey: ['store-settings'] })
    } catch (e) {
      setCalibrationMessage(e instanceof Error ? e.message : 'تعذر حفظ إعدادات الملصق')
    } finally { setSavingCalibration(false) }
  }

  return <div className="space-y-3 pb-28 lg:space-y-5">
    <div className="no-print flex flex-wrap gap-2"><Button variant={active==='invoice'?'default':'outline'} onClick={()=>setActive('invoice')}><FileText className="me-2 size-4"/>الفواتير</Button><Button variant={active==='report'?'default':'outline'} onClick={()=>setActive('report')}><FileText className="me-2 size-4"/>التقارير</Button><Button variant={active==='labels'?'default':'outline'} onClick={()=>setActive('labels')}><Barcode className="me-2 size-4"/>باركود وملصقات</Button><Button variant={active==='label-settings'?'default':'outline'} onClick={()=>setActive('label-settings')}><Settings2 className="me-2 size-4"/>إعدادات الملصق</Button></div>

    {active==='invoice' && <Card><CardHeader className="no-print"><CardTitle>الفاتورة — اختيار ثم معاينة</CardTitle></CardHeader><CardContent className="space-y-4"><div className="no-print flex flex-wrap gap-2"><select className="h-11 w-full min-w-0 basis-full rounded-xl border bg-background px-3 sm:w-auto sm:min-w-[320px] sm:flex-1 sm:basis-auto" value={selectedSaleList?.id||''} onChange={e=>setSaleId(e.target.value)}><option value="">اختر فاتورة</option>{(sales.data?.items||[]).map(s=><option key={s.id} value={s.id}>{s.invoiceNo} — {formatDateTime(s.date)} — {formatEGP(s.total)} ج.م</option>)}</select><Button onClick={openInvoicePreview} disabled={!detail.data}><Eye className="me-2 size-4"/>معاينة الفاتورة</Button><Button variant="outline" onClick={()=>void sales.refetch()}><RefreshCw className="me-2 size-4"/>تحديث</Button></div>{sales.isError ? <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">{(sales.error as Error).message}</div> : detail.isError ? <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">{(detail.error as Error).message}</div> : detail.isLoading?<div className="py-10 text-center text-muted-foreground">جارٍ تحميل تفاصيل الفاتورة...</div>:detail.data?<div className="mx-auto max-w-[760px] rounded-2xl border bg-white p-6 text-black"><div className="text-center"><div className="text-2xl font-black">{storeName}</div><div>فاتورة مبيعات</div><div className="text-xs text-[#5b6b82]">{detail.data.invoiceNo} · {formatDateTime(detail.data.date)}</div></div><div className="my-4 border-t border-dashed"/><div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b"><th className="p-2 text-right">الصنف</th><th className="p-2 text-right">الكمية</th><th className="p-2 text-right">سعر الوحدة</th><th className="p-2 text-right">الإجمالي</th></tr></thead><tbody>{(Array.isArray(detail.data.items)?detail.data.items:[]).map((it,i)=><tr key={i} className="border-b"><td className="p-2"><b>{it.product_name || it.variant?.product?.name || 'صنف'}</b><div className="text-xs text-muted-foreground">{it.sku || it.variant?.sku || '—'}{it.variant?.size ? ` · ${it.variant.size}`:''}{it.variant?.color ? ` · ${it.variant.color}`:''}</div></td><td className="p-2">{it.quantity}</td><td className="p-2">{formatEGP(it.unitPrice)} ج.م</td><td className="p-2 font-bold">{formatEGP(it.total)} ج.م</td></tr>)}</tbody></table></div><div className="mt-4 flex justify-end"><div className="w-full max-w-sm space-y-2 text-sm"><div className="flex justify-between"><span>الخصم</span><b>{formatEGP(detail.data.discount)} ج.م</b></div><div className="flex justify-between text-lg font-black"><span>الإجمالي</span><b>{formatEGP(detail.data.total)} ج.م</b></div><div className="flex justify-between"><span>المدفوع</span><b>{formatEGP(detail.data.paid)} ج.م</b></div><div className="flex justify-between"><span>{detail.data.paid > detail.data.total ? 'الباقي للعميل' : 'المتبقي'}</span><b>{formatEGP(Math.abs(detail.data.total-detail.data.paid))} ج.م</b></div></div></div></div>:<div className="py-10 text-center text-muted-foreground">لا توجد فاتورة محددة.</div>}</CardContent></Card>}

    {active==='report' && <Card><CardHeader className="no-print"><CardTitle>التقرير — معاينة قبل الطباعة</CardTitle></CardHeader><CardContent className="space-y-4"><div className="no-print flex flex-wrap items-end gap-2"><div><label className="text-xs">من</label><Input type="date" value={reportFrom} onChange={e=>setReportFrom(e.target.value)} /></div><div><label className="text-xs">إلى</label><Input type="date" value={reportTo} onChange={e=>setReportTo(e.target.value)} /></div><Button onClick={openReportPreview} disabled={!report.data || reportFrom > reportTo}><Eye className="me-2 size-4"/>معاينة التقرير</Button></div>{reportFrom > reportTo && <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">تاريخ البداية بعد تاريخ النهاية.</div>}{report.isError && <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">{(report.error as Error).message}</div>}{report.data&&<div className="rounded-2xl border bg-white p-5 text-black"><h3 className="text-xl font-black text-center">تقرير المبيعات والربحية</h3><p className="text-center text-xs text-[#5b6b82]">{reportFrom} إلى {reportTo}</p><div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4"><div className="rounded-xl bg-[#f2f6fb] p-3">الفواتير<strong className="block text-lg">{report.data.salesCount||0}</strong></div><div className="rounded-xl bg-[#f2f6fb] p-3">صافي المبيعات<strong className="block text-lg">{formatEGP(report.data.netSales)} ج</strong></div><div className="rounded-xl bg-[#f2f6fb] p-3">الربح الإجمالي<strong className="block text-lg">{formatEGP(report.data.grossProfit)} ج</strong></div><div className="rounded-xl bg-[#f2f6fb] p-3">الربح الصافي<strong className="block text-lg">{formatEGP(report.data.netProfit)} ج</strong></div></div></div>}</CardContent></Card>}

    {active==='labels' && <Card><CardHeader className="no-print"><CardTitle>الباركود والملصقات — اختر الأصناف ثم عاين</CardTitle></CardHeader><CardContent className="space-y-4">
      {products.isError && <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">{(products.error as Error).message}</div>}
      <div className="no-print flex flex-wrap gap-2">
        <Button type="button" className="h-11 flex-1 min-w-44 bg-[#15803d] font-black text-white hover:bg-[#166534]" onClick={() => { setLabelMode('stock'); setSelectedLabels(new Set(variants.map(v => v.id))) }}><Barcode className="me-2 size-4"/>طباعة باركود كمية المخزون</Button>
        <Button type="button" variant={labelMode==='fixed'?'default':'outline'} className="h-11 flex-1 min-w-36 font-black" onClick={() => setLabelMode('fixed')}>نسخ ثابتة لكل صنف</Button>
        <Button type="button" variant="outline" className="h-11 flex-1 min-w-44 font-black" onClick={() => setActive('label-settings')}><Settings2 className="me-2 size-4"/>إعدادات الملصق</Button>
      </div>
      <p className="no-print text-xs font-bold text-muted-foreground">باركود اللي جه من فاتورة المشتريات بيتطبع من المشتريات نفسها بزر «باركود الكمية» على الفاتورة، وبعد حفظ فاتورة جديدة بيظهر لك على طول.</p>
      <div className="no-print flex flex-wrap gap-2"><div className="relative min-w-[240px] flex-1"><Search className="absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/><Input className="pr-9" placeholder="اسم المنتج / SKU / باركود / مقاس / لون" value={search} onChange={e=>setSearch(e.target.value)}/></div><select className="h-11 rounded-xl border bg-background px-3 text-sm font-bold" value={labelSize} onChange={e=>{const next=e.target.value as LabelSizeId;setLabelSizeTouched(true);setLabelSize(next);setCalibration(prev=>({...defaultLabelCalibration(next),fontScale:prev.fontScale,contentScale:prev.contentScale}));setCalibrationTouched(true);setCalibrationMessage('')}} aria-label="مقاس الملصق">{LABEL_SIZES.map(x=><option key={x.id} value={x.id}>{x.label}</option>)}</select><select className="h-11 rounded-xl border bg-background px-3 text-sm font-black" value={labelMode} onChange={e=>setLabelMode(e.target.value as 'fixed' | 'stock')} aria-label="طريقة حساب عدد الملصقات"><option value="fixed">عدد نسخ ثابت لكل صنف</option><option value="stock">كمية المخزون الحالية لكل صنف</option></select>{labelMode === 'fixed' && <label className="flex items-center gap-2 text-xs font-black">نسخ لكل صنف<Input className="w-20" type="number" min={1} max={100} value={labelQty} onChange={e=>setLabelQty(Math.max(1,Math.min(100,Number(e.target.value)||1)))}/></label>}<Button onClick={openLabelsPreview} disabled={!totalLabels || totalLabels > MAX_LABELS_PER_PRINT}><Eye className="me-2 size-4"/>معاينة {totalLabels} ملصق</Button></div>
      {labelMode === 'stock' && <div className="no-print rounded-xl bg-[#e8f7ee] px-3 py-2 text-xs font-black text-[#14532d]">كل صنف محدد هيتطبع بعدد قطعه الموجودة حاليًا في مخزون الفرع. الصنف اللي مخزونه صفر مش هيتطبع له ملصقات.</div>}
      <div className="no-print flex flex-wrap items-center gap-2 text-xs font-black"><Button type="button" variant="outline" className="h-10" onClick={() => setSelectedLabels(new Set(variants.map(v => v.id)))}>تحديد الظاهر ({variants.length})</Button><Button type="button" variant="outline" className="h-10" onClick={() => setSelectedLabels(new Set())}>مسح التحديد</Button><span>{labelMode === 'stock' ? `المحدد: ${labelVariants.length} صنف = ${totalLabels} ملصق حسب المخزون` : `المحدد: ${labelVariants.length} صنف × ${labelQty} = ${totalLabels} ملصق`}</span>{zeroStockSelected > 0 && <span className="rounded-full bg-amber-100 px-2 py-1 text-amber-900">{zeroStockSelected} صنف مخزونه صفر — صفر ملصق</span>}{invalidLabels > 0 && <span className="rounded-full bg-destructive/10 px-2 py-1 text-destructive">{invalidLabels} باركودها لا يُطبع قابلًا للمسح على المقاس ده — راجعها قبل الطباعة</span>}{totalLabels > MAX_LABELS_PER_PRINT && <span className="rounded-full bg-destructive/10 px-2 py-1 text-destructive">العدد {totalLabels} أكبر من حد الطبعة الواحدة {MAX_LABELS_PER_PRINT} — قلّل التحديد واطبع على دفعات</span>}</div>
      <div className="grid max-h-[65dvh] grid-cols-2 gap-2 overflow-y-auto sm:gap-3 lg:grid-cols-3">{variants.map(v=>{const checked=selectedLabels.has(v.id);return <label key={v.id} className={`cursor-pointer rounded-xl border bg-white p-3 text-center text-black ${checked?'ring-2 ring-primary':''}`}><span className="mb-2 flex items-center justify-between text-xs font-black"><span>{checked ? (labelMode === 'stock' ? `هيتطبع ${wholeLabelCopies(v.quantity)} ملصق` : 'محدد للطباعة') : 'اضغط للتحديد'}</span><input type="checkbox" className="size-5 accent-primary" checked={checked} onChange={e=>setSelectedLabels(prev=>{const next=new Set(prev); if(e.target.checked)next.add(v.id);else next.delete(v.id); return next})} /></span><span className="block truncate text-xs font-black">{v.productName}</span><span className="block text-[10px]">{v.size||'مقاس عام'}{v.color?` · ${v.color}`:''} · مخزون {v.quantity}</span><span className="my-1 block"><EanSvg code={String(v.barcode||'')}/></span><span className="block text-sm font-black">{formatEGP(v.sellPrice)} ج.م</span><span className="block font-mono text-[9px]">{v.sku}</span></label>})}</div>
      {!variants.length && !products.isLoading && <div className="py-8 text-center text-muted-foreground">لا توجد أصناف مطابقة للبحث.</div>}
    </CardContent></Card>}

    {active==='label-settings' && <Card><CardHeader className="no-print"><CardTitle>إعدادات الملصق — تظبيط الطباعة والحفظ</CardTitle></CardHeader><CardContent className="space-y-4">
      <div className="no-print">
        <LabelCalibrationPanel
          calibration={calibration}
          labelSize={labelSize}
          onChange={cal => { setCalibration(cal); setCalibrationTouched(true); setCalibrationMessage('') }}
          profiles={calibrationProfiles?.profiles || { 'الطابعة الافتراضية': calibration }}
          activeProfile={calibrationProfiles?.active || 'الطابعة الافتراضية'}
          onSelectProfile={name => {
            const cal = calibrationProfiles?.profiles[name]
            if (!cal) return
            setCalibrationProfiles(prev => prev ? { ...prev, active: name } : prev)
            setCalibration(cal); setCalibrationTouched(true); setCalibrationMessage('')
          }}
          onSave={saveCalibration}
          saving={savingCalibration}
          savedMessage={calibrationMessage}
          onLabelSizeChange={next => { setLabelSizeTouched(true); setLabelSize(next) }}
          onReset={() => { setLabelSizeTouched(true); setLabelSize('35x25'); setCalibration(defaultLabelCalibration('35x25')); setCalibrationTouched(true); setCalibrationMessage('') }}
          onTestPrint={openTestLabelPreview}
          sample={calibrationSample}
          hasSavedCalibration={Boolean(storeSettings.data?.barcodeLabelCalibration)}
        />
      </div>
    </CardContent></Card>}

    <PrintPreviewDialog open={!!preview} title={preview?.title || 'معاينة'} html={preview?.html || ''} hint={preview?.hint} pageMm={preview?.pageMm} onPrint={preview?.pageMm ? printLabelsToConfiguredPrinter : undefined} onOpenChange={open=>!open&&setPreview(null)} onDirectPrint={preview?.labelItems && labelSize !== 'a4' ? () => {
      const desktopPrinter = getDeviceConfig(storeSettings.data?.deviceConfig).labelPrinter
      if (typeof window !== 'undefined' && window.taybaDevices?.printTspl && desktopPrinter) {
        return printLabelsViaDesktop(desktopPrinter, preview.labelItems!, labelSize, calibration.rotation === 180)
      }
      return printLabelsDirect(preview.labelItems!, labelSize, calibration.rotation === 180)
    } : undefined}
      jobSummary={labelSize !== 'a4' ? labelJobSummary(rollLabelPageMm(labelSize, calibration).w, rollLabelPageMm(labelSize, calibration).h, totalLabels || 1) : undefined} />
  </div>
}
