'use client'

import { useEffect, useRef } from 'react'
import {
  Building2, CreditCard, HardDriveDownload, PlugZap, Printer, Rocket, ShoppingBag, Users,
} from 'lucide-react'
import { SETTINGS_TABS, type SettingsTabKey } from '@/lib/navigation'
import { useAppStore } from '@/lib/store'
import { StoreSettingsSection } from '@/components/sections/store-settings-section'
import { UsersSection } from '@/components/sections/users-section'
import { DeviceSettingsSection } from '@/components/sections/device-settings-section'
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
  const tab = useAppStore((s) => s.settingsTab)
  const setSettingsTab = useAppStore((s) => s.setSettingsTab)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const tabs = SETTINGS_TABS.filter((t) => !t.adminOnly || user.role === 'admin')
  const active = tabs.find((t) => t.key === tab) ?? tabs[0]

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

  // Deep-linked / restored tab must be visible in the mobile tab strip,
  // not scrolled off-screen (e.g. ?tab=system opened with النظام hidden).
  useEffect(() => {
    const idx = tabs.findIndex((t) => t.key === active.key)
    tabRefs.current[idx]?.scrollIntoView({ block: 'nearest', inline: 'center' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active.key])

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
      <div className="sticky top-[4.25rem] z-30 -mx-1 rounded-3xl border bg-card/95 p-2 shadow-sm backdrop-blur">
        <div className="kayan-scroll-x flex gap-1.5 overflow-x-auto pb-1.5 lg:flex-wrap lg:pb-0.5" role="tablist" aria-label="تبويبات الإعدادات">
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
                className={`relative flex shrink-0 items-center gap-1.5 min-h-11 rounded-full border px-3.5 py-2.5 text-[13px] font-black transition-colors lg:flex-1 lg:justify-center ${isActive ? 'border-primary bg-primary text-primary-foreground shadow-sm' : 'bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground'}`}
              >
                <Icon className="size-4 shrink-0" />
                {t.label}
              </button>
            )
          })}
        </div>
        <p className="px-2 pt-1.5 text-xs font-bold text-muted-foreground">{active.hint}</p>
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
      {panel('devices', <DeviceSettingsSection />)}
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
