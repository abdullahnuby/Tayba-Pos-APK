import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SELLABLE_TABS, sellableTabFromSearch } from '../sellable-tabs'

const root = process.cwd()

describe('sellable hub tabs (جاهزية البيع والإعداد)', () => {
  it('has clear unique tabs covering every panel group', () => {
    const keys = SELLABLE_TABS.map((t) => t.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual(['store', 'setup', 'growth', 'branches', 'offline', 'subscription', 'integrations'])
    for (const t of SELLABLE_TABS) {
      expect(t.label.length).toBeGreaterThan(2)
      expect(t.hint.length).toBeGreaterThan(2)
    }
  })

  it('defaults to the online store tab and honours a valid ?tab=', () => {
    expect(sellableTabFromSearch('')).toBe('store')
    expect(sellableTabFromSearch('?section=launch')).toBe('store')
    expect(sellableTabFromSearch('?section=launch&tab=offline')).toBe('offline')
    expect(sellableTabFromSearch('?tab=subscription')).toBe('subscription')
    expect(sellableTabFromSearch('?tab=garbage')).toBe('store')
  })

  it('keeps every panel mounted inside its tab so no function breaks', () => {
    const src = readFileSync(resolve(root, 'src/components/sellable/SellableHubSection.tsx'), 'utf8')
    for (const panel of [
      'OnlineStorePanel', 'StoreTemplatesPanel', 'OnboardingPanel', 'GrowthToolsPanel',
      'BranchesPanel', 'OfflineQueuePanel', 'BackupRestorePanel', 'SubscriptionPanel',
      'IntegrationsPanel', 'MonitoringPanel', 'ReportProblemButton',
    ]) {
      expect(src).toContain(`<${panel}`)
    }
    // Panels are hidden, never conditionally unmounted by tab.
    expect(src).not.toMatch(/tab === '[a-z]+' && </)
    expect(src).toContain('role="tablist"')
    expect(src).toContain('role="tabpanel"')
  })
})
