// Per-shop Google Drive backup.
// Each shop connects its OWN Google Drive (OAuth, drive.file scope only:
// the app can only see files/folders it created). A daily backup of that
// shop's data only is uploaded to a "KAYAN" folder in their Drive.
// Refresh tokens are AES-256-GCM encrypted with a server env key and
// isolated per organization. The platform-wide backup is separate.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { Db } from './db.js'

export interface DriveConfig { clientId: string; clientSecret: string; redirectUri: string; encryptionKey: Buffer }
export function driveConfig(): { config: DriveConfig | null; missing: string[] } {
  const missing: string[] = []
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID || ''
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET || ''
  const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI || ''
  const keyRaw = process.env.DRIVE_TOKEN_ENCRYPTION_KEY || ''
  if (!clientId) missing.push('GOOGLE_OAUTH_CLIENT_ID')
  if (!clientSecret) missing.push('GOOGLE_OAUTH_CLIENT_SECRET')
  if (!redirectUri) missing.push('GOOGLE_OAUTH_REDIRECT_URI')
  let key: Buffer | null = null
  try {
    key = /^[0-9a-f]{64}$/i.test(keyRaw) ? Buffer.from(keyRaw, 'hex') : Buffer.from(keyRaw, 'base64')
    if (key.length !== 32) key = null
  } catch { key = null }
  if (!key) missing.push('DRIVE_TOKEN_ENCRYPTION_KEY (32 bytes, base64 or hex)')
  return { config: missing.length ? null : { clientId, clientSecret, redirectUri, encryptionKey: key! }, missing }
}

export function encryptToken(plain: string, key: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), enc].map(b => b.toString('base64')).join('.')
}
export function decryptToken(stored: string, key: Buffer): string {
  const [iv, tag, enc] = stored.split('.').map(s => Buffer.from(s, 'base64'))
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
}

