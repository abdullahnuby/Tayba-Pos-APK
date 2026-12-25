import { describe, it, expect } from 'vitest'
import { resolveApiUrl } from '../api-base'

describe('resolveApiUrl (bundled APK shares the web database)', () => {
  const base = 'https://kayan-pos.vercel.app'
  const shell = 'https://localhost'
  it('rewrites /api/* to the production server', () => {
    expect(resolveApiUrl('/api/sales', base, shell))
      .toBe('https://kayan-pos.vercel.app/api/sales')
    expect(resolveApiUrl('/api/products?page=2', base, shell))
      .toBe('https://kayan-pos.vercel.app/api/products?page=2')
  })
  it('leaves web (no base) and non-api requests untouched', () => {
    expect(resolveApiUrl('/api/sales', undefined, shell)).toBe('/api/sales')
    expect(resolveApiUrl('/assets/app.js', base, shell)).toBe('/assets/app.js')
    expect(resolveApiUrl('https://example.com/api/sales', base, shell))
      .toBe('https://example.com/api/sales')
  })
})
