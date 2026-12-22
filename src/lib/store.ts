import { create } from 'zustand'

export type SectionKey =
  | 'dashboard'
  | 'products'
  | 'purchases'
  | 'sales'
  | 'suppliers'
  | 'customers'
  | 'returns'
  | 'sales-invoices'
  | 'register'
  | 'stock-adjustments'
  | 'reports'
  | 'accounting'
  | 'sync'
  | 'audit'
  | 'users'
  | 'settings'
  | 'print-center'
  | 'devices'
  | 'launch'

interface AppState {
  activeSection: SectionKey
  setSection: (s: SectionKey) => void
}

const SHORTCUT_SECTIONS: SectionKey[] = ['dashboard', 'sales', 'products', 'purchases']

function initialSection(): SectionKey {
  try {
    const section = new URLSearchParams(window.location.search).get('section') as SectionKey | null
    if (section && SHORTCUT_SECTIONS.includes(section)) return section
  } catch { /* non-browser runtime */ }
  return 'dashboard'
}

export const useAppStore = create<AppState>((set) => ({
  activeSection: initialSection(),
  setSection: (s) => set({ activeSection: s }),
}))