export const DRIVE_SCOPES = 'openid email https://www.googleapis.com/auth/drive.file'
export function driveAuthUrl(config: DriveConfig, state: string): string {
  const q = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirectUri,
    response_type: 'code', scope: DRIVE_SCOPES,
    access_type: 'offline', prompt: 'consent', state,
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`
}
export const hashState = (state: string) => createHash('sha256').update(state).digest('hex')

async function googleJson(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, init)
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data?.error?.message || data?.error_description || `Google API ${res.status}`)
  return data
}
export async function exchangeCode(config: DriveConfig, code: string) {
  return googleJson('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: config.clientId, client_secret: config.clientSecret,
      redirect_uri: config.redirectUri, grant_type: 'authorization_code',
    }),
  }) as Promise<{ access_token: string; refresh_token?: string }>
}
export async function refreshAccessToken(config: DriveConfig, refreshToken: string): Promise<string> {
  const data = await googleJson('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken, client_id: config.clientId,
      client_secret: config.clientSecret, grant_type: 'refresh_token',
    }),
  })
  return data.access_token
}
export async function googleEmail(accessToken: string): Promise<string | null> {
  const data = await googleJson('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  }).catch(() => null)
  return data?.email || null
}
export async function ensureKayanFolder(accessToken: string, knownFolderId?: string | null): Promise<string> {
  const auth = { Authorization: `Bearer ${accessToken}` }
  if (knownFolderId) {
    const check = await fetch(`https://www.googleapis.com/drive/v3/files/${knownFolderId}?fields=id,trashed`, { headers: auth })
    if (check.ok) { const d: any = await check.json().catch(() => ({})); if (!d.trashed) return knownFolderId }
  }
  const q = encodeURIComponent("name = 'KAYAN' and mimeType = 'application/vnd.google-apps.folder' and trashed = false")
  const found = await googleJson(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, { headers: auth })
  if (found.files?.[0]?.id) return found.files[0].id
  const created = await googleJson('https://www.googleapis.com/drive/v3/files', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'KAYAN', mimeType: 'application/vnd.google-apps.folder' }),
  })
  return created.id
}
export async function verifyDriveFolder(accessToken: string, folderId: string) {
  const data = await googleJson(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed`,
    { headers: { Authorization: `Bearer ${accessToken}` } })
  if (data.trashed || data.mimeType !== 'application/vnd.google-apps.folder')
    throw new Error('الفولدر المختار غير صالح')
  return { id: data.id as string, name: data.name as string }
}
const CHUNK_BYTES = 8 * 1024 * 1024 // multiple of 256 KiB, as Drive requires
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Resumable upload (Drive multipart caps at 5 MB — a growing shop outgrows
 * it silently). Chunks retry with backoff; an uncertain chunk is resumed
 * from the offset Drive reports, never restarted from zero blindly.
 */
export async function uploadBackupFile(
  accessToken: string, folderId: string, name: string,
  content: Buffer, mimeType = 'application/gzip',
): Promise<{ id: string; name: string; size?: string }> {
  const auth = { Authorization: `Bearer ${accessToken}` }
  const init = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size',
    {
      method: 'POST',
      headers: {
        ...auth, 'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(content.length),
      },
      body: JSON.stringify({ name, parents: [folderId], mimeType }),
    })
  if (!init.ok) {
    const data: any = await init.json().catch(() => ({}))
    throw new Error(data?.error?.message || `Google API ${init.status}`)
  }
  const sessionUrl = init.headers.get('location')
  if (!sessionUrl) throw new Error('Google Drive لم يرجع رابط جلسة الرفع')
  let offset = 0
  let failures = 0
  while (offset < content.length) {
    const end = Math.min(content.length, offset + CHUNK_BYTES)
    try {
      const res = await fetch(sessionUrl, {
        method: 'PUT',
        headers: {
          ...auth, 'Content-Type': mimeType,
          'Content-Range': `bytes ${offset}-${end - 1}/${content.length}`,
        },
        body: content.subarray(offset, end) as any,
      })
      if (res.status === 200 || res.status === 201) return res.json() as Promise<any>
      if (res.status === 308) {
        const range = res.headers.get('range') // e.g. bytes=0-8388607
        const received = range ? Number(range.split('-')[1]) + 1 : end
        offset = Number.isFinite(received) && received > offset ? received : end
        failures = 0
        continue
      }
      if (res.status >= 500 && failures < 3) { failures++; await sleep(1000 * 2 ** failures); continue }
      const data: any = await res.json().catch(() => ({}))
      throw new Error(data?.error?.message || `Google API ${res.status}`)
    } catch (e) {
      if (failures >= 3) throw e
      failures++
      await sleep(1000 * 2 ** failures)
      // Ask Drive how much it actually received before resuming.
      const probe = await fetch(sessionUrl, {
        method: 'PUT',
        headers: { ...auth, 'Content-Range': `bytes */${content.length}` },
      }).catch(() => null)
      if (probe && (probe.status === 200 || probe.status === 201)) return probe.json() as Promise<any>
      const range = probe?.headers.get('range')
      if (range) offset = Number(range.split('-')[1]) + 1
    }
  }
  throw new Error('رفع نسخة درايف لم يكتمل')
}

export interface DriveBackupFile { id: string; name: string; size: number | null; createdTime: string | null }

export async function listBackupFiles(accessToken: string, folderId: string): Promise<DriveBackupFile[]> {
  const q = encodeURIComponent(
    `'${folderId}' in parents and trashed = false and name contains 'kayan-backup-'`)
  const data = await googleJson(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,size,createdTime)&orderBy=createdTime desc&pageSize=100`,
    { headers: { Authorization: `Bearer ${accessToken}` } })
  return (data.files || []).map((f: any) => ({
    id: f.id, name: f.name, size: f.size == null ? null : Number(f.size),
    createdTime: f.createdTime || null,
  }))
}

/** Keep the newest N backups in the folder; trash older KAYAN backups. */
export async function pruneBackupFiles(
  accessToken: string, folderId: string, keep: number,
): Promise<number> {
  const files = await listBackupFiles(accessToken, folderId)
  const stale = files.slice(Math.max(1, keep))
  let trashed = 0
  for (const file of stale) {
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    }).catch(() => null)
    if (res?.ok) trashed++
  }
  return trashed
}

