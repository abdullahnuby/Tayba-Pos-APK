import { describe, it, expect, vi } from 'vitest'
import {
  createJsonBackup,
  verifyJsonBackup,
  planRestoreDryRun,
  parseJsonBackup,
} from '../backup'
import { ErrorReporter, sanitizeText, installGlobalErrorHandlers } from '../error-reporter'
import { MemoryStorage } from '../storage'

const TABLES = {
  products: [{ id: 'p1', name: 'شراب' }],
  users: [{ id: 'u1', username: 'admin', pin_hash: 'pbkdf2:secret', api_token: 'abc' }],
  sales: [
    { id: 's1', total: 80 },
    { id: 's2', total: 45 },
  ],
}

describe('JSON backup', () => {
  it('creates a checksummed backup, redacts credentials, and verifies', async () => {
    const backup = await createJsonBackup(TABLES)
    expect(backup.format).toBe('kayan-json-backup')
    expect(backup.counts).toEqual({ products: 1, users: 1, sales: 2 })
    expect(backup.redactedFields).toBe(2)
    expect(JSON.stringify(backup)).not.toContain('pbkdf2')
    expect(backup.checksum.value).toMatch(/^[0-9a-f]{64}$/)

    const verified = await verifyJsonBackup(JSON.stringify(backup))
    expect(verified).toMatchObject({ ok: true, checksumValid: true, totalRows: 4, errors: [] })
  })

  it('detects tampering via checksum and count mismatch', async () => {
    const backup = await createJsonBackup(TABLES)
    const tampered = structuredClone(backup)
    ;(tampered.tables.sales[0] as any).total = 99999
    const result = await verifyJsonBackup(tampered)
    expect(result.ok).toBe(false)
    expect(result.checksumValid).toBe(false)
    expect(result.errors.join(' ')).toContain('checksum')

    const miscounted = structuredClone(backup)
    miscounted.counts.sales = 7
    expect((await verifyJsonBackup(miscounted)).ok).toBe(false)
    expect((await verifyJsonBackup('not json')).ok).toBe(false)
    expect(() => parseJsonBackup('')).toThrow()
  })

  it('dry-run restore plans without mutating the backup or any data', async () => {
    const backup = await createJsonBackup(TABLES)
    const before = JSON.stringify(backup)
    const plan = await planRestoreDryRun(backup, {
      currentCounts: { products: 5, sales: 100, shifts: 3 },
    })
    expect(plan).toMatchObject({ ok: true, dryRun: true, destructive: false, requiresConfirmation: true })
    expect(plan.wouldInsert).toEqual({ products: 1, users: 1, sales: 2 })
    expect(plan.tablesOnlyInCurrent).toEqual(['shifts'])
    expect(plan.warnings.join(' ')).toContain('shifts')
    expect(JSON.stringify(backup)).toBe(before) // untouched
  })
})

describe('ErrorReporter sanitization', () => {
  it('scrubs tokens, phones, emails and query strings from text', () => {
    const dirty =
      'failed Bearer abc.def-123 for user a@b.com phone 01012345678 pin=1234 at https://x.test/api?token=zzz&id=9'
    const clean = sanitizeText(dirty)
    expect(clean).not.toContain('abc.def-123')
    expect(clean).not.toContain('a@b.com')
    expect(clean).not.toContain('01012345678')
    expect(clean).not.toContain('1234')
    expect(clean).not.toContain('zzz')
  })

  it('captures deduped reports without sensitive context', () => {
    const reporter = new ErrorReporter({
      storage: new MemoryStorage(),
      appVersion: '1.0.0',
      route: () => '/sales?customer=01012345678',
      isOnline: () => false,
    })
    const err = new Error('boom 01012345678')
    reporter.capture(err, { screen: 'sales', customerPhone: '01012345678', pin: '1234', nested: { a: 1 } })
    const again = reporter.capture(err)
    expect(reporter.pending()).toHaveLength(1)
    expect(again.count).toBe(2)
    expect(again.route).toBe('/sales')
    expect(again.message).not.toContain('01012345678')
    expect(again.context).toEqual({ screen: 'sales' })
    expect(JSON.stringify(reporter.pending())).not.toContain('1234')
  })

  it('flushes the queue and keeps reports on failure', async () => {
    const okFetch = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
    const reporter = new ErrorReporter({ storage: new MemoryStorage(), fetchFn: okFetch })
    reporter.capture(new Error('one'))
    expect(await reporter.flush()).toMatchObject({ sent: 1, remaining: 0 })
    expect(reporter.pending()).toHaveLength(0)

    const failFetch = vi.fn(async () => { throw new Error('offline') }) as unknown as typeof fetch
    const reporter2 = new ErrorReporter({ storage: new MemoryStorage(), fetchFn: failFetch })
    reporter2.capture(new Error('two'))
    expect(await reporter2.flush()).toMatchObject({ sent: 0, remaining: 1, error: 'offline' })
    expect(reporter2.pending()).toHaveLength(1)
  })

  it('global handlers capture and uninstall cleanly', () => {
    const listeners = new Map<string, (e: any) => void>()
    const target = {
      addEventListener: (t: string, l: (e: any) => void) => listeners.set(t, l),
      removeEventListener: (t: string) => listeners.delete(t),
    }
    const reporter = new ErrorReporter({ storage: new MemoryStorage() })
    const uninstall = installGlobalErrorHandlers(reporter, target)
    listeners.get('error')?.({ error: new Error('window boom') })
    listeners.get('unhandledrejection')?.({ reason: new Error('promise boom') })
    expect(reporter.pending()).toHaveLength(2)
    uninstall()
    expect(listeners.size).toBe(0)
  })
})
