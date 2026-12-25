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
    expect(popup).toContain('variant="popup"')
    expect(popup).toContain('max-h-[calc(100dvh-9rem)]')
  })
  it('fab toggles popup instead of navigating', () => {
    expect(fab).toContain('setAssistantOpen(!assistantOpen)')
    expect(fab).not.toContain("setSection('ops-agent')")
  })
  it('popup variant: chat first, no hero, sticky input', () => {
    expect(section).toContain("variant = 'page'")
    expect(section).toContain("'order-1")
    expect(section).toContain('sticky bottom-0')
    expect(section).toContain('{!popup && (<>')
  })
})