export async function downloadBackupFile(
  accessToken: string, fileId: string,
): Promise<{ name: string; backup: any }> {
  const auth = { Authorization: `Bearer ${accessToken}` }
  const meta = await googleJson(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,size,mimeType,trashed`,
    { headers: auth })
  if (meta.trashed) throw new Error('ملف النسخة في المهملات')
  if (!String(meta.name || '').startsWith('kayan-backup-') && !String(meta.name || '').startsWith('kayan-'))
    throw new Error('الملف المختار ليس نسخة كيان')
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    { headers: auth })
  if (!res.ok) throw new Error(`تعذر تنزيل النسخة من درايف (Google API ${res.status})`)
  const raw = Buffer.from(await res.arrayBuffer())
  const text = (raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw).toString('utf8')
  let backup: any
  try { backup = JSON.parse(text) } catch { throw new Error('ملف النسخة ليس JSON صالحًا') }
  return { name: meta.name, backup }
}

export async function revokeToken(token: string): Promise<void> {
  await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  }).catch(() => null)
}

// ---- shop data export (this shop only) ------------------------------------
const EXCLUDE_TABLES = new Set(['sessions', 'drive_connections', 'drive_oauth_states',
  'audit_logs', 'error_logs', 'backup_records', 'login_attempts'])
const CHILD_TABLES: Array<[string, string]> = [
  ['sale_items', 'SELECT si.* FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE s.organization_id = $1'],
  ['purchase_items', 'SELECT pi.* FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE p.organization_id = $1'],
  ['sale_return_items', 'SELECT ri.* FROM sale_return_items ri JOIN sale_returns r ON r.id = ri.sale_return_id WHERE r.organization_id = $1'],
  ['purchase_return_items', 'SELECT ri.* FROM purchase_return_items ri JOIN purchase_returns r ON r.id = ri.purchase_return_id WHERE r.organization_id = $1'],
  ['stock_transfer_items', 'SELECT ti.* FROM stock_transfer_items ti JOIN stock_transfers t ON t.id = ti.transfer_id WHERE t.organization_id = $1'],
  ['online_order_items', 'SELECT oi.* FROM online_order_items oi JOIN online_orders o ON o.id = oi.order_id WHERE o.organization_id = $1'],
  ['online_order_allocations', 'SELECT oa.* FROM online_order_allocations oa JOIN online_orders o ON o.id = oa.order_id WHERE o.organization_id = $1'],
  ['branch_inventory', 'SELECT bi.* FROM branch_inventory bi JOIN branches b ON b.id = bi.branch_id WHERE b.organization_id = $1'],
  ['document_sequences', 'SELECT ds.* FROM document_sequences ds JOIN branches b ON b.id = ds.branch_id WHERE b.organization_id = $1'],
]
function stripSecrets(table: string, rows: any[]): any[] {
  if (table !== 'users') return rows
  return rows.map(({ pin_hash, password_hash, ...rest }: any) => rest)
}

const EXPORT_PAGE = 1000
async function exportRows(db: Db, sql: string, organizationId: string): Promise<any[]> {
  const rows: any[] = []
  for (let offset = 0; ; offset += EXPORT_PAGE) {
    const page = await db.query(`${sql} LIMIT ${EXPORT_PAGE} OFFSET ${offset}`, [organizationId])
    rows.push(...page)
    if (page.length < EXPORT_PAGE) return rows
  }
}

export async function exportShopData(db: Db, organizationId: string) {
  const org = (await db.query(
    'SELECT id, name, slug, shop_code, status, created_at FROM organizations WHERE id = $1', [organizationId]))[0]
  if (!org) throw new Error('المحل غير موجود')
  const orgTables = await db.query(
    `SELECT table_name FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'organization_id' ORDER BY table_name`)
  const tables: Record<string, any[]> = {}
  for (const { table_name } of orgTables) {
    if (EXCLUDE_TABLES.has(table_name)) continue
    tables[table_name] = stripSecrets(table_name,
      await exportRows(db, `SELECT * FROM "${table_name}" WHERE organization_id = $1`, organizationId))
  }
  for (const [table, sql] of CHILD_TABLES) {
    try { tables[table] = await exportRows(db, sql, organizationId) } catch { /* table absent in older schema */ }
  }
  const counts = Object.fromEntries(Object.entries(tables).map(([t, rows]) => [t, rows.length]))
  const checksum = createHash('sha256').update(JSON.stringify(tables)).digest('hex')
  return {
    format: 'kayan-shop-backup', version: 1, exportedAt: new Date().toISOString(),
    organization: { id: org.id, name: org.name, slug: org.slug, shopCode: org.shop_code },
    counts, checksum, tables,
  }
}

/** Chunked serialization + gzip: no single giant string / multipart copy. */
export function buildBackupContent(backup: any): { content: Buffer; rawBytes: number } {
  const parts: string[] = []
  const { tables, ...meta } = backup
  parts.push(JSON.stringify(meta).slice(0, -1) + ',"tables":{')
  const names = Object.keys(tables)
  names.forEach((name, i) => {
    parts.push(`${i ? ',' : ''}${JSON.stringify(name)}:[`)
    tables[name].forEach((row: any, j: number) => parts.push(`${j ? ',' : ''}${JSON.stringify(row)}`))
    parts.push(']')
  })
  parts.push('}}')
  const raw = Buffer.concat(parts.map((part) => Buffer.from(part, 'utf8')))
  return { content: gzipSync(raw, { level: 6 }), rawBytes: raw.length }
}

export class RestoreError extends Error {}
export function verifyShopBackup(backup: any, organizationId: string): void {
  if (!backup || backup.format !== 'kayan-shop-backup' || backup.version !== 1)
    throw new RestoreError('صيغة النسخة غير مدعومة')
  if (backup.organization?.id !== organizationId)
    throw new RestoreError('النسخة دي لمحل تاني — الاستعادة مرفوضة')
  if (!backup.tables || typeof backup.tables !== 'object')
    throw new RestoreError('النسخة من غير جداول')
  for (const [table, rows] of Object.entries<any>(backup.tables)) {
    if (!Array.isArray(rows)) throw new RestoreError(`جدول ${table} في النسخة تالف`)
    if (backup.counts && backup.counts[table] !== rows.length)
      throw new RestoreError(`عدد صفوف ${table} في النسخة لا يطابق المسجل`)
  }
  const checksum = createHash('sha256').update(JSON.stringify(backup.tables)).digest('hex')
  if (checksum !== backup.checksum)
    throw new RestoreError('بصمة النسخة (checksum) غير مطابقة — الملف تالف أو متعدل')
}

// Tables whose identity/credentials are preserved across a restore:
// users keep their PINs/passwords (backups strip them), branches are
// upserted (users point at them). Everything else is replaced wholesale
// inside one transaction — a failed restore changes nothing.
const PRESERVE_TABLES = new Set(['users', 'branches'])
const CHILD_DELETE_SQL: Record<string, string> = {
  branch_inventory: `DELETE FROM branch_inventory bi USING branches b
    WHERE bi.branch_id = b.id AND b.organization_id = $1`,
  document_sequences: `DELETE FROM document_sequences ds USING branches b
    WHERE ds.branch_id = b.id AND b.organization_id = $1`,
}

export async function restoreShopBackup(
  db: Db, organizationId: string, backup: any,
): Promise<{ restored: Record<string, number>; skippedTables: string[] }> {
  verifyShopBackup(backup, organizationId)
  return db.tx(async (tx) => {
    const columnsRows = await tx.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`)
    const columns = new Map<string, string[]>()
    for (const r of columnsRows) {
      if (!columns.has(r.table_name)) columns.set(r.table_name, [])
      columns.get(r.table_name)!.push(r.column_name)
    }
    const fkRows = await tx.query(
      `SELECT tc.table_name AS child, ccu.table_name AS parent
       FROM information_schema.table_constraints tc
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
       WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'`)
    const backupTables = Object.keys(backup.tables).filter((t) => columns.has(t))
    const skippedTables = Object.keys(backup.tables).filter((t) => !columns.has(t))
    // Topological order: parents before children (insert), reverse to delete.
    const inSet = new Set(backupTables)
    const deps = new Map<string, Set<string>>(backupTables.map((t) => [t, new Set()]))
    for (const { child, parent } of fkRows) {
      if (inSet.has(child) && inSet.has(parent) && child !== parent) deps.get(child)!.add(parent)
    }
    const order: string[] = []
    const visiting = new Set<string>()
    const visit = (t: string) => {
      if (order.includes(t) || visiting.has(t)) return
      visiting.add(t)
      for (const parent of deps.get(t) ?? []) visit(parent)
      visiting.delete(t)
      order.push(t)
    }
    for (const t of backupTables) visit(t)

    const existingUsers = new Set(
      (await tx.query('SELECT id FROM users WHERE organization_id = $1', [organizationId]))
        .map((r: any) => r.id))
    const userRefColumns = new Set(['user_id', 'created_by', 'applied_by', 'reviewed_by', 'connected_by'])

    const cleanRow = (table: string, row: any) => {
      const out: Record<string, any> = {}
      for (const col of columns.get(table) ?? []) {
        if (col === 'pin_hash' || col === 'password_hash') continue
        if (!(col in row)) continue
        let value = row[col]
        if (col === 'organization_id') value = organizationId
        if (userRefColumns.has(col) && value && !existingUsers.has(value)) value = null
        out[col] = value !== null && typeof value === 'object' ? JSON.stringify(value) : value
      }
      return out
    }
    const insertRows = async (table: string, rows: any[], onConflict = '') => {
      const cleaned = rows.map((r) => cleanRow(table, r)).filter((r) => Object.keys(r).length)
      if (!cleaned.length) return 0
      const cols = Object.keys(cleaned[0])
      const BATCH = 200
      for (let i = 0; i < cleaned.length; i += BATCH) {
        const batch = cleaned.slice(i, i + BATCH)
        const values: any[] = []
        const tuples = batch.map((row) => {
          const placeholders = cols.map((col) => { values.push(row[col] ?? null); return `$${values.length}` })
          return `(${placeholders.join(',')})`
        })
        await tx.query(
          `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES ${tuples.join(',')} ${onConflict}`,
          values)
      }
      return cleaned.length
    }

    // Branches first (upsert, never delete: users/sessions point at them).
    if (backup.tables.branches?.length) {
      const branchCols = (columns.get('branches') ?? [])
        .filter((c) => c !== 'id' && c in (backup.tables.branches[0] ?? {}))
      const updates = branchCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ')
      await insertRows('branches', backup.tables.branches,
        updates ? `ON CONFLICT (id) DO UPDATE SET ${updates}` : 'ON CONFLICT (id) DO NOTHING')
    }

    // Delete current shop data, children first.
    for (const table of [...order].reverse()) {
      if (PRESERVE_TABLES.has(table)) continue
      if (CHILD_DELETE_SQL[table]) {
        await tx.query(CHILD_DELETE_SQL[table], [organizationId])
      } else if ((columns.get(table) ?? []).includes('organization_id')) {
        await tx.query(`DELETE FROM "${table}" WHERE organization_id = $1`, [organizationId])
      }
      // Pure child tables (sale_items…) cascade from their parents above.
    }

    const restored: Record<string, number> = {}
    for (const table of order) {
      if (PRESERVE_TABLES.has(table)) continue
      restored[table] = await insertRows(table, backup.tables[table] ?? [])
    }
    return { restored, skippedTables }
  })
}

