/**
 * JSON backup with SHA-256 checksum, verification, and a safe dry-run
 * restore planner.
 *
 * Format (kept compatible with scripts/offline-backup.mjs):
 *   { format: 'kayan-json-backup', version: 1, createdAt, app,
 *     tables: { <table>: [row, ...] }, counts: { <table>: n },
 *     redactedFields: n,
 *     checksum: { algorithm: 'sha256', value: '<hex>' } }
 * The checksum covers stableStringify({ format, version, tables }) — the
 * data itself, not timestamps — so re-exporting identical data verifies.
 *
 * Credential-like fields (pin hashes, passwords, tokens, secrets) are
 * stripped on export and counted in redactedFields. A restored system must
 * re-set PINs; a backup file must never be a credential leak.
 *
 * There is intentionally NO destructive restore in this module. The
 * dry-run planner validates and reports exactly what a restore would do;
 * wiring an actual restore needs a server/UI decision (see docs).
 */
import { stableStringify } from './storage'

export const BACKUP_FORMAT = 'kayan-json-backup'
export const BACKUP_VERSION = 1
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024

export type BackupTables = Record<string, Array<Record<string, unknown>>>

export interface JsonBackup {
  format: typeof BACKUP_FORMAT
  version: number
  createdAt: string
  app: string
  tables: BackupTables
  counts: Record<string, number>
  redactedFields: number
  checksum: { algorithm: 'sha256'; value: string }
}

export interface BackupVerification {
  ok: boolean
  errors: string[]
  warnings: string[]
  counts: Record<string, number>
  totalRows: number
  checksumValid: boolean
}

export interface RestoreDryRunPlan extends BackupVerification {
  /** Always true: this planner never mutates anything. */
  dryRun: true
  destructive: false
  requiresConfirmation: true
  /** Rows that would be inserted per table. */
  wouldInsert: Record<string, number>
  /** Current row counts supplied by the caller, echoed for comparison. */
  currentCounts: Record<string, number> | null
  /** Tables present now but absent from the backup (would be left untouched
   *  by an insert-only restore, wiped by a replace restore — caller decides). */
  tablesOnlyInCurrent: string[]
}

const SENSITIVE_KEY = /(pin|password|passwd|secret|token|api[_-]?key|authorization|credential)/i

function redactValue(value: unknown, counter: { n: number }): unknown {
  if (Array.isArray(value)) return value.map((v) => redactValue(v, counter))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key)) {
        counter.n++
        continue
      }
      out[key] = redactValue(v, counter)
    }
    return out
  }
  return value
}

export async function sha256Hex(text: string): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('crypto.subtle unavailable; cannot compute backup checksum')
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function checksumPayload(tables: BackupTables): string {
  return stableStringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION, tables })
}

export async function createJsonBackup(
  tables: BackupTables,
  options: { app?: string; now?: () => number } = {},
): Promise<JsonBackup> {
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) {
    throw new Error('Backup tables must be an object of table name -> rows')
  }
  const counter = { n: 0 }
  const cleanTables: BackupTables = {}
  const counts: Record<string, number> = {}
  for (const [table, rows] of Object.entries(tables)) {
    // "__proto__" as a table name would silently vanish from the JSON
    // (assignment sets the prototype, not a key) — a backup that loses a
    // table while reporting success. Refuse it outright.
    if (['__proto__', 'constructor', 'prototype'].includes(table)) {
      throw new Error(`Backup table name "${table}" is not allowed`)
    }
    if (!Array.isArray(rows)) throw new Error(`Backup table "${table}" is not an array`)
    cleanTables[table] = rows.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error(`Backup table "${table}" contains a non-object row`)
      }
      return redactValue(row, counter) as Record<string, unknown>
    })
    counts[table] = cleanTables[table].length
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date((options.now ?? Date.now)()).toISOString(),
    app: options.app ?? 'kayan-pos',
    tables: cleanTables,
    counts,
    redactedFields: counter.n,
    checksum: { algorithm: 'sha256', value: await sha256Hex(checksumPayload(cleanTables)) },
  }
}

