// Assistant is a popup chat over the current section, never a full page.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')

describe('assistant popup chat', () => {
  const store = src('src/lib/store.ts')
  const shell = src('src/components/app-shell.tsx')
  const popup = src('src/components/ops-agent-popup.tsx')
  const fab = src('src/components/ops-agent-fab.tsx')
  const section = src('src/components/sections/ops-agent-section.tsx')

  it('nav to ops-agent opens popup, section underneath stays', () => {
    expect(store).toContain('assistantOpen')
    expect(store).toContain("if (s === 'ops-agent') { set({ assistantOpen: true }); return }")
  })
  it('deep link ?section=ops-agent opens popup over dashboard', () => {
    expect(store).toContain("initial.section === 'ops-agent' ? 'dashboard'")
    expect(store).toContain("assistantOpen: initial.section === 'ops-agent'")
  })
  it('navigating elsewhere closes the popup', () => {
    expect(store).toContain('assistantOpen: false')
  })
  it('shell renders popup, ops-agent is not a page', () => {
    expect(shell).toContain('<OpsAgentPopup />')
    expect(shell).not.toContain('return <OpsAgentSection />')
    expect(shell).toContain("user.role !== 'cashier' && <OpsAgentPopup />")
  })
  it('popup: backdrop, close, Escape, dialog semantics, chat variant', () => {
    expect(popup).toContain('ops-popup-backdrop')
    expect(popup).toContain('إغلاق شات المساعد')
    expect(popup).toContain("e.key === 'Escape'")
    expect(popup).toContain('role="dialog"')
    expect(popup).toContain('<OpsAgentSection />')
    expect(popup).toContain('h-[min(42rem,calc(100dvh-9rem))]')
  })
  it('fab toggles popup instead of navigating', () => {
    expect(fab).toContain('setAssistantOpen(!assistantOpen)')
    expect(fab).not.toContain("setSection('ops-agent')")
  })
  it('chat only: smart stuff as messages/small cards, tappable suggestions', () => {
    // no dashboard tiles / page sections inside the chat
    expect(section).not.toContain('grid-cols-2')
    expect(section).not.toContain('FollowupList')
    expect(section).not.toContain('مفيش حاجة دلوقتي')
    // greeting, alerts, follow-ups, reorder, voice invoice are bubbles
    expect(section).toContain('function Bubble')
    expect(section).toContain('أهلًا')
    expect(section).toContain('followupGroups')
    expect(section).toContain('.filter((g) => g.items.length > 0)')
    expect(section).toContain('اعمل فاتورة بالصوت — قول الأصناف')
    // tappable suggestions, contextual first
    expect(section).toContain('function Chip')
    expect(section).toContain('const suggestions')
    expect(section).toContain('🎙 فاتورة بالصوت')
    // chat input pinned, stream scrolls
    expect(section).toContain('overflow-y-auto overscroll-contain')
    expect(section).toContain('scrollTo({ top: el.scrollHeight')
  })
})
