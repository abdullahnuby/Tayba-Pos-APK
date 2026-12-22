'use client'

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ArrowLeft, CheckCircle2, Circle, FileSpreadsheet, Rocket } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useAppStore, type SectionKey } from '@/lib/store'
import { onboardingProgress, onboardingSteps, readJson, writeJson, SELLABLE_KEYS } from '@/lib/sellable'
import { ProductExcelTools } from '@/components/sections/ProductExcelTools'
import { PanelCard, StateBadge } from './status-bits'
import { useBranches } from './use-branches'

async function countOf(url: string): Promise<number | null> {
  try {
    const r = await fetch(url)
    if (!r.ok) return null
    const data = await r.json()
    if (Array.isArray(data)) return data.length
    if (Array.isArray(data.items)) return data.items.length
    return null
  } catch {
    return null
  }
}

interface ServerOnboarding { steps: Array<{ key: string; label: string; done: boolean }>; doneCount: number; totalSteps: number; percent: number }

export function OnboardingPanel() {
  const qc = useQueryClient()
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const setSection = useAppStore(s => s.setSection)
  const server = useQuery<ServerOnboarding>({
    queryKey: ['onboarding'],
    queryFn: async () => { const r = await fetch('/api/onboarding'); if (!r.ok) throw new Error('onboarding'); return r.json() },
    enabled: serverMode, retry: false,
  })
  async function patchFlag(flag: string, value: boolean) {
    try {
      const r = await fetch('/api/onboarding', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [flag]: value }) })
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'تعذر الحفظ')
      qc.invalidateQueries({ queryKey: ['onboarding'] })
    } catch (e) { toast.error(e instanceof Error ? e.message : 'تعذر حفظ الخطوة') }
  }
  const { branches } = useBranches()
  const [manual, setManual] = useState<Record<string, boolean>>(() => readJson(SELLABLE_KEYS.onboardingDone, {}))

  const signals = useQuery({
    queryKey: ['onboarding-signals'],
    queryFn: async () => {
      const [settingsRes, products, users, sales] = await Promise.all([
        fetch('/api/store-settings').then(r => (r.ok ? r.json() : null)).catch(() => null),
        countOf('/api/products?pageSize=1'),
        countOf('/api/users'),
        countOf('/api/sales?status=completed&pageSize=1'),
      ])
      let printerConfigured = false
      try {
        const cfg = JSON.parse(localStorage.getItem('kayan-device-config-v1') || '{}')
        printerConfigured = Boolean(cfg.receiptPrinter || cfg.labelPrinter)
      } catch { /* ignore */ }
      return {
        storeNameSet: Boolean(settingsRes?.storeName && String(settingsRes.storeName).trim()),
        productsCount: products,
        usersCount: users,
        branchesCount: branches.length || null,
        printerConfigured,
        backupDone: Boolean(readJson<{ at?: string } | null>(SELLABLE_KEYS.lastBackup, null)?.at),
        firstSaleDone: sales == null ? null : sales > 0,
      }
    },
    retry: false,
  })

  const steps = onboardingSteps(
    signals.data ?? { storeNameSet: false, productsCount: null, usersCount: null, branchesCount: branches.length || null, printerConfigured: false, backupDone: false, firstSaleDone: null },
  )
  const localProgress = onboardingProgress(steps, manual)
  const progress = server.data ? { done: server.data.doneCount, total: server.data.totalSteps, percent: server.data.percent } : localProgress
  const serverDone = (key: string) => server.data?.steps.find(st => st.key === key)?.done

  const toggleManual = (key: string, value: boolean) => {
    const next = { ...manual, [key]: value }
    setManual(next)
    writeJson(SELLABLE_KEYS.onboardingDone, next)
  }

  return (
    <PanelCard
      icon={<Rocket className="size-4" />}
      title="بداية سريعة — إعداد المحل خطوة خطوة"
      description="قائمة إعداد حقيقية: اللي يقدر البرنامج يكتشفه بيعلّم عليه لوحده، والباقي تأكده أنت بعد ما تعمله على جهازك."
      badge={<StateBadge state={progress.percent === 100 ? 'ready' : 'unknown'} label={`${progress.done}/${progress.total} — ${progress.percent}%`} />}
    >
      <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={progress.percent} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full rounded-full bg-[#f59e0b] transition-all" style={{ width: `${progress.percent}%` }} />
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {steps.map(step => {
          const serverKey = ({ import: 'products', branches: 'branch', users: 'users', printer: 'printer', 'first-sale': 'firstSale', store: 'organization' } as Record<string, string>)[step.key]
          const done = (serverKey ? serverDone(serverKey) : undefined) ?? (step.detected === true || manual[step.key])
          return (
            <div key={step.key} className={`flex items-start gap-2.5 rounded-2xl border p-3 ${done ? 'border-[#bbe6c9] bg-[#e8f7ee]/60' : 'bg-card'}`}>
              {done ? <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-[#15803d]" /> : <Circle className="mt-0.5 size-5 shrink-0 text-muted-foreground" />}
              <div className="min-w-0 flex-1">
                <div className="text-sm font-black">{step.label}</div>
                <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">{step.hint}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  {step.detected === true && <span className="text-[11px] font-black text-[#15803d]">مكتشفة تلقائيًا</span>}
                  {step.detected === false && <span className="text-[11px] font-black text-[#d97706]">لسه ناقصة</span>}
                  {step.detected === null && (
                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px] font-bold">
                      <input type="checkbox" className="size-4 accent-[#0b2a5b]" checked={Boolean(manual[step.key])} onChange={e => { toggleManual(step.key, e.target.checked); if (serverMode && step.key === 'printer') void patchFlag('printerTested', e.target.checked) }} />
                      عملتها بنفسي
                    </label>
                  )}
                  <button type="button" className="inline-flex items-center gap-1 text-[11px] font-black text-[#0b2a5b] underline-offset-2 hover:underline" onClick={() => setSection(step.section as SectionKey)}>
                    افتح <ArrowLeft className="size-3" />
                  </button>
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {serverMode && server.data && (
        <div className="flex flex-wrap gap-2">
          {([['taxProfile', 'taxProfileDone', 'البيانات الضريبية جاهزة'], ['training', 'trainingDone', 'البائع اتدرب']] as const).map(([key, flag, label]) => (
            <label key={key} className="flex cursor-pointer items-center gap-2 rounded-full border bg-card px-3 py-2 text-xs font-black">
              <input type="checkbox" className="size-4 accent-[#0b2a5b]" checked={Boolean(serverDone(key))} onChange={e => void patchFlag(flag, e.target.checked)} />
              {label} (محفوظة على السيرفر)
            </label>
          ))}
        </div>
      )}
      <div className="rounded-2xl border bg-muted/30 p-3">
        <div className="flex items-center gap-2 text-sm font-black">
          <FileSpreadsheet className="size-4 text-[#0b2a5b]" /> استيراد موجّه من Excel
        </div>
        <ol className="mt-2 grid gap-1.5 text-xs leading-5 text-muted-foreground sm:grid-cols-4">
          <li><b className="text-foreground">١.</b> نزّل القالب واملأ المنتجات والمقاسات والألوان والكميات.</li>
          <li><b className="text-foreground">٢.</b> ارفع الملف — هتظهر معاينة قبل أي حفظ.</li>
          <li><b className="text-foreground">٣.</b> صلّح أخطاء الصفوف (SKU/باركود مكرر، أسعار سالبة).</li>
          <li><b className="text-foreground">٤.</b> اختر تحديث أو تجاهل الموجود، وبعدين استورد.</li>
        </ol>
        <div className="mt-3">
          <ProductExcelTools />
        </div>
        <p className="mt-2 text-[11px] leading-4 text-muted-foreground">تحديث الكميات من الملف يستبدل مخزون الفرع الحالي — فعّله بس لو الملف هو الجرد الصحيح.</p>
      </div>
      <Button variant="outline" className="h-10 rounded-xl text-xs" onClick={() => signals.refetch()} disabled={signals.isFetching}>
        {signals.isFetching ? 'جارٍ الفحص…' : 'إعادة فحص حالة الإعداد'}
      </Button>
    </PanelCard>
  )
}
