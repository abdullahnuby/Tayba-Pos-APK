'use client'

import { useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  BadgePercent, CalendarClock, Camera, CheckCircle2, ClipboardList, Download,
  FileSpreadsheet, HeartPulse, ImagePlus, MessageCircle, PlayCircle, ReceiptText,
  ScanBarcode, ShieldCheck, ShoppingCart, Sparkles, Sunrise, TriangleAlert,
  UserPlus, Wand2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { formatEGP } from '@/lib/format'
import { escapeHtml } from '@/lib/utils'
import { useAppStore, type SectionKey } from '@/lib/store'
import {
  SAMPLE_PRODUCTS, SAMPLE_TOUR_STEPS,
  buildMorningBrief, buildSupplierStatement, catalogImportPayload,
  catalogRowsFromInvoiceText, catalogRowsFromSheet, dataHealthChecks,
  flattenExistingVariants, offerPrice, previewCatalog, priceImpact,
  addDaysISO, cairoDateString, cairoDayOf, renderWhatsappTemplate, suggestSellPrice,
  whatsappQueueCsv, whatsappSegment,
  type CatalogDraftRow, type HealthIssue, type SegmentKind,
} from '@/lib/growth-tools'
import { HonestNote, PanelCard, StateBadge } from './status-bits'

async function fetchJson(url: string) {
  const r = await fetch(url)
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || 'تعذر تحميل البيانات')
  return j
}
const itemsOf = (j: any): any[] => (Array.isArray(j) ? j : Array.isArray(j?.items) ? j.items : [])

/** Page through ALL customers (item 19) instead of silently stopping at
 *  the first 1000 — WhatsApp segments must see the whole base. */
async function fetchAllCustomers(): Promise<any[]> {
  const pageSize = 500
  const all: any[] = []
  for (let page = 1; page <= 40; page++) {
    const r = await fetch(`/api/customers?page=${page}&pageSize=${pageSize}`)
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || 'تعذر تحميل العملاء')
    const items = itemsOf(j)
    all.push(...items)
    const total = Number(r.headers.get('x-total-count') || 0)
    if (items.length < pageSize || (total > 0 && all.length >= total)) break
    if (page === 40) throw new Error('قاعدة العملاء أكبر من حد التحميل — الشريحة مش كاملة')
  }
  return all
}

function downloadText(text: string, filename: string, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const TABS = [
  { key: 'catalog', label: 'بناء الكتالوج', icon: FileSpreadsheet },
  { key: 'tour', label: 'جولة عينة', icon: PlayCircle },
  { key: 'health', label: 'فحوص ذكية', icon: HeartPulse },
  { key: 'price', label: 'أثر السعر', icon: BadgePercent },
  { key: 'morning', label: 'تنبيه صباحي', icon: Sunrise },
  { key: 'whatsapp', label: 'واتساب بموافقة', icon: MessageCircle },
  { key: 'supplier', label: 'كشف مورد', icon: ReceiptText },
] as const
type TabKey = typeof TABS[number]['key']

export function GrowthToolsPanel() {
  const [tab, setTab] = useState<TabKey>('catalog')
  const products = useQuery({ queryKey: ['products'], queryFn: async () => (await (await import('@/lib/pagination')).fetchAllPages('/api/products', { pageSize: 500 })).items, retry: false })
  const customers = useQuery({ queryKey: ['customers', 'growth'], queryFn: fetchAllCustomers, retry: false })
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: () => fetchJson('/api/suppliers').then(itemsOf), retry: false })
  const purchases = useQuery({ queryKey: ['purchases'], queryFn: async () => (await (await import('@/lib/pagination')).fetchAllPages('/api/purchases', { pageSize: 500 })).items, retry: false })
  const yesterday = addDaysISO(cairoDateString(), -1)
  const sales = useQuery({ queryKey: ['sales', 'growth', yesterday], queryFn: () => fetchJson(`/api/sales?status=completed&from=${yesterday}&to=${yesterday}&pageSize=1000`).then(itemsOf), retry: false })
  const intelligence = useQuery({ queryKey: ['intelligence', 60], queryFn: () => fetchJson('/api/intelligence?stagnantDays=60'), retry: false })
  const settings = useQuery<Record<string, string>>({ queryKey: ['store-settings'], queryFn: () => fetchJson('/api/store-settings').catch(() => ({})), retry: false })
  const categories = useQuery({ queryKey: ['categories'], queryFn: () => fetchJson('/api/categories').then(itemsOf).catch(() => []), retry: false })

  const data = {
    products: products.data ?? [], customers: customers.data ?? [],
    suppliers: suppliers.data ?? [], purchases: purchases.data ?? [],
    sales: sales.data ?? [], intelligence: intelligence.data ?? null,
    settings: settings.data ?? {}, categories: categories.data ?? [],
  }
  const loading = products.isLoading || customers.isLoading

  return (
    <PanelCard
      icon={<Sparkles className="size-4" />}
      title="أدوات نمو المحل — ابدأ من اللي عندك"
      description="بناء كتالوج من Excel أو صورة فاتورة، جولة ببيانات عينة، فحوص وإصلاح بضغطة، معاينة أثر السعر، تنبيه صباحي، واتساب بموافقة، وكشف حساب مورد. كل تنفيذ بمعاينة واعتماد منك الأول."
      badge={<StateBadge state="ready" label="معاينة قبل التنفيذ" />}
    >
      <div className="flex gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="أدوات نمو المحل">
        {TABS.map(t => (
          <button
            key={t.key} type="button" role="tab" aria-selected={tab === t.key}
            onClick={() => setTab(t.key)}
            className={`flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-2 text-[11px] font-black ${tab === t.key ? 'border-[#0b2a5b] bg-[#0b2a5b] text-white' : 'bg-card text-muted-foreground'}`}
          >
            <t.icon className="size-3.5" /> {t.label}
          </button>
        ))}
      </div>
      {loading && tab !== 'tour' ? (
        <p className="rounded-2xl border bg-muted/30 p-4 text-sm font-bold text-muted-foreground">جارٍ تحميل بيانات المحل…</p>
      ) : (
        <>
          {tab === 'catalog' && <CatalogBuilder products={data.products} categories={data.categories} />}
          {tab === 'tour' && <SampleTour />}
          {tab === 'health' && <HealthChecks products={data.products} customers={data.customers} />}
          {tab === 'price' && <PriceImpactTool products={data.products} />}
          {tab === 'morning' && <MorningBriefTool sales={data.sales} intelligence={data.intelligence} suppliers={data.suppliers} purchases={data.purchases}
            loadError={sales.isError || suppliers.isError || purchases.isError} />}
          {tab === 'whatsapp' && <WhatsappTool customers={data.customers} storeName={data.settings.storeName || 'المحل'} />}
          {tab === 'supplier' && <SupplierTool suppliers={data.suppliers} purchases={data.purchases} />}
        </>
      )}
    </PanelCard>
  )
}

