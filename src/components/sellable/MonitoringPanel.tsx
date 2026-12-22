'use client'

import { useQuery } from '@tanstack/react-query'
import { Activity, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PanelCard, StateBadge } from './status-bits'

/** Server monitoring: queues, client errors (24h), offline sales, latest backup. */
export function MonitoringPanel() {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const monitoring = useQuery<any>({
    queryKey: ['monitoring'],
    queryFn: async () => {
      const r = await fetch('/api/monitoring')
      if (!r.ok) throw new Error('monitoring')
      return r.json()
    },
    enabled: serverMode,
    retry: false,
    refetchInterval: 60000,
  })
  const d = monitoring.data

  return (
    <PanelCard
      icon={<Activity className="size-4" />}
      title="المراقبة"
      description="طوابير ETA والدفع والأجهزة، أخطاء العميل، ومبيعات الأوفلاين — من السيرفر مباشرة."
      badge={<StateBadge state={!serverMode ? 'unknown' : d ? 'ready' : 'unknown'} label={!serverMode ? 'وضع محلي' : d ? 'الخدمة بترد' : monitoring.isLoading ? 'جارٍ الفحص…' : 'تعذر الفحص'} />}
    >
      {!serverMode && <p className="text-xs leading-5 text-muted-foreground">المراقبة السحابية تظهر في وضع السيرفر؛ محليًا تقارير الأخطاء بتتخزن على الجهاز.</p>}
      {serverMode && monitoring.isError && <p className="text-xs font-bold text-[#d97706]">تعذر قراءة المراقبة من السيرفر الآن.</p>}
      {d && (
        <>
          <div className="grid gap-2 sm:grid-cols-3">
            {[
              ['ETA معلقة', d.queues?.etaPending ?? 0],
              ['دفع معلق', d.queues?.paymentsPending ?? 0],
              ['مهام أجهزة معلقة', d.queues?.hardwarePending ?? 0],
              ['أخطاء آخر 24 ساعة', d.errors24h ?? 0],
              ['مبيعات أوفلاين 24 ساعة', d.offlineSales24h ?? 0],
              ['آخر نسخة احتياطية', d.latestBackup ? `${d.latestBackup.status}${d.latestBackup.restore_tested_at ? ' — استعادة مجربة' : ''}` : 'لا سجل'],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-2xl border bg-card p-3">
                <div className="text-[11px] text-muted-foreground">{label}</div>
                <div className="mt-1 text-sm font-black">{value}</div>
              </div>
            ))}
          </div>
          {d.recentErrors?.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-sm font-black">أحدث الأخطاء</div>
              {d.recentErrors.slice(0, 5).map((e: any) => (
                <p key={e.id} className="rounded-2xl border bg-card p-2.5 text-[11px] leading-4">
                  <b>{e.source}</b> · {new Date(e.created_at).toLocaleString('ar-EG')} — {e.message}
                </p>
              ))}
            </div>
          )}
        </>
      )}
      {serverMode && (
        <Button variant="outline" className="h-10 rounded-xl text-xs" onClick={() => monitoring.refetch()} disabled={monitoring.isFetching}>
          <RefreshCw className={`size-4 ${monitoring.isFetching ? 'animate-spin' : ''}`} /> تحديث المراقبة
        </Button>
      )}
    </PanelCard>
  )
}
