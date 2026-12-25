import { create } from 'zustand'
import {
  locationFromSearch, resolveSection,
  type SectionKey, type SettingsTabKey,
} from './navigation'

export type { SectionKey, SettingsTabKey }

interface AppState {
  activeSection: SectionKey
  settingsTab: SettingsTabKey
  /** Assistant is a popup chat over the current section, never a full page. */
  assistantOpen: boolean
  setAssistantOpen: (open: boolean) => void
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
  activeSection: initial.section === 'ops-agent' ? 'dashboard' : initial.section,
  settingsTab: initial.tab,
  assistantOpen: initial.section === 'ops-agent',
  setAssistantOpen: (open) => set({ assistantOpen: open }),
  setSection: (s) => {
    // «المساعد» opens the popup chat; the section underneath stays put.
    if (s === 'ops-agent') { set({ assistantOpen: true }); return }
    const resolved = resolveSection(s)
    const tab = resolved.tab ?? get().settingsTab
    set({ activeSection: resolved.section, settingsTab: tab, assistantOpen: false })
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
