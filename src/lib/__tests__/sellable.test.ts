import { describe, expect, it } from 'vitest'
import {
  aggregateSales,
  buildSupportReport,
  etaState,
  EMPTY_READINESS,
  offlineView,
  onboardingProgress,
  onboardingSteps,
  paymentState,
  printerState,
  subscriptionView,
  validateTransferDraft,
} from '../sellable'

describe('validateTransferDraft', () => {
  it('rejects same branch, empty product and non-positive quantity', () => {
    const errors = validateTransferDraft({ fromBranchId: 'a', toBranchId: 'a', productLabel: '', quantity: 0 })
    expect(errors.length).toBeGreaterThanOrEqual(3)
  })
  it('rejects quantity above available stock', () => {
    expect(validateTransferDraft({ fromBranchId: 'a', toBranchId: 'b', productLabel: 'بيجامة', quantity: 5, availableQuantity: 3 })).toHaveLength(1)
  })
  it('rejects a fractional transfer quantity instead of truncating it', () => {
    const errors = validateTransferDraft({ fromBranchId: 'a', toBranchId: 'b', productLabel: 'بيجامة', quantity: 1.5, availableQuantity: 3 })
    expect(errors.join(' ')).toMatch(/عددًا صحيحًا/)
  })
  it('accepts a valid draft', () => {
    expect(validateTransferDraft({ fromBranchId: 'a', toBranchId: 'b', productLabel: 'بيجامة', quantity: 2, availableQuantity: 3 })).toEqual([])
  })
})

describe('onboarding', () => {
  it('detects done steps and counts manual confirmations', () => {
    const steps = onboardingSteps({
      storeNameSet: true,
      productsCount: 10,
      usersCount: null,
      branchesCount: 1,
      printerConfigured: false,
      backupDone: false,
      firstSaleDone: true,
    })
    expect(steps.find(s => s.key === 'import')?.detected).toBe(true)
    expect(steps.find(s => s.key === 'branches')?.detected).toBe(false)
    expect(steps.find(s => s.key === 'users')?.detected).toBeNull()
    expect(onboardingProgress(steps, { users: true })).toEqual({ done: 4, total: 7, percent: 57 })
  })
})

describe('subscriptionView', () => {
  it('never invents a cloud plan', () => {
    expect(subscriptionView({ serverMode: true, license: { state: 'active' } })).toEqual({ kind: 'cloud-not-connected' })
    expect(subscriptionView({ serverMode: true })).toEqual({ kind: 'cloud-not-connected' })
  })
  it('reports desktop trial days', () => {
    expect(subscriptionView({ serverMode: false, license: { state: 'trial', daysLeft: 5 } })).toEqual({ kind: 'desktop-trial', daysLeft: 5 })
  })
})

describe('offlineView', () => {
  it('is honest that cloud selling stops offline', () => {
    expect(offlineView({ online: false, serverMode: true }).state).toBe('offline-server-blocked')
    expect(offlineView({ online: false, serverMode: false }).state).toBe('offline-local-ok')
    expect(offlineView({ online: true, serverMode: true }).state).toBe('online')
  })
})

describe('integration readiness states', () => {
  it('ETA is never ready from the UI alone', () => {
    expect(etaState(EMPTY_READINESS)).toBe('needs-approval')
    const all = { ...EMPTY_READINESS, eta: { taxNumberSet: true, certificate: true, testEnv: true, egsCodes: true } }
    expect(etaState(all)).toBe('needs-server')
  })
  it('payment needs an account, printers need a device', () => {
    expect(paymentState(EMPTY_READINESS, [])).toBe('needs-account')
    expect(paymentState(EMPTY_READINESS, ['كاش'])).toBe('needs-account')
    expect(printerState(EMPTY_READINESS)).toBe('needs-device')
  })
})

describe('buildSupportReport', () => {
  it('includes diagnostics but no sensitive fields', () => {
    const text = buildSupportReport({
      category: 'طباعة / باركود',
      description: 'الإيصال ما بيطلعش',
      section: 'launch',
      role: 'admin',
      online: false,
      serverMode: true,
      branchLabel: 'الرئيسي (MAIN)',
      includeDiagnostics: true,
      userAgent: 'TestAgent',
      now: new Date('2026-12-22T08:00:00Z'),
    })
    expect(text).toContain('الإيصال ما بيطلعش')
    expect(text).toContain('غير متصل')
    expect(text.toLowerCase()).not.toContain('pin')
    expect(text).not.toContain('password')
  })
  it('omits diagnostics when not requested', () => {
    const text = buildSupportReport({ category: 'x', description: 'y', section: 'sales', role: 'cashier', online: true, serverMode: false, includeDiagnostics: false })
    expect(text).not.toContain('تشخيص')
  })
})

describe('aggregateSales', () => {
  it('sums completed invoices only', () => {
    expect(aggregateSales([{ total: 100, status: 'completed' }, { total: '50', status: 'completed' }, { total: 999, status: 'voided' }])).toEqual({ invoices: 2, total: 150 })
  })
})