// ---------------------------------------------------------------------------
function CatalogBuilder({ products, categories }: { products: any[]; categories: any[] }) {
  const qc = useQueryClient()
  const fileRef = useRef<HTMLInputElement>(null)
  const imageRef = useRef<HTMLInputElement>(null)
  const [rows, setRows] = useState<CatalogDraftRow[]>([])
  const [invoiceText, setInvoiceText] = useState('')
  const [imageUrl, setImageUrl] = useState('')
  const [imageName, setImageName] = useState('')
  const [ocrNote, setOcrNote] = useState('')
  const [defaultCategory, setDefaultCategory] = useState('')
  const [margin, setMargin] = useState(40)
  const [includeDuplicates, setIncludeDuplicates] = useState(false)
  const [busy, setBusy] = useState(false)

  const preview = useMemo(
    () => previewCatalog(rows, flattenExistingVariants(products)),
    [rows, products],
  )
  const payload = useMemo(() => catalogImportPayload(preview, includeDuplicates), [preview, includeDuplicates])
  const blocked = preview.filter(r => r.blocking).length
  const duplicates = preview.filter(r => r.duplicateOfExisting && !r.blocking).length

  const patchRow = (id: string, patch: Partial<CatalogDraftRow>) =>
    setRows(prev => prev.map(r => (r.id === id ? { ...r, ...patch } : r)))

  async function readExcel(file: File) {
    if (file.size > 5 * 1024 * 1024) { toast.error('حجم ملف Excel أكبر من 5MB — قسّمه لملفات أصغر (الحد 2000 صف في المرة)'); return }
    setBusy(true)
    try {
      const XLSX = await import('xlsx')
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' })
      const ws = wb.Sheets[wb.SheetNames[0]]
      if (!ws) throw new Error('ملف Excel فارغ')
      const sheetRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' })
      if (sheetRows.length > 2000) throw new Error(`الملف فيه ${sheetRows.length} صف والحد الأقصى 2000 صف في المرة الواحدة — قسّم الملف`)
      const parsed = catalogRowsFromSheet(sheetRows)
      if (!parsed.length) throw new Error('ما لقيناش صفوف منتجات في الملف')
      setRows(parsed)
      toast.success(`اتقرأ ${parsed.length} صف — راجع المعاينة والعلامات قبل الاستيراد`)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر قراءة ملف Excel')
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function readInvoiceImage(file: File) {
    if (file.size > 10 * 1024 * 1024) { toast.error('حجم صورة الفاتورة أكبر من 10MB — صغّرها أو صوّرها بدقة أقل'); return }
    setImageName(file.name)
    if (imageUrl) URL.revokeObjectURL(imageUrl)
    setImageUrl(URL.createObjectURL(file))
    setOcrNote('')
    // Native text detection where the browser offers it; otherwise the owner
    // types/pastes the lines next to the photo. We never pretend OCR ran.
    const Detector = (window as any).TextDetector
    if (!Detector) {
      setOcrNote('المتصفح ده ما فيهوش قراءة نص من الصورة. الصورة ظاهرة جنبك — اكتب أو الصق سطور الفاتورة تحت، وهنعلّم على أي رقم مش واضح بدل ما نخمّنه.')
      return
    }
    try {
      const bitmap = await createImageBitmap(file)
      const detected = await new Detector().detect(bitmap)
      const text = (detected || []).map((d: any) => d.rawValue).filter(Boolean).join('\n')
      if (text.trim()) {
        setInvoiceText(text)
        setOcrNote('اتقرأ نص من الصورة — راجعه سطر سطر قصاد الصورة قبل ما تبني الكتالوج، لأن قراءة الصور ممكن تغلط في الأرقام.')
      } else {
        setOcrNote('ما اتقراش نص واضح من الصورة. اكتب أو الصق سطور الفاتورة تحت.')
      }
    } catch {
      setOcrNote('تعذرت قراءة الصورة تلقائيًا. اكتب أو الصق سطور الفاتورة تحت.')
    }
  }

  function parseInvoice() {
    const parsed = catalogRowsFromInvoiceText(invoiceText)
    if (!parsed.length) { toast.error('ما لقيناش سطور أصناف — اكتب كل صنف في سطر: الاسم، الكمية × التكلفة'); return }
    setRows(parsed)
    toast.success(`اتفسّر ${parsed.length} سطر — اللي مش واضح متعلّم عليه في المعاينة`)
  }

  function applyDefaults() {
    setRows(prev => prev.map(r => ({
      ...r,
      categoryName: r.categoryName.trim() || defaultCategory.trim(),
      sellPrice: r.sellPrice ?? (r.costPrice != null && r.costPrice > 0 ? suggestSellPrice(r.costPrice, margin) : null),
    })))
    toast.success('اتطبق التصنيف الافتراضي وسعر بيع مقترح على الصفوف الناقصة بس — راجعهم قبل الاستيراد')
  }

  async function importRows() {
    if (!payload.length || busy) return
    setBusy(true)
    try {
      const r = await fetch('/api/products/import', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: includeDuplicates ? 'update' : 'skip', updateQuantities: false, rows: payload }),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || 'فشل الاستيراد')
      toast.success(`اتستورد الكتالوج: ${j.created ?? 0} جديد، ${j.updated ?? 0} تحديث، ${j.skipped ?? 0} متخطى`)
      if (Array.isArray(j.errors) && j.errors.length) {
        toast.error(`${j.errors.length} صف اترفض: ${j.errors.slice(0, 3).map((e: any) => `صف ${e.row}: ${e.error}`).join(' · ')}`, { duration: 12000 })
      }
      setRows([])
      for (const key of ['products', 'products-for-purchases', 'print-products', 'categories', 'dashboard-stats']) {
        qc.invalidateQueries({ queryKey: [key] })
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'فشل الاستيراد')
    } finally { setBusy(false) }
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-2xl border bg-muted/20 p-3">
          <div className="flex items-center gap-2 text-sm font-black"><FileSpreadsheet className="size-4 text-[#0b2a5b]" /> من Excel عندك</div>
          <p className="mt-1 text-[11px] leading-4 text-muted-foreground">أي ترتيب أعمدة، عربي أو إنجليزي: الصنف، التصنيف، المقاس، الكمية، التكلفة، البيع.</p>
          <Button variant="outline" className="mt-2 h-10 w-full rounded-xl text-xs font-black" disabled={busy} onClick={() => fileRef.current?.click()}>
            ارفع ملف Excel
          </Button>
          <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void readExcel(f) }} />
        </div>
        <div className="rounded-2xl border bg-muted/20 p-3">
          <div className="flex items-center gap-2 text-sm font-black"><Camera className="size-4 text-[#0b2a5b]" /> من صورة فاتورة شراء</div>
          <p className="mt-1 text-[11px] leading-4 text-muted-foreground">ارفع الصورة، وبعدين راجع/اكتب سطورها. الغموض بيتميّز بعلامة، مش بيتخمّن.</p>
          <Button variant="outline" className="mt-2 h-10 w-full rounded-xl text-xs font-black" onClick={() => imageRef.current?.click()}>
            <ImagePlus className="me-1.5 size-4" /> ارفع صورة الفاتورة
          </Button>
          <input ref={imageRef} type="file" accept="image/*" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void readInvoiceImage(f); e.target.value = '' }} />
        </div>
      </div>

      {(imageUrl || invoiceText || ocrNote) && (
        <div className="grid gap-2 sm:grid-cols-2">
          {imageUrl && (
            <figure className="overflow-hidden rounded-2xl border">
              <img src={imageUrl} alt={`صورة فاتورة الشراء ${imageName}`} className="max-h-64 w-full object-contain bg-muted/30" />
              <figcaption className="p-2 text-[11px] font-bold text-muted-foreground">{imageName} — قارن السطور بالصورة قبل الاعتماد.</figcaption>
            </figure>
          )}
          <div className="space-y-2">
            {ocrNote && <HonestNote>{ocrNote}</HonestNote>}
            <Textarea
              value={invoiceText} onChange={e => setInvoiceText(e.target.value)} rows={6}
              placeholder={'كل صنف في سطر، مثال:\nبيجامة حريمي قطن M 12 × 180\nشرابات أطفال 2 دستة تكلفة 25 بيع 45'}
              className="rounded-2xl text-sm"
            />
            <Button className="h-10 w-full rounded-xl bg-[#0f766e] text-xs font-black text-white hover:bg-[#115e59]" onClick={parseInvoice}>
              <Wand2 className="me-1.5 size-4" /> فسّر السطور واعرض المعاينة
            </Button>
          </div>
        </div>
      )}

      {preview.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-2 rounded-2xl border bg-card p-3">
            <span className="text-sm font-black">معاينة: {preview.length} صف</span>
            <StateBadge state="ready" label={`${payload.length} جاهز للاستيراد`} />
            {blocked > 0 && <StateBadge state="needs-approval" label={`${blocked} محتاج مراجعة`} />}
            {duplicates > 0 && <StateBadge state="unknown" label={`${duplicates} موجود أصلًا`} />}
            <div className="flex w-full flex-wrap items-center gap-2 pt-1">
              <Input value={defaultCategory} onChange={e => setDefaultCategory(e.target.value)} placeholder="تصنيف افتراضي للناقص" className="h-9 w-44 rounded-xl text-xs" list="growth-categories" />
              <datalist id="growth-categories">{categories.map((c: any) => <option key={c.id || c.name} value={c.name} />)}</datalist>
              <label className="flex items-center gap-1 text-[11px] font-black">هامش مقترح
                <Input type="number" min={0} max={300} value={margin} onChange={e => setMargin(Number(e.target.value) || 0)} className="h-9 w-20 rounded-xl text-xs" />%
              </label>
              <Button variant="outline" className="h-9 rounded-xl text-[11px] font-black" onClick={applyDefaults}>طبّق على الناقص بس</Button>
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] font-black">
                <input type="checkbox" className="size-4 accent-[#0b2a5b]" checked={includeDuplicates} onChange={e => setIncludeDuplicates(e.target.checked)} />
                حدّث الموجود بدل تخطيه
              </label>
            </div>
          </div>

          <div className="space-y-2">
            {preview.map(row => (
              <div key={row.id} className={`rounded-2xl border p-3 ${row.blocking ? 'border-[#ffd9a0] bg-[#fff1d6]/50' : row.duplicateOfExisting ? 'bg-muted/30' : 'bg-card'}`}>
                <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4 lg:grid-cols-8">
                  <label className="col-span-2 text-[10px] font-black text-muted-foreground">الصنف
                    <Input value={row.productName} onChange={e => patchRow(row.id, { productName: e.target.value })} className="mt-0.5 h-9 rounded-lg text-xs" />
                  </label>
                  <label className="text-[10px] font-black text-muted-foreground">التصنيف
                    <Input value={row.categoryName} onChange={e => patchRow(row.id, { categoryName: e.target.value })} className="mt-0.5 h-9 rounded-lg text-xs" list="growth-categories" />
                  </label>
                  <label className="text-[10px] font-black text-muted-foreground">مقاس
                    <Input value={row.size} onChange={e => patchRow(row.id, { size: e.target.value })} className="mt-0.5 h-9 rounded-lg text-xs" />
                  </label>
                  <label className="text-[10px] font-black text-muted-foreground">لون
                    <Input value={row.color} onChange={e => patchRow(row.id, { color: e.target.value })} className="mt-0.5 h-9 rounded-lg text-xs" />
                  </label>
                  <label className="text-[10px] font-black text-muted-foreground">كمية
                    <Input type="number" min={0} value={row.quantity ?? ''} placeholder="—" onChange={e => patchRow(row.id, { quantity: e.target.value === '' ? null : Number(e.target.value) })} className="mt-0.5 h-9 rounded-lg text-xs" />
                  </label>
                  <label className="text-[10px] font-black text-muted-foreground">تكلفة
                    <Input type="number" min={0} value={row.costPrice ?? ''} placeholder="—" onChange={e => patchRow(row.id, { costPrice: e.target.value === '' ? null : Number(e.target.value) })} className="mt-0.5 h-9 rounded-lg text-xs" />
                  </label>
                  <label className="text-[10px] font-black text-muted-foreground">بيع
                    <Input type="number" min={0} value={row.sellPrice ?? ''} placeholder="—" onChange={e => patchRow(row.id, { sellPrice: e.target.value === '' ? null : Number(e.target.value) })} className="mt-0.5 h-9 rounded-lg text-xs" />
                  </label>
                </div>
                {row.issues.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {row.issues.map(issue => (
                      <span key={issue} className="inline-flex items-center gap-1 rounded-full bg-[#fff1d6] px-2 py-0.5 text-[10px] font-black text-[#92400e]">
                        <TriangleAlert className="size-3" /> {issue}
                      </span>
                    ))}
                  </div>
                )}
                <p className="mt-1.5 truncate text-[10px] text-muted-foreground" title={row.source}>المصدر: {row.source}</p>
              </div>
            ))}
          </div>

          <Button
            className="h-12 w-full rounded-2xl bg-[#0f766e] font-black text-white hover:bg-[#115e59]"
            disabled={busy || !payload.length} onClick={importRows}
          >
            {busy ? 'جارٍ الاستيراد…' : `اعتمد واستورد ${payload.length} صف جاهز${blocked ? ` (و${blocked} هيستنى مراجعتك)` : ''}`}
          </Button>
          <p className="text-[11px] leading-4 text-muted-foreground">
            الكميات بتتضاف كمخزون افتتاحي للأصناف الجديدة بس. الموجود أصلًا بيتخطى افتراضيًا عشان ما يتكررش، ومخزونه ما بيتمسش.
          </p>
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
function SampleTour() {
  const setSection = useAppStore(s => s.setSection)
  const [done, setDone] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem('kayan-sample-tour') || '{}') } catch { return {} }
  })
  const [cart, setCart] = useState<Record<string, number>>({})
  const [asked, setAsked] = useState('')
  const [customer, setCustomer] = useState({ name: '', phone: '', consent: false })
  const doneCount = SAMPLE_TOUR_STEPS.filter(s => done[s.key]).length
  const cartTotal = SAMPLE_PRODUCTS.reduce((sum, p) => sum + (cart[p.name] || 0) * p.sell, 0)
  const labelCount = SAMPLE_PRODUCTS.reduce((sum, p) => sum + p.qty, 0)

  const toggle = (key: string, value: boolean) => {
    const next = { ...done, [key]: value }
    setDone(next)
    try { localStorage.setItem('kayan-sample-tour', JSON.stringify(next)) } catch { /* ignore */ }
  }

  return (
    <div className="space-y-3">
      <HonestNote>
        دي جولة ببيانات عينة للتدريب بس — مش بتلمس منتجاتك ولا مخزونك ولا عملاءك الحقيقيين. جرّب كل خطوة هنا، وبعدين افتح الشاشة الحقيقية من زرار «افتح».
      </HonestNote>
      <div className="flex items-center gap-2">
        <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-[#0f766e] transition-all" style={{ width: `${(doneCount / SAMPLE_TOUR_STEPS.length) * 100}%` }} />
        </div>
        <span className="text-xs font-black">{doneCount}/{SAMPLE_TOUR_STEPS.length}</span>
      </div>

      <div className="grid gap-2 sm:grid-cols-3">
        {SAMPLE_PRODUCTS.map(p => (
          <div key={p.name} className="rounded-2xl border bg-card p-3">
            <div className="text-sm font-black">{p.name}</div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">{p.size} · {p.color} · مخزون عينة {p.qty}</p>
            <p className="mt-1 text-xs font-black">{formatEGP(p.sell)} ج.م <span className="font-bold text-muted-foreground">(تكلفة {formatEGP(p.cost)})</span></p>
            <div className="mt-2 flex items-center gap-2">
              <Button variant="outline" className="h-9 flex-1 rounded-xl text-[11px] font-black" onClick={() => { setCart(c => ({ ...c, [p.name]: (c[p.name] || 0) + 1 })); toggle('sale', true) }}>
                <ShoppingCart className="me-1 size-3.5" /> بيع عينة {cart[p.name] ? `×${cart[p.name]}` : ''}
              </Button>
              <Button variant="outline" className="h-9 rounded-xl px-2 text-[11px] font-black" onClick={() => toggle('barcode', true)} aria-label={`باركود ${p.name}`}>
                <ScanBarcode className="size-4" />
              </Button>
            </div>
          </div>
        ))}
      </div>
      <p className="text-xs font-bold text-muted-foreground">
        فاتورة العينة: {formatEGP(cartTotal)} ج.م · ملصقات باركود العينة كلها: {labelCount} ملصق (واحد لكل قطعة).
      </p>

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-2xl border bg-card p-3">
          <div className="flex items-center gap-2 text-sm font-black"><UserPlus className="size-4 text-[#0b2a5b]" /> عميل عينة وموافقته</div>
          <div className="mt-2 grid grid-cols-2 gap-1.5">
            <Input value={customer.name} onChange={e => setCustomer({ ...customer, name: e.target.value })} placeholder="الاسم" className="h-9 rounded-xl text-xs" />
            <Input value={customer.phone} onChange={e => setCustomer({ ...customer, phone: e.target.value })} placeholder="01xxxxxxxxx" dir="ltr" className="h-9 rounded-xl text-xs" />
          </div>
          <label className="mt-2 flex cursor-pointer items-center gap-2 text-[11px] font-black">
            <input type="checkbox" className="size-4 accent-[#0b2a5b]" checked={customer.consent} onChange={e => setCustomer({ ...customer, consent: e.target.checked })} />
            موافق نتواصل معاه بالعروض
          </label>
          <Button variant="outline" className="mt-2 h-9 w-full rounded-xl text-[11px] font-black" disabled={!customer.name.trim() || !customer.phone.trim()} onClick={() => toggle('customer', true)}>
            سجّل في العينة
          </Button>
        </div>
        <div className="rounded-2xl border bg-card p-3">
          <div className="flex items-center gap-2 text-sm font-black"><ClipboardList className="size-4 text-[#0b2a5b]" /> «عميل سأل» عينة</div>
          <Input value={asked} onChange={e => setAsked(e.target.value)} placeholder="سأل على إيه ومش موجود؟" className="mt-2 h-9 rounded-xl text-xs" />
          <Button variant="outline" className="mt-2 h-9 w-full rounded-xl text-[11px] font-black" disabled={!asked.trim()} onClick={() => toggle('asked', true)}>
            سجّل الطلب في العينة
          </Button>
          <p className="mt-1.5 text-[11px] text-muted-foreground">ده اللي بيوجّه شراءك الجاي: نجيب اللي العميل بيسأل عليه.</p>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        {SAMPLE_TOUR_STEPS.map((step, i) => (
          <div key={step.key} className={`flex items-start gap-2.5 rounded-2xl border p-3 ${done[step.key] ? 'border-[#bbe6c9] bg-[#e8f7ee]/60' : 'bg-card'}`}>
            <input type="checkbox" className="mt-0.5 size-5 accent-[#0f766e]" checked={Boolean(done[step.key])} onChange={e => toggle(step.key, e.target.checked)} aria-label={step.title} />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-black">{i + 1}. {step.title}</div>
              <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{step.hint}</p>
              <button type="button" className="mt-1 text-[11px] font-black text-[#0b2a5b] underline-offset-2 hover:underline" onClick={() => setSection(step.section as SectionKey)}>
                افتح الشاشة الحقيقية
              </button>
            </div>
            {done[step.key] && <CheckCircle2 className="size-5 shrink-0 text-[#15803d]" />}
          </div>
        ))}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
async function patchVariant(products: any[], productId: string, variantId: string, patch: Record<string, unknown>) {
  const product = products.find(p => p.id === productId)
  if (!product) throw new Error('المنتج مش ظاهر — حدّث الصفحة')
  const variants = (product.variants || []).map((v: any) => ({
    id: v.id, sku: v.sku, barcode: v.barcode || '', size: v.size, color: v.color,
    material: v.material ?? null, costPrice: Number(v.costPrice ?? v.cost_price ?? 0),
    sellPrice: Number(v.sellPrice ?? v.sell_price ?? 0),
    minQuantity: Number(v.minQuantity ?? v.min_quantity ?? 5),
    reorderQty: Number(v.reorderQty ?? v.reorder_qty ?? 10),
    baseUnit: v.baseUnit || 'piece', purchaseUnit: v.purchaseUnit || 'piece',
    purchaseUnitFactor: Number(v.purchaseUnitFactor || 1),
    saleUnit: v.saleUnit || 'piece', saleUnitFactor: Number(v.saleUnitFactor || 1),
    quarterDozenPrice: v.quarterDozenPrice ?? null,
    halfDozenPrice: v.halfDozenPrice ?? null,
    dozenPrice: v.dozenPrice ?? null,
    ...(v.id === variantId ? patch : {}),
  }))
  const r = await fetch(`/api/products/${productId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: product.name,
      categoryId: product.categoryId || product.category_id || product.category?.id,
      brandId: product.brandId || product.brand_id || product.brand?.id || undefined,
      variants,
    }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || 'تعذر تنفيذ الإصلاح')
}

function HealthChecks({ products, customers }: { products: any[]; customers: any[] }) {
  const qc = useQueryClient()
  const setSection = useAppStore(s => s.setSection)
  const [busyId, setBusyId] = useState('')
  const issues = useMemo(() => dataHealthChecks(products, customers), [products, customers])
  const counts = {
    high: issues.filter(i => i.severity === 'high').length,
    medium: issues.filter(i => i.severity === 'medium').length,
    low: issues.filter(i => i.severity === 'low').length,
  }

  async function fix(issue: HealthIssue) {
    if (issue.fix === 'open-products') { setSection('products'); return }
    if (issue.fix === 'open-customers') { setSection('customers'); return }
    if (!issue.productId || !issue.variantId) return
    setBusyId(issue.id)
    try {
      if (issue.fix === 'suggest-sell-price' && issue.suggestedSellPrice) {
        await patchVariant(products, issue.productId, issue.variantId, { sellPrice: issue.suggestedSellPrice })
        toast.success(`اتظبط سعر البيع لـ ${formatEGP(issue.suggestedSellPrice)} ج.م`)
      } else if (issue.fix === 'regenerate-barcode') {
        await patchVariant(products, issue.productId, issue.variantId, { barcode: '' })
        toast.success('اتولد باركود داخلي جديد للصنف')
      }
      qc.invalidateQueries({ queryKey: ['products'] })
      qc.invalidateQueries({ queryKey: ['print-products'] })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر تنفيذ الإصلاح')
    } finally { setBusyId('') }
  }

  if (!issues.length) {
    return (
      <div className="rounded-2xl border border-[#bbe6c9] bg-[#e8f7ee] p-4 text-sm font-black text-[#15803d]">
        <ShieldCheck className="me-1.5 inline size-5" /> مفيش مشاكل بيانات ظاهرة: باركودات وأسعار وهوامش وأرقام عملاء سليمة على قد الفحوص دي.
      </div>
    )
  }
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <StateBadge state="needs-approval" label={`${counts.high} مهم`} />
        <StateBadge state="unknown" label={`${counts.medium} متوسط`} />
        <StateBadge state="unknown" label={`${counts.low} ملحوظة`} />
        <span className="text-[11px] font-bold text-muted-foreground">فحوص حتمية على بياناتك الحقيقية — الإصلاح بضغطة بعد ما تشوفه، ومفيش حاجة بتتغير لوحدها.</span>
      </div>
      {issues.slice(0, 30).map(issue => (
        <div key={issue.id} className="flex flex-wrap items-center gap-2 rounded-2xl border bg-card p-3">
          <span className={`size-2.5 shrink-0 rounded-full ${issue.severity === 'high' ? 'bg-red-500' : issue.severity === 'medium' ? 'bg-amber-500' : 'bg-slate-400'}`} />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-black">{issue.title}</div>
            <p className="text-[11px] leading-4 text-muted-foreground">{issue.detail}</p>
          </div>
          {issue.fixLabel && (
            <Button variant="outline" className="h-9 shrink-0 rounded-xl text-[11px] font-black" disabled={busyId === issue.id} onClick={() => void fix(issue)}>
              {busyId === issue.id ? 'جارٍ الإصلاح…' : issue.fixLabel}
            </Button>
          )}
        </div>
      ))}
      {issues.length > 30 && <p className="text-[11px] font-bold text-muted-foreground">وفيه {issues.length - 30} ملحوظة كمان — صلّح اللي فوق وارجع، القائمة هتتحدث.</p>}
    </div>
  )
}

// ---------------------------------------------------------------------------
function PriceImpactTool({ products }: { products: any[] }) {
  const qc = useQueryClient()
  const variants = useMemo(() => products.flatMap((p: any) =>
    (p.variants || []).map((v: any) => ({
      productId: p.id, variantId: v.id,
      label: `${p.name}${v.size ? ` · ${v.size}` : ''}${v.color ? ` · ${v.color}` : ''}`,
      cost: Number(v.costPrice ?? v.cost_price ?? 0),
      sell: Number(v.sellPrice ?? v.sell_price ?? 0),
      qty: Number(v.quantity ?? 0),
      quarter: v.quarterDozenPrice ?? null, half: v.halfDozenPrice ?? null, dozen: v.dozenPrice ?? null,
    }))), [products])
  const [selectedId, setSelectedId] = useState('')
  const selected = variants.find(v => v.variantId === selectedId) || variants[0]
  const [newSell, setNewSell] = useState('')
  const [discount, setDiscount] = useState(20)
  const [busy, setBusy] = useState(false)
  const targetSell = newSell === '' ? (selected?.sell ?? 0) : Number(newSell) || 0
  const impact = selected ? priceImpact({
    costPrice: selected.cost, currentSellPrice: selected.sell, newSellPrice: targetSell,
    quantity: selected.qty, quarterDozenPrice: selected.quarter,
    halfDozenPrice: selected.half, dozenPrice: selected.dozen,
  }) : null
  const offer = selected ? offerPrice(selected.sell, discount) : 0
  const offerImpact = selected ? priceImpact({
    costPrice: selected.cost, currentSellPrice: selected.sell, newSellPrice: offer, quantity: selected.qty,
  }) : null

  async function apply() {
    if (!selected || busy || !(targetSell > 0)) return
    setBusy(true)
    try {
      await patchVariant(products, selected.productId, selected.variantId, {
        sellPrice: targetSell,
        quarterDozenPrice: impact?.scaledPackPrices.quarter ?? selected.quarter,
        halfDozenPrice: impact?.scaledPackPrices.half ?? selected.half,
        dozenPrice: impact?.scaledPackPrices.dozen ?? selected.dozen,
      })
      toast.success(`اتغير سعر «${selected.label}» لـ ${formatEGP(targetSell)} ج.م — اطبع ${impact?.labelsToReprint ?? 0} ملصق جديد`)
      setNewSell('')
      qc.invalidateQueries({ queryKey: ['products'] })
      qc.invalidateQueries({ queryKey: ['print-products'] })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر تغيير السعر')
    } finally { setBusy(false) }
  }

  if (!variants.length) return <p className="rounded-2xl border bg-muted/30 p-4 text-sm font-bold text-muted-foreground">لسه مفيش منتجات — ابنِ الكتالوج الأول.</p>
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="text-[11px] font-black text-muted-foreground sm:col-span-2">الصنف
          <select value={selected?.variantId} onChange={e => { setSelectedId(e.target.value); setNewSell('') }} className="mt-1 h-11 w-full rounded-xl border bg-card px-2 text-sm font-bold">
            {variants.map(v => <option key={v.variantId} value={v.variantId}>{v.label} — بيع {formatEGP(v.sell)} · مخزون {v.qty}</option>)}
          </select>
        </label>
        <label className="text-[11px] font-black text-muted-foreground">سعر بيع جديد (ج.م)
          <Input type="number" min={0} value={newSell} placeholder={String(selected?.sell ?? '')} onChange={e => setNewSell(e.target.value)} className="mt-1 h-11 rounded-xl" />
        </label>
      </div>
      {selected && impact && (
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {[
            ['الهامش', `${impact.oldMarginPercent ?? '—'}% ← ${impact.newMarginPercent ?? '—'}%`],
            ['ربح القطعة', `${formatEGP(impact.marginPerPiece)} ج.م`],
            ['قيمة المخزون بالسعر الجديد', `${formatEGP(impact.stockRevenueNew)} ج.م`],
            ['ملصقات إعادة طباعة', `${impact.labelsToReprint} ملصق`],
          ].map(([label, value]) => (
            <div key={label} className="rounded-2xl border bg-card p-3">
              <div className="text-[10px] font-black text-muted-foreground">{label}</div>
              <div className="mt-1 text-base font-black">{value}</div>
            </div>
          ))}
        </div>
      )}
      {impact && impact.warnings.length > 0 && (
        <ul className="space-y-1 rounded-2xl border border-[#ffd9a0] bg-[#fff1d6] p-3 text-xs font-bold leading-5 text-[#92400e]">
          {impact.warnings.map(w => <li key={w}>• {w}</li>)}
          {(impact.scaledPackPrices.quarter || impact.scaledPackPrices.half || impact.scaledPackPrices.dozen) && (
            <li>• أسعار الدستة بعد التظبيط: ربع {formatEGP(impact.scaledPackPrices.quarter)} · نص {formatEGP(impact.scaledPackPrices.half)} · دستة {formatEGP(impact.scaledPackPrices.dozen)} ج.م</li>
          )}
        </ul>
      )}
      <div className="rounded-2xl border bg-muted/20 p-3">
        <div className="flex flex-wrap items-center gap-2 text-sm font-black">
          <BadgePercent className="size-4 text-[#0b2a5b]" /> محاكاة عرض من غير تنفيذ
          <label className="ms-auto flex items-center gap-1 text-[11px]">خصم
            <Input type="number" min={0} max={90} value={discount} onChange={e => setDiscount(Number(e.target.value) || 0)} className="h-9 w-20 rounded-xl text-xs" />%
          </label>
        </div>
        {selected && offerImpact && (
          <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
            سعر العرض <b className="text-foreground">{formatEGP(offer)} ج.م</b> بدل {formatEGP(selected.sell)} ·
            هامش {offerImpact.newMarginPercent ?? '—'}% · ربح القطعة {formatEGP(offerImpact.marginPerPiece)} ج.م ·
            لو المخزون كله اتباع بالعرض: {formatEGP(offerImpact.stockRevenueNew)} ج.م وربح {formatEGP(offerImpact.stockProfitNew)} ج.م.
            دي محاكاة بس — السعر الرسمي ما بيتغيرش.
          </p>
        )}
      </div>
      <Button className="h-12 w-full rounded-2xl bg-[#0f766e] font-black text-white hover:bg-[#115e59]" disabled={busy || !(targetSell > 0) || targetSell === selected?.sell} onClick={apply}>
        {busy ? 'جارٍ التطبيق…' : `اعتمد سعر ${formatEGP(targetSell)} ج.م على «${selected?.label}»`}
      </Button>
    </div>
  )
}

// ---------------------------------------------------------------------------
function MorningBriefTool({ sales, intelligence, suppliers, purchases, loadError }: { sales: any[]; intelligence: any; suppliers: any[]; purchases: any[]; loadError?: boolean }) {
  const setSection = useAppStore(s => s.setSection)
  const [termsDays, setTermsDays] = useState(() => Number(localStorage.getItem('kayan-supplier-terms-days') || 14))
  const dues = useMemo(() => suppliers.flatMap((s: any) => {
    const own = purchases.filter((p: any) =>
      p.supplierId === s.id || p.supplier_id === s.id || p.supplier?.id === s.id ||
      (p.supplier?.name && p.supplier.name === s.name))
    // Payments are fetched per supplier in the statement tab; here the open
    // balance per invoice is approximated from the invoice paid field so the
    // brief stays one screen. The full FIFO statement is in «كشف مورد».
    return own
      .filter((p: any) => (!p.status || p.status === 'completed')
        && Number(p.remaining ?? (Number(p.total || 0) - Number(p.returnedAmount || 0) - Number(p.paid || 0))) > 0)
      .map((p: any) => ({
        supplierName: String(s.name || ''),
        amount: Number(p.remaining ?? (Number(p.total || 0) - Number(p.returnedAmount || 0) - Number(p.paid || 0))),
        dueDate: p.dueDate ? String(p.dueDate).slice(0, 10)
          : addDaysISO(cairoDayOf(p.date || p.createdAt || p.created_at), termsDays),
      }))
  }), [suppliers, purchases, termsDays])
  const brief = useMemo(
    () => buildMorningBrief({ sales, intelligence, supplierDues: dues }),
    [sales, intelligence, dues],
  )

  if (loadError) {
    return <HonestNote>تعذر تحميل أرقام التنبيه الصباحي — مش هنعرض أصفار بدل أرقام حقيقية. حدّث الصفحة وحاول تاني.</HonestNote>
  }
  return (
    <div className="space-y-3">
      <div className="rounded-3xl border border-[#cbd8ea] bg-[#eef3fb] p-4">
        <div className="flex items-center gap-2 text-sm font-black text-[#0b2a5b]"><Sunrise className="size-5" /> صباح الخير — ملخص محلك{brief.branchName ? ` (فرع ${brief.branchName})` : ''}</div>
        <p className="mt-1 text-base font-black leading-7">{brief.headline}</p>
        <label className="mt-2 flex items-center gap-2 text-[11px] font-black text-muted-foreground">
          مهلة سداد الموردين
          <select
            value={termsDays}
            onChange={e => { setTermsDays(Number(e.target.value)); localStorage.setItem('kayan-supplier-terms-days', e.target.value) }}
            className="h-9 rounded-xl border bg-card px-2 text-xs font-black"
          >
            {[0, 7, 14, 30].map(d => <option key={d} value={d}>{d === 0 ? 'عند الاستلام' : `${d} يوم`}</option>)}
          </select>
        </label>
      </div>
      <div className="grid gap-2 md:grid-cols-2">
        <BriefList title={`قرب ينفد${brief.lowStockTotal > brief.lowStock.length ? ` (${brief.lowStockTotal})` : ''}`} empty="مفيش أصناف قربت تنفد." rows={brief.lowStock.map(x => [`${x.name}`, `${x.quantity} قطعة${x.coverageDays != null ? ` · تكفي ${x.coverageDays} يوم` : ''}`])} />
        <BriefList title="عملاء سألوا — اشتري اللي بيطلبوه" empty="مفيش طلبات مسجلة." rows={brief.requested.map(x => [x.query, `${x.requests} مرة${x.customers.find(c => c.phone) ? ` · ${x.customers.find(c => c.phone)!.phone}` : ''}`])} />
        <BriefList title={`واقف — ما تعيدش شراه${brief.stagnantTotal > brief.stagnant.length ? ` (${brief.stagnantTotal})` : ''}`} empty="مفيش مخزون واقف ظاهر." rows={brief.stagnant.map(x => [x.name, `${x.quantity} قطعة · ${formatEGP(x.tiedValue)} ج.م محبوسة`])} />
        <BriefList title="اقتراح إعادة شراء" empty="مفيش اقتراحات شراء دلوقتي." rows={brief.reorderSuppliers.map(x => [x.supplierName, `${x.items} صنف · حوالي ${formatEGP(x.estimatedCost)} ج.م`])} />
      </div>
      {brief.supplierDueSoon.length > 0 && (
        <div className="rounded-2xl border border-[#ffd9a0] bg-[#fff1d6] p-3">
          <div className="flex items-center gap-2 text-sm font-black text-[#92400e]"><CalendarClock className="size-4" /> مستحقات موردين قريبة أو متأخرة</div>
          <div className="mt-2 space-y-1">
            {brief.supplierDueSoon.map((d, i) => (
              <div key={i} className="flex justify-between text-xs font-bold">
                <span>{d.supplierName}</span>
                <span>{formatEGP(d.amount)} ج.م · {d.overdue ? 'متأخرة من' : 'تستحق'} {d.dueDate}</span>
              </div>
            ))}
          </div>
          <button type="button" className="mt-2 text-[11px] font-black text-[#0b2a5b] underline-offset-2 hover:underline" onClick={() => setSection('suppliers')}>
            افتح الموردين للسداد
          </button>
        </div>
      )}
      {!intelligence && <HonestNote>ذكاء المحل مش متاح للحساب ده، فالملخص معروض من المبيعات والمستحقات بس.</HonestNote>}
    </div>
  )
}

function BriefList({ title, rows, empty }: { title: string; rows: Array<[string, string]>; empty: string }) {
  return (
    <div className="rounded-2xl border bg-card p-3">
      <div className="text-sm font-black">{title}</div>
      <div className="mt-2 space-y-1.5">
        {rows.length ? rows.map(([a, b], i) => (
          <div key={i} className="flex items-center justify-between gap-2 rounded-xl bg-muted/60 px-2.5 py-1.5 text-xs">
            <span className="min-w-0 truncate font-bold">{a}</span><b className="shrink-0">{b}</b>
          </div>
        )) : <p className="text-xs text-muted-foreground">{empty}</p>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
const SEGMENTS: Array<{ key: SegmentKind; label: string }> = [
  { key: 'inactive30', label: 'غايب 30 يوم+' },
  { key: 'inactive60', label: 'غايب 60 يوم+' },
  { key: 'inactive90', label: 'غايب 90 يوم+' },
  { key: 'highSpend', label: 'أعلى إنفاقًا' },
  { key: 'hasBalance', label: 'عليه رصيد' },
  { key: 'allConsented', label: 'كل الموافقين' },
]

function WhatsappTool({ customers, storeName }: { customers: any[]; storeName: string }) {
  const [segment, setSegment] = useState<SegmentKind>('inactive60')
  const [minSpend, setMinSpend] = useState(1000)
  const [template, setTemplate] = useState('أهلًا {name} 👋 وحشتنا في {store}. وصل جديد يستاهل تشوفه، ولو محتاج مقاس معين قولنا ونجهزهولك.')
  const [confirmed, setConfirmed] = useState(false)
  const [savedAt, setSavedAt] = useState('')
  const audience = useMemo(
    () => whatsappSegment(customers, segment, { minSpend }),
    [customers, segment, minSpend],
  )
  const queue = audience.map(customer => ({ customer, message: renderWhatsappTemplate(template, customer, storeName) }))

  function saveQueue() {
    const record = { savedAt: new Date().toISOString(), segment, template, rows: queue.map(q => ({ name: q.customer.name, phone: q.customer.phone, message: q.message, status: 'draft-not-sent' })) }
    try { localStorage.setItem('kayan-whatsapp-draft-queue', JSON.stringify(record)) } catch { /* ignore */ }
    setSavedAt(new Date().toLocaleTimeString('ar-EG'))
    toast.success(`اتحفظت مسودة ${queue.length} رسالة — لسه ما اتبعتش حاجة`)
  }

  return (
    <div className="space-y-3">
      <HonestNote>
        دي مسودات بس — مفيش إرسال فعلي من هنا. الشريحة بتضم بس العملاء الموافقين على العروض واللي رقمهم سليم، عشان رقم المحل ما يتعرضش للحظر. الإرسال الحقيقي محتاج قوالب واتساب رسمية معتمدة وحساب أعمال.
      </HonestNote>
      <div className="flex flex-wrap gap-1.5">
        {SEGMENTS.map(s => (
          <button key={s.key} type="button" onClick={() => setSegment(s.key)}
            className={`rounded-full border px-3 py-2 text-[11px] font-black ${segment === s.key ? 'border-[#0f766e] bg-[#0f766e] text-white' : 'bg-card text-muted-foreground'}`}>
            {s.label}
          </button>
        ))}
        {segment === 'highSpend' && (
          <label className="flex items-center gap-1 text-[11px] font-black">إنفاق من
            <Input type="number" min={0} value={minSpend} onChange={e => setMinSpend(Number(e.target.value) || 0)} className="h-9 w-24 rounded-xl text-xs" /> ج.م
          </label>
        )}
      </div>
      <Textarea value={template} onChange={e => setTemplate(e.target.value)} rows={3} className="rounded-2xl text-sm" aria-label="نص رسالة الواتساب" />
      <p className="text-[11px] text-muted-foreground">استخدم {'{name}'} لاسم العميل و{'{store}'} لاسم المحل. مثال: {queue[0]?.message || '—'}</p>
      <div className="rounded-2xl border bg-card p-3">
        <div className="text-sm font-black">الشريحة: {audience.length} عميل موافق (من {customers.length} عميل في القاعدة كلها — أرقام موبايل سليمة بس ومن غير تكرار)</div>
        <div className="mt-2 max-h-44 space-y-1.5 overflow-y-auto">
          {audience.slice(0, 30).map(c => (
            <div key={c.id} className="flex items-center justify-between gap-2 rounded-xl bg-muted/60 px-2.5 py-1.5 text-xs">
              <span className="min-w-0 truncate font-bold">{c.name}</span>
              <span className="shrink-0 text-muted-foreground" dir="ltr">{c.phone}</span>
              <span className="shrink-0 font-black">{formatEGP(c.totalPurchases)} ج.م</span>
            </div>
          ))}
          {!audience.length && <p className="text-xs text-muted-foreground">مفيش عملاء موافقين في الشريحة دي. الموافقة بتتسجل من شاشة العملاء أو عند البيع.</p>}
        </div>
      </div>
      <label className="flex cursor-pointer items-start gap-2 rounded-2xl border bg-card p-3 text-xs font-bold leading-5">
        <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-[#0f766e]" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
        <span>أنا مراجع الشريحة والنص، وفاهم إن دي مسودة لم تُرسل، وإن الإرسال الفعلي لازم يكون بقوالب رسمية وبموافقة العملاء.</span>
      </label>
      <div className="grid gap-2 sm:grid-cols-2">
        <Button variant="outline" className="h-11 rounded-2xl text-xs font-black" disabled={!confirmed || !queue.length} onClick={saveQueue}>
          احفظ المسودة{savedAt ? ` (آخر حفظ ${savedAt})` : ''}
        </Button>
        <Button variant="outline" className="h-11 rounded-2xl text-xs font-black" disabled={!confirmed || !queue.length}
          onClick={() => downloadText(whatsappQueueCsv(queue), 'kayan-whatsapp-draft-queue.csv')}>
          <Download className="me-1.5 size-4" /> نزّل قائمة المسودات CSV
        </Button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
function SupplierTool({ suppliers, purchases }: { suppliers: any[]; purchases: any[] }) {
  const [supplierId, setSupplierId] = useState('')
  const [termsDays, setTermsDays] = useState(() => Number(localStorage.getItem('kayan-supplier-terms-days') || 14))
  const supplier = suppliers.find((s: any) => s.id === supplierId) || suppliers[0]
  const payments = useQuery({
    queryKey: ['supplier-payments', supplier?.id],
    queryFn: () => fetchJson(`/api/supplier-payments?supplierId=${encodeURIComponent(supplier.id)}`).then(itemsOf),
    enabled: Boolean(supplier?.id), retry: false,
  })
  const ownPurchases = useMemo(() => purchases.filter((p: any) =>
    supplier && (p.supplierId === supplier.id || p.supplier_id === supplier.id ||
      p.supplier?.id === supplier.id || (p.supplier?.name && p.supplier.name === supplier.name))),
  [purchases, supplier])
  const statement = useMemo(() => buildSupplierStatement({
    purchases: ownPurchases, payments: payments.data ?? [], termsDays,
  }), [ownPurchases, payments.data, termsDays])

  function printStatement() {
    if (!supplier) return
    // Every interpolated value is escaped: supplier names and movement
    // labels are user-entered text, and this HTML is document.write'n into
    // a same-origin window — unescaped it was stored XSS (report 2026-12-23).
    const rows = statement.entries.map(e => `<tr><td>${escapeHtml(e.date)}</td><td>${escapeHtml(e.label)}</td><td>${e.debit || ''}</td><td>${e.credit || ''}</td><td><b>${e.balance}</b></td></tr>`).join('')
    const win = window.open('', '_blank', 'width=820,height=900')
    if (!win) { toast.error('المتصفح منع نافذة الطباعة'); return }
    win.document.write(`<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>كشف حساب ${escapeHtml(supplier.name)}</title><style>body{font-family:Arial;padding:24px}table{width:100%;border-collapse:collapse}th,td{border-bottom:1px solid #ddd;padding:8px;text-align:right;font-size:13px}th{background:#f4f4f4}</style></head><body><h2>كشف حساب مورد: ${escapeHtml(supplier.name)}</h2><p>إجمالي الشراء ${statement.totalPurchases} · المدفوع ${statement.totalPaid} · الرصيد المستحق <b>${statement.balance} ج.م</b></p><table><thead><tr><th>التاريخ</th><th>الحركة</th><th>مدين</th><th>دائن</th><th>الرصيد</th></tr></thead><tbody>${rows}</tbody></table></body></html>`)
    win.document.close()
    // Print from the opener: an inline <script> in the written document is
    // blocked by CSP script-src 'self'.
    win.focus(); win.print()
  }

  if (!suppliers.length) return <p className="rounded-2xl border bg-muted/30 p-4 text-sm font-bold text-muted-foreground">لسه مفيش موردين مسجلين.</p>
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="text-[11px] font-black text-muted-foreground sm:col-span-2">المورد
          <select value={supplier?.id} onChange={e => setSupplierId(e.target.value)} className="mt-1 h-11 w-full rounded-xl border bg-card px-2 text-sm font-bold">
            {suppliers.map((s: any) => <option key={s.id} value={s.id}>{s.name} — مستحق {formatEGP(s.balance)} ج.م</option>)}
          </select>
        </label>
        <label className="text-[11px] font-black text-muted-foreground">مهلة السداد
          <select value={termsDays} onChange={e => { setTermsDays(Number(e.target.value)); localStorage.setItem('kayan-supplier-terms-days', e.target.value) }} className="mt-1 h-11 w-full rounded-xl border bg-card px-2 text-sm font-bold">
            {[0, 7, 14, 30].map(d => <option key={d} value={d}>{d === 0 ? 'عند الاستلام' : `${d} يوم من الفاتورة`}</option>)}
          </select>
        </label>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {[
          ['إجمالي الشراء', statement.totalPurchases],
          ['المدفوع', statement.totalPaid],
          ['المستحق', statement.balance],
        ].map(([label, value]) => (
          <div key={label as string} className="rounded-2xl border bg-card p-3 text-center">
            <div className="text-[10px] font-black text-muted-foreground">{label}</div>
            <div className="mt-1 text-base font-black">{formatEGP(value as number)} ج.م</div>
          </div>
        ))}
      </div>
      {statement.openInvoices.length > 0 && (
        <div className="space-y-1.5">
          {statement.openInvoices.map(inv => (
            <div key={inv.invoiceNo} className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl border p-3 text-xs font-bold ${inv.overdue ? 'border-red-200 bg-red-50 text-red-800' : inv.dueInDays <= 7 ? 'border-[#ffd9a0] bg-[#fff1d6] text-[#92400e]' : 'bg-card'}`}>
              <span>فاتورة {inv.invoiceNo} · {inv.date}</span>
              <span>متبقي {formatEGP(inv.remaining)} ج.م</span>
              <span>{inv.overdue ? `متأخرة ${Math.abs(inv.dueInDays)} يوم` : inv.dueInDays === 0 ? 'تستحق النهاردة' : `تستحق بعد ${inv.dueInDays} يوم (${inv.dueDate})`}</span>
            </div>
          ))}
        </div>
      )}
      <div className="max-h-80 overflow-y-auto rounded-2xl border">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-muted">
            <tr>{['التاريخ', 'الحركة', 'مدين', 'دائن', 'الرصيد'].map(h => <th key={h} className="p-2 text-right font-black">{h}</th>)}</tr>
          </thead>
          <tbody>
            {statement.entries.map((e, i) => (
              <tr key={i} className="border-t">
                <td className="p-2 whitespace-nowrap">{e.date}</td>
                <td className="p-2 font-bold">{e.label}{e.dueDate ? <span className="block text-[10px] font-bold text-muted-foreground">استحقاق {e.dueDate}</span> : null}</td>
                <td className="p-2">{e.debit ? formatEGP(e.debit) : '—'}</td>
                <td className="p-2">{e.credit ? formatEGP(e.credit) : '—'}</td>
                <td className="p-2 font-black">{formatEGP(e.balance)}</td>
              </tr>
            ))}
            {!statement.entries.length && <tr><td colSpan={5} className="p-4 text-center text-muted-foreground">مفيش حركات مسجلة للمورد ده.</td></tr>}
          </tbody>
        </table>
      </div>
      <Button variant="outline" className="h-11 w-full rounded-2xl text-xs font-black" onClick={printStatement}>
        <ReceiptText className="me-1.5 size-4" /> اطبع كشف الحساب
      </Button>
      <p className="text-[11px] leading-4 text-muted-foreground">
        الاستحقاق بيتحسب من تاريخ الفاتورة + مهلة السداد، والدفعات بتتسدد على أقدم فاتورة الأول. لو اتفاقك مع المورد مختلف، غيّر المهلة.
      </p>
    </div>
  )
}
