import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../../..')
const read = (p: string) => readFileSync(resolve(root, p), 'utf8')
const css = read('src/styles.css')
const storefront = read('src/components/online-store/OnlineStorefront.tsx')
const productsPane = read('src/components/sections/sales/ProductsPane.tsx')

describe('ui/a11y package 5 contract', () => {
  it('storefront cart centers physically, not with RTL start + negative translate', () => {
    expect(storefront).toContain('sm:left-1/2 sm:w-[560px]')
    expect(storefront).toContain('sm:left-1/2 sm:w-[480px]')
    expect(storefront).not.toContain('sm:start-1/2')
  })

  it('cart dialog traps focus, closes on Escape and restores focus', () => {
    expect(storefront).toContain("e.key === 'Escape'")
    expect(storefront).toContain('cartOpenerRef.current?.focus?.()')
    expect(storefront).toContain('aria-labelledby="kayan-cart-title"')
  })

  it('checkout fields have visible labels, not placeholder-only', () => {
    for (const label of ['اسمك *', 'رقم التليفون (واتساب) *', 'العنوان بالتفصيل *'])
      expect(storefront).toContain(`>${label}`)
  })

  it('Arabic font is actually bundled and precached', () => {
    expect(read('src/main.tsx')).toContain("import '@fontsource-variable/cairo'")
    expect(css).toContain("font-family: 'Cairo Variable'")
    expect(read('vite.config.ts')).toContain('woff2')
    expect(read('package.json')).toContain('@fontsource-variable/cairo')
  })

  it('bottom nav columns can shrink (no 24px phone overflow)', () => {
    expect(css).toContain('grid-template-columns: repeat(5, minmax(0, 1fr)) !important;')
  })

  it('sale cards clamp the name to two lines, never a clipped third', () => {
    expect(productsPane).toContain('line-clamp-2')
    expect(productsPane).not.toContain('line-clamp-3')
    expect(css).toContain('.cashier-pos .kayan-product-card { height: auto !important; }')
  })

  it('amber surfaces use dark text / darker hover for AA contrast', () => {
    expect(css).toContain('[class*="bg-[#f59e0b]"] { color: #451a03 !important; }')
    expect(css).toContain('background-color: #b45309 !important; color: #ffffff !important;')
    expect(storefront).toContain("bg-[#6b7280]'") // sold-out button, was #9ca3af
  })

  it('placeholder-only inputs still get an accessible name', () => {
    expect(read('src/components/ui/input.tsx')).toContain("props['aria-label'] ??")
    expect(read('src/components/ui/textarea.tsx')).toContain("props['aria-label'] ??")
  })

  it('dashboard panels reserve their height while loading (CLS)', () => {
    expect(read('src/components/morning-brief-panel.tsx')).toContain('min-h-[368px]')
    expect(read('src/components/intelligence-panel.tsx')).toContain('min-h-[248px]')
    expect(read('src/components/intelligence-panel.tsx')).toContain('grid-cols-1')
  })
})
