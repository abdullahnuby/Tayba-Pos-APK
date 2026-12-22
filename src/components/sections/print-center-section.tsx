'use client'

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Barcode, FileText, Printer, RefreshCw, Search, Eye } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { formatDateTime, formatEGP, paymentMethodLabel, todayISO } from '@/lib/format'
import { PrintPreviewDialog } from '@/components/print-preview-dialog'

type Variant = { id: string; sku: string; barcode?: string | null; size?: string | null; color?: string | null; sellPrice: number; quantity: number; productName: string }
type Product = { id: string; name: string; variants?: Array<Omit<Variant, 'productName'>> }
type SaleList = { id: string; invoiceNo: string; date: string; total: number; customer?: { name?: string | null } | null }
type SaleDetail = SaleList & { paid: number; discount: number; paymentMethod: string; user?: { name?: string | null } | null; items: Array<{ product_name?: string; sku?: string; quantity: number; unitPrice: number; unitCost?: number; total: number; variant?: { product?: { name?: string | null } | null; size?: string | null; color?: string | null; sku?: string | null } }> }

const EAN_L = ['0001101','0011001','0010011','0111101','0100011','0110001','0101111','0111011','0110111','0001011']
const EAN_G = ['0100111','0110011','0011011','0100001','0011101','0111001','0000101','0010001','0001001','0010111']
const EAN_R = ['1110010','1100110','1101100','1000010','1011100','1001110','1010000','1000100','1001000','1110100']
const EAN_PARITY = ['LLLLLL','LLGLGG','LLGGLG','LLGGGL','LGLLGG','LGGLLG','LGGGLL','LGLGLG','LGLGGL','LGGLGL']

function validEAN13(code: string) {
  if (!/^\d{13}$/.test(code)) return false
  const digits = code.split('').map(Number)
  const check = digits.slice(0, 12).reduce((sum, d, i) => sum + d * (i % 2 ? 3 : 1), 0)
  return (10 - (check % 10)) % 10 === digits[12]
}


const CODE39: Record<string,string> = {'0':'nnnwwnwnn','1':'wnnwnnnnw','2':'nnwwnnnnw','3':'wnwwnnnnn','4':'nnnwwnnnw','5':'wnnwwnnnn','6':'nnwwwnnnn','7':'nnnwnnwnw','8':'wnnwnnwnn','9':'nnwwnnwnn','A':'wnnnnwnnw','B':'nnwnnwnnw','C':'wnwnnwnnn','D':'nnnnwwnnw','E':'wnnnwwnnn','F':'nnwnwwnnn','G':'nnnnnwwnw','H':'wnnnnwwnn','I':'nnwnnwwnn','J':'nnnnwwwnn','K':'wnnnnnnww','L':'nnwnnnnww','M':'wnwnnnnwn','N':'nnnnwnnww','O':'wnnnwnnwn','P':'nnwnwnnwn','Q':'nnnnnnwww','R':'wnnnnnwwn','S':'nnwnnnwwn','T':'nnnnwnwwn','U':'wwnnnnnnw','V':'nwwnnnnnw','W':'wwwnnnnnn','X':'nwnnwnnnw','Y':'wwnnwnnnn','Z':'nwwnwnnnn','-':'nwnnnnwnw','.':'wwnnnnwnn',' ':'nwwnnnwnn','$':'nwnwnwnnn','/':'nwnwnnnwn','+':'nwnnnwnwn','%':'nnnwnwnwn','*':'nwnnwnwnn'}
function code39Bits(raw: string) {
  const clean = raw.toUpperCase().replace(/[^0-9A-Z\-. $/+%]/g, '')
  if (!clean) return ''
  return `*${clean}*`.split('').map(ch => CODE39[ch].split('').map((w,i)=> (i%2===0 ? '1' : '0').repeat(w==='w'?3:1)).join('') + '0').join('')
}
function normalizeBarcode(code: string) {
  const clean = String(code || '').replace(/\s+/g, '')
  if (/^\d{12}$/.test(clean)) { const d=clean.split('').map(Number); const check=(10-(d.reduce((a,n,i)=>a+n*(i%2?3:1),0)%10))%10; return clean+check }
  return clean
}
function EanSvg({ code: rawCode }: { code: string }) {
  const code = normalizeBarcode(rawCode)
  if (!/^\d{13}$/.test(code)) { const bits=code39Bits(code); if (!bits) return <div className="font-mono text-xs">بدون باركود صالح</div>; return <svg xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 ${bits.length} 45`} className="h-14 w-full bg-white" preserveAspectRatio="none" shapeRendering="crispEdges" role="img" aria-label={`باركود ${code}`}>{bits.split('').map((b,i)=>b==='1'?<rect key={i} x={i} y={0} width={1} height={38} fill="#000"/>:null)}<text x={bits.length/2} y={44} fontSize="7" textAnchor="middle" fill="#000">{code}</text></svg> }
  const d = code.split('').map(Number)
  const bits = `101${d.slice(1,7).map((n,i)=>EAN_PARITY[d[0]][i] === 'L' ? EAN_L[n] : EAN_G[n]).join('')}01010${d.slice(7).map(n=>EAN_R[n]).join('')}101`
  return <svg xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 ${bits.length} 45`} className="h-14 w-full bg-white" preserveAspectRatio="none" shapeRendering="crispEdges" role="img" aria-label={`باركود ${code}`}>
    {bits.split('').map((b,i) => b === '1' ? <rect key={i} x={i} y={0} width={1} height={38} fill="#000" /> : null)}
    <text x={bits.length/2} y={44} fontSize="7" textAnchor="middle" fill="#000">{code}</text>
  </svg>
}

