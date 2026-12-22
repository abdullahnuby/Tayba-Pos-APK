import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonBackup, verifyJsonBackup } from '../backup'

const SCRIPT = join(process.cwd(), 'scripts/offline-backup.mjs')
const TABLES = {
  products: [{ id: 'p1', name: 'شراب أطفال' }],
  users: [{ id: 'u1', username: 'admin', pin_hash: 'must-not-leak' }],
  sales: [{ id: 's1', total: 80 }],
}

describe('scripts/offline-backup.mjs <-> backup.ts compatibility', () => {
  it('script-created backup verifies in TS, TS-created backup verifies in script', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kayan-backup-'))
    const tablesPath = join(dir, 'tables.json')
    const scriptBackupPath = join(dir, 'script-backup.json')
    writeFileSync(tablesPath, JSON.stringify(TABLES))

    execFileSync('node', [SCRIPT, 'create', tablesPath, scriptBackupPath])
    const scriptBackup = readFileSync(scriptBackupPath, 'utf8')
    expect(scriptBackup).not.toContain('must-not-leak')
    expect((await verifyJsonBackup(scriptBackup)).ok).toBe(true)

    const tsBackupPath = join(dir, 'ts-backup.json')
    writeFileSync(tsBackupPath, JSON.stringify(await createJsonBackup(TABLES)))
    const out = execFileSync('node', [SCRIPT, 'verify', tsBackupPath], { encoding: 'utf8' })
    expect(JSON.parse(out)).toMatchObject({ ok: true, checksumValid: true })

    const dryRun = execFileSync('node', [SCRIPT, 'restore-dry-run', tsBackupPath], {
      encoding: 'utf8',
    })
    expect(JSON.parse(dryRun)).toMatchObject({ ok: true, dryRun: true, destructive: false })
  })
})
