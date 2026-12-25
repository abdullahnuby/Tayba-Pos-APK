'use client'

// «مساعد كيان» — chat only. Everything smart arrives as a message or a
// small card inside the conversation (today summary, alerts, customer
// follow-ups, reorder, voice invoice), with tappable suggestions.
// No dashboard tiles, no page sections.
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Send, AlertTriangle, MessageCircle, ShoppingCart, Package,
  Users, Wallet, Store, CheckCircle2, Mic, Volume2, VolumeX, Trash2, Copy,
  ReceiptText, ChevronDown,
} from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP } from '@/lib/format'
import { useAppStore } from '@/lib/store'
import { VoiceInvoiceCard } from './voice-invoice-card'

const QUICK = [
  'بيعنا كام النهارده؟',
  'إيه اللي قرب يخلص؟',
  'أطلب إيه؟',
  'إيه الواقف؟',
  'مين عليه دين؟',
  'كسبنا كام آخر 30 يوم؟',
  'مبيعات كل مخزن آخر 30 يوم؟',
  'مين سأل والصنف وصل؟',
  'طلبات المتجر المنتظرة؟',
  'مصروفات النهارده كام؟',
  'إيه أكتر صنف بيتباع آخر 30 يوم؟',
  'الكاش والفيزا كام النهارده؟',
  'مرتجعات آخر 7 أيام؟',
]

interface ChatTurn {
  question: string
  answer: string
  rows: { label: string; value: string; detail?: string }[]
  source?: string
}

async function fetchJson(url: string, init?: RequestInit) {
  const r = await fetch(url, init)
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(j?.error || 'تعذر الاتصال بالمساعد')
  return j
}

// One assistant message bubble. Smart content lives inside these.
function Bubble({ children, tone = 'plain' }: {
  children: React.ReactNode
  tone?: 'plain' | 'alert'
}) {
  return (
    <div className={`w-fit min-w-0 max-w-[94%] break-words rounded-2xl rounded-tr-md px-3 py-2 text-sm leading-6 shadow-sm ${
      tone === 'alert'
        ? 'border border-amber-200 bg-amber-50'
        : 'bg-white ring-1 ring-black/5'
    }`}>
      {children}
    </div>
  )
}

// Tappable suggestion chip: one tap asks / acts.
function Chip({ label, onTap, disabled }: { label: string; onTap: () => void; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={onTap}
      className="max-w-full shrink-0 break-words rounded-full bg-white px-3 py-1.5 text-[11px] font-black text-primary shadow-sm ring-1 ring-primary/25 transition hover:bg-primary hover:text-primary-foreground disabled:opacity-50">
      {label}
    </button>
  )
}

