// Sellable-product UI state (front-end only).
//
// Honesty contract: nothing in this module invents a server capability.
// Branch re-scoping, stock transfers, cloud subscription/billing, ETA
// submission and cloud backup/restore all need server work that does not
// exist yet (see workspace/proactivity/kayan-pos-sellable-product-audit-2026-12-22.md).
// The UI built on top of this module therefore shows explicit
// "needs approval / device / account / server" states instead of faking
// success, and anything persisted here is a local draft/preference only.

export const SELLABLE_KEYS = {
  selectedBranch: 'kayan-selected-branch-v1',
  localBranches: 'kayan-local-branches-v1',
  transferDrafts: 'kayan-transfer-drafts-v1',
  onboardingDone: 'kayan-onboarding-done-v1',
  integrations: 'kayan-integrations-readiness-v1',
  paymentMethods: 'kayan-payment-methods-v1',
  lastBackup: 'kayan-last-backup-v1',
  restoreTest: 'kayan-restore-test-v1',
  supportReports: 'kayan-support-reports-v1',
} as const

export type ReadinessState = 'ready' | 'needs-approval' | 'needs-device' | 'needs-account' | 'needs-server' | 'unknown'

export const READINESS_LABEL: Record<ReadinessState, string> = {
  ready: 'جاهز',
  'needs-approval': 'يحتاج اعتماد',
  'needs-device': 'يحتاج جهاز',
  'needs-account': 'يحتاج حساب',
  'needs-server': 'يحتاج تطوير سيرفر',
  unknown: 'غير مؤكد',
}

export interface BranchInfo {
  id: string
  code: string
  name: string
  address?: string | null
  phone?: string | null
  /** true when the branch only exists as a local draft (offline mode / API unavailable) */
  localOnly?: boolean
}

export interface TransferDraft {
  id: string
  fromBranchId: string
  toBranchId: string
  productLabel: string
  variantId?: string
  quantity: number
  note?: string
  createdAt: string
  status: 'draft-needs-server'
}

export function validateTransferDraft(input: {
  fromBranchId: string
  toBranchId: string
  productLabel: string
  quantity: number
  availableQuantity?: number | null
}): string[] {
  const errors: string[] = []
  if (!input.fromBranchId) errors.push('اختر الفرع المرسل')
  if (!input.toBranchId) errors.push('اختر الفرع المستقبل')
  if (input.fromBranchId && input.fromBranchId === input.toBranchId) errors.push('الفرع المرسل والمستقبل لا يمكن أن يكونا نفس الفرع')
  if (!input.productLabel.trim()) errors.push('اختر الصنف')
  if (!Number.isFinite(input.quantity) || input.quantity <= 0) errors.push('الكمية يجب أن تكون أكبر من صفر')
  else if (!Number.isInteger(input.quantity)) errors.push('كمية التحويل لازم تكون عددًا صحيحًا من القطع')
  if (input.availableQuantity != null && Number.isFinite(input.quantity) && input.quantity > input.availableQuantity)
    errors.push(`الكمية أكبر من المتاح في فرعك الحالي (${input.availableQuantity})`)
  return errors
}

export interface OnboardingSignals {
  storeNameSet: boolean
  productsCount: number | null
  usersCount: number | null
  branchesCount: number | null
  printerConfigured: boolean
  backupDone: boolean
  firstSaleDone: boolean | null
}

export interface OnboardingStep {
  key: string
  label: string
  hint: string
  /** null = cannot be detected from the UI yet; user confirms manually */
  detected: boolean | null
  section: string
}

export function onboardingSteps(s: OnboardingSignals): OnboardingStep[] {
  return [
    { key: 'store', label: 'بيانات المحل', hint: 'الاسم والعنوان والهاتف تظهر على الفاتورة', detected: s.storeNameSet, section: 'settings' },
    { key: 'import', label: 'استيراد المنتجات', hint: 'قالب Excel ← معاينة وأخطاء ← استيراد، أو إضافة يدوية', detected: s.productsCount == null ? null : s.productsCount > 0, section: 'products' },
    { key: 'branches', label: 'الفروع', hint: 'أضف الفرع الثاني قبل ما المخزون يتلخبط بين الفرعين', detected: s.branchesCount == null ? null : s.branchesCount > 1, section: 'settings' },
    { key: 'users', label: 'المستخدمون والصلاحيات', hint: 'كاشير لكل بائع — الكاشير لا يرى التكلفة', detected: s.usersCount == null ? null : s.usersCount > 1, section: 'users' },
    { key: 'printer', label: 'الطابعة والباركود', hint: 'تعريف واختبار على جهاز المحل نفسه', detected: s.printerConfigured, section: 'devices' },
    { key: 'backup', label: 'أول نسخة احتياطية', hint: 'نسخة محفوظة + تجربة استعادة قبل الاعتماد عليها', detected: s.backupDone, section: 'sync' },
    { key: 'first-sale', label: 'أول فاتورة بيع', hint: 'بيع وطباعة من نقطة البيع للتأكد إن كل حاجة ماشية', detected: s.firstSaleDone, section: 'sales' },
  ]
}

