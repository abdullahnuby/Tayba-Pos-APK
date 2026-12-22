'use client'

import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Building2, CreditCard, LayoutTemplate, PlugZap, Rocket, ShoppingBag, Wifi, WifiOff, WifiOff as OfflineIcon,
} from 'lucide-react'
import { offlineView } from '@/lib/sellable'
import { SELLABLE_TABS, sellableTabFromSearch, type SellableTabKey } from '@/lib/sellable-tabs'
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
 *
 * Organised as tabs (Abdullah, 2026-12-22: "المفروض الصفحة دي تبقى
 * تبويبات علشان السهولة بدل ما كله تحت بعض"). Every panel stays mounted
 * and only the active tab is shown, so polling (new online orders), form
 * drafts and panel state keep working exactly as before — switching tabs
 * never resets or breaks a function.
 */

const TAB_ICONS: Record<SellableTabKey, typeof ShoppingBag> = {
  store: ShoppingBag,
  setup: LayoutTemplate,
  growth: Rocket,
  branches: Building2,
  offline: OfflineIcon,
  subscription: CreditCard,
  integrations: PlugZap,
}

export function SellableHubSection({ user }: { user: { role: 'admin' | 'manager' | 'cashier'; name: string } }) {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const [online, setOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true)
  const { branches, selected } = useBranches()
  const [tab, setTab] = useState<SellableTabKey>(() =>
    typeof window !== 'undefined' ? sellableTabFromSearch(window.location.search) : 'store')
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  // New-order badge on the store tab. Shares the panel's own query key, so
  // it reads the same cached list the panel polls every minute — no extra
  // request while the panel shows all orders.
  const orders = useQuery<{ items: { status: string }[] }>({
    queryKey: ['online-orders', ''],
    queryFn: async () => {
      const r = await fetch('/api/online-orders')
      const j = await r.json().catch(() => null)
      if (!r.ok) throw new Error(j?.error || 'تعذر تحميل الطلبات')
      return j
    },
    retry: false,
    refetchInterval: 60_000,
    enabled: serverMode,
  })
  const newOrders = (orders.data?.items ?? []).filter((o) => o.status === 'new').length

  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])

  const selectTab = (key: SellableTabKey, focus = false) => {
    setTab(key)
    // Keep the chosen tab in the URL so refresh/share lands on the same tab.
    try {
      const url = new URL(window.location.href)
      url.searchParams.set('tab', key)
      window.history.replaceState(null, '', url)
    } catch { /* non-browser */ }
    const idx = SELLABLE_TABS.findIndex((t) => t.key === key)
    // On mobile the tab bar scrolls sideways: keep the chosen tab in view.
    tabRefs.current[idx]?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
    if (focus) tabRefs.current[idx]?.focus()
  }

  const onTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    // RTL: ArrowLeft moves to the next tab visually, ArrowRight to previous.
    let next: number | null = null
    if (e.key === 'ArrowLeft') next = (idx + 1) % SELLABLE_TABS.length
    else if (e.key === 'ArrowRight') next = (idx - 1 + SELLABLE_TABS.length) % SELLABLE_TABS.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = SELLABLE_TABS.length - 1
    if (next !== null) {
      e.preventDefault()
      selectTab(SELLABLE_TABS[next].key, true)
    }
  }

  const view = offlineView({ online, serverMode })
  const active = SELLABLE_TABS.find((t) => t.key === tab) ?? SELLABLE_TABS[0]

  return (
    <div className="space-y-4 pb-24">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl font-black tracking-tight">جاهزية البيع والإعداد</h2>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
            كل اللي يمنع بيع كيان لعميل جديد، متقسم تبويبات وبحالته الحقيقية. اختار التبويب اللي محتاجه بدل ما تنزل في الصفحة كلها.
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
        <StateBadge state="unknown" label="الاشتراك: من تبويب الاشتراك" />
        <StateBadge state="needs-approval" label="ETA: يحتاج اعتماد" />
      </div>

      <div className="sticky top-2 z-20 -mx-1 rounded-3xl border bg-card/95 p-2 shadow-sm backdrop-blur">
        <div className="flex gap-1.5 overflow-x-auto pb-0.5 lg:flex-wrap" role="tablist" aria-label="أقسام جاهزية البيع والإعداد">
          {SELLABLE_TABS.map((t, idx) => {
            const Icon = TAB_ICONS[t.key]
            const isActive = tab === t.key
            return (
              <button
                key={t.key}
                ref={(el) => { tabRefs.current[idx] = el }}
                type="button"
                role="tab"
                id={`sellable-tab-${t.key}`}
                aria-selected={isActive}
                aria-controls={`sellable-panel-${t.key}`}
                title={t.hint}
                onClick={() => selectTab(t.key)}
                onKeyDown={(e) => onTabKeyDown(e, idx)}
                className={`relative flex shrink-0 items-center gap-1.5 rounded-full border px-3.5 py-2.5 text-xs font-black transition-colors lg:flex-1 lg:justify-center ${isActive ? 'border-primary bg-primary text-primary-foreground shadow-sm' : 'bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground'}`}
              >
                <Icon className="size-4 shrink-0" />
                {t.label}
                {t.key === 'store' && newOrders > 0 && (
                  <span className={`inline-flex min-w-5 items-center justify-center rounded-full px-1 text-[10px] font-black ${isActive ? 'bg-white text-primary' : 'bg-[#dc2626] text-white'}`} aria-label={`${newOrders} طلب جديد`}>
                    {newOrders}
                  </span>
                )}
              </button>
            )
          })}
        </div>
        <p className="px-2 pt-1.5 text-[11px] font-bold text-muted-foreground">{active.hint}</p>
      </div>

      {/* All panels stay mounted; only the active tab is visible. */}
      <div role="tabpanel" id="sellable-panel-store" aria-labelledby="sellable-tab-store" hidden={tab !== 'store'} className={tab === 'store' ? 'space-y-4' : 'hidden'}>
        <OnlineStorePanel />
      </div>
      <div role="tabpanel" id="sellable-panel-setup" aria-labelledby="sellable-tab-setup" hidden={tab !== 'setup'} className={tab === 'setup' ? 'space-y-4' : 'hidden'}>
        <StoreTemplatesPanel />
        <OnboardingPanel />
      </div>
      <div role="tabpanel" id="sellable-panel-growth" aria-labelledby="sellable-tab-growth" hidden={tab !== 'growth'} className={tab === 'growth' ? 'space-y-4' : 'hidden'}>
        <GrowthToolsPanel />
      </div>
      <div role="tabpanel" id="sellable-panel-branches" aria-labelledby="sellable-tab-branches" hidden={tab !== 'branches'} className={tab === 'branches' ? 'space-y-4' : 'hidden'}>
        <BranchesPanel role={user.role} />
      </div>
      <div role="tabpanel" id="sellable-panel-offline" aria-labelledby="sellable-tab-offline" hidden={tab !== 'offline'} className={tab === 'offline' ? 'space-y-4' : 'hidden'}>
        <OfflineQueuePanel />
        <BackupRestorePanel role={user.role} />
      </div>
      <div role="tabpanel" id="sellable-panel-subscription" aria-labelledby="sellable-tab-subscription" hidden={tab !== 'subscription'} className={tab === 'subscription' ? 'space-y-4' : 'hidden'}>
        <SubscriptionPanel role={user.role} />
      </div>
      <div role="tabpanel" id="sellable-panel-integrations" aria-labelledby="sellable-tab-integrations" hidden={tab !== 'integrations'} className={tab === 'integrations' ? 'space-y-4' : 'hidden'}>
        <IntegrationsPanel />
        <MonitoringPanel />
      </div>
    </div>
  )
}
