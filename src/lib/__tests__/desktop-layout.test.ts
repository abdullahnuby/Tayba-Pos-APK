import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../../..')
const css = readFileSync(resolve(root, 'src/styles.css'), 'utf8')
const shell = readFileSync(resolve(root, 'src/components/app-shell.tsx'), 'utf8')

describe('desktop layout contract', () => {
  it('keeps the sidebar narrower than the old 256px desktop rail', () => {
    expect(css).toContain('.kayan-desktop-sidebar { width: 208px !important; }')
    expect(css).toContain('.kayan-desktop-sidebar { width: 224px !important; }')
    expect(shell).toContain('kayan-app-content')
  })

  it('uses small dense POS cards and a narrower invoice on desktop', () => {
    expect(css).toContain('grid-template-columns: minmax(0, 1fr) 312px !important;')
    expect(css).toContain('repeat(auto-fill, minmax(136px, 1fr))')
    expect(css).toContain('height: 104px !important;')
  })

  it('fits product and stocktake tables beside the sidebar at 1024px', () => {
    expect(css).toContain('minmax(230px, 2.5fr) minmax(118px, 1fr) 72px 72px 92px 68px')
    expect(css).toContain('.kayan-stocktake-table { min-width: 720px !important; }')
  })
})
