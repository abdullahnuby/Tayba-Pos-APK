'use client'

import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy, CreditCard, Landmark, Sparkles, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { subscriptionView } from '@/lib/sellable'
import { HonestNote, PanelCard, StateBadge } from './status-bits'

interface ServerSubscription {
  organization: { id: string; name: string; slug: string; shopCode?: string; status: string }
  subscription: {
    planCode: string; planName: string; status: string
    trialEndsAt: string | null; currentPeriodEnd: string | null
    daysLeft: number | null; writable: boolean
    limits: { maxBranches: number; maxUsers: number; maxProducts: number | null }
    features: Record<string, boolean>; monthlyPriceEgp: number
  }
  usage?: { branches: number; users: number; products: number; sales: number }
  isPlatformAdmin?: boolean
}
interface ManualRequest {
  id: string; planCode?: string; plan_code?: string; planName?: string
  amount: number; months?: number; status: string
  proofReference?: string; proof_reference?: string
  senderName?: string; sender_name?: string; senderPhone?: string; sender_phone?: string
  organizationName?: string; organizationSlug?: string; created_at?: string
}
interface BillingInfo {
  instructions: {
    method: string; configured: boolean; recipient: string | null
    recipientName: string | null; supportPhone: string | null; steps: string[]
  }
  requests: ManualRequest[]
  isPlatformAdmin: boolean
}

const STATUS_LABEL: Record<string, string> = {
  trial: 'تجربة', active: 'مفعّل', expired: 'منتهي', cancelled: 'ملغي', past_due: 'متأخر الدفع',
  pending_review: 'قيد المراجعة', paid: 'مفعّل', rejected: 'مرفوض', pending: 'قيد الانتظار',
}

