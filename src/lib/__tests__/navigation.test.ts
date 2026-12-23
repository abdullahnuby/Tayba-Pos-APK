import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  MOBILE_NAV_KEYS, NAV_ENTRIES, SETTINGS_TABS, locationFromSearch, resolveSection,
} from '../navigation'

describe('information architecture (2026-12-23 reorder)', () => {
  it('main menu is daily work only, store orders included, no launch hub', () => {
    const keys = NAV_ENTRIES.map((n) => n.key)
    expect(keys).toContain('store-orders')
    expect(keys).not.toContain('launch')
    expect(keys).not.toContain('sync')
    expect(keys).not.toContain('users')
    expect(keys).not.toContain('devices')
    expect(keys).toContain('print-center')
    expect(keys).not.toContain('audit')
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('cashier sees point of sale only', () => {
    expect(NAV_ENTRIES.filter((n) => n.roles.includes('cashier')).map((n) => n.key)).toEqual(['sales'])
  })

  it('settings is one page with exactly 8 tabs, users admin-only', () => {
    expect(SETTINGS_TABS.map((t) => t.key)).toEqual([
      'shop', 'users', 'store', 'devices', 'backup', 'subscription', 'growth', 'system',
    ])
    expect(SETTINGS_TABS.find((t) => t.key === 'users')?.adminOnly).toBe(true)
  })

  it('mobile bar: home, orders, sale in the middle, products (+ more)', () => {
    expect(MOBILE_NAV_KEYS).toEqual(['dashboard', 'store-orders', 'sales', 'products'])
    expect(MOBILE_NAV_KEYS[2]).toBe('sales')
  })

  it('legacy sections resolve to their one new home', () => {
    expect(resolveSection('sync')).toEqual({ section: 'settings', tab: 'backup' })
    expect(resolveSection('users')).toEqual({ section: 'settings', tab: 'users' })
    expect(resolveSection('devices')).toEqual({ section: 'settings', tab: 'devices' })
    expect(resolveSection('print-center')).toEqual({ section: 'print-center' })
    expect(resolveSection('audit')).toEqual({ section: 'settings', tab: 'system' })
    expect(resolveSection('launch', 'offline')).toEqual({ section: 'settings', tab: 'backup' })
    expect(resolveSection('launch', 'store')).toEqual({ section: 'store-orders' })
    expect(resolveSection('launch', 'branches')).toEqual({ section: 'settings', tab: 'shop' })
    expect(resolveSection('launch')).toEqual({ section: 'settings', tab: 'shop' })
  })

  it('old links land in the new place', () => {
    expect(locationFromSearch('?section=launch&tab=offline')).toEqual({ section: 'settings', tab: 'backup' })
    expect(locationFromSearch('?section=launch&tab=store')).toEqual({ section: 'store-orders', tab: 'shop' })
    expect(locationFromSearch('?section=sync')).toEqual({ section: 'settings', tab: 'backup' })
    expect(locationFromSearch('?section=settings&tab=devices')).toEqual({ section: 'settings', tab: 'devices' })
    expect(locationFromSearch('?section=store-orders')).toEqual({ section: 'store-orders', tab: 'shop' })
    expect(locationFromSearch('')).toEqual({ section: 'dashboard', tab: 'shop' })
    expect(locationFromSearch('?section=bogus')).toEqual({ section: 'dashboard', tab: 'shop' })
  })

  it('the old hub name is gone from the shell', () => {
    const root = resolve(__dirname, '../../..')
    const shell = readFileSync(resolve(root, 'src/components/app-shell.tsx'), 'utf8')
    expect(shell).not.toContain('جاهزية البيع')
    expect(shell).toContain("case 'store-orders'")
  })
})

describe('top bar stays, page titles go (Abdullah, 2026-12-23)', () => {
  const read = (rel: string) => readFileSync(resolve(__dirname, rel), 'utf8')
  const shell = read('../../components/app-shell.tsx')
  const settings = read('../../components/settings-section.tsx')

  it('app shell keeps the top bar exactly: date, user, branch, connection, switch user', () => {
    expect(shell).toContain('kayan-app-header')
    expect(shell).toContain('<header')
    expect(shell).toContain('<BranchSwitcher />')
    expect(shell).toContain('<OfflineStatusBadge')
    expect(shell).toContain('kayan-header-date')
    expect(shell).toContain('تبديل المستخدم')
    expect(shell).not.toContain('function SidebarFooter')
  })

  it('print center is its own sidebar section, not inside settings devices', () => {
    expect(shell).toContain("case 'print-center'")
    expect(settings).not.toContain('PrintCenterSection')
  })

  it('settings has no page title or description under the bar', () => {
    expect(settings).not.toContain('مكان واحد لكل حاجة')
    expect(settings).not.toContain('>الإعدادات</h2>')
  })

  it('main sections render no page title/description block', () => {
    const titles: Array<[string, string]> = [
      ['../../components/sections/accounting-section.tsx', 'مركز مالي موحّد'],
      ['../../components/sections/customers-section.tsx', 'بدون إنشاء سجلات مكررة'],
      ['../../components/sections/reports-section.tsx', 'كل مؤشرات البيع والربح'],
      ['../../components/sections/returns-section.tsx', 'إرجاع الأصناف للمخزون ومراجعة'],
      ['../../components/sections/suppliers-section.tsx', 'إدارة الموردين والمستحقات'],
      ['../../components/sections/stock-adjustments-section.tsx', 'جرد كل الأصناف في كشف واحد'],
      ['../../components/sections/register-section.tsx', 'الكاشير يفتح ويغلق ورديته فقط'],
      ['../../components/sections/sales-invoices-section.tsx', 'عرض وتعديل وحذف فواتير البيع'],
      ['../../components/sections/print-center-section.tsx', 'معاينة فعلية للمستند قبل الطباعة'],
    ]
    for (const [file, text] of titles) expect(read(file)).not.toContain(text)
    expect(shell).not.toContain('شغل يومي: أكد الطلب')
  })
})