export async function driveAccessToken(db: Db, config: DriveConfig, organizationId: string) {
  const conn = (await db.query('SELECT * FROM drive_connections WHERE organization_id = $1', [organizationId]))[0]
  if (!conn) throw new Error('درايف المحل غير مربوط')
  const accessToken = await refreshAccessToken(config, decryptToken(conn.refresh_token_encrypted, config.encryptionKey))
  const folderId = await ensureKayanFolder(accessToken, conn.folder_id)
  return { conn, accessToken, folderId }
}

export async function runDriveBackup(db: Db, config: DriveConfig, organizationId: string, kind: 'manual' | 'scheduled') {
  const conn = (await db.query('SELECT * FROM drive_connections WHERE organization_id = $1', [organizationId]))[0]
  if (!conn) throw new Error('درايف المحل غير مربوط')
  const record = (await db.query(
    `INSERT INTO backup_records(organization_id, backup_type, status, storage_provider)
     VALUES ($1,$2,'running','google_drive') RETURNING id`, [organizationId, kind]))[0]
  try {
    const accessToken = await refreshAccessToken(config, decryptToken(conn.refresh_token_encrypted, config.encryptionKey))
    const folderId = await ensureKayanFolder(accessToken, conn.folder_id)
    const backup = await exportShopData(db, organizationId)
    const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '')
    // No shop code in the filename: it is a login identifier, not a label.
    const fileName = `kayan-backup-${stamp}.json.gz`
    const { content, rawBytes } = buildBackupContent(backup)
    const file = await uploadBackupFile(accessToken, folderId, fileName, content)
    const keep = Math.max(1, Math.trunc(Number(process.env.DRIVE_BACKUP_RETENTION) || 14))
    const pruned = await pruneBackupFiles(accessToken, folderId, keep).catch(() => 0)
    await db.query(
      `UPDATE backup_records SET status = 'completed', storage_key = $2, size_bytes = $3,
         checksum = $4, completed_at = now(), updated_at = now() WHERE id = $1`,
      [record.id, file.id, content.length, backup.checksum])
    await db.query(
      `UPDATE drive_connections SET folder_name = CASE WHEN folder_id IS DISTINCT FROM $2 THEN 'KAYAN' ELSE folder_name END,
         folder_id = $2, last_backup_at = now(),
         last_backup_status = 'completed', last_backup_error = NULL,
         last_file_id = $3, last_file_name = $4, updated_at = now()
       WHERE organization_id = $1`, [organizationId, folderId, file.id, fileName])
    return { ok: true, fileId: file.id, fileName, counts: backup.counts, checksum: backup.checksum, sizeBytes: content.length, rawBytes, pruned }
  } catch (e) {
    const message = e instanceof Error ? e.message : 'فشل النسخ إلى درايف'
    await db.query(
      `UPDATE backup_records SET status = 'failed', error_message = $2, updated_at = now() WHERE id = $1`,
      [record.id, message.slice(0, 500)])
    await db.query(
      `UPDATE drive_connections SET last_backup_at = now(), last_backup_status = 'failed',
         last_backup_error = $2, updated_at = now() WHERE organization_id = $1`,
      [organizationId, message.slice(0, 500)])
    throw e
  }
}
