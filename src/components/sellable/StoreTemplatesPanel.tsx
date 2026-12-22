'use client'

import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Baby, BedDouble, CheckCircle2, Eye, LayoutTemplate, Shirt, Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { LABEL_SIZES } from '@/lib/barcode-labels'
import { STORE_TEMPLATES, planTemplateApply, type StoreTemplate } from '@/lib/store-templates'
import { PanelCard, StateBadge } from './status-bits'

const ICONS: Record<StoreTemplate['id'], typeof Shirt> = {
  women: Sparkles,
  kids: Baby,
  men: Shirt,
  home: BedDouble,
}

async function fetchJson(url: string) {
  const r = await fetch(url)
  if (!r.ok) throw new Error(url)
  return r.json()
}

export function StoreTemplatesPanel() {
  const qc = useQueryClient()
  const [preview, setPreview] = useState<StoreTemplate | null>(null)
  const [applying, setApplying] = useState(false)
  const [appliedId, setAppliedId] = useState<string | null>(null)

  const categories = useQuery<{ name: string }[]>({
    queryKey: ['categories'],
    queryFn: async () => {
      const j = await fetchJson('/api/categories').catch(() => [])
      return Array.isArray(j) ? j : (Array.isArray(j?.items) ? j.items : [])
    },
    retry: false,
  })
  const settings = useQuery<Record<string, string>>({
    queryKey: ['store-settings'],
    queryFn: () => fetchJson('/api/store-settings').catch(() => ({})),
    retry: false,
  })

  const plan = useMemo(
    () => (preview ? planTemplateApply(preview, (categories.data ?? []).map(c => c.name), settings.data ?? {}) : null),
    [preview, categories.data, settings.data],
  )
  const currentTemplate = appliedId ?? settings.data?.storeTemplate

  async function apply() {
    if (!plan || applying) return
    setApplying(true)
    const failures: string[] = []
    let added = 0
    for (const name of plan.addCategories) {
      try {
        const r = await fetch('/api/categories', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
        })
        if (!r.ok) throw new Error(name)
        added++
      } catch { failures.push(name) }
    }
    try {
      const r = await fetch('/api/store-settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: plan.settingsToSet }),
      })
      if (!r.ok) throw new Error('settings')
    } catch { failures.push('إعدادات القالب (المقاسات/الملصق/التذييل)') }

    qc.invalidateQueries({ queryKey: ['categories'] })
    qc.invalidateQueries({ queryKey: ['store-settings'] })
    qc.invalidateQueries({ queryKey: ['onboarding'] })
    qc.invalidateQueries({ queryKey: ['onboarding-signals'] })
    setApplying(false)
    if (failures.length) {
      toast.error(`اتطبق جزئيًا: اتضاف ${added} تصنيف، وفشل: ${failures.join('، ')}`)
    } else {
      setAppliedId(plan.template.id)
      setPreview(null)
      toast.success(`قالب «${plan.template.name}» اتطبق: ${added} تصنيف جديد، والمقاسات والملصق جاهزين`)
    }
  }

  return (
    <PanelCard
      icon={<LayoutTemplate className="size-4" />}
      title="قوالب محلات جاهزة — ابدأ من قالب وخليه بتاع محلك"
      description="اختار أقرب قالب لشغلك، وهنجهز لك التصنيفات والمقاسات ومقاس ملصق الباركود وشكل الفاتورة. معاينة قبل أي تنفيذ، ومفيش حاجة بتتمسح من بياناتك."
      badge={currentTemplate
        ? <StateBadge state="ready" label={`القالب الحالي: ${STORE_TEMPLATES.find(t => t.id === currentTemplate)?.name ?? currentTemplate}`} />
        : <StateBadge state="unknown" label="لسه ما اخترتش قالب" />}
    >
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        {STORE_TEMPLATES.map(t => {
          const Icon = ICONS[t.id]
          const isCurrent = currentTemplate === t.id
          return (
            <div key={t.id} className={`flex flex-col rounded-3xl border bg-card p-3 ${isCurrent ? 'border-[#bbe6c9] ring-1 ring-[#bbe6c9]' : ''}`}>
              <span className="flex size-10 items-center justify-center rounded-2xl bg-[#eef3fb] text-[#0b2a5b]">
                <Icon className="size-5" />
              </span>
              <div className="mt-2 flex items-center gap-1.5 text-sm font-black">
                {t.name}
                {isCurrent && <CheckCircle2 className="size-4 shrink-0 text-[#15803d]" />}
              </div>
              <p className="mt-1 flex-1 text-[11px] leading-4 text-muted-foreground">{t.tagline}</p>
              <div className="mt-2 flex flex-wrap gap-1">
                {t.chips.map(chip => (
                  <span key={chip} className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-black text-muted-foreground">{chip}</span>
                ))}
              </div>
              <Button
                className="mt-3 h-10 w-full rounded-2xl bg-[#0f766e] text-xs font-black text-white hover:bg-[#115e59]"
                onClick={() => setPreview(t)}
              >
                <Eye className="me-1.5 size-4" /> {isCurrent ? 'راجع القالب' : 'ابدأ بالقالب ده'}
              </Button>
            </div>
          )
        })}
      </div>
      <p className="text-center text-[11px] font-bold text-muted-foreground">
        معاينة قبل التنفيذ — مفيش حاجة بتتطبق على مخزونك إلا لما تعتمدها بنفسك.
      </p>

      <Dialog open={!!preview} onOpenChange={open => { if (!open && !applying) setPreview(null) }}>
        <DialogContent className="max-h-[92dvh] w-[calc(100vw-1rem)] max-w-lg overflow-y-auto rounded-3xl">
          {plan && (
            <>
              <DialogHeader>
                <DialogTitle className="text-lg font-black">معاينة قالب «{plan.template.name}»</DialogTitle>
                <DialogDescription className="text-xs leading-5">
                  ده بالظبط اللي هيحصل لو اعتمدت. التطبيق إضافة بس — مفيش حذف ولا تعديل على بيانات موجودة.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3 text-sm">
                <section className="rounded-2xl border p-3">
                  <div className="font-black">التصنيفات ({plan.addCategories.length} جديد{plan.skipCategories.length ? ` · ${plan.skipCategories.length} موجود هيتخطى` : ''})</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {plan.template.categories.map(c => {
                      const isNew = plan.addCategories.includes(c)
                      return (
                        <span key={c} className={`rounded-full px-2.5 py-1 text-[11px] font-black ${isNew ? 'bg-[#e8f7ee] text-[#15803d]' : 'bg-muted text-muted-foreground line-through'}`}>
                          {isNew ? '+ ' : ''}{c}
                        </span>
                      )
                    })}
                  </div>
                </section>
                <section className="rounded-2xl border p-3">
                  <div className="font-black">المقاسات المقترحة عند إضافة منتج</div>
                  <div className="mt-2 flex flex-wrap gap-1.5" dir="auto">
                    {plan.template.sizes.map(s => (
                      <span key={s} className="rounded-full bg-[#eef3fb] px-2.5 py-1 text-[11px] font-black text-[#0b2a5b]">{s}</span>
                    ))}
                  </div>
                  {plan.newSizes.length < plan.template.sizes.length && (
                    <p className="mt-2 text-[11px] text-muted-foreground">المقاسات الموجودة عندك هتفضل، ودي هتتضاف عليها.</p>
                  )}
                </section>
                <section className="grid gap-2 sm:grid-cols-2">
                  <div className="rounded-2xl border p-3">
                    <div className="text-[11px] font-black text-muted-foreground">مقاس ملصق الباركود الافتراضي</div>
                    <div className="mt-1 font-black">{LABEL_SIZES.find(x => x.id === plan.template.labelSize)?.label}</div>
                  </div>
                  <div className="rounded-2xl border p-3">
                    <div className="text-[11px] font-black text-muted-foreground">تذييل الفاتورة</div>
                    <div className="mt-1 font-black leading-5">
                      {plan.settingsToSet.receiptFooter ?? 'هيتفضل تذييلك الحالي زي ما هو'}
                    </div>
                  </div>
                </section>
                <ul className="space-y-1 text-[11px] leading-4 text-muted-foreground">
                  {plan.notes.map(note => <li key={note}>• {note}</li>)}
                </ul>
              </div>
              <DialogFooter className="gap-2">
                <Button variant="outline" className="h-11 flex-1 rounded-2xl" onClick={() => setPreview(null)} disabled={applying}>إلغاء</Button>
                <Button className="h-11 flex-1 rounded-2xl bg-[#0f766e] font-black text-white hover:bg-[#115e59]" onClick={apply} disabled={applying}>
                  {applying ? 'جارٍ التطبيق…' : 'اعتمد وطبّق القالب'}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </PanelCard>
  )
}