export function OpsAgentSection() {
  const qc = useQueryClient()
  const setSection = useAppStore((s) => s.setSection)
  const [question, setQuestion] = useState('')
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [chat, setChat] = useState<ChatTurn[]>(() => {
    try { return JSON.parse(localStorage.getItem('kayan-ops-chat') || '[]') } catch { return [] }
  })
  const [speakAnswers, setSpeakAnswers] = useState(() =>
    localStorage.getItem('kayan-ops-speak') === '1')
  const [listening, setListening] = useState(false)
  const recognitionRef = useRef<any>(null)
  const streamRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    try { localStorage.setItem('kayan-ops-chat', JSON.stringify(chat.slice(-30))) } catch { /* ignore */ }
  }, [chat])
  useEffect(() => () => { try { recognitionRef.current?.stop() } catch { /* ignore */ } }, [])
  // Chat behaviour: a new message scrolls into view; opening starts at
  // the greeting, not the bottom.
  const prevChatLen = useRef(chat.length)
  useEffect(() => {
    if (chat.length > prevChatLen.current) {
      const el = streamRef.current
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    }
    prevChatLen.current = chat.length
  }, [chat.length])

  const overview = useQuery<any>({
    queryKey: ['ops-agent-overview'],
    queryFn: () => fetchJson('/api/ops-agent/overview'),
    retry: false,
  })

  const ask = useMutation({
    mutationFn: (q: string) => fetchJson('/api/ops-agent/ask', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q }),
    }),
    onSuccess: (j: any, q: string) => {
      setChat((c) => [...c, { question: q, answer: j.answer, rows: j.rows || [], source: j.source }])
      setQuestion('')
      if (speakAnswers && 'speechSynthesis' in window) {
        const u = new SpeechSynthesisUtterance(String(j.answer || ''))
        u.lang = 'ar-EG'; speechSynthesis.cancel(); speechSynthesis.speak(u)
      }
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const logFollowup = useMutation({
    mutationFn: (x: any) => fetchJson('/api/ops-agent/followup-log', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: x.kind, refKey: x.refKey, phone: x.phone }),
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ops-agent-overview'] }),
  })

  const reorderDraft = useMutation({
    mutationFn: (group: any) => fetchJson('/api/intelligence/reorder-draft', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        supplierId: group.supplierId,
        idempotencyKey: `ops-${group.supplierId}-${new Date().toISOString().slice(0, 10)}`,
        items: group.items.map((x: any) => ({
          variantId: x.variantId, quantity: (x.suggestedDozens || 1) * 12,
        })),
      }),
    }),
    onSuccess: (j: any) => toast.success(j.duplicate
      ? 'مسودة النهارده للمورد ده موجودة أصلًا في المشتريات'
      : 'اتعملت مسودة شراء في المشتريات — راجعها قبل الاعتماد'),
    onError: (e: Error) => toast.error(e.message),
  })

  const sendWhatsApp = (x: any) => {
    if (!x.whatsapp) return
    window.open(x.whatsapp, '_blank', 'noopener')
    logFollowup.mutate(x)
    toast.success('اتفتح واتساب بالرسالة جاهزة — الإرسال بدوستك، واتسجلت المتابعة')
  }

  const voiceAsk = () => {
    const Recognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!Recognition) { toast.error('المتصفح ده مش بيدعم الإدخال الصوتي — جرّب كروم'); return }
    const rec = new Recognition()
    recognitionRef.current = rec
    rec.lang = 'ar-EG'; rec.interimResults = false
    rec.onresult = (e: any) => {
      const text = String(e.results?.[0]?.[0]?.transcript || '').trim()
      if (text) ask.mutate(text)
    }
    rec.onerror = () => { setListening(false); toast.error('ما سمعتش السؤال — جرّب تاني واسمح بالمايك') }
    rec.onend = () => setListening(false)
    setListening(true)
    try { rec.start() } catch { setListening(false) }
  }

  const copyMessage = async (x: any) => {
    const text = x.message || ''
    if (!text) return
    try { await navigator.clipboard.writeText(text); toast.success('الرسالة اتنسخت') }
    catch { toast.error('النسخ مش متاح في المتصفح ده') }
  }

  const waButton = (x: any) => (
    <span className="flex shrink-0 items-center gap-1">
      {x.message && (
        <Button size="sm" variant="secondary" aria-label="نسخ الرسالة"
          className="h-8 rounded-lg px-2" onClick={() => copyMessage(x)}>
          <Copy className="size-3.5" />
        </Button>
      )}
      {x.contactedAt ? (
        <Badge variant="secondary" className="gap-1 text-[10px]">
          <CheckCircle2 className="size-3" /> اتبعتت قريب
        </Badge>
      ) : (
        <Button size="sm" className="h-8 gap-1 rounded-lg px-2 text-[11px] font-black"
          onClick={() => sendWhatsApp(x)} disabled={!x.whatsapp}>
          <MessageCircle className="size-3.5" /> واتساب
        </Button>
      )}
    </span>
  )

  const d = overview.data
  const fu = d?.followups ?? { arrived: [], debt: [], absent: [], storeOrders: [] }
  const followupTotal = fu.arrived.length + fu.debt.length + fu.absent.length + fu.storeOrders.length

  // Contextual tappable suggestions: what matters now first, then the rest.
  const suggestions: { label: string; run: () => void }[] = []
  if (d?.alerts?.length) suggestions.push({ label: '⚠️ إيه التنبيهات؟', run: () => ask.mutate('إيه اللي قرب يخلص؟') })
  if (fu.storeOrders.length) suggestions.push({ label: `طلبات متجر منتظرة (${fu.storeOrders.length})`, run: () => ask.mutate('طلبات المتجر المنتظرة؟') })
  if (fu.arrived.length) suggestions.push({ label: `عميل سأل والصنف وصل (${fu.arrived.length})`, run: () => ask.mutate('مين سأل والصنف وصل؟') })
  if (d?.reorder?.length) suggestions.push({ label: '🛒 أطلب إيه؟', run: () => ask.mutate('أطلب إيه؟') })
  suggestions.push({ label: '🎙 فاتورة بالصوت', run: () => setVoiceOpen(true) })
  for (const q of QUICK) {
    if (!suggestions.some((s) => s.label.includes(q.replace('؟', '')))) {
      suggestions.push({ label: q, run: () => ask.mutate(q) })
    }
  }

  const followupGroups = [
    {
      key: 'arrived', title: 'عميل سأل والصنف وصل', icon: <Package className="size-4" />, items: fu.arrived,
      line: (x: any) => <>سأل عن {x.query}{x.size ? ` مقاس ${x.size}` : ''} · وصل {x.matchedProduct} (مخزون {x.stock})</>,
      name: (x: any) => x.name || x.phone,
    },
    {
      key: 'orders', title: 'طلبات متجر منتظرة', icon: <Store className="size-4" />, items: fu.storeOrders,
      line: (x: any) => <>{formatEGP(x.total)} جنيه · {x.status}</>,
      name: (x: any) => `طلب ${x.orderNo} — ${x.name}`,
    },
    {
      key: 'debt', title: 'تذكير ديون العملاء', icon: <Wallet className="size-4" />, items: fu.debt,
      line: (x: any) => <>عليه {formatEGP(x.balance)} جنيه · {x.phone}</>,
      name: (x: any) => x.name,
    },
    {
      key: 'absent', title: 'عملاء غايبين موافقين على العروض', icon: <Users className="size-4" />, items: fu.absent,
      line: (x: any) => <>{x.lastSaleAt ? `آخر زيارة ${String(x.lastSaleAt).slice(0, 10)}` : 'ما اشتراش لسه'} · {x.phone}</>,
      name: (x: any) => x.name,
    },
  ].filter((g) => g.items.length > 0)

  return (
    <div className="flex h-full min-w-0 max-w-full flex-col overflow-x-clip">
      {/* ---- conversation stream: messages and small cards only ---- */}
      <div ref={streamRef} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain px-2.5 py-3">
        {overview.isLoading ? (
          <Skeleton className="h-16 w-4/5 rounded-2xl" />
        ) : overview.isError ? (
          <Bubble>المساعد مش متاح للحساب ده أو الاتصال بالسيرفر واقف.</Bubble>
        ) : d && (
          <>
            {/* greeting = today's numbers, as one message */}
            <Bubble>
              <p className="break-words font-bold">
                أهلًا 👋 النهارده بعنا{' '}
                <b className="text-base font-black leading-tight sm:text-lg">{formatEGP(d.sales.todayTotal)} جنيه</b>{' '}
                في {d.sales.todayCount} فاتورة
                {d.today?.comparisonPct !== null && d.today?.comparisonPct !== undefined
                  ? ` (${d.today.comparisonPct > 0 ? '+' : ''}${d.today.comparisonPct}% عن امبارح ${formatEGP(d.sales.yesterdayTotal)})`
                  : ` · امبارح ${formatEGP(d.sales.yesterdayTotal)}`}
                .
              </p>
              <p className="mt-1 break-words text-xs leading-5 text-muted-foreground">
                {d.today && <>كاش {formatEGP(d.today.cash)} · فيزا {formatEGP(d.today.card)} · مصروفات {formatEGP(d.today.expenses)} جنيه
                {d.today.topProduct ? ` · أكتر صنف: ${d.today.topProduct.name} (${d.today.topProduct.qty})` : ''}<br /></>}
                ديون عملاء {formatEGP(d.customerDebt)} جنيه ({d.debtors} عميل) · موردين {formatEGP(d.supplierDues)} جنيه
                {followupTotal === 0 && !d.alerts.length ? ' · مفيش تنبيهات ولا متابعات مستنية ✅' : ''}
              </p>
            </Bubble>

            {/* alerts as small message cards, tap to open the section */}
            {d.alerts.map((a: any, i: number) => (
              <Bubble key={i} tone="alert">
                <button type="button" disabled={!a.section}
                  onClick={() => a.section && setSection(a.section)}
                  className="flex w-full min-w-0 items-start gap-2 text-start">
                  <AlertTriangle className="mt-1 size-4 shrink-0 text-amber-600" />
                  <span className="min-w-0 flex-1">
                    <b className="block break-words text-sm">{a.title}</b>
                    <span className="block break-words text-xs leading-5 text-muted-foreground">{a.detail}</span>
                  </span>
                </button>
              </Bubble>
            ))}

            {/* customer follow-ups: only groups that actually have people */}
            {followupGroups.map((g) => (
              <Bubble key={g.key}>
                <p className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1.5 break-words text-sm font-black">
                  {g.icon}{g.title}<Badge variant="secondary">{g.items.length}</Badge>
                </p>
                <div className="space-y-1.5">
                  {g.items.slice(0, 5).map((x: any) => (
                    <div key={x.refKey} className="flex min-w-0 items-center gap-2 rounded-xl bg-secondary/50 p-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[13px] font-black">{g.name(x)}</p>
                        <p className="break-words text-[11px] leading-4 text-muted-foreground">{g.line(x)}</p>
                      </div>
                      {waButton(x)}
                    </div>
                  ))}
                  {g.items.length > 5 && (
                    <p className="break-words text-[11px] text-muted-foreground">و{g.items.length - 5} تانيين — اسألني عنهم.</p>
                  )}
                </div>
              </Bubble>
            ))}

            {/* reorder suggestion as one small card */}
            {d.reorder?.length > 0 && (
              <Bubble>
                <p className="mb-1 flex min-w-0 flex-wrap items-center gap-1.5 break-words text-sm font-black">
                  <ShoppingCart className="size-4" /> إعادة شراء مقترحة بالدستة
                  <Badge variant="secondary">{d.reorder.length}</Badge>
                </p>
                <div className="space-y-0.5">
                  {d.reorder.slice(0, 5).map((x: any) => (
                    <p key={x.variantId} className="flex min-w-0 items-baseline justify-between gap-2 text-[13px]">
                      <span className="min-w-0 break-words font-bold">{x.name}{x.size ? ` ${x.size}` : ''}</span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        مخزون {x.quantity} · باع {x.sold30} · <b className="text-primary">{x.suggestedLabel}</b>
                      </span>
                    </p>
                  ))}
                  {d.reorder.length > 5 && (
                    <p className="break-words text-[11px] text-muted-foreground">و{d.reorder.length - 5} صنف تاني — دوس «أطلب إيه؟» للتفاصيل.</p>
                  )}
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {Object.values(d.reorder.reduce((acc: any, x: any) => {
                    if (!x.supplierId) return acc
                    acc[x.supplierId] = acc[x.supplierId]
                      || { supplierId: x.supplierId, supplierName: x.supplierName || 'مورد', items: [] }
                    acc[x.supplierId].items.push(x)
                    return acc
                  }, {})).map((g: any) => (
                    <Button key={g.supplierId} size="sm" variant="secondary"
                      className="h-8 gap-1 rounded-full px-3 text-[11px] font-black"
                      disabled={reorderDraft.isPending}
                      onClick={() => reorderDraft.mutate(g)}>
                      <ShoppingCart className="size-3.5" />
                      مسودة شراء: {g.supplierName} ({g.items.length} صنف)
                    </Button>
                  ))}
                </div>
              </Bubble>
            )}
          </>
        )}

        {/* voice invoice: a chat action that expands inside the conversation */}
        {!voiceOpen ? (
          <Bubble>
            <button type="button" onClick={() => setVoiceOpen(true)}
              className="flex min-w-0 items-center gap-2 text-start font-black text-primary">
              <ReceiptText className="size-4 shrink-0" />
              <span className="min-w-0 break-words">اعمل فاتورة بالصوت — قول الأصناف وأنا أضيفها</span>
              <ChevronDown className="size-4 shrink-0" />
            </button>
          </Bubble>
        ) : (
          <div className="min-w-0 max-w-full">
            <VoiceInvoiceCard />
            <button type="button" onClick={() => setVoiceOpen(false)}
              className="mt-1 break-words px-1 text-[11px] font-black text-muted-foreground">
              اقفل فاتورة الصوت
            </button>
          </div>
        )}

        {/* the conversation itself */}
        {chat.map((turn, i) => (
          <div key={i} className="space-y-1.5">
            <p className="ms-auto w-fit max-w-[92%] break-words rounded-2xl rounded-tl-md bg-primary px-3 py-2 text-sm font-bold text-primary-foreground shadow-sm">
              {turn.question}
            </p>
            <Bubble>
              <p className="break-words font-bold">{turn.answer}</p>
              {turn.rows.length > 0 && (
                <div className="mt-1.5 space-y-0.5">
                  {turn.rows.map((r, j) => (
                    <p key={j} className="flex min-w-0 items-baseline justify-between gap-2 text-[13px]">
                      <span className="min-w-0 break-words font-medium">{r.label}
                        {r.detail ? <span className="text-[11px] text-muted-foreground"> · {r.detail}</span> : null}
                      </span>
                      <b className="shrink-0">{r.value}</b>
                    </p>
                  ))}
                </div>
              )}
              {turn.source && <p className="mt-1 break-words text-[10px] text-muted-foreground">{turn.source}</p>}
            </Bubble>
          </div>
        ))}
        {ask.isPending && <Skeleton className="h-10 w-2/3 rounded-2xl" />}
      </div>

      {/* ---- tappable suggestions ---- */}
      <div className="flex shrink-0 gap-1.5 overflow-x-auto px-2.5 pb-1.5 pt-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {suggestions.map((s) => (
          <Chip key={s.label} label={s.label} disabled={ask.isPending} onTap={s.run} />
        ))}
      </div>

      {/* ---- input bar, pinned like any chat ---- */}
      <form className="flex shrink-0 items-center gap-1.5 border-t bg-white/95 px-2.5 py-2"
        onSubmit={(e) => { e.preventDefault(); if (question.trim()) ask.mutate(question.trim()) }}>
        <button type="button" aria-label={speakAnswers ? 'الرد صوت شغال — دوس للإيقاف' : 'الرد صوت مقفول — دوس للتشغيل'}
          className="flex size-10 shrink-0 items-center justify-center rounded-full bg-secondary text-primary"
          onClick={() => { const v = !speakAnswers; setSpeakAnswers(v); localStorage.setItem('kayan-ops-speak', v ? '1' : '0') }}>
          {speakAnswers ? <Volume2 className="size-4" /> : <VolumeX className="size-4" />}
        </button>
        {chat.length > 0 && (
          <button type="button" aria-label="امسح المحادثة"
            className="flex size-10 shrink-0 items-center justify-center rounded-full bg-secondary text-muted-foreground"
            onClick={() => setChat([])}>
            <Trash2 className="size-4" />
          </button>
        )}
        <input value={question} onChange={(e) => setQuestion(e.target.value)}
          placeholder="اسأل بالمصري… مثال: دخل كام دستة من البراه؟"
          className="h-11 min-w-0 flex-1 rounded-full border bg-white px-3.5 text-sm font-bold" />
        <Button type="button" variant="secondary" aria-label="اسأل بصوتك"
          className="h-11 shrink-0 gap-1 rounded-full px-3 font-black"
          onClick={voiceAsk} disabled={ask.isPending || listening}>
          <Mic className="size-4" /> {listening ? 'بسمعك…' : 'صوت'}
        </Button>
        <Button type="submit" aria-label="ابعت السؤال"
          className="flex size-11 shrink-0 items-center justify-center rounded-full p-0 font-black"
          disabled={ask.isPending || !question.trim()}>
          <Send className="size-4 -scale-x-100" />
        </Button>
      </form>
    </div>
  )
}
