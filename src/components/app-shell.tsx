'use client'

import { useEffect, useMemo, useState, type ComponentType } from 'react'
import { Menu, LogOut, TrendingUp, ShoppingCart, Package, Users, User, BarChart3, RefreshCw, LayoutDashboard, RotateCcw, Banknote, Settings, FileClock, ClipboardList, Receipt, Wallet, Printer, Usb, Store, Rocket } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { useAppStore, type SectionKey } from '@/lib/store'
import { DashboardSection } from '@/components/sections/dashboard-section'
import { ProductsSection } from '@/components/sections/products-section'
import { PurchasesSection } from '@/components/sections/purchases-section'
import { SalesSection } from '@/components/sections/sales-section'
import { SuppliersSection } from '@/components/sections/suppliers-section'
import { CustomersSection } from '@/components/sections/customers-section'
import { ReportsSection } from '@/components/sections/reports-section'
import { AccountingSection } from '@/components/sections/accounting-section'
import { SalesInvoicesSection } from '@/components/sections/sales-invoices-section'
import { SyncSection } from '@/components/sections/sync-section'
import { ReturnsSection } from '@/components/sections/returns-section'
import { RegisterSection } from '@/components/sections/register-section'
import { StoreSettingsSection } from '@/components/sections/store-settings-section'
import { AuditLogSection } from '@/components/sections/audit-log-section'
import { UsersSection } from '@/components/sections/users-section'
import { StockAdjustmentsSection } from '@/components/sections/stock-adjustments-section'
import { PrintCenterSection } from '@/components/sections/print-center-section'
import { DeviceSettingsSection } from '@/components/sections/device-settings-section'
import { SellableHubSection } from '@/components/sellable/SellableHubSection'
import { BranchSwitcher } from '@/components/sellable/BranchSwitcher'
import { ReportProblemButton } from '@/components/sellable/ReportProblem'
import { OfflineStatusBadge } from '@/components/sellable/OfflineStatusBadge'
import { installOfflineRuntime } from '@/components/sellable/offline-runtime'
import { KayanBrand, KayanMark } from '@/components/kayan-brand'
import { SectionErrorBoundary } from '@/components/section-error-boundary'
import { PwaInstallButton } from '@/components/pwa-install'

export interface SessionUser {
  id: string
  username: string
  name: string
  role: 'admin' | 'manager' | 'cashier'
}

interface NavItem {
  key: SectionKey
  label: string
  mobileLabel?: string
  icon: ComponentType<{ className?: string }>
  roles: Array<SessionUser['role']>
  group: 'operations' | 'inventory' | 'people' | 'management'
}

const GROUP_LABELS = {
  operations: 'التشغيل',
  inventory: 'المخزون',
  people: 'العملاء والموردون',
  management: 'الإدارة والتقارير',
} as const

const NAV_ITEMS: NavItem[] = [
  { key: 'dashboard', label: 'لوحة التحكم', icon: LayoutDashboard, roles: ['admin', 'manager'], group: 'operations' },
  { key: 'sales', label: 'نقطة البيع', icon: TrendingUp, roles: ['admin', 'manager', 'cashier'], group: 'operations' },
  { key: 'register', label: 'الورديات', icon: Banknote, roles: ['admin', 'manager'], group: 'operations' },
  { key: 'products', label: 'المنتجات والمخزون', mobileLabel: 'المنتجات', icon: Package, roles: ['admin', 'manager'], group: 'inventory' },
  { key: 'purchases', label: 'المشتريات', icon: ShoppingCart, roles: ['admin', 'manager'], group: 'inventory' },
  { key: 'stock-adjustments', label: 'الجرد والتسويات', icon: ClipboardList, roles: ['admin', 'manager'], group: 'inventory' },
  { key: 'returns', label: 'المرتجعات', icon: RotateCcw, roles: ['admin', 'manager'], group: 'operations' },
  { key: 'sales-invoices', label: 'فواتير المبيعات', icon: Receipt, roles: ['admin', 'manager'], group: 'management' },
  { key: 'suppliers', label: 'الموردون', icon: Users, roles: ['admin', 'manager'], group: 'people' },
  { key: 'customers', label: 'العملاء', icon: User, roles: ['admin', 'manager'], group: 'people' },
  { key: 'reports', label: 'التقارير', icon: BarChart3, roles: ['admin', 'manager'], group: 'management' },
  { key: 'print-center', label: 'مركز الطباعة', icon: Printer, roles: ['admin', 'manager'], group: 'management' },
  { key: 'accounting', label: 'المحاسبة', icon: Wallet, roles: ['admin', 'manager'], group: 'management' },
  { key: 'sync', label: 'البيانات والنسخ', icon: RefreshCw, roles: ['admin', 'manager'], group: 'management' },
  { key: 'audit', label: 'سجل العمليات', icon: FileClock, roles: ['admin'], group: 'management' },
  { key: 'users', label: 'المستخدمون', icon: Users, roles: ['admin'], group: 'management' },
  { key: 'settings', label: 'الإعدادات', icon: Settings, roles: ['admin'], group: 'management' },
  { key: 'devices', label: 'الأجهزة والاتصال', icon: Usb, roles: ['admin', 'manager'], group: 'management' },
  { key: 'launch', label: 'جاهزية البيع والإعداد', mobileLabel: 'الإعداد', icon: Rocket, roles: ['admin', 'manager'], group: 'management' },
]

