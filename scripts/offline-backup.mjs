#!/usr/bin/env node
/**
 * JSON backup CLI — same format/checksum as src/lib/offline/backup.ts.
 *
 *   node scripts/offline-backup.mjs create <tables.json> <backup.json>
 *   node scripts/offline-backup.mjs verify <backup.json>
 *   node scripts/offline-backup.mjs restore-dry-run <backup.json> [current-counts.json]
 *
 * `create` input is { "<table>": [row, ...], ... }. Credential-like fields
 * (pin/password/token/secret/...) are stripped. `restore-dry-run` only
 * validates and prints the plan; it never writes to any database.
 * Exit code 0 = ok, 1 = verification failed / usage error.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const FORMAT = 'kayan-json-backup'
const VERSION = 1
const SENSITIVE_KEY = /(pin|password|passwd|secret|token|api[_-]?key|authorization|credential)/i

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

const checksumOf = (tables) =>
  createHash('sha256')
    .update(stableStringify({ format: FORMAT, version: VERSION, tables }))
    .digest('hex')

function redact(value, counter) {
  if (Array.isArray(value)) return value.map((v) => redact(v, counter))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, v] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        counter.n++
        continue
      }
      out[key] = redact(v, counter)
    }
    return out
  }
  return value
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function verify(backup) {
  const errors = []
  const warnings = []
  if (!backup || typeof backup !== 'object') return { ok: false, errors: ['not an object'], warnings, counts: {}, checksumValid: false }
  if (backup.format !== FORMAT) errors.push(`unknown format: ${backup.format}`)
  if (backup.version !== VERSION) {
    errors.push(typeof backup.version === 'number' && backup.version > VERSION
      ? `backup version ${backup.version} is newer than this tool supports (${VERSION}) — update first`
      : `unsupported backup version: ${backup.version}`)
  }
  if (typeof backup.createdAt !== 'string' || Number.isNaN(Date.parse(backup.createdAt))) {
    errors.push('missing or invalid createdAt')
  }
  const counts = {}
  if (!backup.tables || typeof backup.tables !== 'object' || Array.isArray(backup.tables)) {
    errors.push('missing tables object')
  } else {
    // Partial/empty backups never verify as ok (mirror of backup.ts).
    const tableNames = Object.keys(backup.tables)
    if (!backup.counts || typeof backup.counts !== 'object' || Array.isArray(backup.counts)) {
      errors.push('missing counts object — partial backup refused')
    } else {
      for (const name of Object.keys(backup.counts)) {
        if (!tableNames.includes(name)) errors.push(`counts lists absent table "${name}" — partial backup refused`)
      }
      for (const name of tableNames) {
        if (!(name in backup.counts)) errors.push(`counts is missing table "${name}" — partial backup refused`)
      }
    }
    for (const name of tableNames) {
      if (['__proto__', 'constructor', 'prototype'].includes(name)) errors.push(`table name "${name}" is not allowed`)
    }
    let totalRows = 0
    for (const [table, rows] of Object.entries(backup.tables)) {
      if (!Array.isArray(rows)) {
        errors.push(`table "${table}" is not an array`)
        continue
      }
      counts[table] = rows.length
      totalRows += rows.length
      const seen = new Set()
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          errors.push(`table "${table}" contains a non-object row`)
          break
        }
        if (row.id != null) {
          if (seen.has(String(row.id))) errors.push(`table "${table}" has duplicate id "${row.id}"`)
          seen.add(String(row.id))
        }
        for (const field of Object.keys(row)) {
          if (SENSITIVE_KEY.test(field)) {
            errors.push(`table "${table}" contains sensitive field "${field}"`)
            break
          }
        }
      }
      if (backup.counts?.[table] != null && backup.counts[table] !== rows.length) {
        errors.push(`table "${table}" count mismatch: declared ${backup.counts[table]}, actual ${rows.length}`)
      }
    }
    if (totalRows === 0) errors.push('backup contains no rows — empty backup refused')
  }
  let checksumValid = false
  if (backup.checksum?.algorithm === 'sha256' && backup.checksum?.value && backup.tables) {
    checksumValid = checksumOf(backup.tables) === String(backup.checksum.value).toLowerCase()
    if (!checksumValid) errors.push('checksum mismatch: backup data was modified or corrupted')
  } else {
    errors.push('missing sha256 checksum')
  }
  return { ok: errors.length === 0, errors, warnings, counts, checksumValid }
}

const [command, ...args] = process.argv.slice(2)

if (command === 'create') {
  const [inputPath, outputPath] = args
  if (!inputPath || !outputPath) {
    console.error('usage: offline-backup.mjs create <tables.json> <backup.json>')
    process.exit(1)
  }
  const tables = readJson(inputPath)
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) {
    console.error('input must be an object of table name -> rows')
    process.exit(1)
  }
  const counter = { n: 0 }
  const clean = {}
  const counts = {}
  for (const [table, rows] of Object.entries(tables)) {
    if (['__proto__', 'constructor', 'prototype'].includes(table)) {
      console.error(`table name "${table}" is not allowed`)
      process.exit(1)
    }
    if (!Array.isArray(rows)) {
      console.error(`table "${table}" is not an array`)
      process.exit(1)
    }
    clean[table] = rows.map((row) => redact(row, counter))
    counts[table] = clean[table].length
  }
  const backup = {
    format: FORMAT,
    version: VERSION,
    createdAt: new Date().toISOString(),
    app: 'kayan-pos',
    tables: clean,
    counts,
    redactedFields: counter.n,
    checksum: { algorithm: 'sha256', value: checksumOf(clean) },
  }
  writeFileSync(outputPath, JSON.stringify(backup, null, 2))
  console.log(JSON.stringify({ created: outputPath, counts, redactedFields: counter.n, checksum: backup.checksum.value }, null, 2))
} else if (command === 'verify' || command === 'restore-dry-run') {
  const [backupPath, currentCountsPath] = args
  if (!backupPath) {
    console.error(`usage: offline-backup.mjs ${command} <backup.json>`)
    process.exit(1)
  }
  const result = verify(readJson(backupPath))
  if (command === 'verify') {
    console.log(JSON.stringify(result, null, 2))
  } else {
    const currentCounts = currentCountsPath ? readJson(currentCountsPath) : null
    const tablesOnlyInCurrent = currentCounts
      ? Object.keys(currentCounts).filter((t) => !(t in result.counts))
      : []
    console.log(
      JSON.stringify(
        {
          ...result,
          dryRun: true,
          destructive: false,
          requiresConfirmation: true,
          wouldInsert: result.counts,
          currentCounts,
          tablesOnlyInCurrent,
        },
        null,
        2,
      ),
    )
  }
  process.exit(result.ok ? 0 : 1)
} else {
  console.error('usage: offline-backup.mjs <create|verify|restore-dry-run> ...')
  process.exit(1)
}
