'use client'

import { useEffect, useState } from 'react'
import { Wifi, WifiOff } from 'lucide-react'
import { offlineView } from '@/lib/sellable'
import { OnboardingPanel } from './OnboardingPanel'
import { StoreTemplatesPanel } from './StoreTemplatesPanel'
import { OnlineStorePanel } from './OnlineStorePanel'
import { GrowthToolsPanel } from './GrowthToolsPanel'
import { BranchesPanel } from './BranchesPanel'
import { SubscriptionPanel } from './SubscriptionPanel'
import { BackupRestorePanel } from './OfflineBackupPanel'
import { OfflineQueuePanel } from './OfflineQueuePanel'
import { IntegrationsPanel } from './IntegrationsPanel'
import { MonitoringPanel } from './MonitoringPanel'
import { ReportProblemButton } from './ReportProblem'
import { StateBadge } from './status-bits'
import { useBranches } from './use-branches'

/**
 * "جاهزية البيع والإعداد" — front-end path for the sellable-product gaps:
 * onboarding/guided import, branches/transfers/aggregate, subscription,
 * offline/sync, backup/restore, ETA/payment/printers readiness and
 * report-a-problem. Server-dependent execution is labelled, never faked.
 */
export function SellableHubSection({ user }: { user: { role: 'admin' | 'manager' | 'cashier'; name: string } }) {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const [online, setOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true)
  const { branches, selected } = useBranches()

  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])

  const view = offlineView({ online, serverMode })

  return (
    <div className="space-y-4 pb-24">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl font-black tracking-tight">جاهزية البيع والإعداد</h2>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
            كل اللي يمنع بيع كيان لعميل جديد، في شاشة واحدة وبحالته الحقيقية: إعداد موجّه، فروع وتحويلات، اشتراك، أوفلاين، نسخ واستعادة، وETA ودفع وطابعات.
          </p>
        </div>
        <ReportProblemButton role={user.role} />
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-3xl border bg-card p-3">
        <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-black ${online ? 'border-[#bbe6c9] bg-[#e8f7ee] text-[#15803d]' : 'border-[#ffd9a0] bg-[#fff1d6] text-[#d97706]'}`}>
          {online ? <Wifi className="size-3.5" /> : <WifiOff className="size-3.5" />}
          {view.label}
        </span>
        <StateBadge state="unknown" label={selected ? `الفرع المختار: ${selected.name}` : 'لا فرع مختار'} />
        <StateBadge state={branches.length > 1 ? 'unknown' : 'needs-server'} label={`${branches.length} فرع ظاهر`} />
        <StateBadge state="unknown" label="الاشتراك: من السيرفر تحت" />
        <StateBadge state="needs-approval" label="ETA: يحتاج اعتماد" />
      </div>

      <OnlineStorePanel />
      <StoreTemplatesPanel />
      <GrowthToolsPanel />
      <OnboardingPanel />
      <BranchesPanel role={user.role} />
      <OfflineQueuePanel />
      <div className="grid items-start gap-4 xl:grid-cols-2">
        <SubscriptionPanel role={user.role} />
        <BackupRestorePanel role={user.role} />
        <MonitoringPanel />
      </div>
      <IntegrationsPanel />
    </div>
  )
}