function eanSvgString(rawCode: string) {
  const code = normalizeBarcode(rawCode)
  if (!/^\d{13}$/.test(code)) { const bits=code39Bits(code); if (!bits) return `<div style="font-family:monospace;font-size:10px">بدون باركود</div>`; const rects=bits.split('').map((b,i)=>b==='1'?`<rect x="${i}" y="0" width="1" height="38" fill="#000"/>`:'').join(''); return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${bits.length} 45" preserveAspectRatio="none" shape-rendering="crispEdges" style="width:100%;height:11mm;display:block;background:#fff">${rects}<text x="${bits.length/2}" y="44" font-size="7" text-anchor="middle" font-family="monospace">${escapeHtml(code)}</text></svg>` }
  const d = code.split('').map(Number)
  const bits = `101${d.slice(1,7).map((n,i)=>EAN_PARITY[d[0]][i] === 'L' ? EAN_L[n] : EAN_G[n]).join('')}01010${d.slice(7).map(n=>EAN_R[n]).join('')}101`
  const rects = bits.split('').map((b,i) => b === '1' ? `<rect x="${i}" y="0" width="1" height="38" fill="#000"/>` : '').join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${bits.length} 45" preserveAspectRatio="none" shape-rendering="crispEdges" style="width:100%;height:11mm;display:block;background:#fff">${rects}<text x="${bits.length/2}" y="44" font-size="7" text-anchor="middle" font-family="monospace">${code}</text></svg>`
}

const LABEL_SIZES = [
  { id: '38x25', label: 'ملصق رول 38×25 مم', w: 38, h: 25 },
  { id: '50x30', label: 'ملصق رول 50×30 مم', w: 50, h: 30 },
  { id: '58x40', label: 'ملصق رول 58×40 مم', w: 58, h: 40 },
  { id: 'a4', label: 'ورق A4 — شبكة ملصقات', w: 0, h: 0 },
] as const

function escapeHtml(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch))
}