export function onboardingProgress(steps: OnboardingStep[], manualDone: Record<string, boolean>) {
  const done = steps.filter(st => st.detected === true || manualDone[st.key]).length
  return { done, total: steps.length, percent: steps.length ? Math.round((done / steps.length) * 100) : 0 }
}

export type SubscriptionView =
  | { kind: 'desktop-trial'; daysLeft: number }
  | { kind: 'desktop-active' }
  | { kind: 'desktop-expired' }
  | { kind: 'cloud-not-connected' }

export function subscriptionView(input: {
  serverMode: boolean
  license?: { state: 'trial' | 'active' | 'expired'; daysLeft?: number } | null
}): SubscriptionView {
  if (!input.serverMode && input.license) {
    if (input.license.state === 'trial') return { kind: 'desktop-trial', daysLeft: input.license.daysLeft ?? 0 }
    if (input.license.state === 'active') return { kind: 'desktop-active' }
    return { kind: 'desktop-expired' }
  }
  // Cloud mode has no tenant/subscription/billing API yet — never invent a plan state.
  return { kind: 'cloud-not-connected' }
}

export type OfflineView = {
  state: 'online' | 'offline-server-blocked' | 'offline-local-ok'
  label: string
  detail: string
}

export function offlineView(input: { online: boolean; serverMode: boolean }): OfflineView {
  if (input.online) return { state: 'online', label: 'متصل', detail: 'البيع والمزامنة على البيانات المشتركة شغالين.' }
  if (input.serverMode)
    return {
      state: 'offline-server-blocked',
      label: 'غير متصل — البيع السحابي متوقف',
      detail: 'وضع السيرفر لا يملك كاشير أوفلاين بعد. لا تدخل مبيعات في نسخة أخرى حتى لا تتفرع البيانات؛ البيع الأوفلاين يحتاج تطوير مزامنة.',
    }
  return { state: 'offline-local-ok', label: 'غير متصل — البيع المحلي مستمر', detail: 'البيانات على هذا الجهاز؛ خذ نسخة احتياطية بعد الوردية.' }
}

export interface IntegrationReadiness {
  eta: { taxNumberSet: boolean; certificate: boolean; testEnv: boolean; egsCodes: boolean }
  payment: { gatewayAccount: boolean; settlementChecked: boolean }
  printers: { receipt: boolean; labels: boolean; drawer: boolean; scanner: boolean }
}

export const EMPTY_READINESS: IntegrationReadiness = {
  eta: { taxNumberSet: false, certificate: false, testEnv: false, egsCodes: false },
  payment: { gatewayAccount: false, settlementChecked: false },
  printers: { receipt: false, labels: false, drawer: false, scanner: false },
}

export function etaState(r: IntegrationReadiness): ReadinessState {
  // ETA is never "ready" from the UI alone: it needs official approval,
  // a signing certificate and a tested submission queue on the server.
  return r.eta.certificate && r.eta.testEnv && r.eta.egsCodes ? 'needs-server' : 'needs-approval'
}

export function paymentState(r: IntegrationReadiness, enabledMethods: string[]): ReadinessState {
  if (!enabledMethods.length) return 'needs-account'
  return r.payment.gatewayAccount ? 'needs-server' : 'needs-account'
}

export function printerState(_r: IntegrationReadiness): ReadinessState {
  // Even a configured printer is only "ready" after a real test print on
  // the shop's own device — the UI cannot confirm that by itself.
  return 'needs-device'
}

export interface SupportReportInput {
  category: string
  description: string
  section: string
  role: string
  online: boolean
  serverMode: boolean
  branchLabel?: string
  includeDiagnostics: boolean
  userAgent?: string
  now?: Date
}

/** Builds a support report with no PINs, no customer data and no sales data. */
export function buildSupportReport(input: SupportReportInput): string {
  const now = input.now ?? new Date()
  const lines = [
    'بلاغ مشكلة — KAYAN POS',
    `الوقت: ${now.toISOString()}`,
    `التصنيف: ${input.category}`,
    `الوصف: ${input.description.trim() || '—'}`,
  ]
  if (input.includeDiagnostics) {
    lines.push(
      '— تشخيص (من غير بيانات عملاء أو مبيعات) —',
      `الشاشة: ${input.section}`,
      `الدور: ${input.role}`,
      `الاتصال: ${input.online ? 'متصل' : 'غير متصل'}`,
      `الوضع: ${input.serverMode ? 'سحابي (سيرفر)' : 'محلي على الجهاز'}`,
    )
    if (input.branchLabel) lines.push(`الفرع المختار: ${input.branchLabel}`)
    if (input.userAgent) lines.push(`الجهاز/المتصفح: ${input.userAgent.slice(0, 160)}`)
  }
  return lines.join('\n')
}

export function aggregateSales(rows: Array<{ total?: number | string; status?: string }>) {
  const completed = rows.filter(r => !r.status || r.status === 'completed')
  return {
    invoices: completed.length,
    total: completed.reduce((sum, r) => sum + (Number(r.total) || 0), 0),
  }
}

// --- local persistence helpers (drafts/preferences only) ---
export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

export function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* private mode / quota: drafts are best-effort */
  }
}
