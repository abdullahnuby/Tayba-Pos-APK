/**
 * Tabs of "جاهزية البيع والإعداد" (Abdullah, 2026-12-22: the page should be
 * tabs for ease instead of everything stacked). Pure config so it is
 * unit-testable; icons live in SellableHubSection.
 */
export const SELLABLE_TABS = [
  { key: 'store', label: 'المتجر الإلكتروني', hint: 'رابط المتجر والطلبات والصور' },
  { key: 'setup', label: 'البداية والإعداد', hint: 'قوالب محلات وإعداد موجّه' },
  { key: 'growth', label: 'أدوات النمو', hint: 'كتالوج وفحوص وأسعار وواتساب' },
  { key: 'branches', label: 'الفروع', hint: 'فروع وتحويلات وتقارير مجمعة' },
  { key: 'offline', label: 'الأوفلاين والنسخ', hint: 'مزامنة ونسخ احتياطي واستعادة' },
  { key: 'subscription', label: 'الاشتراك', hint: 'الخطة والدفع بإنستا باي' },
  { key: 'integrations', label: 'التكاملات والمراقبة', hint: 'ETA ودفع وطابعات وحالة النظام' },
] as const

export type SellableTabKey = typeof SELLABLE_TABS[number]['key']

export function sellableTabFromSearch(search: string): SellableTabKey {
  const raw = new URLSearchParams(search).get('tab')
  return SELLABLE_TABS.some((t) => t.key === raw) ? (raw as SellableTabKey) : 'store'
}
