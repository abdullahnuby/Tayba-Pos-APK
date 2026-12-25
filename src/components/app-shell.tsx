'use client'

import { Suspense, lazy, useEffect, useMemo, useState, type ComponentType } from 'react'
import { Menu, LogOut, TrendingUp, ShoppingCart, Package, Users, User, BarChart3, LayoutDashboard, RotateCcw, Banknote, Settings, ClipboardList, Receipt, Wallet, Store, ShoppingBag, MoreHorizontal, Printer, Warehouse, Bot, Volume2, VolumeX } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { useAppStore, type SectionKey } from '@/lib/store'















import { NAV_ENTRIES, NAV_GROUP_LABELS, MOBILE_NAV_KEYS } from '@/lib/navigation'
import { BranchSwitcher } from '@/components/sellable/BranchSwitcher'
import { ReportProblemButton } from '@/components/sellable/ReportProblem'
import { OfflineStatusBadge } from '@/components/sellable/OfflineStatusBadge'
import { installOfflineRuntime } from '@/components/sellable/offline-runtime'
import { KayanBrand, KayanMark } from '@/components/kayan-brand'
import { SectionErrorBoundary } from '@/components/section-error-boundary'
import { PwaInstallButton } from '@/components/pwa-install'
import { onSoundsChange, setSoundsEnabled, soundsEnabled } from '@/lib/sounds'
import { OpsAgentFab } from '@/components/ops-agent-fab'
import { OpsAgentPopup } from '@/components/ops-agent-popup'

// Each section is its own chunk: the cashier opening POS does not download
// reports/accounting/settings (recharts, xlsx, …) and vice versa.
const DashboardSection = lazy(() => import('@/components/sections/dashboard-section').then(m => ({ default: m.DashboardSection })))
const ProductsSection = lazy(() => import('@/components/sections/products-section').then(m => ({ default: m.ProductsSection })))
const WarehousesSection = lazy(() => import('@/components/sections/warehouses-section').then(m => ({ default: m.WarehousesSection })))
const PurchasesSection = lazy(() => import('@/components/sections/purchases-section').then(m => ({ default: m.PurchasesSection })))
const SalesSection = lazy(() => import('@/components/sections/sales-section').then(m => ({ default: m.SalesSection })))
const SuppliersSection = lazy(() => import('@/components/sections/suppliers-section').then(m => ({ default: m.SuppliersSection })))
const CustomersSection = lazy(() => import('@/components/sections/customers-section').then(m => ({ default: m.CustomersSection })))
const ReturnsSection = lazy(() => import('@/components/sections/returns-section').then(m => ({ default: m.ReturnsSection })))
const SalesInvoicesSection = lazy(() => import('@/components/sections/sales-invoices-section').then(m => ({ default: m.SalesInvoicesSection })))
const RegisterSection = lazy(() => import('@/components/sections/register-section').then(m => ({ default: m.RegisterSection })))
const StockAdjustmentsSection = lazy(() => import('@/components/sections/stock-adjustments-section').then(m => ({ default: m.StockAdjustmentsSection })))
const ReportsSection = lazy(() => import('@/components/sections/reports-section').then(m => ({ default: m.ReportsSection })))
const AccountingSection = lazy(() => import('@/components/sections/accounting-section').then(m => ({ default: m.AccountingSection })))
const PrintCenterSection = lazy(() => import('@/components/sections/print-center-section').then(m => ({ default: m.PrintCenterSection })))
const SettingsSection = lazy(() => import('@/components/settings-section').then(m => ({ default: m.SettingsSection })))
const OnlineStorePanel = lazy(() => import('@/components/sellable/OnlineStorePanel').then(m => ({ default: m.OnlineStorePanel })))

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
  group: keyof typeof NAV_GROUP_LABELS
}

const NAV_ICONS: Partial<Record<SectionKey, NavItem['icon']>> = {
  dashboard: LayoutDashboard,
  'ops-agent': Bot,
  sales: TrendingUp,
  register: Banknote,
  'store-orders': ShoppingBag,
  products: Package,
  purchases: ShoppingCart,
  'stock-adjustments': ClipboardList,
  warehouses: Warehouse,
  returns: RotateCcw,
  'sales-invoices': Receipt,
  customers: User,
  suppliers: Users,
  accounting: Wallet,
  reports: BarChart3,
  'print-center': Printer,
  settings: Settings,
}

const NAV_ITEMS: NavItem[] = NAV_ENTRIES.map((e) => ({ ...e, icon: NAV_ICONS[e.key] ?? Settings }))

/** New online-store orders count for the main-menu badge (shared cache). */
function useNewOrdersCount(enabled: boolean) {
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
    enabled: enabled && import.meta.env.VITE_API_MODE === 'server',
  })
  return (orders.data?.items ?? []).filter((o) => o.status === 'new').length
}

