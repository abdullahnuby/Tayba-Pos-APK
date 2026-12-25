'use client'

import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Bot, Send, AlertTriangle, MessageCircle, ShoppingCart, Package,
  Users, Wallet, Store, CheckCircle2, Mic, Volume2, VolumeX, Trash2, Copy,
} from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP } from '@/lib/format'
import { useAppStore } from '@/lib/store'
import { VoiceInvoiceCard } from './voice-invoice-card'

const QUICK = [
  'بيعنا كام النهارده؟',
  'مبيعات كل مخزن آخر 30 يوم؟',
  'إيه الواقف؟',
  'إيه اللي قرب يخلص؟',
  'أطلب إيه؟',
  'مين عليه دين؟',
  'مين سأل والصنف وصل؟',
  'طلبات المتجر المنتظرة؟',
  'كسبنا كام آخر 30 يوم؟',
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

function FollowupList({ title, icon, items, render }: {
  title: string
  icon: React.ReactNode
  items: any[]
  render: (x: any) => React.ReactNode
}) {
  return (
    <Card className="min-w-0 max-w-full overflow-hidden">
      <CardContent className="min-w-0 p-3 sm:p-4">
        <h3 className="mb-2 flex min-w-0 flex-wrap items-center gap-2 break-words text-sm font-black">
          {icon}{title}<Badge variant="secondary">{items.length}</Badge>
        </h3>
        <div className="space-y-2">
          {items.length ? items.slice(0, 10).map(render)
            : <p className="text-xs text-muted-foreground">مفيش حاجة دلوقتي.</p>}
        </div>
      </CardContent>
    </Card>
  )
}

export function OpsAgentSection({ variant = 'page' }: { variant?: 'page' | 'popup' } = {}) {
  const popup = variant === 'popup'
  const qc = useQueryClient()
  const setSection = useAppStore((s) => s.setSection)
  const [question, setQuestion] = useState('')
  const [chat, setChat] = useState<ChatTurn[]>(() => {
    try { return JSON.parse(localStorage.getItem('kayan-ops-chat') || '[]') } catch { return [] }
  })
  const [speakAnswers, setSpeakAnswers] = useState(() =>
    localStorage.getItem('kayan-ops-speak') === '1')
  const [listening, setListening] = useState(false)
  const recognitionRef = useRef<any>(null)
  useEffect(() => {
    try { localStorage.setItem('kayan-ops-chat', JSON.stringify(chat.slice(-30))) } catch { /* ignore */ }
  }, [chat])
  useEffect(() => () => { try { recognitionRef.current?.stop() } catch { /* ignore */ } }, [])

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

  return (
    <div className={`flex min-w-0 max-w-full flex-col gap-3 overflow-x-clip ${popup ? 'pb-2' : 'pb-24 lg:gap-4 lg:pb-2'}`}>
      <Card className={`min-w-0 max-w-full overflow-hidden ${popup ? 'order-3' : ''}`}>
        <CardContent className="min-w-0 p-3 sm:p-5">
          {!popup && (<>
          <h2 className="flex min-w-0 flex-wrap items-center gap-2 break-words text-base font-black sm:text-lg">
            <Bot className="size-6 text-primary" /> مساعد كيان — مهندس تشغيل المحل
          </h2>
          <p className="mt-1 break-words text-xs leading-5 text-muted-foreground">
            بيراقب المبيعات والمخزون والواقف والمطلوب والديون وطلبات المتجر،
            وبيجهز المتابعة مع العملاء. الأرقام محسوبة من بيانات محلك،
            وأي رسالة أو مسودة تنفيذها بموافقتك — مفيش إرسال تلقائي.
          </p>
          </>)}
          {overview.isLoading ? (
            <div className={`mt-3 grid grid-cols-2 gap-2 ${popup ? '' : 'sm:grid-cols-4'}`}>
              {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-16 rounded-xl" />)}
            </div>
          ) : overview.isError ? (
            <p className="mt-3 text-sm font-bold text-destructive">
              المساعد مش متاح للحساب ده أو الاتصال بالسيرفر واقف.
            </p>
          ) : d && (
            <>
              <div className={`mt-3 grid grid-cols-2 gap-2 ${popup ? '' : 'sm:grid-cols-4'}`}>
                <div className="min-w-0 rounded-xl bg-secondary/60 p-2.5 sm:p-3">
                  <p className="break-words text-[11px] font-bold text-muted-foreground">مبيعات النهارده</p>
                  <p className="break-words text-base font-black leading-tight sm:text-lg">{formatEGP(d.sales.todayTotal)} جنيه</p>
                  <p className="break-words text-[11px] leading-4 text-muted-foreground">{d.sales.todayCount} فاتورة · امبارح {formatEGP(d.sales.yesterdayTotal)}</p>
                </div>
                <div className="min-w-0 rounded-xl bg-secondary/60 p-2.5 sm:p-3">
                  <p className="break-words text-[11px] font-bold text-muted-foreground">تنبيهات تشغيل</p>
                  <p className="break-words text-base font-black leading-tight sm:text-lg">{d.alerts.length}</p>
                  <p className="break-words text-[11px] leading-4 text-muted-foreground">{d.lowStockTotal} قرب يخلص · {d.stagnantTotal} واقف</p>
                </div>
                <div className="min-w-0 rounded-xl bg-secondary/60 p-2.5 sm:p-3">
                  <p className="break-words text-[11px] font-bold text-muted-foreground">ديون عملاء</p>
                  <p className="break-words text-base font-black leading-tight sm:text-lg">{formatEGP(d.customerDebt)} جنيه</p>
                  <p className="break-words text-[11px] leading-4 text-muted-foreground">{d.debtors} عميل · موردين {formatEGP(d.supplierDues)}</p>
                </div>
                <div className="min-w-0 rounded-xl bg-secondary/60 p-2.5 sm:p-3">
                  <p className="break-words text-[11px] font-bold text-muted-foreground">متابعة عملاء</p>
                  <p className="break-words text-base font-black leading-tight sm:text-lg">
                    {fu.arrived.length + fu.debt.length + fu.absent.length + fu.storeOrders.length}
                  </p>
                  <p className="break-words text-[11px] leading-4 text-muted-foreground">رسائل جاهزة بموافقتك</p>
                </div>
              </div>
              {d.today && (
                <div className={`mt-2 grid grid-cols-2 gap-2 ${popup ? '' : 'sm:grid-cols-4'}`}>
                  <div className="min-w-0 rounded-xl bg-secondary/60 p-2.5 sm:p-3">
                    <p className="break-words text-[11px] font-bold text-muted-foreground">مقارنة بامبارح</p>
                    <p className="break-words text-base font-black leading-tight sm:text-lg">
                      {d.today.comparisonPct === null ? '—' : `${d.today.comparisonPct > 0 ? '+' : ''}${d.today.comparisonPct}%`}
                    </p>
                  </div>
                  <div className="min-w-0 rounded-xl bg-secondary/60 p-2.5 sm:p-3">
                    <p className="break-words text-[11px] font-bold text-muted-foreground">تحصيل النهارده</p>
                    <p className="break-words text-sm font-black leading-tight">كاش {formatEGP(d.today.cash)}</p>
                    <p className="break-words text-[11px] text-muted-foreground">فيزا {formatEGP(d.today.card)}</p>
                  </div>
                  <div className="min-w-0 rounded-xl bg-secondary/60 p-2.5 sm:p-3">
                    <p className="break-words text-[11px] font-bold text-muted-foreground">مصروفات النهارده</p>
                    <p className="break-words text-base font-black leading-tight sm:text-lg">{formatEGP(d.today.expenses)} جنيه</p>
                  </div>
                  <div className="min-w-0 rounded-xl bg-secondary/60 p-2.5 sm:p-3">
                    <p className="break-words text-[11px] font-bold text-muted-foreground">أكتر صنف النهارده</p>
                    <p className="break-words text-sm font-black leading-tight">
                      {d.today.topProduct ? `${d.today.topProduct.name} (${d.today.topProduct.qty})` : 'لسه مفيش بيع'}
                    </p>
                  </div>
                </div>
              )}
              {d.alerts.length > 0 && (
                <div className="mt-3 space-y-2">
                  {d.alerts.map((a: any, i: number) => (
                    <button key={i} type="button"
                      onClick={() => a.section && setSection(a.section)}
                      className="flex w-full min-w-0 items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-start">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
                      <span className="min-w-0 flex-1">
                        <b className="block break-words text-sm">{a.title}</b>
                        <span className="block break-words text-xs leading-5 text-muted-foreground">{a.detail}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <div className={popup ? 'order-2' : undefined}><VoiceInvoiceCard /></div>

      <Card className={`min-w-0 max-w-full overflow-hidden ${popup ? 'order-1 border-0 shadow-none' : ''}`}>
        <CardContent className="min-w-0 p-3 sm:p-5">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-black">اسأل بالمصري</h3>
            <span className="ms-auto flex gap-1">
              <Button size="sm" variant="secondary" className="h-8 gap-1 rounded-lg px-2 text-[11px] font-black"
                onClick={() => { const v = !speakAnswers; setSpeakAnswers(v); localStorage.setItem('kayan-ops-speak', v ? '1' : '0') }}>
                {speakAnswers ? <Volume2 className="size-3.5" /> : <VolumeX className="size-3.5" />}
                {speakAnswers ? 'الرد صوت: شغال' : 'الرد صوت: مقفول'}
              </Button>
              {chat.length > 0 && (
                <Button size="sm" variant="secondary" className="h-8 gap-1 rounded-lg px-2 text-[11px] font-black"
                  onClick={() => setChat([])}>
                  <Trash2 className="size-3.5" /> امسح المحادثة
                </Button>
              )}
            </span>
          </div>
          <div className="mb-3 flex flex-wrap gap-1.5">
            {QUICK.map((q) => (
              <button key={q} type="button" disabled={ask.isPending}
                onClick={() => ask.mutate(q)}
                className="max-w-full break-words rounded-full bg-secondary px-3 py-1.5 text-start text-[11px] font-bold hover:bg-secondary/70">
                {q}
              </button>
            ))}
          </div>
          <div className="space-y-3">
            {chat.map((turn, i) => (
              <div key={i} className="space-y-1.5">
                <p className="ms-auto w-fit max-w-[92%] break-words rounded-2xl bg-primary px-3 py-2 text-sm font-bold text-primary-foreground">
                  {turn.question}
                </p>
                <div className="w-fit min-w-0 max-w-full rounded-2xl bg-secondary/70 px-3 py-2">
                  <p className="break-words text-sm font-bold leading-6">{turn.answer}</p>
                  {turn.rows.length > 0 && (
                    <div className="mt-2 max-w-full overflow-x-auto">
                      <table className="kayan-tech-table">
                        <tbody>
                          {turn.rows.map((r, j) => (
                            <tr key={j}>
                              <td className="min-w-0 break-words font-medium">{r.label}</td>
                              <td className="kt-num font-black">{r.value}</td>
                              <td className="min-w-0 break-words text-xs text-muted-foreground">{r.detail || ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {turn.source && <p className="mt-1 break-words text-[10px] text-muted-foreground">{turn.source}</p>}
                </div>
              </div>
            ))}
            {ask.isPending && <Skeleton className="h-10 w-2/3 rounded-2xl" />}
          </div>
          <form className={`mt-3 flex gap-2 ${popup ? 'sticky bottom-0 z-10 bg-white/95 py-2 backdrop-blur' : ''}`}
            onSubmit={(e) => { e.preventDefault(); if (question.trim()) ask.mutate(question.trim()) }}>
            <input value={question} onChange={(e) => setQuestion(e.target.value)}
              placeholder="مثال: دخل كام دستة من البراه وبالتواريخ؟"
              className="h-11 min-w-0 flex-1 rounded-xl border bg-white px-3 text-sm font-bold" />
            <Button type="button" variant="secondary" aria-label="اسأل بصوتك"
              className="h-11 shrink-0 gap-1 rounded-xl px-3 font-black"
              onClick={voiceAsk} disabled={ask.isPending || listening}>
              <Mic className="size-4" /> {listening ? 'بسمعك…' : 'صوت'}
            </Button>
            <Button type="submit" className="h-11 shrink-0 gap-1 rounded-xl px-4 font-black"
              disabled={ask.isPending || !question.trim()}>
              <Send className="size-4" /> اسأل
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className={`grid min-w-0 grid-cols-1 gap-3 ${popup ? 'order-4' : 'lg:grid-cols-2'}`}>
        <FollowupList title="عميل سأل والصنف وصل" icon={<Package className="size-4" />} items={fu.arrived}
          render={(x: any) => (
            <div key={x.refKey} className="flex min-w-0 items-center gap-2 rounded-xl bg-secondary/50 p-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-black">{x.name || x.phone}</p>
                <p className="truncate text-[11px] text-muted-foreground">
                  سأل عن {x.query}{x.size ? ` مقاس ${x.size}` : ''} · وصل {x.matchedProduct} (مخزون {x.stock})
                </p>
              </div>
              {waButton(x)}
            </div>
          )} />
        <FollowupList title="طلبات متجر منتظرة" icon={<Store className="size-4" />} items={fu.storeOrders}
          render={(x: any) => (
            <div key={x.refKey} className="flex min-w-0 items-center gap-2 rounded-xl bg-secondary/50 p-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-black">طلب {x.orderNo} — {x.name}</p>
                <p className="break-words text-[11px] leading-4 text-muted-foreground">{formatEGP(x.total)} جنيه · {x.status}</p>
              </div>
              {waButton(x)}
            </div>
          )} />
        <FollowupList title="تذكير ديون العملاء" icon={<Wallet className="size-4" />} items={fu.debt}
          render={(x: any) => (
            <div key={x.refKey} className="flex min-w-0 items-center gap-2 rounded-xl bg-secondary/50 p-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-black">{x.name}</p>
                <p className="break-words text-[11px] leading-4 text-muted-foreground">عليه {formatEGP(x.balance)} جنيه · {x.phone}</p>
              </div>
              {waButton(x)}
            </div>
          )} />
        <FollowupList title="عملاء غايبين موافقين على العروض" icon={<Users className="size-4" />} items={fu.absent}
          render={(x: any) => (
            <div key={x.refKey} className="flex min-w-0 items-center gap-2 rounded-xl bg-secondary/50 p-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-black">{x.name}</p>
                <p className="break-words text-[11px] leading-4 text-muted-foreground">
                  {x.lastSaleAt ? `آخر زيارة ${String(x.lastSaleAt).slice(0, 10)}` : 'ما اشتراش لسه'} · {x.phone}
                </p>
              </div>
              {waButton(x)}
            </div>
          )} />
      </div>

      {d?.reorder?.length > 0 && (
        <Card className={`min-w-0 max-w-full overflow-hidden ${popup ? 'order-5' : ''}`}>
          <CardContent className="min-w-0 p-3 sm:p-5">
            <h3 className="mb-2 flex min-w-0 flex-wrap items-center gap-2 break-words text-sm font-black">
              <ShoppingCart className="size-4" /> إعادة شراء مقترحة بالدستة
              <Badge variant="secondary">{d.reorder.length}</Badge>
            </h3>
            <div className="max-w-full overflow-x-auto">
              <table className="kayan-tech-table">
                <thead><tr><th>الصنف</th><th>المخزون</th><th>باع 30 يوم</th><th>المقترح</th><th className="kt-hide-sm">المورد</th></tr></thead>
                <tbody>
                  {d.reorder.map((x: any) => (
                    <tr key={x.variantId}>
                      <td className="min-w-0 break-words font-medium">{x.name}{x.size ? ` ${x.size}` : ''}</td>
                      <td className="kt-num">{x.quantity}</td>
                      <td className="kt-num">{x.sold30}</td>
                      <td className="kt-num font-black">{x.suggestedLabel}</td>
                      <td className="kt-hide-sm text-xs">{x.supplierName || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-[11px] text-muted-foreground">
              المقترح محسوب من معدل البيع والمخزون الحالي — راجعه قبل ما تطلب،
              والواقف مش داخل القائمة.
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {Object.values(d.reorder.reduce((acc: any, x: any) => {
                if (!x.supplierId) return acc
                acc[x.supplierId] = acc[x.supplierId]
                  || { supplierId: x.supplierId, supplierName: x.supplierName || 'مورد', items: [] }
                acc[x.supplierId].items.push(x)
                return acc
              }, {})).map((g: any) => (
                <Button key={g.supplierId} size="sm" variant="secondary"
                  className="h-9 gap-1 rounded-lg px-3 text-[11px] font-black"
                  disabled={reorderDraft.isPending}
                  onClick={() => reorderDraft.mutate(g)}>
                  <ShoppingCart className="size-3.5" />
                  مسودة شراء: {g.supplierName} ({g.items.length} صنف)
                </Button>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