// Mobile bottom bar: نقطة البيع sits in the exact center, raised and
// highlighted, flanked by the four everyday sections. Desktop/sidebar
// order (NAV_ITEMS) is untouched.
const MOBILE_NAV_KEYS: SectionKey[] = ['dashboard', 'register', 'sales', 'products', 'purchases']

function BrandMark({ className }: { className?: string }) {
  return <KayanMark className={className} />
}

function NavList({ user, onNavigate }: { user: SessionUser; onNavigate?: () => void }) {
  const activeSection = useAppStore((s) => s.activeSection)
  const setSection = useAppStore((s) => s.setSection)
  const items = NAV_ITEMS.filter((i) => i.roles.includes(user.role))
  const groups = (Object.keys(GROUP_LABELS) as NavItem['group'][]).map(group => ({ group, items: items.filter(i => i.group === group) })).filter(g => g.items.length)
  return (
    <nav className="space-y-5 p-3" aria-label="القائمة الرئيسية">
      {groups.map(({ group, items }) => (
        <div key={group} className="kayan-nav-section">
          <p className="kayan-nav-section__label">{GROUP_LABELS[group]}</p>
          <div className="space-y-1">
            {items.map(item => {
              const Icon = item.icon
              const active = activeSection === item.key
              return (
                <button
                  key={item.key}
                  onClick={() => { setSection(item.key); onNavigate?.() }}
                  className={cn('kayan-nav-item flex w-full items-center gap-3 px-3 text-sm font-bold transition outline-none', active ? 'is-active' : 'text-muted-foreground')}
                  aria-current={active ? 'page' : undefined}
                >
                  <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', active ? 'bg-[#f59e0b] text-white' : 'bg-[#eef3fb] text-[#0b2a5b]')}>
                    <Icon className="size-[17px]" />
                  </span>
                  <span className="truncate">{item.label}</span>
                </button>
              )
            })}
          </div>
        </div>
      ))}
    </nav>
  )
}

function SectionRenderer({ section, user, onLogout }: { section: SectionKey; user: SessionUser; onLogout: () => void }) {
  const allowed = NAV_ITEMS.find(n => n.key === section)?.roles
  if (allowed && !allowed.includes(user.role)) section = user.role === 'cashier' ? 'sales' : 'dashboard'
  switch (section) {
    case 'dashboard': return <DashboardSection />
    case 'products': return <ProductsSection />
    case 'purchases': return <PurchasesSection />
    case 'sales': return <SalesSection user={user} onLogout={onLogout} />
    case 'suppliers': return <SuppliersSection />
    case 'customers': return <CustomersSection />
    case 'returns': return <ReturnsSection />
    case 'sales-invoices': return <SalesInvoicesSection />
    case 'register': return <RegisterSection user={user} />
    case 'stock-adjustments': return <StockAdjustmentsSection />
    case 'reports': return <ReportsSection />
    case 'accounting': return <AccountingSection />
    case 'sync': return <SyncSection user={user} />
    case 'audit': return <AuditLogSection />
    case 'users': return <UsersSection />
    case 'settings': return <StoreSettingsSection />
    case 'print-center': return <PrintCenterSection />
    case 'devices': return <DeviceSettingsSection />
    case 'launch': return <SellableHubSection user={user} />
    default: return <DashboardSection />
  }
}

export function AppShell({ user, onLogout }: { user: SessionUser; onLogout: () => void }) {
  const activeSection = useAppStore(s => s.activeSection)
  const setSection = useAppStore(s => s.setSection)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [today, setToday] = useState('')
  // Offline runtime: catalog cache priming, sale-queue sync on reconnect,
  // sanitized error capture. POS checkout itself is untouched (WIP there).
  useEffect(() => installOfflineRuntime(), [])
  useEffect(() => { setToday(new Date().toLocaleDateString('ar-EG', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })) }, [])

  // A cashier can never enter administration from a stale persisted section.
  useEffect(() => {
    if (user.role === 'cashier' && activeSection !== 'sales') setSection('sales')
  }, [user.role, activeSection, setSection])

  const currentLabel = useMemo(() => NAV_ITEMS.find(n => n.key === activeSection)?.label || 'الوردية', [activeSection])

  return (
    <div className={cn('kayan-app-shell min-h-screen bg-background flex flex-col', user.role === 'cashier' && 'cashier-app-shell', user.role !== 'cashier' && activeSection === 'sales' && 'pos-embedded-shell')}>
      <header className={cn('kayan-app-header sticky top-0 z-40 border-b bg-white/95 backdrop-blur-xl', activeSection === 'sales' && 'hidden lg:block')}>
        <div className="kayan-app-header__inner flex h-14 items-center gap-2 px-3 lg:h-14 lg:gap-3 lg:px-5">
          <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
            <SheetTrigger asChild><Button variant="ghost" size="icon" className="lg:hidden" aria-label="فتح القائمة"><Menu className="size-5" /></Button></SheetTrigger>
            <SheetContent side="right" className="kayan-mobile-drawer w-80 p-0"><SheetTitle className="sr-only">القائمة الجانبية</SheetTitle><div className="border-b p-5"><KayanBrand /><p className="mt-3 text-xs leading-5 text-muted-foreground">نظام تشغيل المتجر — البيع والمخزون والحسابات في مكان واحد.</p></div><div className="h-[calc(100dvh-7.5rem)] overflow-y-auto"><div className="px-3 pt-3"><PwaInstallButton compact /></div><NavList user={user} onNavigate={() => setMobileOpen(false)} /></div></SheetContent>
          </Sheet>
          <div className="flex items-center gap-3"><BrandMark className="size-9 lg:size-10" /><div><h1 className="kayan-wordmark">كيان</h1><p className="hidden text-[11px] font-bold text-muted-foreground sm:block">{currentLabel}</p></div></div>
          <div className="ms-auto flex items-center gap-2"><OfflineStatusBadge role={user.role} />{user.role !== 'cashier' && <BranchSwitcher />}<ReportProblemButton role={user.role} compact /><span className="kayan-header-date hidden text-xs text-muted-foreground lg:block">{today}</span><div className="hidden rounded-full bg-secondary px-3 py-1.5 text-xs sm:block"><b>{user.name}</b> <span className="text-muted-foreground">· {user.role === 'admin' ? 'مدير' : user.role === 'manager' ? 'مدير/محاسب' : 'كاشير'}</span></div>{(user.role === 'admin' || user.role === 'cashier') ? <Button variant="outline" size="sm" onClick={onLogout} className="h-9 rounded-xl px-2.5 gap-1 text-xs" aria-label="تبديل المستخدم"><LogOut className="size-4" /><span>تبديل المستخدم</span></Button> : <Button variant="ghost" size="icon" onClick={onLogout} aria-label="تسجيل الخروج"><LogOut className="size-4" /></Button>}</div>
        </div>
      </header>
      <div className="flex flex-1 min-h-0">
        <aside className="kayan-desktop-sidebar hidden w-64 shrink-0 border-s lg:block"><div className="kayan-desktop-sidebar__scroll sticky top-14 h-[calc(100dvh-3.5rem)] overflow-y-auto"><div className="kayan-desktop-sidebar__brand border-b px-5 py-5"><KayanBrand /><p className="mt-3 text-[11px] leading-5 text-muted-foreground">تشغيل أبسط. قرارات أسرع. رؤية أوضح.</p><div className="mt-3"><PwaInstallButton compact /></div></div><NavList user={user} /></div></aside>
        <main className="kayan-app-main min-w-0 flex-1"><div className={cn('kayan-app-content mx-auto w-full max-w-7xl p-3 sm:p-4 lg:p-6', activeSection === 'sales' && 'kayan-app-content--sales max-w-none p-0 lg:p-3')}><SectionErrorBoundary key={activeSection} sectionLabel={currentLabel}><SectionRenderer section={activeSection} user={user} onLogout={onLogout} /></SectionErrorBoundary></div></main>
      </div>
      <nav className="touch-bottom-nav lg:hidden" aria-label="تنقل سريع"><div className="touch-bottom-nav__inner">{MOBILE_NAV_KEYS.map(key => NAV_ITEMS.find(i => i.key === key)).filter((i): i is NavItem => !!i && i.roles.includes(user.role)).map(item => { const isPos = item.key === 'sales'; const Icon = isPos ? Store : item.icon; const active = activeSection === item.key; return <button key={item.key} type="button" onClick={() => setSection(item.key)} className={cn('touch-bottom-nav__item', isPos && 'is-pos-center', active && 'is-active')} aria-current={active ? 'page' : undefined}><span className="touch-bottom-nav__icon"><Icon className="size-5" /></span><span>{item.mobileLabel ?? item.label}</span></button> })}</div></nav>
      <footer className={cn('kayan-app-footer border-t py-3 text-center text-[10px] font-bold tracking-normal text-muted-foreground', activeSection === 'sales' && 'hidden lg:block')}>© {new Date().getFullYear()} كيان — نظام تشغيل المتاجر</footer>
    </div>
  )
}