function BrandMark({ className }: { className?: string }) {
  return <KayanMark className={className} />
}

function NavList({ user, onNavigate }: { user: SessionUser; onNavigate?: () => void }) {
  const activeSection = useAppStore((s) => s.activeSection)
  const setSection = useAppStore((s) => s.setSection)
  const items = NAV_ITEMS.filter((i) => i.roles.includes(user.role))
  const groups = (Object.keys(NAV_GROUP_LABELS) as NavItem['group'][]).map(group => ({ group, items: items.filter(i => i.group === group) })).filter(g => g.items.length)
  const newOrders = useNewOrdersCount(user.role !== 'cashier')
  return (
    <nav className="space-y-5 p-3" aria-label="القائمة الرئيسية">
      {groups.map(({ group, items }) => (
        <div key={group} className="kayan-nav-section">
          <p className="kayan-nav-section__label">{NAV_GROUP_LABELS[group]}</p>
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
                  <span className="truncate">{item.label}</span>{item.key === 'store-orders' && newOrders > 0 && <span className="ms-auto inline-flex min-w-5 items-center justify-center rounded-full bg-[#dc2626] px-1 text-[10px] font-black text-white" aria-label={`${newOrders} طلب جديد`}>{newOrders}</span>}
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
    case 'ops-agent': return <DashboardSection /> // assistant is a popup chat, not a page
    case 'products': return <ProductsSection />
    case 'purchases': return <PurchasesSection />
    case 'sales': return <SalesSection user={user} onLogout={onLogout} />
    case 'suppliers': return <SuppliersSection />
    case 'customers': return <CustomersSection />
    case 'returns': return <ReturnsSection />
    case 'sales-invoices': return <SalesInvoicesSection />
    case 'register': return <RegisterSection user={user} />
    case 'warehouses': return <WarehousesSection />
    case 'stock-adjustments': return <StockAdjustmentsSection />
    case 'reports': return <ReportsSection />
    case 'accounting': return <AccountingSection />
    case 'store-orders': return <div className="pb-24"><OnlineStorePanel mode="orders" /></div>
    case 'print-center': return <PrintCenterSection />
    case 'settings': return <SettingsSection user={user} />
    default: return <DashboardSection />
  }
}

export function AppShell({ user, onLogout }: { user: SessionUser; onLogout: () => void }) {
  const activeSection = useAppStore(s => s.activeSection)
  const setSection = useAppStore(s => s.setSection)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [soundOn, setSoundOn] = useState(soundsEnabled)
  useEffect(() => onSoundsChange(setSoundOn), [])
  const [today, setToday] = useState('')
  // Offline runtime: catalog cache priming, sale-queue sync on reconnect,
  // sanitized error capture. POS checkout itself is untouched (WIP there).
  useEffect(() => installOfflineRuntime(), [])
  useEffect(() => { setToday(new Date().toLocaleDateString('ar-EG', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })) }, [])

  // A cashier can never enter administration from a stale persisted section.
  useEffect(() => {
    if (user.role === 'cashier' && activeSection !== 'sales') setSection('sales')
  }, [user.role, activeSection, setSection])

  const newOrders = useNewOrdersCount(user.role !== 'cashier')
  const currentLabel = useMemo(() => NAV_ITEMS.find(n => n.key === activeSection)?.label || 'الوردية', [activeSection])

  return (
    <div className={cn('kayan-app-shell min-h-screen bg-background flex flex-col', user.role === 'cashier' && 'cashier-app-shell', user.role !== 'cashier' && activeSection === 'sales' && 'pos-embedded-shell')}>
      <header className={cn('kayan-app-header sticky top-0 z-40 border-b bg-white/95 backdrop-blur-xl', activeSection === 'sales' && 'hidden lg:block')}>
        <div className="kayan-app-header__inner flex h-14 items-center gap-2 px-3 lg:h-14 lg:gap-3 lg:px-5">
          <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
            <SheetTrigger asChild><Button variant="ghost" size="icon" className="lg:hidden" aria-label="فتح القائمة"><Menu className="size-5" /></Button></SheetTrigger>
            <SheetContent side="right" className="kayan-mobile-drawer w-80 p-0"><SheetTitle className="sr-only">القائمة الجانبية</SheetTitle><div className="border-b px-4 py-2.5"><KayanBrand className="kayan-sidebar-brand" /></div><div className="h-[calc(100dvh-4rem)] overflow-y-auto"><div className="px-3 pt-3"><PwaInstallButton compact /></div><NavList user={user} onNavigate={() => setMobileOpen(false)} /></div></SheetContent>
          </Sheet>
          <div className="flex shrink-0 items-center gap-2"><BrandMark className="size-9 lg:size-10" /><div><h1 className="kayan-wordmark">كيان</h1><p className="hidden text-[11px] font-bold text-muted-foreground sm:block">{currentLabel}</p></div></div>
          <div className="ms-auto flex items-center gap-2"><Button variant="ghost" size="icon" data-sound="none" onClick={() => setSoundsEnabled(!soundOn)} aria-label={soundOn ? 'كتم أصوات التطبيق' : 'تشغيل أصوات التطبيق'} title={soundOn ? 'الأصوات شغالة — دوس للكتم' : 'الأصوات مكتومة — دوس للتشغيل'}>{soundOn ? <Volume2 className="size-5" /> : <VolumeX className="size-5 text-muted-foreground" />}</Button><OfflineStatusBadge role={user.role} />{user.role !== 'cashier' && <BranchSwitcher />}<ReportProblemButton role={user.role} compact /><span className="kayan-header-date hidden text-xs text-muted-foreground lg:block">{today}</span><div className="hidden rounded-full bg-secondary px-3 py-1.5 text-xs sm:block"><b>{user.name}</b> <span className="text-muted-foreground">· {user.role === 'admin' ? 'مدير' : user.role === 'manager' ? 'مدير/محاسب' : 'كاشير'}</span></div>{(user.role === 'admin' || user.role === 'cashier') ? <Button variant="outline" size="sm" onClick={onLogout} className="h-9 rounded-xl px-2.5 gap-1 text-xs" aria-label="تبديل المستخدم"><LogOut className="size-4" /><span className="hidden min-[560px]:inline">تبديل المستخدم</span></Button> : <Button variant="ghost" size="icon" onClick={onLogout} aria-label="تسجيل الخروج"><LogOut className="size-4" /></Button>}</div>
        </div>
      </header>
      <div className="flex flex-1 min-h-0">
        <aside className="kayan-desktop-sidebar hidden w-64 shrink-0 border-s lg:block"><div className="kayan-desktop-sidebar__scroll sticky top-14 h-[calc(100dvh-3.5rem)] overflow-y-auto"><div className="kayan-desktop-sidebar__brand border-b px-4 py-2.5"><KayanBrand className="kayan-sidebar-brand" /><div className="mt-2"><PwaInstallButton compact /></div></div><NavList user={user} /></div></aside>
        <main className="kayan-app-main min-w-0 flex-1"><div className={cn('kayan-app-content mx-auto w-full max-w-7xl p-3 sm:p-4 lg:p-6', activeSection === 'sales' && 'kayan-app-content--sales max-w-none p-0 lg:p-3')}><SectionErrorBoundary key={activeSection} sectionLabel={currentLabel}><Suspense fallback={<div className="flex min-h-40 items-center justify-center"><div className="size-8 animate-pulse rounded-full bg-primary/30" /></div>}><SectionRenderer section={activeSection} user={user} onLogout={onLogout} /></Suspense></SectionErrorBoundary></div></main>
      </div>
      <nav className="touch-bottom-nav lg:hidden" aria-label="تنقل سريع"><div className="touch-bottom-nav__inner">{MOBILE_NAV_KEYS.map(key => NAV_ITEMS.find(i => i.key === key)).filter((i): i is NavItem => !!i && i.roles.includes(user.role)).map(item => { const isPos = item.key === 'sales'; const Icon = isPos ? Store : item.icon; const active = activeSection === item.key; return <button key={item.key} type="button" onClick={() => setSection(item.key)} className={cn('touch-bottom-nav__item', isPos && 'is-pos-center', active && 'is-active')} aria-current={active ? 'page' : undefined}><span className="touch-bottom-nav__icon relative"><Icon className="size-5" />{item.key === 'store-orders' && newOrders > 0 && <span className="absolute -top-1.5 -end-2 inline-flex min-w-4 items-center justify-center rounded-full bg-[#dc2626] px-0.5 text-[9px] font-black text-white" aria-label={`${newOrders} طلب جديد`}>{newOrders}</span>}</span><span>{item.mobileLabel ?? item.label}</span></button> })}{user.role !== 'cashier' && <button type="button" onClick={() => setMobileOpen(true)} className="touch-bottom-nav__item" aria-label="المزيد — كل الأقسام"><span className="touch-bottom-nav__icon"><MoreHorizontal className="size-5" /></span><span>المزيد</span></button>}</div></nav>
      <OpsAgentFab role={user.role} />
      {user.role !== 'cashier' && <OpsAgentPopup />}
      <footer className={cn('kayan-app-footer border-t py-3 text-center text-[11px] font-bold tracking-normal text-muted-foreground', activeSection === 'sales' && 'hidden lg:block')}>© {new Date().getFullYear()} كيان — نظام تشغيل المتاجر</footer>
    </div>
  )
}
