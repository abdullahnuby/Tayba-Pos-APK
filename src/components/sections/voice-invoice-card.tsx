'use client'

// فاتورة بالصوت مع مساعد كيان: افتح الصوت واتكلم، المساعد يضيف البنود
// وينطق التأكيد، و«خلص كاش» يعمل الفاتورة فعلًا على نفس API البيع.
// التعرف على الكلام من المتصفح (ar-EG)؛ المطابقة من منتجات المحل
// الحقيقية، وعند الالتباس بيسأل بدل ما يخمن. مفيش فاتورة من غير
// بنود ظاهرة قدامك وأمر إنهاء صريح (صوت أو زرار).
import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Mic, Square, Trash2, Undo2, Banknote, ReceiptText } from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP } from '@/lib/format'
import { fetchAllPages } from '@/lib/pagination'
import { parseVoiceInvoice, UNIT_FACTOR, UNIT_LABEL } from '@/lib/voice-invoice'
import { voiceScore } from '@/lib/voice-search'
import { playSound, suppressToastSoundOnce } from '@/lib/sounds'

interface VVariant {
  id: string; sku: string; size: string | null; color: string | null
  sellPrice: number; saleUnitFactor?: number | null
  quarterDozenPrice?: number | null; halfDozenPrice?: number | null; dozenPrice?: number | null
  quantity: number
}
interface VProduct { id: string; name: string; variants: VVariant[] }
interface Line {
  variantId: string; name: string; size: string | null; color: string | null
  quantity: number; unit: keyof typeof UNIT_FACTOR; factor: number; price: number; max: number
}
interface Candidate { product: VProduct; variant: VVariant; score: number; quantity: number; unit: Line['unit'] }

function unitPrice(v: VVariant, unit: Line['unit']): number {
  const piece = Number(v.sellPrice) / Math.max(1, Number(v.saleUnitFactor) || 1)
  if (unit === 'dozen') return Number(v.dozenPrice) || piece * 12
  if (unit === 'half') return Number(v.halfDozenPrice) || piece * 6
  if (unit === 'quarter') return Number(v.quarterDozenPrice) || piece * 3
  return piece
}

function speak(text: string) {
  try {
    if (!('speechSynthesis' in window)) return
    const u = new SpeechSynthesisUtterance(text)
    u.lang = 'ar-EG'
    u.rate = 1.05
    speechSynthesis.cancel()
    speechSynthesis.speak(u)
  } catch { /* voice reply is feedback only */ }
}

