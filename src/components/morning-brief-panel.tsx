'use client'

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, Sunrise } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { formatEGP } from '@/lib/format'
import { useAppStore } from '@/lib/store'
import { addDaysISO, buildMorningBrief, cairoDateString, cairoDayOf } from '@/lib/growth-tools'

async function fetchJson(url: string) {
  const r = await fetch(url)
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || 'brief')
  return j
}
const itemsOf = (j: any): any[] => (Array.isArray(j) ? j : Array.isArray(j?.items) ? j.items : [])

/** Owner morning brief on the dashboard. Manager-only data (intelligence);
 *  renders nothing when the account cannot see it. */
export function MorningBriefPanel() {
  const openSettings = useAppStore(s => s.openSettings)
  const intelligence = useQuery({
    queryKey: ['intelligence', 60],
    queryFn: () => fetchJson('/api/intelligence?stagnantDays=60'),
    retry: false,
  })
  const yesterday = addDaysISO(cairoDateString(), -1)
  const sales = useQuery({
    queryKey: ['sales', 'growth', yesterday],
    // Server filters by Cairo day, so the page cap cannot silently drop
    // yesterday's invoices behind newer ones.
    queryFn: () => fetchJson(`/api/sales?status=completed&from=${yesterday}&to=${yesterday}&pageSize=1000`).then(itemsOf),
    retry: false, enabled: Boolean(intelligence.data),
  })
  const suppliers = useQuery({
    queryKey: ['suppliers'],
    queryFn: () => fetchJson('/api/suppliers').then(itemsOf),
    retry: false, enabled: Boolean(intelligence.data),
  })
  const purchases = useQuery({
    queryKey: ['purchases'],
    queryFn: async () => (await (await import('@/lib/pagination')).fetchAllPages('/api/purchases', { pageSize: 500 })).items,
    retry: false, enabled: Boolean(intelligence.data),
  })

  const brief = useMemo(() => {
    if (!intelligence.data) return null
    const termsDays = Number(localStorage.getItem('kayan-supplier-terms-days') || 14)
    const dues = (suppliers.data ?? []).flatMap((s: any) =>
      (purchases.data ?? [])
        .filter((p: any) => p.supplierId === s.id || p.supplier_id === s.id || p.supplier?.id === s.id || p.supplier?.name === s.name)
        .filter((p: any) => (!p.status || p.status === 'completed') && Number(p.total || 0) > Number(p.paid || 0))
        .map((p: any) => ({
          supplierName: String(s.name || ''),
          amount: Number(p.total || 0) - Number(p.paid || 0),
          dueDate: addDaysISO(cairoDayOf(p.date || p.createdAt || p.created_at), termsDays),
        })))
    return buildMorningBrief({ sales: sales.data ?? [], intelligence: intelligence.data, supplierDues: dues })
  }, [intelligence.data, sales.data, suppliers.data, purchases.data])

  // Reserve the panel's space while its data loads: inserting the brief
  // late used to shove the whole dashboard down (CLS ~0.32).
  const briefLoading = intelligence.isLoading ||
    (Boolean(intelligence.data) && (sales.isLoading || suppliers.isLoading || purchases.isLoading))
  if (briefLoading) {
    return (
      <Card className="kayan-morning-brief rounded-3xl" aria-hidden="true">
        <CardContent className="min-h-[368px] p-3 sm:min-h-[264px] sm:p-4">
          <Skeleton className="h-5 w-32" />
          <Skeleton className="mt-2 h-6 w-3/4" />
          <Skeleton className="mt-2 h-6 w-1/2" />
          <div className="mt-3 grid gap-2 sm:grid-cols-3">
            <Skeleton className="h-[92px] rounded-2xl" />
            <Skeleton className="h-[92px] rounded-2xl" />
            <Skeleton className="h-[92px] rounded-2xl" />
          </div>
        </CardContent>
      </Card>
    )
  }
  if (!brief) return null
  const loadError = sales.isError || suppliers.isError || purchases.isError
  if (loadError) {
    return (
      <Card className="kayan-morning-brief rounded-3xl">
        <CardContent className="p-3 sm:p-4">
          <div className="flex items-center gap-2 text-sm font-black text-[#0b2a5b]">
            <Sunrise className="size-5" /> تنبيه صباحي
          </div>
          <p className="mt-1 text-sm font-bold text-[#b45309]">
            تعذر تحميل أرقام التنبيه الصباحي دلوقتي — مش هنعرض أصفار بدل أرقام حقيقية.
            <button type="button" className="ms-2 font-black underline underline-offset-2"
              onClick={() => { sales.refetch(); suppliers.refetch(); purchases.refetch() }}>
              حاول تاني
            </button>
          </p>
        </CardContent>
      </Card>
    )
  }
  return (
    <Card className="kayan-morning-brief rounded-3xl">
      <CardContent className="p-3 sm:p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-black text-[#0b2a5b]">
              <Sunrise className="size-5" /> تنبيه صباحي
            </div>
            <p className="mt-1 line-clamp-2 text-sm font-black leading-6" title={brief.headline}>{brief.headline}</p>
          </div>
          <Button variant="outline" className="h-9 shrink-0 rounded-xl bg-white text-[11px] font-black" onClick={() => openSettings('growth')}>
            كل أدوات النمو <ArrowLeft className="me-1 size-3.5" />
          </Button>
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <div className="min-h-16 rounded-2xl bg-white/80 p-2.5 text-xs">
            <b>قرب ينفد{brief.lowStockTotal > brief.lowStock.length ? ` (${brief.lowStockTotal})` : ''}:</b>{' '}
            {brief.lowStock.length ? brief.lowStock.map(x => `${x.name} (${x.quantity})`).join(' · ') : 'مفيش'}
          </div>
          <div className="min-h-16 rounded-2xl bg-white/80 p-2.5 text-xs">
            <b>اتسأل عليه:</b>{' '}
            {brief.requested.length ? brief.requested.map(x => `${x.query} ×${x.requests}`).join(' · ') : 'مفيش طلبات'}
          </div>
          <div className="min-h-16 rounded-2xl bg-white/80 p-2.5 text-xs">
            <b>مستحقات قريبة:</b>{' '}
            {brief.supplierDueSoon.length
              ? brief.supplierDueSoon.map(d => `${d.supplierName} ${formatEGP(d.amount)} ج.م${d.overdue ? ' (متأخرة)' : ''}`).join(' · ')
              : 'مفيش'}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