export function parseJsonBackup(json: string): JsonBackup {
  if (typeof json !== 'string' || json.length === 0) throw new Error('Backup file is empty')
  if (new TextEncoder().encode(json).byteLength > MAX_BACKUP_BYTES) {
    throw new Error(`Backup file exceeds ${MAX_BACKUP_BYTES} bytes`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error('Backup file is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('Backup file is not an object')
  return parsed as JsonBackup
}

function structuralCheck(backup: Partial<JsonBackup>): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  if (backup.format !== BACKUP_FORMAT) errors.push(`unknown format: ${String(backup.format)}`)
  if (backup.version !== BACKUP_VERSION) {
    errors.push(typeof backup.version === 'number' && backup.version > BACKUP_VERSION
      ? `backup version ${backup.version} is newer than this app supports (${BACKUP_VERSION}) — update the app first`
      : `unsupported backup version: ${String(backup.version)}`)
  }
  if (typeof backup.createdAt !== 'string' || Number.isNaN(Date.parse(backup.createdAt))) {
    errors.push('missing or invalid createdAt')
  } else if (Date.parse(backup.createdAt) > Date.now() + 24 * 3600 * 1000) {
    warnings.push('backup createdAt is in the future — check the device clock')
  }
  if (!backup.tables || typeof backup.tables !== 'object' || Array.isArray(backup.tables)) {
    errors.push('missing tables object')
    return { errors, warnings }
  }
  // Partial/empty backups must never verify as "ok": counts are required
  // and must cover exactly the tables present, and at least one row must
  // exist. (The checksum is recomputable by anyone, so it cannot vouch
  // for completeness on its own.)
  const tableNames = Object.keys(backup.tables)
  if (!backup.counts || typeof backup.counts !== 'object' || Array.isArray(backup.counts)) {
    errors.push('missing counts object — partial backup refused')
  } else {
    for (const name of Object.keys(backup.counts)) {
      if (!tableNames.includes(name)) {
        errors.push(`counts lists table "${name}" that is absent from tables — partial backup refused`)
      }
    }
    for (const name of tableNames) {
      if (!(name in backup.counts)) {
        errors.push(`counts is missing table "${name}" — partial backup refused`)
      }
    }
  }
  for (const name of tableNames) {
    if (['__proto__', 'constructor', 'prototype'].includes(name)) {
      errors.push(`table name "${name}" is not allowed`)
    }
  }
  for (const [table, rows] of Object.entries(backup.tables)) {
    if (!Array.isArray(rows)) {
      errors.push(`table "${table}" is not an array`)
      continue
    }
    const seenIds = new Set<string>()
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        errors.push(`table "${table}" contains a non-object row`)
        break
      }
      const id = (row as Record<string, unknown>).id
      if (id != null) {
        const key = String(id)
        // Duplicate ids would collide on restore — an error, not a warning.
        if (seenIds.has(key)) errors.push(`table "${table}" has duplicate id "${key}"`)
        seenIds.add(key)
      }
      for (const field of Object.keys(row as Record<string, unknown>)) {
        if (SENSITIVE_KEY.test(field)) {
          // Export strips credential fields; one still present means a
          // crafted/leaky file (checksum can be recomputed) — refuse it.
          errors.push(`table "${table}" contains sensitive field "${field}"`)
          break
        }
      }
    }
    const declared = backup.counts?.[table]
    if (declared != null && declared !== rows.length) {
      errors.push(`table "${table}" count mismatch: declared ${declared}, actual ${rows.length}`)
    }
  }
  const totalRows = Object.values(backup.tables)
    .reduce((sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0), 0)
  if (totalRows === 0) errors.push('backup contains no rows — empty backup refused')
  if (!backup.checksum || backup.checksum.algorithm !== 'sha256' || !backup.checksum.value) {
    errors.push('missing sha256 checksum')
  }
  return { errors, warnings }
}

/** Full verification: structure, counts, duplicate ids, SHA-256 checksum. */
export async function verifyJsonBackup(
  backup: JsonBackup | string,
): Promise<BackupVerification> {
  let parsed: JsonBackup
  try {
    parsed = typeof backup === 'string' ? parseJsonBackup(backup) : backup
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      warnings: [],
      counts: {},
      totalRows: 0,
      checksumValid: false,
    }
  }
  const { errors, warnings } = structuralCheck(parsed)
  const counts: Record<string, number> = {}
  let totalRows = 0
  if (parsed.tables && typeof parsed.tables === 'object') {
    for (const [table, rows] of Object.entries(parsed.tables)) {
      if (Array.isArray(rows)) {
        counts[table] = rows.length
        totalRows += rows.length
      }
    }
  }
  let checksumValid = false
  if (parsed.checksum?.value && parsed.tables) {
    checksumValid =
      (await sha256Hex(checksumPayload(parsed.tables))) === parsed.checksum.value.toLowerCase()
    if (!checksumValid) errors.push('checksum mismatch: backup data was modified or corrupted')
  }
  return { ok: errors.length === 0, errors, warnings, counts, totalRows, checksumValid }
}

/**
 * Plan a restore WITHOUT touching any data. Reports what would be
 * inserted per table and flags tables that exist now but not in the
 * backup. The input backup object is never mutated.
 */
export async function planRestoreDryRun(
  backup: JsonBackup | string,
  options: { currentCounts?: Record<string, number> } = {},
): Promise<RestoreDryRunPlan> {
  const verification = await verifyJsonBackup(backup)
  const currentCounts = options.currentCounts ?? null
  const tablesOnlyInCurrent = currentCounts
    ? Object.keys(currentCounts).filter((t) => !(t in verification.counts))
    : []
  const warnings = [...verification.warnings]
  if (tablesOnlyInCurrent.length > 0) {
    warnings.push(
      `tables present now but absent from backup: ${tablesOnlyInCurrent.join(', ')}`,
    )
  }
  return {
    ...verification,
    warnings,
    dryRun: true,
    destructive: false,
    requiresConfirmation: true,
    wouldInsert: { ...verification.counts },
    currentCounts,
    tablesOnlyInCurrent,
  }
}
