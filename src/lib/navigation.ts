/**
 * Information architecture (Abdullah, 2026-12-23): daily work in the main
 * menu, everything configured once inside ONE settings page with 8 tabs.
 * "جاهزية البيع والإعداد" no longer exists as a place; every function that
 * lived there moved to exactly one settings tab, and store orders became a
 * main-menu section. Pure config so it is unit-testable; icons live in
 * app-shell / settings-section.
 */

export type SectionKey =
  | 'dashboard'
  | 'ops-agent'
  | 'sales'
  | 'register'
  | 'store-orders'
  | 'products'
  | 'warehouses'
  | 'purchases'
  | 'stock-adjustments'
  | 'returns'
  | 'sales-invoices'
  | 'customers'
  | 'suppliers'
  | 'accounting'
  | 'reports'
  | 'print-center'
  | 'settings'
  // Legacy keys kept only so old links/shortcuts resolve to the new home.
  | 'sync'
  | 'audit'
  | 'users'
  | 'devices'
  | 'launch'

export type SettingsTabKey =
  | 'shop'
  | 'users'
  | 'store'
  | 'devices'
  | 'backup'
  | 'subscription'
  | 'growth'
  | 'system'

export const SETTINGS_TABS: Array<{ key: SettingsTabKey; label: string; hint: string; adminOnly?: boolean }> = [
  { key: 'shop', label: 'المحل والفروع', hint: 'بيانات المحل والفروع وقوالب البداية' },
  { key: 'users', label: 'المستخدمون والصلاحيات', hint: 'حسابات الأدمن والكاشير وصلاحياتهم', adminOnly: true },
  { key: 'store', label: 'المتجر الإلكتروني', hint: 'رابط المتجر والدومين والمنتجات الظاهرة' },
  { key: 'devices', label: 'الأجهزة', hint: 'تعريف الطابعات والدرج وقارئ الباركود' },
  { key: 'backup', label: 'النسخ والبيانات', hint: 'درايف محلك والنسخ اليومي والأوفلاين والاستعادة' },
  { key: 'subscription', label: 'الاشتراك', hint: 'كود المحل والخطة والدفع بإنستا باي' },
  { key: 'growth', label: 'أدوات النمو', hint: 'كتالوج وفحوص وأسعار وواتساب' },
  { key: 'system', label: 'النظام', hint: 'ETA والدفع والمراقبة وسجل العمليات' },
]

export interface NavEntry {
  key: SectionKey
  label: string
  mobileLabel?: string
  roles: Array<'admin' | 'manager' | 'cashier'>
  group: 'today' | 'shop' | 'people' | 'admin'
}

export const NAV_GROUP_LABELS = {
  today: 'اليوم',
  shop: 'المحل',
  people: 'الناس والفلوس',
  admin: 'الإدارة',
} as const

const STAFF: NavEntry['roles'] = ['admin', 'manager']

export const NAV_ENTRIES: NavEntry[] = [
  { key: 'dashboard', label: 'لوحة التحكم', mobileLabel: 'الرئيسية', roles: STAFF, group: 'today' },
  { key: 'ops-agent', label: 'مساعد كيان', mobileLabel: 'المساعد', roles: STAFF, group: 'today' },
  { key: 'sales', label: 'نقطة البيع', mobileLabel: 'البيع', roles: ['admin', 'manager', 'cashier'], group: 'today' },
  { key: 'register', label: 'الورديات', roles: STAFF, group: 'today' },
  { key: 'store-orders', label: 'طلبات المتجر', mobileLabel: 'الطلبات', roles: STAFF, group: 'today' },
  { key: 'products', label: 'المنتجات والمخزون', mobileLabel: 'المنتجات', roles: STAFF, group: 'shop' },
  { key: 'warehouses', label: 'المخازن', roles: STAFF, group: 'shop' },
  { key: 'purchases', label: 'المشتريات', roles: STAFF, group: 'shop' },
  { key: 'stock-adjustments', label: 'الجرد والتسويات', roles: STAFF, group: 'shop' },
  { key: 'returns', label: 'المرتجعات', roles: STAFF, group: 'shop' },
  { key: 'sales-invoices', label: 'فواتير المبيعات', roles: STAFF, group: 'shop' },
  { key: 'customers', label: 'العملاء', roles: STAFF, group: 'people' },
  { key: 'suppliers', label: 'الموردون', roles: STAFF, group: 'people' },
  { key: 'accounting', label: 'المحاسبة', roles: STAFF, group: 'people' },
  { key: 'reports', label: 'التقارير', roles: STAFF, group: 'people' },
  { key: 'print-center', label: 'مركز الطباعة', roles: STAFF, group: 'shop' },
  { key: 'settings', label: 'الإعدادات', roles: STAFF, group: 'admin' },
]

/** Mobile bottom bar: الرئيسية / المساعد / البيع في النص / المنتجات / المزيد.
 *  The assistant must be visible, not buried in the drawer (Abdullah,
 *  2026-12-25: «انا مش شايف المساعد في التطبيق»). Store orders stay in
 *  the drawer with their badge. */
export const MOBILE_NAV_KEYS: SectionKey[] = ['dashboard', 'ops-agent', 'sales', 'products']

const LEGACY_SECTION_TAB: Partial<Record<SectionKey, SettingsTabKey>> = {
  sync: 'backup',
  audit: 'system',
  users: 'users',
  devices: 'devices',
}

/** Old "جاهزية البيع" tab keys → their one new home. */
const LEGACY_HUB_TAB: Record<string, { section: SectionKey; tab?: SettingsTabKey }> = {
  store: { section: 'store-orders' },
  setup: { section: 'settings', tab: 'shop' },
  growth: { section: 'settings', tab: 'growth' },
  branches: { section: 'settings', tab: 'shop' },
  offline: { section: 'settings', tab: 'backup' },
  subscription: { section: 'settings', tab: 'subscription' },
  integrations: { section: 'settings', tab: 'system' },
}

export function isSettingsTab(raw: string | null): raw is SettingsTabKey {
  return SETTINGS_TABS.some((t) => t.key === raw)
}

/** Resolve any section key (current or legacy) to where it lives now. */
export function resolveSection(
  key: SectionKey,
  legacyTab?: string | null,
): { section: SectionKey; tab?: SettingsTabKey } {
  if (key === 'launch') {
    return (legacyTab && LEGACY_HUB_TAB[legacyTab]) || { section: 'settings', tab: 'shop' }
  }
  const tab = LEGACY_SECTION_TAB[key]
  if (tab) return { section: 'settings', tab }
  return { section: key }
}

/** Initial section/tab from the URL, honouring old ?section=launch&tab=… links. */
export function locationFromSearch(search: string): { section: SectionKey; tab: SettingsTabKey } {
  const params = new URLSearchParams(search)
  const rawSection = params.get('section') as SectionKey | null
  const rawTab = params.get('tab')
  const known = rawSection && (NAV_ENTRIES.some((n) => n.key === rawSection) || rawSection in LEGACY_SECTION_TAB || rawSection === 'launch')
  if (!known) return { section: 'dashboard', tab: 'shop' }
  const resolved = resolveSection(rawSection, rawTab)
  const tab = resolved.tab ?? (resolved.section === 'settings' && isSettingsTab(rawTab) ? rawTab : 'shop')
  return { section: resolved.section, tab }
}
