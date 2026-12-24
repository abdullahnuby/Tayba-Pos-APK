'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Search, ClipboardCheck, Package, RotateCcw, AlertTriangle, Barcode, Camera,
  Plus, Minus, Undo2, Trash2, ScanBarcode, CircleAlert,
} from 'lucide-react'
import { toast } from 'sonner'
import { openNumericPad } from '@/components/numeric-pad'
import { BarcodeScannerDialog } from '@/components/sections/sales/BarcodeScannerDialog'
import {
  decrementCount, effectiveActuals, findVariantsByCode, incrementCount,
  removeCount, stocktakeApprovalItems, summarizeStocktake, type CountMap,
} from '@/lib/barcode-stocktake'
import { normalizeBarcodeCode } from '@/lib/barcode-scan'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { getSelectedBranchId } from '@/components/sellable/use-branches'

interface Variant { id:string; sku:string; barcode?:string|null; size:string|null; color:string|null; quantity:number; costPrice?:number; minQuantity?:number; product?:{name:string} }
interface Category { id:string; name:string }
interface Product { id:string; name:string; categoryId?:string; category?:{id:string;name:string}; variants:Variant[] }

const SESSION_KEY = 'kayan-barcode-stocktake-v1'

export function StockAdjustmentsSection() {
  const qc = useQueryClient()
  const [mode, setMode] = useState<'stocktake'|'opening'>('stocktake')
  const [warehouseId, setWarehouseId] = useState('')
  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [diffOnly, setDiffOnly] = useState(false)
  const [countedOnly, setCountedOnly] = useState(false)
  const [lowOnly, setLowOnly] = useState(false)
  const [actual, setActual] = useState<Record<string,string>>({})
  const [reason, setReason] = useState('')
  // Barcode count session: variantId -> pieces physically counted.
  // A variant absent here was not counted and is never touched on approval.
  const [scanned, setScanned] = useState<CountMap>({})
  const [unknownCodes, setUnknownCodes] = useState<Record<string,number>>({})
  const [scanHistory, setScanHistory] = useState<string[]>([])
  const [lastScanId, setLastScanId] = useState<string|null>(null)
  const [scannerOpen, setScannerOpen] = useState(false)
  const [readerCode, setReaderCode] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pendingScanIds, setPendingScanIds] = useState<string[]>([])
  const [clearOpen, setClearOpen] = useState(false)
  const readerRef = useRef<HTMLInputElement>(null)
  const audioRef = useRef<AudioContext|null>(null)
  const loadedSessionKeyRef = useRef('')
  const [selectedBranchId, setSelectedBranchId] = useState(() => getSelectedBranchId())
  useEffect(() => {
    const on = (e: Event) => setSelectedBranchId((e as CustomEvent<string>).detail || '')
    window.addEventListener('kayan-selected-branch-changed', on)
    return () => window.removeEventListener('kayan-selected-branch-changed', on)
  }, [])

  const { data: warehousesData } = useQuery<{items:Array<{id:string;name:string;active:boolean}>}>({ queryKey:['warehouses'], queryFn: async () => { const r = await fetch('/api/warehouses'); return r.ok ? r.json() : { items: [] } } })
  const warehouseOptions = (warehousesData?.items ?? []).filter(w => w.active)
  const effectiveWarehouseId = warehouseId || warehouseOptions[0]?.id || ''
  const { data, isLoading } = useQuery<{items:Product[];total:number}>({ queryKey:['products-stocktake', effectiveWarehouseId], enabled: !!effectiveWarehouseId, queryFn: async () => { const { fetchAllPages } = await import('@/lib/pagination'); return fetchAllPages<Product>(`/api/products?warehouseId=${effectiveWarehouseId}`, { pageSize: 500 }) } })
  const { data: categories = [] } = useQuery<Category[]>({ queryKey:['categories'], queryFn: async () => { const j = await (await fetch('/api/categories')).json().catch(() => []); return Array.isArray(j) ? j : (Array.isArray(j?.items) ? j.items : []) } })
  // The count session is stored per EFFECTIVE branch — the branch picked
  // in the header switcher (which scopes the stock API calls), falling
  // back to the user's home branch — so a count started in one branch can
  // never be approved against another branch's stock. Switching branch
  // mid-session loads that branch's saved count instead of carrying the
  // previous branch's counts over.
  const { data: me } = useQuery<{user?:{branch_id?:string; branchId?:string}}>({ queryKey:['auth-me-stocktake'], queryFn: async () => { const r = await fetch('/api/auth/me'); return r.ok ? r.json() : {} } })
  const branchKey = (/^[0-9a-f-]{36}$/i.test(selectedBranchId) ? selectedBranchId : '')
    || me?.user?.branch_id || me?.user?.branchId || (me ? 'local' : '')
  const sessionKey = branchKey && effectiveWarehouseId ? `${SESSION_KEY}:${branchKey}:${effectiveWarehouseId}` : ''

  useEffect(() => {
    if (!sessionKey || loadedSessionKeyRef.current === sessionKey) return
    loadedSessionKeyRef.current = sessionKey
    setActual({}); setScanHistory([]); setLastScanId(null); setPendingScanIds([])
    try {
      const raw = localStorage.getItem(sessionKey)
      const saved = raw ? JSON.parse(raw) as { scanned?: CountMap; unknownCodes?: Record<string,number> } : null
      setScanned(saved?.scanned || {})
      setUnknownCodes(saved?.unknownCodes || {})
      if (saved?.scanned && Object.keys(saved.scanned).length)
        toast.success('رجعنا جلسة عدّ الباركود المحفوظة لفرعك الحالي')
    } catch {
      setScanned({}); setUnknownCodes({})
      /* a broken saved session must not block the page */
    }
  }, [sessionKey])

  useEffect(() => {
    if (!sessionKey || loadedSessionKeyRef.current !== sessionKey) return
    try {
      if (Object.keys(scanned).length || Object.keys(unknownCodes).length)
        localStorage.setItem(sessionKey, JSON.stringify({ scanned, unknownCodes, savedAt: new Date().toISOString() }))
      else localStorage.removeItem(sessionKey)
    } catch { /* storage full/blocked: counting still works in memory */ }
  }, [scanned, unknownCodes, sessionKey])

  const products = (Array.isArray(data?.items) ? data.items : []).map(p => ({ ...p, variants: Array.isArray(p.variants) ? p.variants : [] }))
  const variants = useMemo(() => products.flatMap(p => p.variants.map(v => ({ ...v, productName: p.name, categoryId: p.categoryId || p.category?.id || '', categoryName: p.category?.name || 'بدون تصنيف' }))), [products])
  const effective = useMemo(() => effectiveActuals(actual, scanned), [actual, scanned])
  const summary = useMemo(() => summarizeStocktake(variants, effective), [variants, effective])
  const scannedPieces = Object.values(scanned).reduce((s, n) => s + n, 0)
  const unknownTotal = Object.values(unknownCodes).reduce((s, n) => s + n, 0)

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return variants.filter(v => {
      if (categoryFilter !== 'all' && v.categoryId !== categoryFilter) return false
      if (lowOnly && !(v.minQuantity !== undefined && v.quantity <= v.minQuantity)) return false
      const counted = effective[v.id] !== undefined
      if (countedOnly && !counted) return false
      if (diffOnly && !(counted && effective[v.id] !== v.quantity)) return false
      return !q || v.productName.toLowerCase().includes(q) || v.sku.toLowerCase().includes(q) || (v.size || '').toLowerCase().includes(q) || (v.color || '').toLowerCase().includes(q) || String(v.barcode || '').includes(q)
    })
  }, [variants, search, categoryFilter, diffOnly, countedOnly, lowOnly, effective])

  const changed = variants.filter(v => effective[v.id] !== undefined && effective[v.id] !== v.quantity)
  const costImpact = changed.reduce((sum, v) => sum + (effective[v.id] - v.quantity) * (v.costPrice || 0), 0)

  const mutation = useMutation({
    mutationFn: async () => {
      const items = stocktakeApprovalItems(variants, effective, mode, reason)
      const r = await fetch('/api/stock-adjustments', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ bulk:true, mode, warehouseId: effectiveWarehouseId || undefined, items }) })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'فشل اعتماد الجرد')
      return j
    },
    onSuccess: (j) => {
      qc.invalidateQueries({ queryKey:['products-stocktake'] })
      qc.invalidateQueries({ queryKey:['products'] })
      toast.success(`تم اعتماد ${j.applied ?? changed.length} صنف`)
      setActual({}); setScanned({}); setUnknownCodes({}); setScanHistory([]); setLastScanId(null); setReason(''); setConfirmOpen(false)
    },
    onError: (e: Error) => { setConfirmOpen(false); toast.error(e.message) },
  })

  function beep(ok: boolean) {
    try {
      audioRef.current ??= new AudioContext()
      const ctx = audioRef.current
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.frequency.value = ok ? 880 : 220
      gain.gain.value = 0.08
      osc.connect(gain); gain.connect(ctx.destination)
      osc.start(); osc.stop(ctx.currentTime + (ok ? 0.07 : 0.16))
    } catch { /* sound is feedback only */ }
  }

  function countVariant(variantId: string) {
    setScanned(x => incrementCount(x, variantId))
    setScanHistory(x => [...x, variantId])
    setLastScanId(variantId)
    beep(true)
  }

  function handleScan(rawCode: string): boolean {
    const code = normalizeBarcodeCode(rawCode)
    if (!code) return false
    const matches = findVariantsByCode(variants, code)
    const found = matches[0]
    if (!found) {
      setUnknownCodes(x => ({ ...x, [code]: (x[code] || 0) + 1 }))
      beep(false)
      try { navigator.vibrate?.([60, 40, 60]) } catch { /* ignore */ }
      toast.error(`اتقرأ الباركود ${code} بس مش موجود في منتجات الفرع — ما اتعدّش`)
      return false
    }
    if (matches.length > 1) {
      // Shared factory barcode: never credit the first size — the counter
      // picks the size/color of the piece in hand.
      setPendingScanIds(matches.map(m => m.id))
      setScannerOpen(false)
      beep(true)
      return true
    }
    countVariant(found.id)
    return true
  }

  function undoLastScan() {
    const id = scanHistory[scanHistory.length - 1]
    if (!id) return
    setScanHistory(x => x.slice(0, -1))
    setScanned(x => decrementCount(x, id, true))
    setLastScanId(scanHistory[scanHistory.length - 2] ?? null)
  }

  function fill() {
    // Fill book quantities only where nothing was scanned, so a barcode
    // session is never overwritten by the fill.
    const next: Record<string,string> = { ...actual }
    for (const v of variants) if (scanned[v.id] === undefined) next[v.id] = String(v.quantity)
    setActual(next)
    toast.success(scannedPieces ? 'اتعبّى الدفتري للي ما اتعدّش بالباركود — عدّ الباركود زي ما هو' : 'تم تعبئة الرصيد الدفتري — عدّل الفروقات فقط')
  }

  function clearAll() {
    setActual({}); setScanned({}); setUnknownCodes({}); setScanHistory([]); setLastScanId(null); setClearOpen(false)
  }

  function editActual(v: (typeof variants)[number]) {
    const raw = effective[v.id] === undefined ? '' : String(effective[v.id])
    openNumericPad({
      value: raw,
      title: `الجرد الفعلي — ${v.productName}`,
      min: 0,
      onCommit: val => {
        // Typing a value deliberately overrides the scanned count.
        setScanned(x => removeCount(x, v.id))
        setActual(x => ({ ...x, [v.id]: val.replace(/\D/g, '') }))
      },
    })
  }

  function adjustActual(v: (typeof variants)[number], delta: number) {
    const next = Math.max(0, (effective[v.id] ?? 0) + delta)
    setScanned(x => removeCount(x, v.id))
    setActual(x => ({ ...x, [v.id]: String(next) }))
  }

  const lastVariant = lastScanId ? variants.find(v => v.id === lastScanId) : undefined

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      {warehouseOptions.length > 1 && (
        <Select value={effectiveWarehouseId} onValueChange={setWarehouseId}>
          <SelectTrigger className="h-11 w-full font-black sm:w-[220px]"><SelectValue placeholder="اختر المخزن" /></SelectTrigger>
          <SelectContent>{warehouseOptions.map(w => <SelectItem key={w.id} value={w.id}>مخزن {w.name}</SelectItem>)}</SelectContent>
        </Select>
      )}
      <div className="ms-auto flex gap-2">
        <Button variant={mode === 'stocktake' ? 'default' : 'outline'} onClick={() => setMode('stocktake')}><ClipboardCheck/> جرد جديد</Button>
        <Button variant={mode === 'opening' ? 'default' : 'outline'} onClick={() => setMode('opening')}>رصيد افتتاحي</Button>
      </div>
    </div>

    <Card className="border-primary/30">
      <CardContent className="space-y-3 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-lg font-black"><ScanBarcode className="size-5 text-primary"/> الجرد بالباركود</h3>
            <p className="text-xs font-bold leading-5 text-muted-foreground">
              امسح كل قطعة مرة واحدة بالكاميرا أو قارئ الباركود، والعدّ بيقارن بمخزون المخزن المختار بس، وباقي المخازن مش هتتلمس.
              الصنف اللي ما اتعدّش مش هيتلمس عند الاعتماد.
            </p>
          </div>
          <Button className="ms-auto h-12 px-5 text-base font-black" disabled={isLoading || !variants.length} onClick={() => setScannerOpen(true)}>
            <Camera className="size-5"/> مسح بالكاميرا
          </Button>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Barcode className="absolute right-3 top-1/2 size-5 -translate-y-1/2 text-muted-foreground"/>
            <Input
              ref={readerRef}
              className="h-12 pr-10 font-mono text-base font-bold"
              dir="ltr"
              value={readerCode}
              onChange={e => setReaderCode(e.target.value)}
              onKeyDown={e => {
                if (e.key !== 'Enter') return
                e.preventDefault()
                handleScan(readerCode)
                setReaderCode('')
                readerRef.current?.focus()
              }}
              placeholder="امسح أو اكتب الكود + Enter"
              autoComplete="off"
            />
          </div>
          <Button variant="outline" className="h-12 font-black" disabled={!readerCode.trim()} onClick={() => { handleScan(readerCode); setReaderCode(''); readerRef.current?.focus() }}>
            عدّها
          </Button>
          <Button variant="outline" className="h-12 font-black" disabled={!scanHistory.length} onClick={undoLastScan}>
            <Undo2 className="size-4"/> تراجع
          </Button>
        </div>

        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6 sm:gap-2">
          <div className="rounded-xl border p-2 text-center"><small className="text-[10px]">قطع اتعدّت</small><b className="block text-lg">{scannedPieces}</b></div>
          <div className="rounded-xl border p-2 text-center"><small className="text-[10px]">أصناف اتعدّت</small><b className="block text-lg">{summary.countedItems}<span className="text-sm font-normal text-muted-foreground">/{variants.length}</span></b></div>
          <div className="rounded-xl border p-2 text-center"><small className="text-[10px]">مطابق</small><b className="block text-lg text-[#15803d]">{summary.matchedItems}</b></div>
          <div className="rounded-xl border p-2 text-center"><small className="text-[10px]">بفروق</small><b className="block text-lg">{summary.changedItems}</b></div>
          <div className="rounded-xl border p-2 text-center"><small className="text-[10px]">لسه ما اتعدّش</small><b className="block text-lg">{summary.notCountedItems}</b></div>
          <div className="rounded-xl border p-2 text-center"><small className="text-[10px]">أكواد غريبة</small><b className={`block text-lg ${unknownTotal ? 'text-destructive' : ''}`}>{unknownTotal}</b></div>
        </div>

        {lastVariant && scanned[lastVariant.id] !== undefined && (
          <div className="flex flex-wrap items-center gap-2 rounded-2xl border bg-muted/40 p-2.5" aria-live="polite">
            <div className="min-w-0 flex-1">
              <div className="font-black leading-6">آخر قطعة: {lastVariant.productName}</div>
              <div className="text-xs font-bold text-muted-foreground">
                {lastVariant.size || 'عام'} · {lastVariant.color || 'عام'} · الدفتري {lastVariant.quantity} · اتعدّ {scanned[lastVariant.id]}
                {scanned[lastVariant.id] !== lastVariant.quantity && (
                  <span className={scanned[lastVariant.id] > lastVariant.quantity ? 'text-[#15803d]' : 'text-destructive'}>
                    {' '}({scanned[lastVariant.id] > lastVariant.quantity ? '+' : ''}{scanned[lastVariant.id] - lastVariant.quantity})
                  </span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <Button type="button" variant="outline" size="icon" className="size-11" aria-label="قطعة أقل" onClick={() => setScanned(x => decrementCount(x, lastVariant.id))}><Minus className="size-4"/></Button>
              <b className="min-w-10 text-center text-xl">{scanned[lastVariant.id]}</b>
              <Button type="button" variant="outline" size="icon" className="size-11" aria-label="قطعة زيادة" onClick={() => { setScanned(x => incrementCount(x, lastVariant.id)); setScanHistory(x => [...x, lastVariant.id]) }}><Plus className="size-4"/></Button>
              <Button type="button" variant="ghost" size="icon" className="size-11" aria-label="شيل الصنف من العدّ" onClick={() => { setScanned(x => removeCount(x, lastVariant.id)); setLastScanId(null) }}><Trash2 className="size-4 text-destructive"/></Button>
            </div>
          </div>
        )}

        {unknownTotal > 0 && (
          <div className="rounded-2xl border border-destructive/40 bg-destructive/5 p-2.5 text-sm">
            <div className="flex items-center gap-2 font-black text-destructive"><CircleAlert className="size-4"/> أكواد اتقرت ومش موجودة في المنتجات — ما اتعدّتش</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {Object.entries(unknownCodes).map(([code, n]) => (
                <Badge key={code} variant="outline" className="font-mono" dir="ltr">{code} × {n}</Badge>
              ))}
              <button type="button" className="text-xs font-black text-muted-foreground underline" onClick={() => setUnknownCodes({})}>تجاهلها</button>
            </div>
            <p className="mt-1 text-xs font-bold text-muted-foreground">لو الصنف موجود فعلًا، سجّله أو اربط الباركود ده بيه من المنتجات وبعدين امسحه تاني.</p>
          </div>
        )}

        {scannedPieces > 0 && (
          <p className="text-xs font-bold text-muted-foreground">جلسة العدّ محفوظة على الجهاز ده للفرع الحالي — لو الصفحة اتقفلت أو اتحدثت، العدّ هيرجع زي ما هو.</p>
        )}
      </CardContent>
    </Card>

    <Card><CardContent className="p-3 space-y-3">
      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-[220px] flex-1"><Search className="absolute right-3 top-3 size-5 text-muted-foreground"/><Input className="h-12 pr-10" value={search} onChange={e => setSearch(e.target.value)} placeholder="ابحث باسم الصنف أو SKU أو المقاس أو اللون"/></div>
        <Select value={categoryFilter} onValueChange={setCategoryFilter}><SelectTrigger className="h-12 w-full sm:w-[200px]"><SelectValue placeholder="كل التصنيفات"/></SelectTrigger><SelectContent><SelectItem value="all">كل التصنيفات</SelectItem>{categories.map(c => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}</SelectContent></Select>
        <button type="button" onClick={() => setCountedOnly(v => !v)} className={`flex h-12 items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 font-bold ${countedOnly ? 'border-primary bg-primary/10 text-primary' : 'bg-card'}`}><Barcode className="size-4"/> اللي اتعدّ بس</button>
        <button type="button" onClick={() => setLowOnly(v => !v)} className={`flex h-12 items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 font-bold ${lowOnly ? 'border-destructive bg-destructive/10 text-destructive' : 'bg-card'}`}><AlertTriangle className="size-4"/> منخفض فقط</button>
        <button type="button" onClick={() => setDiffOnly(v => !v)} className={`flex h-12 items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 font-bold ${diffOnly ? 'border-primary bg-primary/10 text-primary' : 'bg-card'}`}>الفروق فقط</button>
        <Button variant="outline" className="h-12" onClick={fill} disabled={!variants.length || isLoading}>تعبئة الدفتري</Button>
        <Button variant="ghost" className="h-12" onClick={() => setClearOpen(true)} disabled={!Object.keys(actual).length && !scannedPieces && !unknownTotal}><RotateCcw/> مسح</Button>
      </div>
      <div className="rounded-2xl border bg-muted/30 p-3">
        <div className="flex items-center justify-between gap-2 text-sm font-black"><span>تم جرد {summary.countedItems} من {variants.length}</span><span className="text-primary">{variants.length ? Math.round(summary.countedItems / variants.length * 100) : 0}%</span></div>
        <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-secondary"><div className="h-full rounded-full bg-primary transition-all" style={{width: `${variants.length ? summary.countedItems / variants.length * 100 : 0}%`}}/></div>
        <div className="mt-1.5 text-[11px] font-bold text-muted-foreground">متبقي {summary.notCountedItems} صنف لم يُجرد</div>
      </div>
      <div className="grid grid-cols-4 gap-1.5 sm:gap-2">
        <div className="rounded-xl border p-2"><small className="text-[10px]">المعروضة</small><b className="block text-lg">{rows.length}<span className="text-sm font-normal text-muted-foreground">/{variants.length}</span></b></div>
        <div className="rounded-xl border p-2"><small className="text-[10px]">تم جردها</small><b className="block text-lg">{summary.countedItems}</b><small className="text-muted-foreground">منها {summary.changedItems} بفروق</small></div>
        <div className="rounded-xl border p-2"><small className="text-[10px]">زيادات</small><b className="block text-lg text-[#15803d]">+{summary.increasePieces}</b></div>
        <div className="rounded-xl border p-2"><small className="text-[10px]">نواقص</small><b className="block text-lg text-destructive">-{summary.decreasePieces}</b></div>
      </div>
    </CardContent></Card>

    <Card className="overflow-hidden">
      <div className="kayan-stocktake-table">
        <div className="kayan-stocktake-head sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_52px_118px_86px] items-center gap-2 border-b bg-[#ede9fe] px-3 py-2.5 text-[11px] font-black text-muted-foreground lg:grid-cols-[minmax(0,2fr)_70px_150px_110px]">
          <div>المنتج</div><div className="text-center">الدفتري</div><div className="text-center">الفعلي</div><div className="text-center">الفرق</div>
        </div>
        <div className="max-h-[62dvh] overflow-y-auto divide-y divide-border/70">
          {isLoading ? <div className="p-8 text-center">جارٍ تحميل الأصناف...</div>
            : rows.length === 0 ? <div className="p-10 text-center text-muted-foreground"><Package className="mx-auto mb-2 size-8 opacity-50"/>لا توجد أصناف مطابقة للفلاتر</div>
            : rows.map(v => {
              const counted = effective[v.id]
              const diff = counted === undefined ? null : counted - v.quantity
              const low = v.minQuantity !== undefined && v.quantity <= v.minQuantity
              return <div key={v.id} className="kayan-stocktake-row grid grid-cols-[minmax(0,1fr)_52px_118px_86px] items-center gap-2 px-3 py-2.5 lg:grid-cols-[minmax(0,2fr)_70px_150px_110px]">
                <div className="min-w-0">
                  <div className="line-clamp-2 break-words text-[13px] font-black leading-5">{v.productName}</div>
                  <div className="truncate text-[10px] font-bold text-muted-foreground"><span dir="ltr">{v.sku}</span> · {v.size || 'عام'} · {v.color || 'عام'} · {v.categoryName}{low ? ' · منخفض' : ''}{scanned[v.id] !== undefined ? ' · باركود' : ''}</div>
                </div>
                <div className="text-center text-base font-black tabular-nums">{v.quantity}</div>
                <div className="flex items-center justify-center gap-1">
                  <button type="button" aria-label="إنقاص الفعلي" disabled={counted === undefined || counted <= 0} onClick={() => adjustActual(v,-1)} className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-secondary font-black disabled:opacity-40"><Minus className="size-4"/></button>
                  <button type="button" onClick={() => editActual(v)} className={`flex h-9 min-w-10 flex-1 items-center justify-center rounded-lg border px-1 text-sm font-black tabular-nums ${counted === undefined ? 'border-dashed text-[10px] text-primary' : 'bg-background'}`}>{counted === undefined ? 'اضغط للإدخال' : counted}</button>
                  <button type="button" aria-label="زيادة الفعلي" onClick={() => adjustActual(v,1)} className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-secondary font-black"><Plus className="size-4"/></button>
                </div>
                <div className="text-center">{diff === null ? <Badge variant="outline" className="whitespace-nowrap text-[10px]">لم يُجرد</Badge> : diff === 0 ? <Badge className="whitespace-nowrap bg-green-50 text-[10px] text-green-700 hover:bg-green-50">✓ مطابق 0</Badge> : diff > 0 ? <Badge className="whitespace-nowrap bg-amber-50 text-[10px] text-amber-700 hover:bg-amber-50">↑ زيادة +{diff}</Badge> : <Badge className="whitespace-nowrap bg-red-50 text-[10px] text-red-600 hover:bg-red-50">ناقص {diff}</Badge>}</div>
              </div>
            })}
        </div>
      </div>
    </Card>

    {changed.length > 0 && (
      <div className="rounded-xl border bg-card p-3 text-sm font-bold">
        تأثير الفروق على قيمة المخزون بالتكلفة:{' '}
        <b className={costImpact < 0 ? 'text-destructive' : 'text-[#15803d]'}>{costImpact.toLocaleString('ar-EG')} ج</b>
      </div>
    )}

    <Card className="sticky bottom-[84px] z-30 shadow-lg lg:bottom-4">
      <CardContent className="p-3">
        <div className="grid grid-cols-[1fr_auto] items-end gap-2 md:grid-cols-[1fr_260px] md:gap-3">
          <div>
            <Label>سبب العملية</Label>
            <Input className="mt-1 h-11" value={reason} onChange={e => setReason(e.target.value)} placeholder={mode === 'opening' ? 'رصيد افتتاحي للبضاعة الموجودة فعليًا' : 'جرد فعلي دوري'}/>
          </div>
          <Button className="h-11 whitespace-nowrap md:self-end" disabled={!changed.length || mutation.isPending} onClick={() => setConfirmOpen(true)}>
            {mutation.isPending ? 'جارٍ الاعتماد...' : `اعتماد الجرد (${changed.length})`}
          </Button>
        </div>
      </CardContent>
    </Card>

    <Dialog open={pendingScanIds.length > 1} onOpenChange={open => { if (!open) setPendingScanIds([]) }}>
      <DialogContent className="w-[calc(100vw-1rem)] max-w-xl rounded-3xl p-4">
        <DialogHeader>
          <DialogTitle>اختيار المقاس/اللون اللي في إيدك</DialogTitle>
          <DialogDescription>الباركود ده مشترك بين مقاسات/ألوان — القطعة هتتعدّ على اللي تختاره بس.</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {variants.filter(v => pendingScanIds.includes(v.id)).map(v => (
            <button
              key={v.id}
              type="button"
              onClick={() => { countVariant(v.id); setPendingScanIds([]) }}
              className="min-h-28 rounded-3xl border p-4 text-right transition active:scale-[.98] hover:border-primary/60 hover:bg-primary/5"
            >
              <div className="font-black">{v.size || 'مقاس عام'}</div>
              <div className="mt-1 text-sm text-muted-foreground">{v.color || 'لون عام'}</div>
              <div className="mt-1 truncate text-xs text-muted-foreground">{v.productName} · {v.sku}</div>
              <div className="mt-3 text-sm font-black text-primary">دفتري {v.quantity} · اتعدّ {scanned[v.id] || 0}</div>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>

    <BarcodeScannerDialog
      open={scannerOpen}
      onOpenChange={setScannerOpen}
      onScan={handleScan}
      continuous
      title="جرد بالباركود — مسح مستمر"
      hint="امسح كل قطعة مرة واحدة. ابعد الملصق عن الكاميرا قبل القطعة اللي بعدها عشان ما تتعدّش مرتين."
    />

    <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>اعتماد الجرد؟</AlertDialogTitle>
          <AlertDialogDescription>
            هيتعدّل مخزون الفرع الحالي في {changed.length} صنف بفروق
            {' '}(زيادات +{summary.increasePieces} · نواقص -{summary.decreasePieces}).
            {' '}{summary.notCountedItems} صنف ما اتعدّش ومش هيتلمس، والمطابق ({summary.matchedItems}) زي ما هو.
            {unknownTotal > 0 && ` وفيه ${unknownTotal} كود غريب ما اتعدّش.`}
            {' '}لو المخزون اتغيّر أثناء العدّ (بيع أو حركة جديدة) الاعتماد هيقف ويطلب تحديث الصفحة.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="max-h-[40dvh] space-y-1.5 overflow-y-auto">
          {changed.map(v => (
            <div key={v.id} className="flex items-center justify-between gap-2 rounded-xl border p-2 text-sm">
              <div className="min-w-0">
                <div className="truncate font-black">{v.productName}</div>
                <div className="text-xs text-muted-foreground">{v.size || 'عام'} · {v.color || 'عام'} · دفتري {v.quantity} ← فعلي {effective[v.id]}</div>
              </div>
              <Badge variant={effective[v.id] > v.quantity ? 'default' : 'destructive'}>
                {effective[v.id] > v.quantity ? '+' : ''}{effective[v.id] - v.quantity}
              </Badge>
            </div>
          ))}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>مراجعة تاني</AlertDialogCancel>
          <AlertDialogAction disabled={mutation.isPending} onClick={e => { e.preventDefault(); mutation.mutate() }}>
            {mutation.isPending ? 'جارٍ الاعتماد...' : 'اعتماد الجرد'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <AlertDialog open={clearOpen} onOpenChange={setClearOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>مسح جلسة الجرد؟</AlertDialogTitle>
          <AlertDialogDescription>
            هيتمسح عدّ الباركود ({scannedPieces} قطعة) والإدخال اليدوي من الشاشة دي بس، والمخزون نفسه مش هيتغيّر.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>إلغاء</AlertDialogCancel>
          <AlertDialogAction onClick={clearAll}>مسح الجلسة</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}
