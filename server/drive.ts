// Per-shop Google Drive backup.
// Each shop connects its OWN Google Drive (OAuth, drive.file scope only:
// the app can only see files/folders it created). A daily backup of that
// shop's data only is uploaded to a "KAYAN" folder in their Drive.
// Refresh tokens are AES-256-GCM encrypted with a server env key and
// isolated per organization. The platform-wide backup is separate.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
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
export async function uploadBackupFile(accessToken: string, folderId: string, name: string, content: string) {
  const boundary = 'kayan' + randomBytes(12).toString('hex')
  const body = [
    `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '',
    JSON.stringify({ name, parents: [folderId], mimeType: 'application/json' }),
    `--${boundary}`, 'Content-Type: application/json', '', content, `--${boundary}--`, '',
  ].join('\r\n')
  return googleJson('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  }) as Promise<{ id: string; name: string; size?: string }>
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
      await db.query(`SELECT * FROM "${table_name}" WHERE organization_id = $1`, [organizationId]))
  }
  for (const [table, sql] of CHILD_TABLES) {
    try { tables[table] = await db.query(sql, [organizationId]) } catch { /* table absent in older schema */ }
  }
  const counts = Object.fromEntries(Object.entries(tables).map(([t, rows]) => [t, rows.length]))
  const checksum = createHash('sha256').update(JSON.stringify(tables)).digest('hex')
  return {
    format: 'kayan-shop-backup', version: 1, exportedAt: new Date().toISOString(),
    organization: { id: org.id, name: org.name, slug: org.slug, shopCode: org.shop_code },
    counts, checksum, tables,
  }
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
    const fileName = `kayan-${backup.organization.shopCode || 'shop'}-${stamp}.json`
    const content = JSON.stringify(backup)
    const file = await uploadBackupFile(accessToken, folderId, fileName, content)
    await db.query(
      `UPDATE backup_records SET status = 'completed', storage_key = $2, size_bytes = $3,
         checksum = $4, completed_at = now(), updated_at = now() WHERE id = $1`,
      [record.id, file.id, Buffer.byteLength(content), backup.checksum])
    await db.query(
      `UPDATE drive_connections SET folder_name = CASE WHEN folder_id IS DISTINCT FROM $2 THEN 'KAYAN' ELSE folder_name END,
         folder_id = $2, last_backup_at = now(),
         last_backup_status = 'completed', last_backup_error = NULL,
         last_file_id = $3, last_file_name = $4, updated_at = now()
       WHERE organization_id = $1`, [organizationId, folderId, file.id, fileName])
    return { ok: true, fileId: file.id, fileName, counts: backup.counts, checksum: backup.checksum }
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