export function SubscriptionPanel({ role }: { role: string }) {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const qc = useQueryClient()
  const [license, setLicense] = useState<{ state: 'trial' | 'active' | 'expired'; daysLeft?: number } | null>(null)
  const [planCode, setPlanCode] = useState<'basic' | 'growth'>('basic')
  const [months, setMonths] = useState(1)
  const [proofReference, setProofReference] = useState('')
  const [senderName, setSenderName] = useState('')
  const [senderPhone, setSenderPhone] = useState('')
  const [busy, setBusy] = useState(false)
  const [reviewBusy, setReviewBusy] = useState('')

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.taybaLicense : undefined
    if (api) void api.getStatus().then(s => setLicense({ state: s.state, daysLeft: s.daysLeft })).catch(() => setLicense(null))
  }, [])

  const org = useQuery<ServerSubscription>({
    queryKey: ['organization'],
    queryFn: async () => {
      const r = await fetch('/api/organization')
      if (!r.ok) throw new Error('organization')
      return r.json()
    },
    enabled: serverMode,
    retry: false,
  })
  const plans = useQuery<Array<{ code: string; name: string; monthlyPriceEgp: number; max_branches: number; max_users: number; features: Record<string, boolean> }>>({
    queryKey: ['plans'],
    queryFn: async () => {
      const r = await fetch('/api/plans')
      if (!r.ok) throw new Error('plans')
      return r.json()
    },
    enabled: serverMode,
    retry: false,
  })
  const billing = useQuery<BillingInfo>({
    queryKey: ['billing-instapay'],
    queryFn: async () => {
      const r = await fetch('/api/billing/instapay')
      if (!r.ok) throw new Error('billing')
      return r.json()
    },
    enabled: serverMode,
    retry: false,
  })
  const isPlatformAdmin = Boolean(org.data?.isPlatformAdmin || billing.data?.isPlatformAdmin)
  const reviewQueue = useQuery<{ items: ManualRequest[] }>({
    queryKey: ['admin-subscription-payments'],
    queryFn: async () => {
      const r = await fetch('/api/admin/subscription-payments?status=pending_review')
      if (!r.ok) throw new Error('review')
      return r.json()
    },
    enabled: serverMode && isPlatformAdmin,
    retry: false,
  })

  const selectedPlan = plans.data?.find(p => p.code === planCode)
  const total = (selectedPlan?.monthlyPriceEgp || 0) * months
  const instructions = billing.data?.instructions

  async function submitProof() {
    if (!proofReference.trim()) { toast.error('اكتب رقم/مرجع عملية إنستا باي من الإيصال'); return }
    setBusy(true)
    try {
      const r = await fetch('/api/billing/instapay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planCode, months, proofReference: proofReference.trim(), senderName, senderPhone }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || 'تعذر تسجيل إثبات التحويل')
      toast.success(data.message || 'وصل إثبات التحويل وهو قيد المراجعة')
      setProofReference('')
      qc.invalidateQueries({ queryKey: ['billing-instapay'] })
      qc.invalidateQueries({ queryKey: ['organization'] })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر تسجيل إثبات التحويل')
    } finally {
      setBusy(false)
    }
  }

  async function review(id: string, action: 'approve' | 'reject') {
    setReviewBusy(id + action)
    try {
      const r = await fetch(`/api/admin/subscription-payments/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || 'تعذرت المراجعة')
      toast.success(data.message || 'تمت المراجعة')
      qc.invalidateQueries({ queryKey: ['admin-subscription-payments'] })
      qc.invalidateQueries({ queryKey: ['billing-instapay'] })
      qc.invalidateQueries({ queryKey: ['organization'] })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذرت المراجعة')
    } finally {
      setReviewBusy('')
    }
  }

  const sub = org.data?.subscription
  const view = subscriptionView({ serverMode, license })

  return (
    <PanelCard
      icon={<CreditCard className="size-4" />}
      title="الاشتراك والتجربة"
      description="الدفع يدوي بتحويل إنستا باي: حوّل، سجّل رقم العملية، والتفعيل بعد مراجعة الأدمن."
      badge={
        sub ? <StateBadge state={sub.writable ? (sub.status === 'trial' ? 'unknown' : 'ready') : 'needs-account'} label={`${STATUS_LABEL[sub.status] || sub.status}${sub.daysLeft != null ? ` — متبقي ${sub.daysLeft} يوم` : ''}`} />
        : view.kind === 'desktop-active' ? <StateBadge state="ready" label="ترخيص مفعّل" />
        : view.kind === 'desktop-trial' ? <StateBadge state="unknown" label={`تجربة — متبقي ${view.daysLeft} يوم`} />
        : <StateBadge state="unknown" label={org.isLoading ? 'جارٍ التحميل…' : 'غير متاح'} />
      }
    >
      {sub && org.data && (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-2xl border bg-card p-3 text-xs leading-5">
              <div className="text-sm font-black">{org.data.organization.name}</div>
              <div className="text-muted-foreground">كود المحل للدخول: <span dir="ltr" className="font-mono text-base font-black tracking-widest text-foreground">{org.data.organization.shopCode || '—'}</span></div>
              <div className="text-muted-foreground">رابط المتجر: <span dir="ltr" className="font-mono font-bold">/shop/{org.data.organization.slug}</span></div>
              <div className="text-muted-foreground">الخطة: <b className="text-foreground">{sub.planName || sub.planCode}</b>{sub.monthlyPriceEgp ? ` — ${sub.monthlyPriceEgp} ج/شهر` : ''}</div>
              {sub.trialEndsAt && sub.status === 'trial' && <div className="text-muted-foreground">التجربة تنتهي {new Date(sub.trialEndsAt).toLocaleDateString('ar-EG')}</div>}
              {sub.currentPeriodEnd && sub.status !== 'trial' && <div className="text-muted-foreground">الفترة الحالية تنتهي {new Date(sub.currentPeriodEnd).toLocaleDateString('ar-EG')}</div>}
            </div>
            <div className="rounded-2xl border bg-card p-3 text-xs leading-5">
              <div className="font-black">الاستخدام مقابل حد الخطة</div>
              <div className="text-muted-foreground">فروع {org.data.usage?.branches ?? '—'} / {sub.limits.maxBranches} · مستخدمون {org.data.usage?.users ?? '—'} / {sub.limits.maxUsers} · منتجات {org.data.usage?.products ?? '—'} / {sub.limits.maxProducts ?? '∞'}</div>
              <div className="text-muted-foreground">مزايا: {Object.entries(sub.features || {}).filter(([, v]) => v).map(([k]) => k).join('، ') || 'الأساسيات فقط'}</div>
            </div>
          </div>
          {!sub.writable && (
            <HonestNote>الاشتراك/التجربة منتهي: البيانات متاحة للقراءة والتقارير، والبيع والتعديل واقفين لحد التفعيل بعد مراجعة تحويل إنستا باي.</HonestNote>
          )}
        </>
      )}
      {serverMode && org.isError && <HonestNote>تعذر قراءة الاشتراك من السيرفر الآن — مش هنعرض حالة مخترعة.</HonestNote>}
      {!serverMode && view.kind === 'desktop-trial' && <p className="text-sm leading-6">أنت في الفترة التجريبية على هذا الجهاز، متبقي <b>{view.daysLeft} يوم</b>. بياناتك لن تُحذف لو التجربة انتهت.</p>}
      {!serverMode && view.kind === 'desktop-active' && <p className="text-sm leading-6">الترخيص مفعّل على هذا الجهاز.</p>}

      {serverMode && (plans.data?.length ?? 0) > 0 && (
        <div className="grid gap-2 sm:grid-cols-3">
          {plans.data!.map(plan => (
            <button key={plan.code} type="button"
              disabled={!['basic', 'growth'].includes(plan.code)}
              onClick={() => ['basic', 'growth'].includes(plan.code) && setPlanCode(plan.code as 'basic' | 'growth')}
              className={`rounded-2xl border bg-card p-3 text-start ${planCode === plan.code ? 'border-[#f59e0b] ring-1 ring-[#f59e0b]' : ''}`}>
              <div className="flex items-center gap-1.5 text-sm font-black"><Sparkles className="size-4 text-[#f59e0b]" /> {plan.name}</div>
              <div className="mt-1 text-base font-black text-[#0b2a5b]">{plan.monthlyPriceEgp ? `${plan.monthlyPriceEgp} ج/شهر` : 'تجربة'}</div>
              <p className="mt-1 text-[11px] leading-4 text-muted-foreground">حتى {plan.max_branches} فرع · {plan.max_users} مستخدم</p>
            </button>
          ))}
        </div>
      )}

      {serverMode && (
        <div className="space-y-3 rounded-2xl border bg-card p-3">
          <div className="flex items-center gap-2 text-sm font-black">
            <Landmark className="size-4 text-[#0b2a5b]" /> الدفع بإنستا باي (يدوي)
          </div>
          <ol className="list-decimal space-y-1 ps-5 text-xs leading-5 text-muted-foreground">
            {(instructions?.steps || []).map((step, i) => <li key={i}>{step}</li>)}
          </ol>
          {instructions?.configured ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-muted p-2 text-xs">
              <span>حوّل إلى:</span>
              <b dir="ltr" className="font-mono">{instructions.recipient}</b>
              {instructions.recipientName && <span>({instructions.recipientName})</span>}
              <Button size="sm" variant="outline" className="h-8 rounded-lg text-xs"
                onClick={() => { void navigator.clipboard?.writeText(instructions.recipient || ''); toast.success('اتنسخ حساب إنستا باي') }}>
                <Copy className="size-3.5" /> نسخ
              </Button>
              {instructions.supportPhone && <span className="text-muted-foreground">للاستفسار: <span dir="ltr">{instructions.supportPhone}</span></span>}
            </div>
          ) : (
            <HonestNote>حساب إنستا باي لسه ما اتظبطش على السيرفر — تواصل مع الدعم قبل التحويل، وما تحوّلش لأي رقم غير مؤكد.</HonestNote>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <Label>عدد الشهور</Label>
              <div className="mt-1 flex gap-1">
                {[1, 3, 6, 12].map(m => (
                  <Button key={m} size="sm" variant={months === m ? 'default' : 'outline'}
                    className="h-10 flex-1 rounded-xl text-xs font-black" onClick={() => setMonths(m)}>{m}</Button>
                ))}
              </div>
            </div>
            <div className="rounded-xl bg-muted p-2 text-center">
              <div className="text-[11px] text-muted-foreground">إجمالي التحويل</div>
              <div className="text-lg font-black text-[#0b2a5b]">{total} جنيه</div>
            </div>
            <div>
              <Label htmlFor="instapay-ref">رقم/مرجع عملية إنستا باي *</Label>
              <Input id="instapay-ref" dir="ltr" className="mt-1 h-11 text-left" value={proofReference}
                onChange={e => setProofReference(e.target.value)} placeholder="من إيصال التحويل" />
            </div>
            <div>
              <Label htmlFor="instapay-sender">اسم المُحوِّل</Label>
              <Input id="instapay-sender" className="mt-1 h-11" value={senderName}
                onChange={e => setSenderName(e.target.value)} placeholder="كما يظهر في إنستا باي" />
            </div>
            <div>
              <Label htmlFor="instapay-phone">رقم تليفون المُحوِّل</Label>
              <Input id="instapay-phone" dir="ltr" inputMode="tel" className="mt-1 h-11 text-left" value={senderPhone}
                onChange={e => setSenderPhone(e.target.value)} placeholder="01xxxxxxxxx" />
            </div>
            <div className="flex items-end">
              <Button className="h-11 w-full rounded-xl text-xs font-black"
                disabled={role !== 'admin' || busy || !proofReference.trim()} onClick={() => void submitProof()}>
                {busy ? 'جارٍ الإرسال…' : 'إرسال إثبات التحويل للمراجعة'}
              </Button>
            </div>
          </div>
          {role !== 'admin' && <p className="text-[11px] text-muted-foreground">إدارة الاشتراك وإرسال إثبات التحويل لمالك المتجر فقط.</p>}
          {(billing.data?.requests?.length ?? 0) > 0 && (
            <div className="space-y-1">
              <div className="text-xs font-black">طلباتك</div>
              {billing.data!.requests.map(req => (
                <div key={req.id} className="flex flex-wrap items-center gap-2 rounded-xl border p-2 text-xs">
                  <b>{STATUS_LABEL[req.status] || req.status}</b>
                  <span>{req.amount} ج · {req.months || 1} شهر</span>
                  <span dir="ltr" className="font-mono text-muted-foreground">{req.proofReference || req.proof_reference}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {serverMode && isPlatformAdmin && (
        <div className="space-y-2 rounded-2xl border border-[#ffd9a0] bg-[#fffaf0] p-3">
          <div className="text-sm font-black">مراجعة تحويلات إنستا باي (أدمن المنصة)</div>
          {(reviewQueue.data?.items?.length ?? 0) === 0 && (
            <p className="text-xs text-muted-foreground">مفيش طلبات قيد المراجعة دلوقتي.</p>
          )}
          {reviewQueue.data?.items.map(req => (
            <div key={req.id} className="space-y-2 rounded-xl border bg-card p-2 text-xs leading-5">
              <div><b>{req.organizationName}</b> <span dir="ltr" className="font-mono text-muted-foreground">({req.organizationSlug})</span></div>
              <div>{req.planName || req.planCode || req.plan_code} · {req.amount} ج · {req.months || 1} شهر</div>
              <div>رقم العملية: <b dir="ltr" className="font-mono">{req.proofReference || req.proof_reference}</b></div>
              {(req.senderName || req.sender_name) && <div>المُحوِّل: {req.senderName || req.sender_name} {req.senderPhone || req.sender_phone || ''}</div>}
              <div className="flex gap-2">
                <Button size="sm" className="h-10 flex-1 rounded-xl text-xs font-black"
                  disabled={reviewBusy === req.id + 'approve'} onClick={() => void review(req.id, 'approve')}>
                  <Check className="size-4" /> تأكيد الوصول وتفعيل
                </Button>
                <Button size="sm" variant="outline" className="h-10 flex-1 rounded-xl text-xs font-black"
                  disabled={reviewBusy === req.id + 'reject'} onClick={() => void review(req.id, 'reject')}>
                  <X className="size-4" /> رفض
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </PanelCard>
  )
}