export function PrintCenterSection() {
  const [active, setActive] = useState<'invoice' | 'labels' | 'report'>('invoice')
  const [saleId, setSaleId] = useState('')
  const [labelQty, setLabelQty] = useState(1)
  const [labelSize, setLabelSize] = useState<(typeof LABEL_SIZES)[number]['id']>('50x30')
  const [search, setSearch] = useState('')
  const [reportFrom, setReportFrom] = useState(todayISO())
  const [reportTo, setReportTo] = useState(todayISO())
  const [preview, setPreview] = useState<{ title: string; html: string } | null>(null)
  const [selectedLabels, setSelectedLabels] = useState<Set<string>>(new Set())

  const storeSettings = useQuery<any>({ queryKey: ['store-settings'], queryFn: async () => { const r = await fetch('/api/store-settings'); return r.ok ? r.json() : {} } })
  const storeName = String(storeSettings.data?.storeName || 'طيبه ستور')
  const sales = useQuery<{ items: SaleList[] }>({ queryKey: ['print-sales'], queryFn: async () => { const r = await fetch('/api/sales?status=completed&pageSize=500'); const j = await r.json(); if (!r.ok) throw new Error(j.error || 'تعذر تحميل الفواتير'); return j } })
  const selectedSaleList = useMemo(() => sales.data?.items?.find(x => x.id === saleId) || sales.data?.items?.[0], [sales.data, saleId])
  const detail = useQuery<SaleDetail>({ queryKey: ['print-sale-detail', selectedSaleList?.id], queryFn: async () => { const r = await fetch(`/api/sales/${selectedSaleList!.id}`); const j = await r.json(); if (!r.ok) throw new Error(j.error || 'تعذر تحميل تفاصيل الفاتورة'); return {...j,items:Array.isArray(j.items)?j.items:[]} }, enabled: !!selectedSaleList?.id })
  const products = useQuery<{ items: Product[] }>({ queryKey: ['print-products'], queryFn: async () => { const r = await fetch('/api/products?pageSize=1000'); const j = await r.json(); if (!r.ok) throw new Error(j.error || 'تعذر تحميل الأصناف'); return j } })
  const report = useQuery<any>({ queryKey: ['print-report', reportFrom, reportTo], queryFn: async () => { const r = await fetch(`/api/reports?from=${reportFrom}&to=${reportTo}`); const j = await r.json(); if (!r.ok) throw new Error(j.error || 'تعذر تحميل التقرير'); return j }, enabled: active === 'report' && reportFrom <= reportTo })
  const variants = useMemo(() => (products.data?.items || []).flatMap(p => (p.variants || []).map(v => ({ ...v, productName: p.name }))).filter(v => !search.trim() || v.productName.toLowerCase().includes(search.trim().toLowerCase()) || v.sku.toLowerCase().includes(search.trim().toLowerCase()) || String(v.barcode || '').includes(search.trim()) || String(v.size || '').toLowerCase().includes(search.trim().toLowerCase()) || String(v.color || '').toLowerCase().includes(search.trim().toLowerCase())), [products.data, search])
  const labelVariants = useMemo(() => variants.filter(v => selectedLabels.has(v.id)), [variants, selectedLabels])
  const invalidLabels = labelVariants.filter(v => !validEAN13(String(v.barcode || ''))).length

  const buildInvoiceHtml = (d: SaleDetail) => {
    const rows = (d.items || []).map(it => `<tr><td>${escapeHtml(it.product_name || it.variant?.product?.name || 'صنف')}<div class="muted">${escapeHtml(it.sku || it.variant?.sku || '')}${it.variant?.size ? ` · ${escapeHtml(it.variant.size)}` : ''}${it.variant?.color ? ` · ${escapeHtml(it.variant.color)}` : ''}</div></td><td>${it.quantity}</td><td>${formatEGP(it.unitPrice)} ج.م</td><td>${formatEGP(it.total)} ج.م</td></tr>`).join('')
    return `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;margin:0;padding:24px;color:#111}.sheet{max-width:780px;margin:auto}.head{text-align:center;border-bottom:1px dashed #999;padding-bottom:14px}.title{font-size:26px;font-weight:800}.meta{font-size:12px;color:#555;margin-top:6px}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{padding:9px 6px;border-bottom:1px solid #eee;text-align:right;font-size:13px}th{background:#f5f5f5}.muted{font-size:10px;color:#777;margin-top:3px}.totals{margin-top:18px;margin-right:auto;width:300px}.row{display:flex;justify-content:space-between;padding:6px 0}.grand{font-size:18px;font-weight:800;border-top:1px solid #222;margin-top:6px;padding-top:10px}@media screen and (max-width:640px){body{padding:8px}.sheet{zoom:.42}}@media print{@page{size:A4;margin:8mm}body{padding:0}.sheet{max-width:none}}</style></head><body><div class="sheet"><div class="head"><div class="title">${escapeHtml(storeName)}</div><div>فاتورة مبيعات</div><div class="meta">رقم الفاتورة: ${escapeHtml(d.invoiceNo)} · ${escapeHtml(formatDateTime(d.date))} · ${escapeHtml(d.user?.name || '')}</div><div class="meta">العميل: ${escapeHtml(d.customer?.name || 'عميل نقدي')} · الدفع: ${escapeHtml(paymentMethodLabel(d.paymentMethod))}</div></div><table><thead><tr><th>الصنف</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th></tr></thead><tbody>${rows}</tbody></table><div class="totals"><div class="row"><span>الخصم</span><b>${formatEGP(d.discount)} ج.م</b></div><div class="row grand"><span>الإجمالي</span><b>${formatEGP(d.total)} ج.م</b></div><div class="row"><span>المدفوع</span><b>${formatEGP(d.paid)} ج.م</b></div><div class="row"><span>${d.paid > d.total ? 'الباقي للعميل' : 'المتبقي'}</span><b>${formatEGP(Math.abs(d.total-d.paid))} ج.م</b></div></div><p style="text-align:center;margin-top:28px;font-size:11px;color:#666">شكرًا لتعاملكم مع ${escapeHtml(storeName)}</p></div></body></html>`
  }

  const buildReportHtml = (r: any) => `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;margin:0;padding:24px;color:#111}.sheet{max-width:900px;margin:auto}h1{text-align:center;margin:0 0 4px}.meta{text-align:center;color:#666;font-size:12px}.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:20px 0}.kpi{border:1px solid #ddd;padding:10px}.kpi b{display:block;font-size:16px;margin-top:5px}table{width:100%;border-collapse:collapse;margin-top:16px}th,td{padding:8px;border:1px solid #ddd;text-align:right;font-size:12px}th{background:#f5f5f5}@media screen and (max-width:640px){body{padding:8px}.sheet{zoom:.42}}@media print{@page{size:A4;margin:8mm}}</style></head><body><div class="sheet"><h1>تقرير المبيعات والربحية</h1><div class="meta">${escapeHtml(reportFrom)} إلى ${escapeHtml(reportTo)}</div><div class="kpis"><div class="kpi">الفواتير<b>${r.salesCount ?? 0}</b></div><div class="kpi">صافي المبيعات<b>${formatEGP(r.netSales)} ج.م</b></div><div class="kpi">الربح الإجمالي<b>${formatEGP(r.grossProfit)} ج.م</b></div><div class="kpi">الربح الصافي<b>${formatEGP(r.netProfit)} ج.م</b></div></div><table><thead><tr><th>التاريخ</th><th>المبيعات</th><th>المرتجعات</th><th>الربح</th></tr></thead><tbody>${(r.dailyTrend||[]).map((x:any)=>`<tr><td>${escapeHtml(x.date)}</td><td>${formatEGP(x.sales)} ج</td><td>${formatEGP(x.returns)} ج</td><td>${formatEGP(x.profit)} ج</td></tr>`).join('')}</tbody></table><h3>الأصناف الأكثر مبيعًا</h3><table><thead><tr><th>الصنف</th><th>SKU</th><th>الكمية</th><th>الإيراد</th><th>الربح</th></tr></thead><tbody>${(r.bestSelling||[]).slice(0,25).map((x:any)=>`<tr><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.sku)}</td><td>${x.qty}</td><td>${formatEGP(x.revenue)} ج</td><td>${formatEGP(x.profit)} ج</td></tr>`).join('')}</tbody></table></div></body></html>`

  const buildLabelsHtml = () => {
    const size = LABEL_SIZES.find(x => x.id === labelSize) || LABEL_SIZES[1]
    const labels = labelVariants.flatMap(v => Array.from({ length: labelQty }).map(() => `
      <div class="label">
        <div class="name">${escapeHtml(v.productName)}</div>
        <div class="meta">${escapeHtml(v.size || 'مقاس عام')}${v.color ? ` · ${escapeHtml(v.color)}` : ''}</div>
        <div class="bars">${eanSvgString(String(v.barcode || ''))}</div>
        <div class="price">${formatEGP(v.sellPrice)} ج.م</div>
        <div class="meta">${escapeHtml(v.sku)}</div>
      </div>`)).join('')
    if (size.id === 'a4') {
      return `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Arial;margin:0;padding:8mm;color:#111}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6mm}.label{border:1px solid #ccc;border-radius:2mm;padding:3mm;text-align:center;break-inside:avoid}.name{font-weight:800;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta{font-size:9px;color:#444}.bars{margin:2mm 4mm}.price{font-weight:800;font-size:13px}@media screen and (max-width:640px){body{padding:8px}.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.label{min-width:0;padding:8px 6px}.bars{margin:6px 2px}}@media print{@page{size:A4;margin:5mm}body{padding:0}}</style></head><body><div class="grid">${labels}</div></body></html>`
    }
    return `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>@page{size:${size.w}mm ${size.h}mm;margin:0}body{font-family:Arial;margin:0;color:#111}.label{width:${size.w}mm;height:${size.h}mm;padding:1.5mm 2mm;box-sizing:border-box;text-align:center;overflow:hidden;page-break-after:always;display:flex;flex-direction:column;justify-content:center}.label:last-child{page-break-after:auto}@media screen{body{background:#f3f4f6;padding:6mm 0}.label{background:#fff;margin:0 auto 4mm;border:1px dashed #bbb;border-radius:2mm}}.name{font-weight:800;font-size:${size.h <= 25 ? 9 : 11}px;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta{font-size:7.5px;color:#333;line-height:1.25}.bars{margin:.5mm 2mm}.bars svg{height:${size.h <= 25 ? 8 : 11}mm !important}.price{font-weight:800;font-size:${size.h <= 25 ? 10 : 12}px;line-height:1.2}</style></head><body>${labels}</body></html>`
  }

  const openInvoicePreview = () => {
    if (!detail.data) return
    setPreview({ title: `فاتورة ${detail.data.invoiceNo}`, html: buildInvoiceHtml(detail.data) })
  }
  const openReportPreview = () => {
    if (!report.data) return
    setPreview({ title: 'تقرير المبيعات والربحية', html: buildReportHtml(report.data) })
  }
  const openLabelsPreview = () => {
    if (!labelVariants.length) return
    setPreview({ title: `باركود وملصقات (${labelVariants.length * labelQty})`, html: buildLabelsHtml() })
  }

  return <div className="space-y-3 pb-28 lg:space-y-5">
    <div className="no-print"><h2 className="text-2xl font-black">مركز الطباعة</h2><p className="text-sm text-muted-foreground">معاينة فعلية للمستند قبل الطباعة، ثم طباعة فقط بعد المراجعة.</p></div>
    <div className="no-print flex flex-wrap gap-2"><Button variant={active==='invoice'?'default':'outline'} onClick={()=>setActive('invoice')}><FileText className="me-2 size-4"/>الفواتير</Button><Button variant={active==='report'?'default':'outline'} onClick={()=>setActive('report')}><FileText className="me-2 size-4"/>التقارير</Button><Button variant={active==='labels'?'default':'outline'} onClick={()=>setActive('labels')}><Barcode className="me-2 size-4"/>باركود وملصقات</Button></div>

    {active==='invoice' && <Card><CardHeader className="no-print"><CardTitle>الفاتورة — اختيار ثم معاينة</CardTitle></CardHeader><CardContent className="space-y-4"><div className="no-print flex flex-wrap gap-2"><select className="h-11 w-full min-w-0 basis-full rounded-xl border bg-background px-3 sm:w-auto sm:min-w-[320px] sm:flex-1 sm:basis-auto" value={selectedSaleList?.id||''} onChange={e=>setSaleId(e.target.value)}><option value="">اختر فاتورة</option>{(sales.data?.items||[]).map(s=><option key={s.id} value={s.id}>{s.invoiceNo} — {formatDateTime(s.date)} — {formatEGP(s.total)} ج.م</option>)}</select><Button onClick={openInvoicePreview} disabled={!detail.data}><Eye className="me-2 size-4"/>معاينة الفاتورة</Button><Button variant="outline" onClick={()=>void sales.refetch()}><RefreshCw className="me-2 size-4"/>تحديث</Button></div>{sales.isError ? <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">{(sales.error as Error).message}</div> : detail.isError ? <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">{(detail.error as Error).message}</div> : detail.isLoading?<div className="py-10 text-center text-muted-foreground">جارٍ تحميل تفاصيل الفاتورة...</div>:detail.data?<div className="mx-auto max-w-[760px] rounded-2xl border bg-white p-6 text-black"><div className="text-center"><div className="text-2xl font-black">{storeName}</div><div>فاتورة مبيعات</div><div className="text-xs text-[#5b6b82]">{detail.data.invoiceNo} · {formatDateTime(detail.data.date)}</div></div><div className="my-4 border-t border-dashed"/><div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b"><th className="p-2 text-right">الصنف</th><th className="p-2 text-right">الكمية</th><th className="p-2 text-right">سعر الوحدة</th><th className="p-2 text-right">الإجمالي</th></tr></thead><tbody>{(Array.isArray(detail.data.items)?detail.data.items:[]).map((it,i)=><tr key={i} className="border-b"><td className="p-2"><b>{it.product_name || it.variant?.product?.name || 'صنف'}</b><div className="text-xs text-muted-foreground">{it.sku || it.variant?.sku || '—'}{it.variant?.size ? ` · ${it.variant.size}`:''}{it.variant?.color ? ` · ${it.variant.color}`:''}</div></td><td className="p-2">{it.quantity}</td><td className="p-2">{formatEGP(it.unitPrice)} ج.م</td><td className="p-2 font-bold">{formatEGP(it.total)} ج.م</td></tr>)}</tbody></table></div><div className="mt-4 flex justify-end"><div className="w-full max-w-sm space-y-2 text-sm"><div className="flex justify-between"><span>الخصم</span><b>{formatEGP(detail.data.discount)} ج.م</b></div><div className="flex justify-between text-lg font-black"><span>الإجمالي</span><b>{formatEGP(detail.data.total)} ج.م</b></div><div className="flex justify-between"><span>المدفوع</span><b>{formatEGP(detail.data.paid)} ج.م</b></div><div className="flex justify-between"><span>{detail.data.paid > detail.data.total ? 'الباقي للعميل' : 'المتبقي'}</span><b>{formatEGP(Math.abs(detail.data.total-detail.data.paid))} ج.م</b></div></div></div></div>:<div className="py-10 text-center text-muted-foreground">لا توجد فاتورة محددة.</div>}</CardContent></Card>}

    {active==='report' && <Card><CardHeader className="no-print"><CardTitle>التقرير — معاينة قبل الطباعة</CardTitle></CardHeader><CardContent className="space-y-4"><div className="no-print flex flex-wrap items-end gap-2"><div><label className="text-xs">من</label><Input type="date" value={reportFrom} onChange={e=>setReportFrom(e.target.value)} /></div><div><label className="text-xs">إلى</label><Input type="date" value={reportTo} onChange={e=>setReportTo(e.target.value)} /></div><Button onClick={openReportPreview} disabled={!report.data || reportFrom > reportTo}><Eye className="me-2 size-4"/>معاينة التقرير</Button></div>{reportFrom > reportTo && <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">تاريخ البداية بعد تاريخ النهاية.</div>}{report.isError && <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">{(report.error as Error).message}</div>}{report.data&&<div className="rounded-2xl border bg-white p-5 text-black"><h3 className="text-xl font-black text-center">تقرير المبيعات والربحية</h3><p className="text-center text-xs text-[#5b6b82]">{reportFrom} إلى {reportTo}</p><div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4"><div className="rounded-xl bg-[#f2f6fb] p-3">الفواتير<strong className="block text-lg">{report.data.salesCount||0}</strong></div><div className="rounded-xl bg-[#f2f6fb] p-3">صافي المبيعات<strong className="block text-lg">{formatEGP(report.data.netSales)} ج</strong></div><div className="rounded-xl bg-[#f2f6fb] p-3">الربح الإجمالي<strong className="block text-lg">{formatEGP(report.data.grossProfit)} ج</strong></div><div className="rounded-xl bg-[#f2f6fb] p-3">الربح الصافي<strong className="block text-lg">{formatEGP(report.data.netProfit)} ج</strong></div></div></div>}</CardContent></Card>}

    {active==='labels' && <Card><CardHeader className="no-print"><CardTitle>الباركود والملصقات — اختر الأصناف ثم عاين</CardTitle></CardHeader><CardContent className="space-y-4">
      {products.isError && <div className="rounded-xl bg-destructive/10 p-3 text-sm font-bold text-destructive">{(products.error as Error).message}</div>}
      <div className="no-print flex flex-wrap gap-2"><div className="relative min-w-[240px] flex-1"><Search className="absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/><Input className="pr-9" placeholder="اسم المنتج / SKU / باركود / مقاس / لون" value={search} onChange={e=>setSearch(e.target.value)}/></div><select className="h-11 rounded-xl border bg-background px-3 text-sm font-bold" value={labelSize} onChange={e=>setLabelSize(e.target.value as (typeof LABEL_SIZES)[number]['id'])} aria-label="مقاس الملصق">{LABEL_SIZES.map(x=><option key={x.id} value={x.id}>{x.label}</option>)}</select><label className="flex items-center gap-2 text-xs font-black">نسخ لكل صنف<Input className="w-20" type="number" min={1} max={100} value={labelQty} onChange={e=>setLabelQty(Math.max(1,Math.min(100,Number(e.target.value)||1)))}/></label><Button onClick={openLabelsPreview} disabled={!labelVariants.length}><Eye className="me-2 size-4"/>معاينة {labelVariants.length * labelQty} ملصق</Button></div>
      <div className="no-print flex flex-wrap items-center gap-2 text-xs font-black"><Button type="button" variant="outline" className="h-10" onClick={() => setSelectedLabels(new Set(variants.map(v => v.id)))}>تحديد الظاهر ({variants.length})</Button><Button type="button" variant="outline" className="h-10" onClick={() => setSelectedLabels(new Set())}>مسح التحديد</Button><span>المحدد: {labelVariants.length} صنف × {labelQty} = {labelVariants.length * labelQty} ملصق</span>{invalidLabels > 0 && <span className="rounded-full bg-destructive/10 px-2 py-1 text-destructive">{invalidLabels} بدون EAN-13 صالح — لن يُمسح بالكاميرا</span>}</div>
      <div className="grid max-h-[65dvh] grid-cols-2 gap-2 overflow-y-auto sm:gap-3 lg:grid-cols-3">{variants.map(v=>{const checked=selectedLabels.has(v.id);return <label key={v.id} className={`cursor-pointer rounded-xl border bg-white p-3 text-center text-black ${checked?'ring-2 ring-primary':''}`}><span className="mb-2 flex items-center justify-between text-xs font-black"><span>{checked?'محدد للطباعة':'اضغط للتحديد'}</span><input type="checkbox" className="size-5 accent-primary" checked={checked} onChange={e=>setSelectedLabels(prev=>{const next=new Set(prev); if(e.target.checked)next.add(v.id);else next.delete(v.id); return next})} /></span><span className="block truncate text-xs font-black">{v.productName}</span><span className="block text-[10px]">{v.size||'مقاس عام'}{v.color?` · ${v.color}`:''} · مخزون {v.quantity}</span><span className="my-1 block"><EanSvg code={String(v.barcode||'')}/></span><span className="block text-sm font-black">{formatEGP(v.sellPrice)} ج.م</span><span className="block font-mono text-[9px]">{v.sku}</span></label>})}</div>
      {!variants.length && !products.isLoading && <div className="py-8 text-center text-muted-foreground">لا توجد أصناف مطابقة للبحث.</div>}
    </CardContent></Card>}

    <PrintPreviewDialog open={!!preview} title={preview?.title || 'معاينة'} html={preview?.html || ''} onOpenChange={open=>!open&&setPreview(null)} />
  </div>
}