export function VoiceInvoiceCard() {
  const qc = useQueryClient()
  const [listening, setListening] = useState(false)
  const [heard, setHeard] = useState('')
  const [lines, setLines] = useState<Line[]>([])
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [lastInvoice, setLastInvoice] = useState('')
  const recRef = useRef<any>(null)
  const linesRef = useRef<Line[]>([])
  linesRef.current = lines
  const idemRef = useRef(crypto.randomUUID())

  const productsQuery = useQuery<{ items: VProduct[] }>({
    queryKey: ['pos-products'],
    queryFn: () => fetchAllPages<VProduct>('/api/products?fields=light', { pageSize: 500 }),
    staleTime: 30000,
  })
  const settingsQuery = useQuery<Record<string, string>>({
    queryKey: ['device-settings'],
    queryFn: async () => {
      const r = await fetch('/api/store-settings')
      if (!r.ok) throw new Error('settings')
      return r.json()
    },
    staleTime: 60000,
  })
  const products = useMemo(
    () => (productsQuery.data?.items ?? []).map(p => ({ ...p, variants: Array.isArray(p.variants) ? p.variants : [] })),
    [productsQuery.data],
  )

  const vatRate = settingsQuery.data?.vatEnabled === 'true'
    ? Math.max(0, Number(settingsQuery.data?.vatRate) || 0) : 0
  const vatInclusive = settingsQuery.data?.vatInclusive === 'true'
  const subtotal = lines.reduce((s, l) => s + l.price * l.quantity, 0)
  const tax = vatRate > 0
    ? (vatInclusive ? subtotal - subtotal / (1 + vatRate / 100) : subtotal * vatRate / 100)
    : 0
  const total = vatInclusive ? subtotal : subtotal + tax

  useEffect(() => () => { try { recRef.current?.stop() } catch { /* ignore */ } }, [])

  function addLine(product: VProduct, variant: VVariant, quantity: number, unit: Line['unit']) {
    const factor = UNIT_FACTOR[unit]
    const inDraft = linesRef.current
      .filter(l => l.variantId === variant.id)
      .reduce((s, l) => s + l.quantity * l.factor, 0)
    if (inDraft + quantity * factor > variant.quantity) {
      playSound('error')
      speak(`المخزون مش كفاية، فاضل ${variant.quantity} قطعة من ${product.name}`)
      toast.error(`المخزون ${variant.quantity} قطعة بس من «${product.name}»`)
      return
    }
    const price = unitPrice(variant, unit)
    idemRef.current = crypto.randomUUID()
    setLines(prev => {
      const found = prev.find(l => l.variantId === variant.id && l.unit === unit)
      if (found) return prev.map(l => (l === found ? { ...l, quantity: l.quantity + quantity } : l))
      return [...prev, {
        variantId: variant.id, name: product.name, size: variant.size, color: variant.color,
        quantity, unit, factor, price, max: variant.quantity,
      }]
    })
    setCandidates([])
    playSound('add')
    speak(`اتضاف ${quantity} ${UNIT_LABEL[unit]} ${product.name}`)
  }

  const finalize = useMutation({
    mutationFn: async (method: 'cash' | 'card') => {
      const draft = linesRef.current
      if (!draft.length) throw new Error('الفاتورة فاضية — قول صنف الأول')
      const shifts = await (await fetch('/api/register-sessions')).json().catch(() => ({}))
      const open = (shifts.items ?? []).find((x: any) => x.status === 'open')
      if (!open) throw new Error('مفيش وردية مفتوحة — افتح وردية من قسم الورديات الأول وبعدين اعمل الفاتورة بالصوت')
      const draftSubtotal = draft.reduce((s, l) => s + l.price * l.quantity, 0)
      const draftTotal = vatInclusive || vatRate === 0 ? draftSubtotal : draftSubtotal * (1 + vatRate / 100)
      const payload = {
        registerSessionId: open?.id || undefined,
        discount: 0,
        taxRate: vatRate,
        taxInclusive: vatInclusive,
        paid: Math.round(draftTotal * 100) / 100,
        payments: [{ method, amount: Math.round(draftTotal * 100) / 100 }],
        paymentMethod: method,
        status: 'completed',
        items: draft.map(l => ({
          variantId: l.variantId,
          quantity: l.quantity * l.factor,
          unitPrice: Math.round((l.price / l.factor) * 100) / 100,
          unit: l.unit === 'piece' ? 'piece' : l.unit === 'dozen' ? 'dozen' : l.unit === 'half' ? 'half_dozen' : 'quarter_dozen',
          factor: l.factor,
          lineTotalCents: Math.max(0, Math.round(l.price * l.quantity * 100)),
          lineTotal: Math.round(l.price * l.quantity * 100) / 100,
        })),
        idempotencyKey: `voice-${idemRef.current}`,
      }
      const r = await fetch('/api/sales', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || 'تعذر عمل الفاتورة')
      return j
    },
    onSuccess: (sale: any) => {
      const no = sale.invoiceNo || sale.invoice_no || ''
      setLastInvoice(String(no))
      setLines([])
      setCandidates([])
      idemRef.current = crypto.randomUUID()
      qc.invalidateQueries({ queryKey: ['sales'] })
      qc.invalidateQueries({ queryKey: ['pos-products'] })
      qc.invalidateQueries({ queryKey: ['ops-agent-overview'] })
      playSound('cash'); suppressToastSoundOnce()
      speak(`اتعملت الفاتورة ${no}، الإجمالي ${formatEGP(total)} جنيه`)
      toast.success(`اتعملت فاتورة بالصوت ${no} — ${formatEGP(total)} جنيه`)
    },
    onError: (e: Error) => { playSound('error'); speak(e.message); toast.error(e.message) },
  })
  const finalizeRef = useRef(finalize)
  finalizeRef.current = finalize

  function handleUtterance(text: string) {
    setHeard(text)
    for (const action of parseVoiceInvoice(text)) {
      if (action.kind === 'undo') {
        idemRef.current = crypto.randomUUID()
        setLines(prev => prev.slice(0, -1))
        playSound('remove'); speak('اتشال آخر بند')
      } else if (action.kind === 'clear') {
        idemRef.current = crypto.randomUUID()
        setLines([]); setCandidates([])
        playSound('remove'); speak('اتمسحت الفاتورة، نبدأ من الأول')
      } else if (action.kind === 'total') {
        speak(linesRef.current.length
          ? `الإجمالي ${formatEGP(total)} جنيه في ${linesRef.current.length} بند`
          : 'الفاتورة فاضية لسه')
      } else if (action.kind === 'finalize') {
        if (!linesRef.current.length) { speak('الفاتورة فاضية، قول صنف الأول'); continue }
        if (finalizeRef.current.isPending) continue // «خلص كاش» twice = one invoice
        finalizeRef.current.mutate(action.method)
      } else if (action.kind === 'add') {
        const ranked = products
          .flatMap(product => product.variants
            .filter(v => v.quantity > 0)
            .map(variant => ({
              product, variant,
              score: voiceScore(action.query, `${product.name} ${variant.size || ''} ${variant.color || ''} ${variant.sku}`),
              quantity: action.quantity, unit: action.unit,
            })))
          .filter(x => x.score >= 0.5)
          .sort((a, b) => b.score - a.score)
        if (!ranked.length) {
          playSound('scanError')
          speak(`مش لاقي «${action.query}» في المنتجات، قوله باسم أقصر`)
          toast.error(`مش لاقي «${action.query}» — جرّب اسم أقصر`)
        } else if (ranked.length > 1 && ranked[0].score - ranked[1].score < 0.15) {
          setCandidates(ranked.slice(0, 3))
          speak('قصدك أنهي واحد؟ اختار من الشاشة')
        } else {
          addLine(ranked[0].product, ranked[0].variant, action.quantity, action.unit)
        }
      } else {
        speak('مش فاهم، قول اسم الصنف وكميته')
      }
    }
  }
  const handleRef = useRef(handleUtterance)
  handleRef.current = handleUtterance

  function toggleMic() {
    if (listening) { try { recRef.current?.stop() } catch { /* ignore */ } return }
    const Recognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!Recognition) {
      toast.error('الصوت مش مدعوم على المتصفح ده — جرّب كروم على الموبايل أو الكمبيوتر')
      return
    }
    const rec = new Recognition()
    recRef.current = rec
    rec.lang = 'ar-EG'
    rec.continuous = true
    rec.interimResults = false
    rec.maxAlternatives = 1
    rec.onstart = () => { setListening(true); playSound('notify'); speak('سامعك، قول الأصناف') }
    rec.onend = () => setListening(false)
    rec.onerror = (e: any) => {
      setListening(false)
      if (e.error === 'not-allowed') toast.error('اسمح بالميكروفون من المتصفح الأول')
      else if (e.error !== 'aborted' && e.error !== 'no-speech') toast.error('تعذر سماع الصوت، جرّب تاني')
    }
    rec.onresult = (e: any) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) handleRef.current(e.results[i][0].transcript)
      }
    }
    try { rec.start() } catch { toast.error('تعذر تشغيل الميكروفون') }
  }

  return (
    <Card className="min-w-0 max-w-full overflow-hidden border-primary/30">
      <CardContent className="min-w-0 p-3 sm:p-5">
        <h3 className="flex min-w-0 flex-wrap items-center gap-2 break-words text-base font-black">
          <ReceiptText className="size-5 text-primary" /> فاتورة بالصوت
        </h3>
        <p className="mt-1 break-words text-xs leading-5 text-muted-foreground">
          افتح الصوت وقول الأصناف: «اتنين براه حريمي عرض»… «دستة شرابات»…
          وبعدين «خلص كاش». المساعد بيضيف وينطق التأكيد، و«امسح آخر حاجة» للتراجع.
        </p>
        <Button
          type="button"
          onClick={toggleMic}
          data-sound="none"
          className={`mt-3 h-14 w-full gap-2 rounded-2xl text-base font-black ${listening ? 'bg-red-600 hover:bg-red-700' : ''}`}
        >
          {listening
            ? <><Square className="size-5" /> بنسمعك… دوس للإيقاف</>
            : <><Mic className="size-5" /> افتح الصوت واعمل فاتورة</>}
        </Button>
        {heard && (
          <p className="mt-2 break-words rounded-xl bg-muted px-3 py-2 text-sm">سمعنا: <b>{heard}</b></p>
        )}
        {candidates.length > 0 && (
          <div className="mt-2 space-y-2">
            <p className="text-xs font-black">قصدك أنهي واحد؟</p>
            {candidates.map(({ product, variant, quantity, unit }) => (
              <button key={variant.id} type="button"
                onClick={() => addLine(product, variant, quantity, unit)}
                className="flex w-full min-w-0 items-center justify-between gap-2 rounded-2xl border p-3 text-right hover:border-primary">
                <span className="min-w-0 flex-1">
                  <b className="block break-words text-sm">{product.name}</b>
                  <small className="text-muted-foreground">
                    {variant.size || 'مقاس عام'}{variant.color ? ` · ${variant.color}` : ''} · {variant.quantity} متاح
                  </small>
                </span>
                <b className="shrink-0 text-primary">{formatEGP(unitPrice(variant, unit))} ج.م</b>
              </button>
            ))}
          </div>
        )}
        {lines.length > 0 && (
          <div className="mt-3 space-y-1.5">
            {lines.map((l, i) => (
              <div key={`${l.variantId}-${l.unit}`} className="flex min-w-0 items-center gap-2 rounded-xl bg-secondary/50 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate font-bold">
                  {l.name}{l.size ? ` · ${l.size}` : ''}{l.color ? ` · ${l.color}` : ''}
                </span>
                <span className="shrink-0 font-black">{l.quantity} {UNIT_LABEL[l.unit]}</span>
                <span className="shrink-0 font-black text-primary">{formatEGP(l.price * l.quantity)} ج.م</span>
                <button type="button" aria-label={`حذف ${l.name}`}
                  onClick={() => { idemRef.current = crypto.randomUUID(); setLines(prev => prev.filter((_, j) => j !== i)); playSound('remove') }}
                  className="shrink-0 rounded-lg p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
                  <Trash2 className="size-4" />
                </button>
              </div>
            ))}
            <div className="flex items-center justify-between px-1 pt-1 text-base font-black">
              <span>الإجمالي{vatRate > 0 ? ` (شامل ضريبة ${formatEGP(tax)})` : ''}</span>
              <span className="text-primary">{formatEGP(total)} جنيه</span>
            </div>
            <div className="flex gap-2 pt-1">
              <Button type="button" className="h-12 flex-1 gap-2 rounded-xl font-black"
                disabled={finalize.isPending}
                onClick={() => finalize.mutate('cash')}>
                <Banknote className="size-5" /> {finalize.isPending ? 'بنعمل الفاتورة…' : 'اعمل الفاتورة كاش'}
              </Button>
              <Button type="button" variant="outline" className="h-12 gap-1 rounded-xl font-black"
                onClick={() => { idemRef.current = crypto.randomUUID(); setLines(prev => prev.slice(0, -1)); playSound('remove') }}>
                <Undo2 className="size-4" /> آخر بند
              </Button>
            </div>
          </div>
        )}
        {lastInvoice && !lines.length && (
          <p className="mt-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-black text-emerald-700">
            آخر فاتورة صوت: {lastInvoice} ✓
          </p>
        )}
      </CardContent>
    </Card>
  )
}
