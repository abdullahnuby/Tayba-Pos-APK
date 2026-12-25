// Reel 27-point security pass 2026-12-25: image magic bytes, cron bearer,
// HSTS/COOP headers, admin-set credentials must be changed by their owner.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { validProductImage, cronAuthorized, SECURITY_HEADERS } from '../app'

const png = 'data:image/png;base64,' +
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64')

describe('security reel fixes', () => {
  it('accepts a real PNG data image, rejects a renamed payload', () => {
    expect(validProductImage(png)).toBe(png)
    const fake = 'data:image/png;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64')
    expect(() => validProductImage(fake)).toThrow()
    expect(() => validProductImage('data:text/html;base64,PHNjcmlwdD4=')).toThrow()
    expect(() => validProductImage('http://example.com/x.png')).toThrow()
  })

  it('cron bearer is fail-closed and exact', () => {
    const prev = process.env.CRON_SECRET
    delete process.env.CRON_SECRET
    expect(cronAuthorized(new Request('http://t/api/cron/x'))).toBe(false)
    process.env.CRON_SECRET = 's3cret-value'
    expect(cronAuthorized(new Request('http://t/api/cron/x',
      { headers: { authorization: 'Bearer s3cret-value' } }))).toBe(true)
    expect(cronAuthorized(new Request('http://t/api/cron/x',
      { headers: { authorization: 'Bearer s3cret-valuf' } }))).toBe(false)
    expect(cronAuthorized(new Request('http://t/api/cron/x',
      { headers: { authorization: 'Bearer short' } }))).toBe(false)
    if (prev === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = prev
  })

  it('HSTS and COOP are in server headers and vercel.json', () => {
    expect(SECURITY_HEADERS['Strict-Transport-Security']).toContain('max-age=63072000')
    expect(SECURITY_HEADERS['Cross-Origin-Opener-Policy']).toBe('same-origin')
    const vercel = JSON.parse(readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8'))
    const all = vercel.headers.find((h: any) => h.source === '/(.*)')
    const byKey = Object.fromEntries(all.headers.map((h: any) => [h.key, h.value]))
    expect(byKey['Strict-Transport-Security']).toBe(SECURITY_HEADERS['Strict-Transport-Security'])
    expect(byKey['Cross-Origin-Opener-Policy']).toBe('same-origin')
  })

  it('db wrapper is a process singleton so schema caches actually hit', () => {
    const src = readFileSync(path.join(process.cwd(), 'server/db.ts'), 'utf8')
    expect(src).toContain('if (!cached) cached = wrap(pool)')
    expect(src).toContain('return cached')
  })

  it('first-run setup serializes on an advisory lock', () => {
    const src = readFileSync(path.join(process.cwd(), 'server/app.ts'), 'utf8')
    expect(src).toContain("pg_advisory_xact_lock(hashtext('kayan-first-setup'))")
  })
})
