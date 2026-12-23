import { create } from 'zustand'
import {
  locationFromSearch, resolveSection,
  type SectionKey, type SettingsTabKey,
} from './navigation'

export type { SectionKey, SettingsTabKey }

interface AppState {
  activeSection: SectionKey
  settingsTab: SettingsTabKey
  setSection: (s: SectionKey) => void
  setSettingsTab: (t: SettingsTabKey) => void
  openSettings: (t: SettingsTabKey) => void
}

function syncUrl(section: SectionKey, tab: SettingsTabKey) {
  try {
    const url = new URL(window.location.href)
    url.searchParams.set('section', section)
    if (section === 'settings') url.searchParams.set('tab', tab)
    else url.searchParams.delete('tab')
    window.history.replaceState(null, '', url)
  } catch { /* non-browser runtime */ }
}

const initial = (() => {
  try { return locationFromSearch(window.location.search) } catch { return { section: 'dashboard' as SectionKey, tab: 'shop' as SettingsTabKey } }
})()

export const useAppStore = create<AppState>((set, get) => ({
  activeSection: initial.section,
  settingsTab: initial.tab,
  setSection: (s) => {
    const resolved = resolveSection(s)
    const tab = resolved.tab ?? get().settingsTab
    set({ activeSection: resolved.section, settingsTab: tab })
    syncUrl(resolved.section, tab)
  },
  setSettingsTab: (t) => {
    set({ settingsTab: t })
    if (get().activeSection === 'settings') syncUrl('settings', t)
  },
  openSettings: (t) => {
    set({ activeSection: 'settings', settingsTab: t })
    syncUrl('settings', t)
  },
}))
