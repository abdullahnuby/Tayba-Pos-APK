'use client'

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, Sunrise } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { formatEGP } from '@/lib/format'
import { useAppStore } from '@/lib/store'
import { addDaysISO, buildMorningBrief } from '@/lib/growth-tools'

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
  const setSection = useAppStore(s => s.setSection)
  const intelligence = useQuery({
    queryKey: ['intelligence', 60],
    queryFn: () => fetchJson('/api/intelligence?stagnantDays=60'),
    retry: false,
  })
  const sales = useQuery({
    queryKey: ['sales', 'growth'],
    queryFn: () => fetchJson('/api/sales?status=completed&pageSize=500').then(itemsOf),
    retry: false, enabled: Boolean(intelligence.data),
  })
  const suppliers = useQuery({
    queryKey: ['suppliers'],
    queryFn: () => fetchJson('/api/suppliers').then(itemsOf),
    retry: false, enabled: Boolean(intelligence.data),
  })
  const purchases = useQuery({
    queryKey: ['purchases'],
    queryFn: () => fetchJson('/api/purchases?pageSize=200').then(itemsOf),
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
          dueDate: addDaysISO(String(p.date || p.createdAt || p.created_at || '').slice(0, 10), termsDays),
        })))
    return buildMorningBrief({ sales: sales.data ?? [], intelligence: intelligence.data, supplierDues: dues })
  }, [intelligence.data, sales.data, suppliers.data, purchases.data])

  if (!brief) return null
  return (
    <Card className="rounded-3xl border-[#cbd8ea] bg-[#eef3fb]">
      <CardContent className="p-3 sm:p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-black text-[#0b2a5b]">
              <Sunrise className="size-5" /> تنبيه صباحي
            </div>
            <p className="mt-1 text-sm font-black leading-6">{brief.headline}</p>
          </div>
          <Button variant="outline" className="h-9 shrink-0 rounded-xl bg-white text-[11px] font-black" onClick={() => setSection('launch')}>
            كل أدوات النمو <ArrowLeft className="me-1 size-3.5" />
          </Button>
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <div className="rounded-2xl bg-white/80 p-2.5 text-xs">
            <b>قرب ينفد:</b>{' '}
            {brief.lowStock.length ? brief.lowStock.map(x => `${x.name} (${x.quantity})`).join(' · ') : 'مفيش'}
          </div>
          <div className="rounded-2xl bg-white/80 p-2.5 text-xs">
            <b>اتسأل عليه:</b>{' '}
            {brief.requested.length ? brief.requested.map(x => `${x.query} ×${x.requests}`).join(' · ') : 'مفيش طلبات'}
          </div>
          <div className="rounded-2xl bg-white/80 p-2.5 text-xs">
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
