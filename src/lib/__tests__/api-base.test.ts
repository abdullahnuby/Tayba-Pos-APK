import { describe, it, expect } from 'vitest'
import { resolveApiUrl, runtimeApiBase, runtimeServerMode } from '../api-base'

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
  it('native shell selects server mode + production base without build env', () => {
    expect(runtimeServerMode(undefined, true)).toBe(true)
    expect(runtimeServerMode(undefined, false)).toBe(false)
    expect(runtimeServerMode('server', false)).toBe(true)
    expect(runtimeApiBase(undefined, true)).toBe(base)
    expect(runtimeApiBase(undefined, false)).toBeUndefined()
    expect(runtimeApiBase('https://example.com', true)).toBe('https://example.com')
  })
})
