'use client'

import { useEffect, useRef, useState } from 'react'
import {
  Building2, CreditCard, HardDriveDownload, PlugZap, Printer, Rocket, ShoppingBag, Users, Wifi, WifiOff,
} from 'lucide-react'
import { SETTINGS_TABS, type SettingsTabKey } from '@/lib/navigation'
import { useAppStore } from '@/lib/store'
import { offlineView } from '@/lib/sellable'
import { StoreSettingsSection } from '@/components/sections/store-settings-section'
import { UsersSection } from '@/components/sections/users-section'
import { DeviceSettingsSection } from '@/components/sections/device-settings-section'
import { PrintCenterSection } from '@/components/sections/print-center-section'
import { SyncSection } from '@/components/sections/sync-section'
import { AuditLogSection } from '@/components/sections/audit-log-section'
import { BranchesPanel } from '@/components/sellable/BranchesPanel'
import { StoreTemplatesPanel } from '@/components/sellable/StoreTemplatesPanel'
import { OnboardingPanel } from '@/components/sellable/OnboardingPanel'
import { OnlineStorePanel } from '@/components/sellable/OnlineStorePanel'
import { GrowthToolsPanel } from '@/components/sellable/GrowthToolsPanel'
import { SubscriptionPanel } from '@/components/sellable/SubscriptionPanel'
import { BackupRestorePanel } from '@/components/sellable/OfflineBackupPanel'
import { OfflineQueuePanel } from '@/components/sellable/OfflineQueuePanel'
import { IntegrationsPanel } from '@/components/sellable/IntegrationsPanel'
import { MonitoringPanel } from '@/components/sellable/MonitoringPanel'
import { StateBadge } from '@/components/sellable/status-bits'
import { useBranches } from '@/components/sellable/use-branches'
import { SectionErrorBoundary } from '@/components/section-error-boundary'

/**
 * ONE settings page (Abdullah, 2026-12-23): everything configured once lives
 * here in 8 tabs — no more "جاهزية البيع والإعداد" beside "الإعدادات" beside
 * "البيانات والنسخ". Daily work (store orders) is in the main menu instead.
 * Panels stay mounted so drafts/polling survive tab switches.
 */

const TAB_ICONS: Record<SettingsTabKey, typeof ShoppingBag> = {
  shop: Building2,
  users: Users,
  store: ShoppingBag,
  devices: Printer,
  backup: HardDriveDownload,
  subscription: CreditCard,
  growth: Rocket,
  system: PlugZap,
}

export function SettingsSection({ user }: { user: { role: 'admin' | 'manager' | 'cashier'; name: string } }) {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const [online, setOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true)
  const { branches, selected } = useBranches()
  const tab = useAppStore((s) => s.settingsTab)
  const setSettingsTab = useAppStore((s) => s.setSettingsTab)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const tabs = SETTINGS_TABS.filter((t) => !t.adminOnly || user.role === 'admin')
  const active = tabs.find((t) => t.key === tab) ?? tabs[0]

  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])

  const selectTab = (key: SettingsTabKey, focus = false) => {
    setSettingsTab(key)
    const idx = tabs.findIndex((t) => t.key === key)
    tabRefs.current[idx]?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
    if (focus) tabRefs.current[idx]?.focus()
  }

  const onTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    let next: number | null = null
    if (e.key === 'ArrowLeft') next = (idx + 1) % tabs.length
    else if (e.key === 'ArrowRight') next = (idx - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = tabs.length - 1
    if (next !== null) {
      e.preventDefault()
      selectTab(tabs[next].key, true)
    }
  }

  const view = offlineView({ online, serverMode })
  const panel = (key: SettingsTabKey, children: React.ReactNode) => (
    <div role="tabpanel" id={`settings-panel-${key}`} aria-labelledby={`settings-tab-${key}`}
      hidden={active.key !== key} className={active.key === key ? 'space-y-4' : 'hidden'}>
      <SectionErrorBoundary sectionLabel={SETTINGS_TABS.find((t) => t.key === key)?.label}>
        {children}
      </SectionErrorBoundary>
    </div>
  )

  return (
    <div className="space-y-4 pb-24">
      <div>
        <h2 className="text-2xl font-black tracking-tight">الإعدادات</h2>
        <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
          مكان واحد لكل حاجة بتتظبط مرة وتتنسي. الشغل اليومي — البيع وطلبات المتجر — بره في القائمة الرئيسية.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-3xl border bg-card p-3">
        <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-black ${online ? 'border-[#bbe6c9] bg-[#e8f7ee] text-[#15803d]' : 'border-[#ffd9a0] bg-[#fff1d6] text-[#d97706]'}`}>
          {online ? <Wifi className="size-3.5" /> : <WifiOff className="size-3.5" />}
          {view.label}
        </span>
        <StateBadge state="unknown" label={selected ? `الفرع المختار: ${selected.name}` : 'لا فرع مختار'} />
        <StateBadge state={branches.length > 1 ? 'unknown' : 'needs-server'} label={`${branches.length} فرع ظاهر`} />
      </div>

      <div className="sticky top-2 z-20 -mx-1 rounded-3xl border bg-card/95 p-2 shadow-sm backdrop-blur">
        <div className="flex gap-1.5 overflow-x-auto pb-0.5 lg:flex-wrap" role="tablist" aria-label="تبويبات الإعدادات">
          {tabs.map((t, idx) => {
            const Icon = TAB_ICONS[t.key]
            const isActive = active.key === t.key
            return (
              <button
                key={t.key}
                ref={(el) => { tabRefs.current[idx] = el }}
                type="button"
                role="tab"
                id={`settings-tab-${t.key}`}
                aria-selected={isActive}
                aria-controls={`settings-panel-${t.key}`}
                title={t.hint}
                onClick={() => selectTab(t.key)}
                onKeyDown={(e) => onTabKeyDown(e, idx)}
                className={`relative flex shrink-0 items-center gap-1.5 rounded-full border px-3.5 py-2.5 text-xs font-black transition-colors lg:flex-1 lg:justify-center ${isActive ? 'border-primary bg-primary text-primary-foreground shadow-sm' : 'bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground'}`}
              >
                <Icon className="size-4 shrink-0" />
                {t.label}
              </button>
            )
          })}
        </div>
        <p className="px-2 pt-1.5 text-[11px] font-bold text-muted-foreground">{active.hint}</p>
      </div>

      {panel('shop', <>
        {user.role === 'admin'
          ? <StoreSettingsSection />
          : <p className="rounded-3xl border bg-card p-4 text-sm font-bold text-muted-foreground">بيانات المحل والضريبة بيعدلها المدير العام بس.</p>}
        <BranchesPanel role={user.role} />
        <StoreTemplatesPanel />
        <OnboardingPanel />
      </>)}
      {user.role === 'admin' && panel('users', <UsersSection />)}
      {panel('store', <OnlineStorePanel mode="settings" />)}
      {panel('devices', <>
        <DeviceSettingsSection />
        <PrintCenterSection />
      </>)}
      {panel('backup', <>
        <OfflineQueuePanel />
        <BackupRestorePanel role={user.role} />
        <SyncSection user={user} />
      </>)}
      {panel('subscription', <SubscriptionPanel role={user.role} />)}
      {panel('growth', <GrowthToolsPanel />)}
      {panel('system', <>
        <IntegrationsPanel />
        <MonitoringPanel />
        {user.role === 'admin' && <AuditLogSection />}
      </>)}
    </div>
  )
}
