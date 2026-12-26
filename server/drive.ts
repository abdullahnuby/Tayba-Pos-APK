// Per-shop Google Drive backup.
// Each shop connects its OWN Google Drive (OAuth, drive.file scope only:
// the app can only see files/folders it created). A daily backup of that
// shop's data only is uploaded to a "KAYAN" folder in their Drive.
// Refresh tokens are AES-256-GCM encrypted with a server env key and
// isolated per organization. The platform-wide backup is separate.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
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
    `'${folderId.replace(/['\\]/g, '')}' in parents and trashed = false and name contains 'kayan-backup-'`)
  // Page through ALL backups: a single pageSize=100 page hid every older
  // backup from the restore list (oldest unrestorable) and from prune
  // (files past 100 never trashed). Cap pages as a runaway guard only.
  const out: DriveBackupFile[] = []
  let pageToken = ''
  for (let page = 0; page < 100; page++) {
    const data = await googleJson(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=nextPageToken,files(id,name,size,createdTime)&orderBy=createdTime desc&pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
      { headers: { Authorization: `Bearer ${accessToken}` } })
    for (const f of data.files || []) out.push({
      id: f.id, name: f.name, size: f.size == null ? null : Number(f.size),
      createdTime: f.createdTime || null,
    })
    pageToken = String(data.nextPageToken || '')
    if (!pageToken) break
  }
  return out
}

/** Keep the newest N backups in the folder; trash older KAYAN backups. */
export async function pruneBackupFiles(
  accessToken: string, folderId: string, keep: number, excludeFileId?: string,
): Promise<number> {
  const files = await listBackupFiles(accessToken, folderId)
  // Never trash the file a restore is about to read: the pre-restore
  // safety backup triggers prune, and the oldest backup (the usual
  // restore target) is exactly the first prune candidate.
  const stale = files.slice(Math.max(1, keep)).filter(f => f.id !== excludeFileId)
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
  const { maxBytes } = backupLimits()
  if (meta.size != null && Number(meta.size) > maxBytes)
    throw new RestoreError('حجم ملف النسخة أكبر من الحد المسموح — الاستعادة مرفوضة', 413)
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    { headers: auth })
  if (!res.ok) throw new Error(`تعذر تنزيل النسخة من درايف (Google API ${res.status})`)
  const raw = Buffer.from(await res.arrayBuffer())
  if (raw.length > maxBytes)
    throw new RestoreError('حجم ملف النسخة أكبر من الحد المسموح — الاستعادة مرفوضة', 413)
  let text: string
  try {
    text = (raw[0] === 0x1f && raw[1] === 0x8b
      ? gunzipSync(raw, { maxOutputLength: maxBytes + 1 }) : raw).toString('utf8')
  } catch { throw new RestoreError('ملف النسخة تالف أو أكبر من الحد المسموح بعد فك الضغط — الاستعادة مرفوضة', 413) }
  if (Buffer.byteLength(text, 'utf8') > maxBytes)
    throw new RestoreError('حجم النسخة أكبر من الحد المسموح — الاستعادة مرفوضة', 413)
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

// ---- shop data export / restore (this shop only) --------------------------
// SECURITY CONTRACT (2026-12-23 restore hardening):
// - Explicit table AND column allowlists below. Subscriptions, subscription
//   payments, sessions, Drive credentials, organizations, users/access,
//   onboarding, audit/error/backup records, login attempts and external
//   ETA/hardware job queues are never exported or restored, so a backup can
//   never move a subscription, a login, a Drive token or another shop's row.
// - New backups are version 2 and HMAC-SHA256 signed with a server key.
//   Unsigned version-1 backups are legacy: only a platform_admin may restore
//   one, and even then only allowlisted tables are applied (known legacy
//   extra tables are stripped, never written) after the same ownership/FK
//   checks. A shop admin restoring an unsigned file is refused.
// - Every row's organization_id must already be this shop (never silently
//   rewritten from another shop), every FK must resolve inside the backup
//   (or to a current user of this shop), and any id that already exists
//   under another shop is rejected before anything is deleted.
// - Restore is one transaction: lock, validate against the DB, write a
//   signed safety snapshot of the current state, delete children in explicit
//   FK order, insert parents first (sales<->online_orders cycle in two
//   phases), commit. Any failure rolls the whole thing back.
export class RestoreError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

export function backupLimits() {
  const int = (raw: string | undefined, fallback: number, min: number, max: number) => {
    const n = Math.trunc(Number(raw))
    return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback
  }
  return {
    maxBytes: int(process.env.BACKUP_MAX_BYTES, 64 * 1024 * 1024, 1024, 256 * 1024 * 1024),
    maxRows: int(process.env.BACKUP_MAX_ROWS, 300_000, 1, 2_000_000),
    maxRowsPerTable: int(process.env.BACKUP_MAX_ROWS_PER_TABLE, 150_000, 1, 1_000_000),
  }
}

// Insert order: parents before children. Delete order is the exact reverse.
// branches are upserted (never deleted: users/sessions point at them) and
// sales.online_order_id is back-filled after online_orders exist.
export const BACKUP_TABLES = [
  'branches', 'warehouses', 'user_warehouses', 'categories', 'brands', 'settings', 'online_order_sequences',
  'customers', 'suppliers', 'products', 'product_variants', 'warehouse_inventory',
  'warehouse_stocktake_sessions', 'warehouse_stocktake_items', 'branch_inventory',
  'document_sequences', 'register_sessions', 'recurring_expenses',
  'stock_transfers', 'stock_transfer_items', 'purchases', 'purchase_items',
  'sales', 'sale_items', 'sale_payments', 'online_orders', 'online_order_items',
  'online_order_allocations', 'offline_sale_sync', 'sale_returns',
  'sale_return_items', 'sale_return_refunds', 'purchase_returns',
  'purchase_return_items', 'customer_payments', 'supplier_payments',
  'supplier_payment_allocations', 'customer_payment_allocations',
  'customer_ledger', 'supplier_ledger',
  'cash_ledger', 'stock_movements', 'expenses', 'budgets',
  'owner_transactions', 'customer_requests',
] as const
export type BackupTable = typeof BACKUP_TABLES[number]
const BACKUP_TABLE_SET = new Set<string>(BACKUP_TABLES)
// Known non-restorable tables. In a legacy v1 file these are stripped and
// ignored; in a signed v2 file their presence means tampering -> reject.
const FORBIDDEN_TABLES = new Set([
  'organizations', 'subscription_plans', 'subscriptions', 'payment_transactions',
  'sessions', 'drive_connections', 'drive_oauth_states', 'users', 'user_branches',
  'organization_onboarding', 'audit_logs', 'error_logs', 'backup_records',
  'backup_snapshots', 'login_attempts', 'eta_documents', 'hardware_jobs',
])

// Column allowlist with types: name:type(! = NOT NULL). A future migration
// adding a column must extend this list deliberately; unknown columns in a
// backup are rejected instead of being written blindly.
const COLUMN_SPECS: Record<BackupTable, string> = {
  branches: 'id:uuid! code:text! name:text! address:text phone:text active:boolean! created_at:timestamptz! organization_id:uuid!',
  warehouses: 'id:uuid! organization_id:uuid! branch_id:uuid! name:text! code:text is_sellable:boolean! include_in_store:boolean! priority:integer! allow_negative:boolean! active:boolean! created_at:timestamptz! updated_at:timestamptz!',
  user_warehouses: 'organization_id:uuid! user_id:uuid! warehouse_id:uuid! created_at:timestamptz!',
  categories: 'id:uuid! name:text! created_at:timestamptz! organization_id:uuid!',
  brands: 'id:uuid! name:text! created_at:timestamptz! organization_id:uuid!',
  settings: 'key:text! value:text! organization_id:uuid!',
  online_order_sequences: 'organization_id:uuid! date_key:date! current_value:integer!',
  customers: 'id:uuid! name:text! phone:text address:text notes:text balance:numeric! loyalty_points:integer! created_at:timestamptz! updated_at:timestamptz! phone_normalized:text marketing_consent:boolean! consent_at:timestamptz consent_source:text source:text organization_id:uuid!',
  suppliers: 'id:uuid! name:text! phone:text address:text notes:text balance:numeric! created_at:timestamptz! updated_at:timestamptz! organization_id:uuid!',
  products: 'id:uuid! name:text! description:text category_id:uuid! brand_id:uuid gender:text season:text material:text image:text created_at:timestamptz! updated_at:timestamptz! organization_id:uuid! online_visible:boolean!',
  product_variants: 'id:uuid! product_id:uuid! sku:text! barcode:text size:text color:text material:text cost_price:numeric! sell_price:numeric! min_quantity:integer! base_unit:text! purchase_unit:text! purchase_unit_factor:integer! sale_unit:text! sale_unit_factor:integer! quarter_dozen_price:numeric half_dozen_price:numeric dozen_price:numeric created_at:timestamptz! updated_at:timestamptz! reorder_qty:integer! organization_id:uuid!',
  warehouse_inventory: 'warehouse_id:uuid! variant_id:uuid! quantity:integer! reserved:integer! min_quantity:integer first_stocked_at:timestamptz updated_at:timestamptz!',
  warehouse_stocktake_sessions: 'id:uuid! organization_id:uuid! branch_id:uuid! warehouse_id:uuid! status:text! notes:text created_by:uuid created_at:timestamptz! completed_at:timestamptz',
  warehouse_stocktake_items: 'session_id:uuid! variant_id:uuid! expected_quantity:integer! counted_quantity:integer reason:text',
  branch_inventory: 'branch_id:uuid! variant_id:uuid! quantity:integer! updated_at:timestamptz! first_stocked_at:timestamptz',
  document_sequences: 'branch_id:uuid! document_type:text! date_key:text! current_value:integer!',
  register_sessions: 'id:uuid! branch_id:uuid! user_id:uuid! opened_at:timestamptz! closed_at:timestamptz opening_float:numeric! closing_float:numeric expected_cash:numeric difference:numeric status:text! notes:text cash_sales:numeric card_sales:numeric transfer_sales:numeric keep_float:numeric swept_amount:numeric organization_id:uuid!',
  recurring_expenses: 'id:uuid! branch_id:uuid name:text! category:text! amount:numeric! frequency:text! day_of_month:integer start_date:text end_date:text active:boolean! note:text last_generated_period:text created_at:timestamptz! updated_at:timestamptz! organization_id:uuid payment_method:text! paused_from_period:text paused_through_period:text',
  stock_transfers: 'id:uuid! organization_id:uuid! from_branch_id:uuid! to_branch_id:uuid! status:text! notes:text idempotency_key:text created_by:uuid created_at:timestamptz! completed_at:timestamptz from_warehouse_id:uuid to_warehouse_id:uuid shipped_at:timestamptz received_at:timestamptz',
  stock_transfer_items: 'id:uuid! transfer_id:uuid! variant_id:uuid! quantity:integer! unit_cost:numeric received_quantity:integer',
  purchases: 'id:uuid! branch_id:uuid! invoice_no:text! supplier_id:uuid! user_id:uuid subtotal:numeric! discount:numeric! total:numeric! paid:numeric! status:text! notes:text idempotency_key:text created_at:timestamptz! legacy_date:text tax_rate:numeric tax_amount:numeric register_session_id:uuid organization_id:uuid! due_date:date supplier_invoice_no:text returned_amount:numeric!',
  purchase_items: 'id:uuid! purchase_id:uuid! variant_id:uuid! quantity:integer! unit_cost:numeric! total:numeric! entered_quantity:numeric unit:text unit_factor:integer gross_unit_cost:numeric discount_amount:numeric! warehouse_id:uuid',
  sales: 'id:uuid! branch_id:uuid! invoice_no:text! user_id:uuid customer_id:uuid register_session_id:uuid subtotal:numeric! discount:numeric! total:numeric! paid:numeric! change_amount:numeric! payment_method:text! status:text! void_reason:text notes:text idempotency_key:text manager_approved:boolean! created_at:timestamptz! legacy_date:text tax_rate:numeric tax_amount:numeric created_role:text organization_id:uuid! online_order_id:uuid source:text! delivery_fee:numeric! tax_inclusive:boolean!',
  sale_items: 'id:uuid! sale_id:uuid! variant_id:uuid! quantity:integer! unit_price:numeric! unit_cost:numeric! total:numeric! unit:text unit_factor:integer warehouse_id:uuid',
  sale_payments: 'id:uuid! organization_id:uuid branch_id:uuid sale_id:uuid! method:text! amount:numeric! created_at:timestamptz!',
  online_orders: 'id:uuid! organization_id:uuid! branch_id:uuid customer_id:uuid order_no:text! status:text! fulfillment:text! payment_method:text! customer_name:text! customer_phone:text! customer_phone_normalized:text city:text address:text notes:text subtotal:numeric! delivery_fee:numeric! total:numeric! stock_reserved:boolean! idempotency_key:text created_at:timestamptz! updated_at:timestamptz! delivered_at:timestamptz sale_id:uuid pickup_branch_id:uuid reservation_expires_at:timestamptz order_ip_hash:text cancel_reason:text returned_at:timestamptz tax_rate:numeric tax_amount:numeric tax_inclusive:boolean',
  online_order_items: 'id:uuid! order_id:uuid! variant_id:uuid! product_name:text! size:text color:text quantity:integer! unit_price:numeric! unit_cost:numeric! total:numeric!',
  online_order_allocations: 'id:uuid! order_id:uuid! order_item_id:uuid! branch_id:uuid! variant_id:uuid! quantity:integer! warehouse_id:uuid',
  offline_sale_sync: 'organization_id:uuid! device_id:text! idempotency_key:text! payload_hash:text branch_id:uuid sale_id:uuid! applied_by:uuid created_at:timestamptz!',
  sale_returns: 'id:uuid! branch_id:uuid! return_no:text! sale_id:uuid! customer_id:uuid user_id:uuid register_session_id:uuid total:numeric! reason:text notes:text refund_method:text! status:text! idempotency_key:text created_at:timestamptz! legacy_date:text subtotal:numeric manager_approved:boolean! organization_id:uuid!',
  sale_return_items: 'id:uuid! sale_return_id:uuid! sale_item_id:uuid variant_id:uuid! quantity:integer! unit_price:numeric! total:numeric! warehouse_id:uuid',
  sale_return_refunds: 'id:uuid! organization_id:uuid branch_id:uuid sale_return_id:uuid! method:text! amount:numeric! created_at:timestamptz!',
  purchase_returns: 'id:uuid! branch_id:uuid return_no:text! purchase_id:uuid! supplier_id:uuid legacy_date:text total:numeric! reason:text notes:text status:text! idempotency_key:text created_at:timestamptz! organization_id:uuid tax_amount:numeric! refund_method:text! refund_amount:numeric! user_id:uuid register_session_id:uuid',
  purchase_return_items: 'id:uuid! purchase_return_id:uuid! purchase_item_id:uuid variant_id:uuid! quantity:integer! unit_cost:numeric! total:numeric! warehouse_id:uuid',
  customer_payments: 'id:uuid! branch_id:uuid customer_id:uuid! user_id:uuid register_session_id:uuid amount:numeric! method:text! notes:text idempotency_key:text created_at:timestamptz! sale_id:uuid sale_return_id:uuid legacy_date:text organization_id:uuid status:text! reversed_at:timestamptz reversal_reason:text',
  supplier_payments: 'id:uuid! branch_id:uuid supplier_id:uuid! user_id:uuid amount:numeric! method:text! notes:text idempotency_key:text created_at:timestamptz! purchase_id:uuid purchase_return_id:uuid legacy_date:text organization_id:uuid status:text! reversed_at:timestamptz reversal_reason:text register_session_id:uuid',
  supplier_payment_allocations: 'id:uuid! organization_id:uuid supplier_payment_id:uuid! purchase_id:uuid! amount:numeric! created_at:timestamptz!',
  customer_payment_allocations: 'id:uuid! organization_id:uuid customer_payment_id:uuid! sale_id:uuid! amount:numeric! created_at:timestamptz!',
  customer_ledger: 'id:uuid! customer_id:uuid! entry_type:text! reference_type:text reference_id:uuid debit:numeric! credit:numeric! note:text created_at:timestamptz! organization_id:uuid',
  supplier_ledger: 'id:uuid! supplier_id:uuid! entry_type:text! reference_type:text reference_id:uuid debit:numeric! credit:numeric! note:text created_at:timestamptz! organization_id:uuid',
  cash_ledger: 'id:uuid! branch_id:uuid register_session_id:uuid user_id:uuid entry_type:text! reference_type:text reference_id:uuid amount_in:numeric! amount_out:numeric! note:text idempotency_key:text created_at:timestamptz! organization_id:uuid account:text!',
  stock_movements: 'id:uuid! branch_id:uuid! variant_id:uuid! type:text! quantity:integer! reference_type:text reference_id:uuid user_id:uuid created_at:timestamptz! organization_id:uuid! warehouse_id:uuid unit_cost:numeric',
  expenses: 'id:uuid! branch_id:uuid category:text! amount:numeric! note:text user_id:uuid register_session_id:uuid created_at:timestamptz! legacy_date:text expense_type:text recurring_expense_id:uuid period_month:text organization_id:uuid payment_method:text! idempotency_key:text warehouse_id:uuid',
  budgets: 'id:uuid! branch_id:uuid period_month:text! category:text! planned_amount:numeric! note:text created_at:timestamptz! updated_at:timestamptz! organization_id:uuid',
  owner_transactions: 'id:uuid! branch_id:uuid type:text! amount:numeric! legacy_date:text note:text user_id:uuid created_at:timestamptz! organization_id:uuid payment_method:text!',
  customer_requests: 'id:uuid! branch_id:uuid! user_id:uuid customer_id:uuid query:text! size:text color:text bought_alternative:boolean! status:text! created_at:timestamptz! updated_at:timestamptz! organization_id:uuid customer_name:text customer_phone:text closed_at:timestamptz closed_by:uuid',
}
interface ColumnSpec { name: string; type: string; notNull: boolean }
const COLUMNS = new Map<BackupTable, ColumnSpec[]>(
  BACKUP_TABLES.map((t) => [t, COLUMN_SPECS[t].split(' ').map((part) => {
    const [name, rawType] = part.split(':')
    return { name, type: rawType.replace(/!$/, ''), notNull: rawType.endsWith('!') }
  })]))
const COLUMN_SET = new Map<BackupTable, Set<string>>(
  BACKUP_TABLES.map((t) => [t, new Set(COLUMNS.get(t)!.map((c) => c.name))]))
const PRIMARY_KEYS: Partial<Record<BackupTable, string[]>> = {
  settings: ['organization_id', 'key'],
  online_order_sequences: ['organization_id', 'date_key'],
  branch_inventory: ['branch_id', 'variant_id'],
  warehouse_inventory: ['warehouse_id', 'variant_id'],
  user_warehouses: ['user_id', 'warehouse_id'],
  warehouse_stocktake_items: ['session_id', 'variant_id'],
  document_sequences: ['branch_id', 'document_type', 'date_key'],
  offline_sale_sync: ['organization_id', 'device_id', 'idempotency_key'],
}
const primaryKeyOf = (t: BackupTable) => PRIMARY_KEYS[t] ?? ['id']

// FK map: column -> parent table. Parents 'users'/'organizations' are
// preserved identity, validated against the DB; every other parent must be
// present inside the backup itself.
const FOREIGN_KEYS: Partial<Record<BackupTable, Array<[string, string]>>> = {
  branches: [['organization_id', 'organizations']],
  warehouses: [['branch_id', 'branches'], ['organization_id', 'organizations']],
  user_warehouses: [['organization_id', 'organizations'], ['user_id', 'users'], ['warehouse_id', 'warehouses']],
  categories: [['organization_id', 'organizations']],
  brands: [['organization_id', 'organizations']],
  settings: [['organization_id', 'organizations']],
  online_order_sequences: [['organization_id', 'organizations']],
  customers: [['organization_id', 'organizations']],
  suppliers: [['organization_id', 'organizations']],
  products: [['brand_id', 'brands'], ['category_id', 'categories'], ['organization_id', 'organizations']],
  product_variants: [['organization_id', 'organizations'], ['product_id', 'products']],
  warehouse_inventory: [['variant_id', 'product_variants'], ['warehouse_id', 'warehouses']],
  warehouse_stocktake_sessions: [['branch_id', 'branches'], ['created_by', 'users'], ['organization_id', 'organizations'], ['warehouse_id', 'warehouses']],
  warehouse_stocktake_items: [['session_id', 'warehouse_stocktake_sessions'], ['variant_id', 'product_variants']],
  branch_inventory: [['branch_id', 'branches'], ['variant_id', 'product_variants']],
  document_sequences: [['branch_id', 'branches']],
  register_sessions: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['user_id', 'users']],
  recurring_expenses: [['branch_id', 'branches'], ['organization_id', 'organizations']],
  stock_transfers: [['created_by', 'users'], ['from_branch_id', 'branches'], ['from_warehouse_id', 'warehouses'], ['organization_id', 'organizations'], ['to_branch_id', 'branches'], ['to_warehouse_id', 'warehouses']],
  stock_transfer_items: [['transfer_id', 'stock_transfers'], ['variant_id', 'product_variants']],
  purchases: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['register_session_id', 'register_sessions'], ['supplier_id', 'suppliers'], ['user_id', 'users']],
  purchase_items: [['purchase_id', 'purchases'], ['variant_id', 'product_variants'], ['warehouse_id', 'warehouses']],
  sales: [['branch_id', 'branches'], ['customer_id', 'customers'], ['online_order_id', 'online_orders'], ['organization_id', 'organizations'], ['register_session_id', 'register_sessions'], ['user_id', 'users']],
  sale_items: [['sale_id', 'sales'], ['variant_id', 'product_variants'], ['warehouse_id', 'warehouses']],
  sale_payments: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['sale_id', 'sales']],
  online_orders: [['branch_id', 'branches'], ['customer_id', 'customers'], ['organization_id', 'organizations'], ['pickup_branch_id', 'branches'], ['sale_id', 'sales']],
  online_order_items: [['order_id', 'online_orders'], ['variant_id', 'product_variants']],
  online_order_allocations: [['branch_id', 'branches'], ['order_id', 'online_orders'], ['order_item_id', 'online_order_items'], ['variant_id', 'product_variants'], ['warehouse_id', 'warehouses']],
  offline_sale_sync: [['applied_by', 'users'], ['branch_id', 'branches'], ['organization_id', 'organizations'], ['sale_id', 'sales']],
  sale_returns: [['branch_id', 'branches'], ['customer_id', 'customers'], ['organization_id', 'organizations'], ['register_session_id', 'register_sessions'], ['sale_id', 'sales'], ['user_id', 'users']],
  sale_return_items: [['sale_item_id', 'sale_items'], ['sale_return_id', 'sale_returns'], ['variant_id', 'product_variants'], ['warehouse_id', 'warehouses']],
  sale_return_refunds: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['sale_return_id', 'sale_returns']],
  purchase_returns: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['purchase_id', 'purchases'], ['register_session_id', 'register_sessions'], ['supplier_id', 'suppliers'], ['user_id', 'users']],
  purchase_return_items: [['purchase_item_id', 'purchase_items'], ['purchase_return_id', 'purchase_returns'], ['variant_id', 'product_variants'], ['warehouse_id', 'warehouses']],
  customer_payments: [['branch_id', 'branches'], ['customer_id', 'customers'], ['organization_id', 'organizations'], ['register_session_id', 'register_sessions'], ['sale_id', 'sales'], ['sale_return_id', 'sale_returns'], ['user_id', 'users']],
  supplier_payments: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['purchase_id', 'purchases'], ['purchase_return_id', 'purchase_returns'], ['register_session_id', 'register_sessions'], ['supplier_id', 'suppliers'], ['user_id', 'users']],
  supplier_payment_allocations: [['organization_id', 'organizations'], ['purchase_id', 'purchases'], ['supplier_payment_id', 'supplier_payments']],
  customer_payment_allocations: [['customer_payment_id', 'customer_payments'], ['organization_id', 'organizations'], ['sale_id', 'sales']],
  customer_ledger: [['customer_id', 'customers'], ['organization_id', 'organizations']],
  supplier_ledger: [['organization_id', 'organizations'], ['supplier_id', 'suppliers']],
  cash_ledger: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['register_session_id', 'register_sessions'], ['user_id', 'users']],
  stock_movements: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['user_id', 'users'], ['variant_id', 'product_variants'], ['warehouse_id', 'warehouses']],
  expenses: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['recurring_expense_id', 'recurring_expenses'], ['register_session_id', 'register_sessions'], ['user_id', 'users'], ['warehouse_id', 'warehouses']],
  budgets: [['branch_id', 'branches'], ['organization_id', 'organizations']],
  owner_transactions: [['branch_id', 'branches'], ['organization_id', 'organizations'], ['user_id', 'users']],
  customer_requests: [['branch_id', 'branches'], ['closed_by', 'users'], ['customer_id', 'customers'], ['organization_id', 'organizations'], ['user_id', 'users']],
}
// Child tables without organization_id: ownership comes from the parent row.
const CHILD_PARENT: Partial<Record<BackupTable, [string, BackupTable]>> = {
  branch_inventory: ['branch_id', 'branches'],
  warehouse_inventory: ['warehouse_id', 'warehouses'],
  warehouse_stocktake_items: ['session_id', 'warehouse_stocktake_sessions'],
  document_sequences: ['branch_id', 'branches'],
  sale_items: ['sale_id', 'sales'],
  purchase_items: ['purchase_id', 'purchases'],
  sale_return_items: ['sale_return_id', 'sale_returns'],
  purchase_return_items: ['purchase_return_id', 'purchase_returns'],
  stock_transfer_items: ['transfer_id', 'stock_transfers'],
  online_order_items: ['order_id', 'online_orders'],
  online_order_allocations: ['order_id', 'online_orders'],
}
const SETTINGS_KEYS = new Set(['storeName', 'currency', 'storeAddress', 'storePhone',
  'taxNumber', 'vatEnabled', 'vatRate', 'vatInclusive', 'invoicePrefix', 'purchasePrefix',
  'returnPrefix', 'loyaltyEnabled', 'loyaltyRate', 'receiptFooter', 'gs1CompanyPrefix', 'storeTemplate',
  'sizePresets', 'barcodeLabelSize', 'barcodeLabelCalibration', 'onlineStoreEnabled', 'onlineStoreTagline',
  'onlineDeliveryFee', 'onlineFreeDeliveryAbove', 'onlineDeliveryEnabled',
  'onlinePickupEnabled', 'onlineWhatsapp', 'onlineStoreImage', 'onlineStoreDomain'])
// Polymorphic reference_id targets (no DB FK). Unknown/dangling pointers are
// nulled on restore; a pointer at another shop's row is rejected (DB check).
const REFERENCE_TARGETS: Record<string, BackupTable> = {
  sale: 'sales', sale_edit: 'sales', offline_sync: 'sales',
  purchase: 'purchases', purchase_draft: 'purchases',
  sale_return: 'sale_returns', purchase_return: 'purchase_returns',
  purchase_return_refund: 'purchase_returns',
  online_order: 'online_orders', online_order_delivery_fee: 'online_orders',
  online_order_sale_recorded: 'online_orders', online_order_status: 'online_orders',
  stock_transfer: 'stock_transfers', expense: 'expenses',
  owner_transaction: 'owner_transactions',
  customer_payment: 'customer_payments', customer_payments: 'customer_payments',
  supplier_payment: 'supplier_payments', supplier_payments: 'supplier_payments',
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isPlainObject = (v: any) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

function stableStringify(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

// Signing key: BACKUP_SIGNING_KEY (>=32 chars) preferred; otherwise derive
// from the already-stable DRIVE_TOKEN_ENCRYPTION_KEY with domain separation
// so Drive backups are signed without new setup. BACKUP_SIGNING_KEY_PREVIOUS
// keeps old backups verifiable across a rotation. No key = fail closed.
function signingKeys(): { current: Buffer; previous: Buffer | null } {
  const raw = process.env.BACKUP_SIGNING_KEY || ''
  const prevRaw = process.env.BACKUP_SIGNING_KEY_PREVIOUS || ''
  const parse = (s: string) => (s.length >= 32 ? Buffer.from(s, 'utf8') : null)
  let current = parse(raw)
  if (!current) {
    const driveRaw = process.env.DRIVE_TOKEN_ENCRYPTION_KEY || ''
    let driveKey: Buffer | null = null
    try {
      driveKey = /^[0-9a-f]{64}$/i.test(driveRaw) ? Buffer.from(driveRaw, 'hex') : Buffer.from(driveRaw, 'base64')
      if (driveKey.length !== 32) driveKey = null
    } catch { driveKey = null }
    if (driveKey) current = createHmac('sha256', driveKey).update('kayan-backup-signing-v1').digest()
  }
  if (!current)
    throw new RestoreError('مفتاح توقيع النسخ الاحتياطية غير مهيأ على السيرفر (BACKUP_SIGNING_KEY) — النسخ والاستعادة متوقفان لحماية البيانات', 503)
  return { current, previous: parse(prevRaw) }
}
const keyIdOf = (key: Buffer) => createHash('sha256').update(key).digest('hex').slice(0, 16)
function signBackup(unsigned: any): any {
  const { current } = signingKeys()
  const value = createHmac('sha256', current).update(stableStringify(unsigned)).digest('hex')
  return { ...unsigned, signature: { alg: 'HMAC-SHA256', keyId: keyIdOf(current), value } }
}
function signatureValid(backup: any): boolean {
  const sig = backup?.signature
  if (!isPlainObject(sig) || sig.alg !== 'HMAC-SHA256' || typeof sig.value !== 'string') return false
  const { signature: _ignored, ...unsigned } = backup
  const payload = stableStringify(unsigned)
  const given = Buffer.from(sig.value, 'hex')
  for (const key of [signingKeys().current, signingKeys().previous]) {
    if (!key) continue
    const expected = createHmac('sha256', key).update(payload).digest()
    if (given.length === expected.length && timingSafeEqual(given, expected)) return true
  }
  return false
}

function validateValue(table: BackupTable, col: ColumnSpec, value: any): void {
  const bad = () => { throw new RestoreError(`قيمة غير صالحة في ${table}.${col.name} — النسخة مرفوضة`) }
  if (value === null || value === undefined) { if (col.notNull) bad(); return }
  switch (col.type) {
    case 'uuid': if (typeof value !== 'string' || !UUID_RE.test(value)) bad(); break
    case 'text': {
      if (typeof value !== 'string') bad()
      const cap = table === 'products' && col.name === 'image' ? 2_100_000 : 250_000
      if (value.length > cap) bad()
      break
    }
    case 'boolean': if (typeof value !== 'boolean') bad(); break
    case 'integer':
      if (!Number.isInteger(value) || Math.abs(value) > 2_147_483_647) bad(); break
    case 'numeric': {
      // Bounded magnitude: a 100-digit balance is crafted/corrupt, and
      // would only fail later as a generic DB constraint error.
      const text = typeof value === 'number'
        ? (Number.isFinite(value) ? String(value) : '')
        : (typeof value === 'string' ? value : '')
      if (!/^-?\d{1,15}(\.\d{1,6})?$/.test(text)) bad()
      break
    }
    case 'date': {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) bad()
      // Date.parse rolls 2026-02-31 over to Mar 3 — verify the calendar
      // date round-trips instead of trusting the parser.
      const parsed = new Date(`${value}T00:00:00Z`)
      if (Number.isNaN(parsed.getTime())
        || parsed.toISOString().slice(0, 10) !== value) bad()
      break
    }
    case 'timestamptz': {
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) bad()
      const day = value.slice(0, 10)
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        const parsed = new Date(`${day}T00:00:00Z`)
        if (parsed.toISOString().slice(0, 10) !== day) bad()
      }
      break
    }
    default: bad()
  }
}

/** Structural validation shared by export (self-check) and restore. */
function validateBackupTables(
  tables: Record<string, any[]>, organizationId: string, opts: { exactColumns: boolean },
): { totalRows: number; idsByTable: Map<BackupTable, Set<string>> } {
  const limits = backupLimits()
  let totalRows = 0
  const idsByTable = new Map<BackupTable, Set<string>>()
  for (const table of BACKUP_TABLES) {
    const rows = tables[table]
    if (!Array.isArray(rows)) throw new RestoreError(`جدول ${table} ناقص من النسخة — النسخة جزئية ومرفوضة`)
    if (rows.length > limits.maxRowsPerTable)
      throw new RestoreError(`جدول ${table} أكبر من حد الصفوف المسموح — النسخة مرفوضة`, 413)
    totalRows += rows.length
    if (totalRows > limits.maxRows)
      throw new RestoreError('النسخة أكبر من حد الصفوف المسموح — النسخة مرفوضة', 413)
    const pk = primaryKeyOf(table)
    const seenPk = new Set<string>()
    const ids = new Set<string>()
    for (const row of rows) {
      if (!isPlainObject(row)) throw new RestoreError(`صف تالف في جدول ${table} — النسخة مرفوضة`)
      for (const key of Object.keys(row)) {
        if (!COLUMN_SET.get(table)!.has(key))
          throw new RestoreError(`عمود غير مسموح ${table}.${key} — النسخة مرفوضة`)
      }
      if (opts.exactColumns) {
        // NOT NULL columns must be present. A missing NULLABLE column is
        // an older signed backup from before that column joined the
        // allowlist (e.g. expenses.idempotency_key) — it restores as
        // NULL/default instead of refusing a genuine Drive backup.
        for (const col of COLUMNS.get(table)!) {
          if (col.notNull && !(col.name in row))
            throw new RestoreError(`عمود ${table}.${col.name} ناقص — النسخة جزئية ومرفوضة`)
        }
      }
      for (const col of COLUMNS.get(table)!) {
        if (col.name in row) validateValue(table, col, row[col.name])
      }
      const pkValue = pk.map((c) => String(row[c] ?? '')).join('|')
      if (pk.some((c) => row[c] === null || row[c] === undefined || row[c] === ''))
        throw new RestoreError(`صف من غير معرّف في جدول ${table} — النسخة مرفوضة`)
      if (seenPk.has(pkValue)) throw new RestoreError(`معرّف مكرر في جدول ${table} — النسخة مرفوضة`)
      seenPk.add(pkValue)
      if (typeof row.id === 'string') ids.add(row.id)
      // organization_id is never rewritten from another shop: it must
      // already be this shop (legacy nullable columns may be null and are
      // then proven by their parent FK below).
      if ('organization_id' in row && row.organization_id !== null
        && row.organization_id !== organizationId)
        throw new RestoreError(`صف في جدول ${table} يخص محلًا آخر — الاستعادة مرفوضة`)
      if (table === 'settings' && !SETTINGS_KEYS.has(row.key))
        throw new RestoreError(`إعداد غير مسموح في النسخة (${String(row.key).slice(0, 40)}) — النسخة مرفوضة`)
      if (table === 'branches' && (!String(row.code || '').trim() || !String(row.name || '').trim()))
        throw new RestoreError('فرع من غير كود أو اسم في النسخة — النسخة مرفوضة')
    }
    idsByTable.set(table, ids)
  }
  if (totalRows === 0 || tables.branches.length === 0)
    throw new RestoreError('النسخة فاضية أو من غير فروع — الاستعادة مرفوضة')
  // FK resolution inside the backup (users/organizations checked vs DB).
  for (const table of BACKUP_TABLES) {
    for (const row of tables[table]) {
      for (const [col, parent] of FOREIGN_KEYS[table] ?? []) {
        const value = row[col]
        if (value === null || value === undefined) continue
        if (parent === 'organizations') {
          if (value !== organizationId)
            throw new RestoreError(`صف في جدول ${table} يخص محلًا آخر — الاستعادة مرفوضة`)
        } else if (parent !== 'users') {
          if (!idsByTable.get(parent as BackupTable)?.has(value))
            throw new RestoreError(`مرجع ${table}.${col} مش موجود داخل النسخة — النسخة جزئية أو تخص محلًا آخر ومرفوضة`)
        }
      }
    }
  }
  return { totalRows, idsByTable }
}

export interface RestoreOptions {
  platformAdmin?: boolean
  createdBy?: string | null
  source?: 'upload' | 'drive'
}
export interface VerifiedBackup {
  signed: boolean
  // False for backups taken before user_warehouses joined the backup
  // (P1-7): restore then preserves current assignments instead of
  // wiping them (a user with no assignments is unrestricted).
  hasUserWarehouses: boolean
  legacyUnsigned: boolean
  tables: Record<BackupTable, any[]>
  totalRows: number
  idsByTable: Map<BackupTable, Set<string>>
}

export function verifyShopBackup(
  backup: any, organizationId: string, opts: RestoreOptions = {},
): VerifiedBackup {
  if (!isPlainObject(backup) || backup.format !== 'kayan-shop-backup')
    throw new RestoreError('صيغة النسخة غير مدعومة')
  if (![1, 2].includes(backup.version)) {
    throw new RestoreError(typeof backup.version === 'number' && backup.version > 2
      ? `النسخة دي من إصدار أحدث من البرنامج (نسخة v${backup.version}) — حدّث البرنامج الأول وبعدين استعيدها`
      : 'صيغة النسخة غير مدعومة')
  }
  if (!isPlainObject(backup.organization) || backup.organization.id !== organizationId)
    throw new RestoreError('النسخة دي لمحل تاني — الاستعادة مرفوضة')
  if (!isPlainObject(backup.tables)) throw new RestoreError('النسخة من غير جداول')
  if (typeof backup.exportedAt !== 'string' || Number.isNaN(Date.parse(backup.exportedAt)))
    throw new RestoreError('تاريخ النسخة غير صالح — النسخة مرفوضة')
  if (Date.parse(backup.exportedAt) > Date.now() + 24 * 3600 * 1000)
    throw new RestoreError('تاريخ النسخة في المستقبل — الملف متعدل أو ساعة الجهاز غلط، والاستعادة مرفوضة')
  const limits = backupLimits()
  const tableNames = Object.keys(backup.tables)
  for (const name of tableNames) {
    if (!BACKUP_TABLE_SET.has(name) && !FORBIDDEN_TABLES.has(name))
      throw new RestoreError(`جدول غير معروف في النسخة (${name.slice(0, 40)}) — النسخة مرفوضة`)
    if (!Array.isArray(backup.tables[name]))
      throw new RestoreError(`جدول ${name} في النسخة تالف`)
  }
  // Cheap caps first: never checksum/HMAC an unbounded crafted payload.
  let declaredRows = 0
  for (const name of tableNames) {
    if (backup.tables[name].length > limits.maxRowsPerTable)
      throw new RestoreError(`جدول ${name} أكبر من حد الصفوف المسموح — النسخة مرفوضة`, 413)
    declaredRows += backup.tables[name].length
    if (declaredRows > limits.maxRows + 100_000)
      throw new RestoreError('النسخة أكبر من حد الصفوف المسموح — النسخة مرفوضة', 413)
    if (BACKUP_TABLE_SET.has(name)) {
      for (const row of backup.tables[name]) {
        if (!isPlainObject(row)) throw new RestoreError(`صف تالف في جدول ${name} — النسخة مرفوضة`)
        for (const value of Object.values(row)) {
          if (value !== null && typeof value === 'object')
            throw new RestoreError(`قيمة غير صالحة في جدول ${name} — النسخة مرفوضة`)
        }
      }
    }
  }
  const signed = backup.version === 2
  if (signed) {
    const extra = tableNames.filter((t) => !BACKUP_TABLE_SET.has(t))
    if (extra.length)
      throw new RestoreError(`النسخة فيها جداول غير مسموحة (${extra.join(', ')}) — الاستعادة مرفوضة`)
    if (!signatureValid(backup))
      throw new RestoreError('توقيع النسخة (HMAC) غير صحيح — الملف متعدل أو من سيرفر تاني والاستعادة مرفوضة')
    const checksum = createHash('sha256').update(stableStringify(backup.tables)).digest('hex')
    if (checksum !== backup.checksum)
      throw new RestoreError('بصمة النسخة (checksum) غير مطابقة — الملف تالف أو متعدل')
  } else {
    // Legacy unsigned: platform_admin only, checksum over the original
    // tables (including stripped ones) exactly as the old exporter made it.
    if (!opts.platformAdmin)
      throw new RestoreError('دي نسخة قديمة غير موقعة — استعادتها لأدمن المنصة فقط، أو اعمل نسخة جديدة موقعة من البرنامج', 403)
    const checksum = createHash('sha256').update(JSON.stringify(backup.tables)).digest('hex')
    if (checksum !== backup.checksum)
      throw new RestoreError('بصمة النسخة (checksum) غير مطابقة — الملف تالف أو متعدل')
  }
  const tables = {} as Record<BackupTable, any[]>
  // Backups from before the warehouse system (0020) have no warehouse
  // tables: they restore with branch stock, and the next request's
  // warehouse ensure migrates each branch into its single warehouse.
  const WAREHOUSE_TABLES = new Set(['warehouses', 'warehouse_inventory',
    'warehouse_stocktake_sessions', 'warehouse_stocktake_items', 'user_warehouses'])
  for (const table of BACKUP_TABLES) {
    if (!(table in backup.tables)) {
      if (WAREHOUSE_TABLES.has(table)) { tables[table] = []; continue }
      throw new RestoreError(`جدول ${table} ناقص من النسخة — النسخة جزئية ومرفوضة`)
    }
    tables[table] = backup.tables[table]
  }
  if (!isPlainObject(backup.counts))
    throw new RestoreError('النسخة من غير عدّادات جداول — النسخة جزئية ومرفوضة')
  for (const table of BACKUP_TABLES) {
    if (backup.counts[table] === undefined && WAREHOUSE_TABLES.has(table)) continue
    if (backup.counts[table] !== tables[table].length)
      throw new RestoreError(`عدد صفوف ${table} في النسخة لا يطابق المسجل — النسخة مرفوضة`)
  }
  for (const name of Object.keys(backup.counts)) {
    // Legacy v1 counts may also list the forbidden tables that get
    // stripped; a signed v2 backup must list exactly the backup tables.
    if (!BACKUP_TABLE_SET.has(name) && (signed || !FORBIDDEN_TABLES.has(name)))
      throw new RestoreError(`عدّادات النسخة فيها جدول غير معروف (${name.slice(0, 40)}) — النسخة مرفوضة`)
  }
  const { totalRows, idsByTable } = validateBackupTables(tables, organizationId,
    { exactColumns: signed })
  const bytes = Buffer.byteLength(JSON.stringify(backup), 'utf8')
  if (bytes > limits.maxBytes)
    throw new RestoreError('حجم النسخة أكبر من الحد المسموح — الاستعادة مرفوضة', 413)
  return { signed, legacyUnsigned: !signed, hasUserWarehouses: 'user_warehouses' in backup.tables, tables, totalRows, idsByTable }
}

// Ownership predicate for export/delete: rows of this shop, plus legacy
// rows whose organization_id is still NULL but whose parent belongs to
// this shop (pre-multi-tenant leftovers). Rows of another shop never match.
const ORG_PARENTS = new Set(['branches', 'warehouses', 'categories', 'brands', 'customers',
  'suppliers', 'products', 'product_variants', 'register_sessions',
  'recurring_expenses', 'stock_transfers', 'purchases', 'sales', 'online_orders',
  'sale_returns', 'purchase_returns', 'customer_payments', 'supplier_payments', 'users'])
function ownRowPredicate(table: BackupTable): string {
  const child = CHILD_PARENT[table]
  if (child) {
    const [col, parent] = child
    return `EXISTS (SELECT 1 FROM "${parent}" p WHERE p.id = t."${col}" AND p.organization_id = $1)`
  }
  const clauses = ['t.organization_id = $1']
  if (!COLUMN_SET.get(table)!.has('organization_id')) return clauses[0]
  const parentClauses = (FOREIGN_KEYS[table] ?? [])
    .filter(([, parent]) => ORG_PARENTS.has(parent))
    .map(([col, parent]) =>
      `EXISTS (SELECT 1 FROM "${parent}" p WHERE p.id = t."${col}" AND p.organization_id = $1)`)
  if (parentClauses.length)
    clauses.push(`(t.organization_id IS NULL AND (${parentClauses.join(' OR ')}))`)
  return `(${clauses.join(' OR ')})`
}

const EXPORT_PAGE = 1000
async function exportRows(db: Db, table: BackupTable, organizationId: string): Promise<any[]> {
  const order = primaryKeyOf(table).map((c) => `t."${c}"`).join(', ')
  const sql = `SELECT t.* FROM "${table}" t WHERE ${ownRowPredicate(table)} ORDER BY ${order}`
  const rows: any[] = []
  for (let offset = 0; ; offset += EXPORT_PAGE) {
    const page = await db.query(`${sql} LIMIT ${EXPORT_PAGE} OFFSET ${offset}`, [organizationId])
    rows.push(...page)
    if (page.length < EXPORT_PAGE) return rows
  }
}

function normalizeExportRow(table: BackupTable, row: any, organizationId: string): any {
  const out: Record<string, any> = {}
  for (const col of COLUMNS.get(table)!) {
    let value = row[col.name]
    if (value instanceof Date)
      value = col.type === 'date' ? value.toISOString().slice(0, 10) : value.toISOString()
    if (col.name === 'organization_id' && value === null) value = organizationId
    if (value !== null && typeof value === 'object')
      throw new Error(`قيمة غير متوقعة في ${table}.${col.name} أثناء النسخ`)
    out[col.name] = value === undefined ? null : value
  }
  return out
}

// Migration 0017 columns, ensured here too: a backup taken/restored
// before any store order triggered the app-side ensure must still
// round-trip the tax snapshot columns instead of failing on insert.
async function ensureOnlineOrderTaxColumns(db: Db): Promise<void> {
  await db.query('ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_rate numeric')
  await db.query('ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_amount numeric NOT NULL DEFAULT 0')
  await db.query('ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_inclusive boolean NOT NULL DEFAULT false')
  // Migration 0019: without the expense idempotency key in the backup, a
  // client retry after restore double-posted the expense + treasury out.
  await db.query('ALTER TABLE expenses ADD COLUMN IF NOT EXISTS idempotency_key text')
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_expenses_org_idempotency
    ON expenses(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL`)
  // Migration 0022: recurring-expense pause interval, so a restore does
  // not resurrect paused months on the next resume.
  await db.query('ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS paused_from_period text')
  await db.query('ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS paused_through_period text')
  // P1-7: warehouse assignments are part of the backup; make sure the
  // table exists even if no warehouse screen ran the app-side ensure yet.
  await db.query(`CREATE TABLE IF NOT EXISTS user_warehouses (
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    warehouse_id uuid NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, warehouse_id))`)
}

async function exportShopDataTx(db: Db, organizationId: string) {
  const org = (await db.query(
    'SELECT id, name, slug, shop_code, status, created_at FROM organizations WHERE id = $1', [organizationId]))[0]
  if (!org) throw new Error('المحل غير موجود')
  const tables = {} as Record<BackupTable, any[]>
  for (const table of BACKUP_TABLES) {
    tables[table] = (await exportRows(db, table, organizationId))
      .map((row) => normalizeExportRow(table, row, organizationId))
  }
  // Never produce a backup that restore would refuse (cross-shop FK left
  // in the data, duplicate ids, forbidden settings key, ...).
  const { totalRows } = validateBackupTables(tables, organizationId, { exactColumns: true })
  const counts = Object.fromEntries(BACKUP_TABLES.map((t) => [t, tables[t].length]))
  const checksum = createHash('sha256').update(stableStringify(tables)).digest('hex')
  const backup = signBackup({
    format: 'kayan-shop-backup', version: 2, exportedAt: new Date().toISOString(),
    organization: { id: org.id, name: org.name, slug: org.slug, shopCode: org.shop_code },
    counts, checksum, tables,
  })
  const limits = backupLimits()
  if (totalRows > limits.maxRows
    || Buffer.byteLength(JSON.stringify(backup), 'utf8') > limits.maxBytes)
    throw new RestoreError('بيانات المحل أكبر من حد النسخة القابلة للاستعادة — ارفع BACKUP_MAX_BYTES/BACKUP_MAX_ROWS على السيرفر قبل النسخ', 413)
  return backup
}

export async function exportShopData(db: Db, organizationId: string) {
  await ensureOnlineOrderTaxColumns(db)
  // One repeatable-read snapshot: a sale landing mid-export cannot leave
  // the backup with a header but no items (or the reverse).
  return db.tx(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    return exportShopDataTx(tx, organizationId)
  })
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

async function assertNoForeignIds(
  tx: Db, organizationId: string, verified: VerifiedBackup,
): Promise<{ ownUserIds: Set<string>; danglingReferenceIds: Set<string> }> {
  // Any backup id that already exists under another shop (or unowned with
  // no parent in this shop) is rejected — restore must never steal a row.
  for (const table of BACKUP_TABLES) {
    const ids = [...verified.idsByTable.get(table)!]
    if (!ids.length) continue
    const child = CHILD_PARENT[table]
    const ownerExpr = child
      ? `(SELECT p.organization_id FROM "${child[1]}" p WHERE p.id = t."${child[0]}")`
      : `COALESCE(t.organization_id${(FOREIGN_KEYS[table] ?? [])
          .filter(([, parent]) => ORG_PARENTS.has(parent))
          .map(([col, parent]) => `, (SELECT p.organization_id FROM "${parent}" p WHERE p.id = t."${col}")`)
          .join('')})`
    const existing = await tx.query(
      `SELECT t.id, ${ownerExpr} AS owner FROM "${table}" t WHERE t.id = ANY($1::uuid[])`, [ids])
    for (const row of existing) {
      if (row.owner !== organizationId)
        throw new RestoreError(`معرّف في جدول ${table} موجود عند محل تاني — الاستعادة مرفوضة`)
    }
  }
  // User references: must be current users of this shop. A user of another
  // shop is rejected; a since-deleted user is nulled (register_sessions
  // cannot be nulled, so those reject instead).
  const userRefs = new Set<string>()
  for (const table of BACKUP_TABLES) {
    for (const [col, parent] of FOREIGN_KEYS[table] ?? []) {
      if (parent !== 'users') continue
      for (const row of verified.tables[table]) if (row[col]) userRefs.add(row[col])
    }
  }
  const ownUserIds = new Set<string>()
  if (userRefs.size) {
    const rows = await tx.query(
      'SELECT id, organization_id FROM users WHERE id = ANY($1::uuid[])', [[...userRefs]])
    for (const row of rows) {
      if (row.organization_id !== organizationId)
        throw new RestoreError('النسخة بتشير لمستخدم عند محل تاني — الاستعادة مرفوضة')
      ownUserIds.add(row.id)
    }
  }
  for (const row of verified.tables.register_sessions) {
    if (!ownUserIds.has(row.user_id))
      throw new RestoreError('وردية في النسخة بتشير لمستخدم مش موجود في المحل — الاستعادة مرفوضة')
  }
  // Settings domain must not belong to another shop.
  const domainRow = verified.tables.settings.find((r) => r.key === 'onlineStoreDomain')
  const domain = String(domainRow?.value || '').trim().toLowerCase()
  if (domain) {
    const taken = await tx.query(
      `SELECT organization_id FROM settings WHERE key = 'onlineStoreDomain'
         AND lower(value) IN ($1, $2) AND organization_id <> $3`,
      [domain, domain.replace(/^www\./, ''), organizationId])
    if (taken.length)
      throw new RestoreError('دومين المتجر في النسخة مربوط بمحل تاني — الاستعادة مرفوضة')
  }
  // Polymorphic reference_id pointers that are not inside the backup:
  // reject if the id exists under another shop, otherwise treat as a
  // dangling legacy pointer and null it during insert.
  const allBackupIds = new Set<string>()
  for (const ids of verified.idsByTable.values()) for (const id of ids) allBackupIds.add(id)
  const unknownRefs = new Set<string>()
  for (const table of BACKUP_TABLES) {
    if (!COLUMN_SET.get(table)!.has('reference_id')) continue
    for (const row of verified.tables[table]) {
      const ref = row.reference_id
      if (!ref || allBackupIds.has(ref) || ownUserIds.has(ref) || ref === organizationId) continue
      const target = REFERENCE_TARGETS[String(row.reference_type || '')]
      if (target && verified.idsByTable.get(target)?.has(ref)) continue
      unknownRefs.add(ref)
    }
  }
  if (unknownRefs.size) {
    const refIds = [...unknownRefs]
    const ownerTables: Array<[string, string]> = [
      ...BACKUP_TABLES.filter((t) => COLUMN_SET.get(t)!.has('id'))
        .map((t) => [t, CHILD_PARENT[t]
          ? `(SELECT p.organization_id FROM "${CHILD_PARENT[t]![1]}" p WHERE p.id = t."${CHILD_PARENT[t]![0]}")`
          : 't.organization_id'] as [string, string]),
      ['users', 't.organization_id'], ['subscriptions', 't.organization_id'],
      ['payment_transactions', 't.organization_id'], ['eta_documents', 't.organization_id'],
      ['hardware_jobs', 't.organization_id'], ['backup_records', 't.organization_id'],
      ['audit_logs', 't.organization_id'], ['error_logs', 't.organization_id'],
      ['organizations', 't.id'],
    ]
    for (const [table, ownerExpr] of ownerTables) {
      const rows = await tx.query(
        `SELECT ${ownerExpr} AS owner FROM "${table}" t WHERE t.id = ANY($1::uuid[])`, [refIds])
      for (const row of rows) {
        if (row.owner && row.owner !== organizationId)
          throw new RestoreError('النسخة بتشير لبيانات عند محل تاني — الاستعادة مرفوضة')
      }
    }
  }
  return { ownUserIds, danglingReferenceIds: unknownRefs }
}

export async function restoreShopBackup(
  db: Db, organizationId: string, backup: any, opts: RestoreOptions = {},
): Promise<{
  restored: Record<string, number>; skippedTables: string[]
  signed: boolean; legacyUnsigned: boolean; safetySnapshotId: string
}> {
  const verified = verifyShopBackup(backup, organizationId, opts)
  await ensureOnlineOrderTaxColumns(db)
  try {
    return await db.tx(async (tx) => {
      // Serialize against concurrent writes to this shop's data (and other
      // shops' settings, for the domain check) for the whole restore.
      await tx.query(
        `LOCK TABLE ${BACKUP_TABLES.map((t) => `"${t}"`).join(', ')},
           users, organizations, backup_snapshots IN ACCESS EXCLUSIVE MODE`)
      const org = (await tx.query(
        'SELECT id FROM organizations WHERE id = $1', [organizationId]))[0]
      if (!org) throw new RestoreError('المحل غير موجود', 404)
      const { ownUserIds, danglingReferenceIds } = await assertNoForeignIds(tx, organizationId, verified)

      // Safety snapshot of the CURRENT state, always, before any delete.
      // It commits atomically with the restore: if the restore rolls back
      // the data is untouched; if it commits the snapshot is durable.
      const safety = await exportShopDataTx(tx, organizationId)
      const { content } = buildBackupContent(safety)
      if (content.length > backupLimits().maxBytes)
        throw new RestoreError('نسخة الأمان أكبر من الحد المسموح — الاستعادة اتوقفت قبل أي تعديل', 413)
      let createdBy: string | null = null
      if (opts.createdBy && ownUserIds.has(opts.createdBy)) createdBy = opts.createdBy
      else if (opts.createdBy) {
        const actor = (await tx.query(
          'SELECT id FROM users WHERE id = $1 AND organization_id = $2',
          [opts.createdBy, organizationId]))[0]
        createdBy = actor?.id ?? null
      }
      const snapshot = (await tx.query(
        `INSERT INTO backup_snapshots(organization_id, kind, source, checksum,
           signature_key_id, size_bytes, row_count, payload, created_by, expires_at)
         VALUES ($1,'pre_restore',$2,$3,$4,$5,$6,decode($7,'hex'),$8, now() + interval '30 days')
         RETURNING id`,
        [organizationId, opts.source === 'drive' ? 'drive' : 'upload', safety.checksum,
         safety.signature?.keyId ?? null, content.length,
         Object.values(safety.counts).reduce((s: number, n: any) => s + Number(n), 0),
         content.toString('hex'), createdBy]))[0]
      await tx.query(
        `DELETE FROM backup_snapshots WHERE organization_id = $1 AND (
           expires_at <= now() OR id NOT IN (
             SELECT id FROM backup_snapshots WHERE organization_id = $1
             ORDER BY created_at DESC, id DESC LIMIT 5))`, [organizationId])

      const cleanRow = (table: BackupTable, row: any) => {
        const out: Record<string, any> = {}
        for (const col of COLUMNS.get(table)!) {
          if (!(col.name in row)) {
            if (col.name === 'organization_id') out[col.name] = organizationId
            continue
          }
          let value = row[col.name]
          if (col.name === 'organization_id') value = organizationId
          const fkParent = (FOREIGN_KEYS[table] ?? []).find(([c]) => c === col.name)?.[1]
          if (fkParent === 'users' && value && !ownUserIds.has(value)) value = null
          if (col.name === 'reference_id' && value && danglingReferenceIds.has(value)) value = null
          if (table === 'sales' && col.name === 'online_order_id') value = null // back-filled below
          out[col.name] = value
        }
        return out
      }
      const insertRows = async (table: BackupTable, rows: any[], onConflict = '') => {
        const cleaned = rows.map((r) => cleanRow(table, r))
        // Group by column set (legacy rows may omit newer columns so DB
        // defaults apply instead of explicit NULLs).
        const groups = new Map<string, any[]>()
        for (const row of cleaned) {
          const key = Object.keys(row).sort().join(',')
          if (!groups.has(key)) groups.set(key, [])
          groups.get(key)!.push(row)
        }
        let inserted = 0
        for (const group of groups.values()) {
          const cols = Object.keys(group[0])
          const BATCH = 200
          for (let i = 0; i < group.length; i += BATCH) {
            const batch = group.slice(i, i + BATCH)
            const values: any[] = []
            const tuples = batch.map((row) => {
              const placeholders = cols.map((col) => { values.push(row[col] ?? null); return `$${values.length}` })
              return `(${placeholders.join(',')})`
            })
            await tx.query(
              `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES ${tuples.join(',')} ${onConflict}`,
              values)
          }
          inserted += group.length
        }
        return inserted
      }

      // Branches first (upsert own/new only — foreign ids already rejected;
      // absent current branches are preserved for users/sessions).
      if (verified.tables.branches.length) {
        const present = new Set(verified.tables.branches.flatMap((r) => Object.keys(r)))
        const updateCols = COLUMNS.get('branches')!
          .map((c) => c.name)
          .filter((c) => c !== 'id' && c !== 'organization_id' && present.has(c))
        const updates = updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ')
        await insertRows('branches', verified.tables.branches,
          updates ? `ON CONFLICT (id) DO UPDATE SET ${updates}` : 'ON CONFLICT (id) DO NOTHING')
      }

      // P1-7: a backup from before user_warehouses was backed up carries
      // no assignments; restoring it must not silently un-restrict every
      // user, so current assignments are captured and re-applied below
      // for warehouses that still exist after the restore.
      let preservedAssignments = verified.hasUserWarehouses ? [] : await tx.query(
        `SELECT organization_id, user_id, warehouse_id, created_at
           FROM user_warehouses WHERE organization_id = $1`, [organizationId])
        .catch(() => [] as any[])
      if (preservedAssignments.length) {
        // Only assignments of this shop's current users survive; adding
        // them to ownUserIds stops cleanRow nulling their user_id (the
        // old backup may not reference them anywhere else).
        const validUsers = new Set((await tx.query(
          `SELECT id FROM users WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
          [organizationId, [...new Set(preservedAssignments.map((r: any) => r.user_id))]]))
          .map((r: any) => r.id))
        preservedAssignments = preservedAssignments.filter((r: any) => validUsers.has(r.user_id))
        for (const id of validUsers) ownUserIds.add(id)
      }
      // Delete current shop data, children first, explicitly per table —
      // never relying on cascade (RESTRICT FKs to variants/sales/...).
      await tx.query('DELETE FROM user_warehouses WHERE organization_id = $1', [organizationId])
        .catch(() => undefined)
      for (const table of [...BACKUP_TABLES].reverse()) {
        if (table === 'branches') continue
        await tx.query(`DELETE FROM "${table}" t WHERE ${ownRowPredicate(table)}`, [organizationId])
      }

      const restored: Record<string, number> = {}
      for (const table of BACKUP_TABLES) {
        if (table === 'branches') { restored[table] = verified.tables.branches.length; continue }
        // Assignments of a since-deleted user are dropped, not nulled
        // (user_id is part of the PK); a foreign user already rejected.
        const rows = table === 'user_warehouses'
          ? verified.tables[table].filter((r) => ownUserIds.has(r.user_id))
          : verified.tables[table]
        restored[table] = await insertRows(table, rows)
      }
      // Pre-warehouse backup: each branch's restored stock enters one
      // warehouse named after the branch (migration 0020 rules).
      await tx.query(
        `INSERT INTO warehouses(organization_id, branch_id, name, priority)
         SELECT b.organization_id, b.id, b.name, 10 FROM branches b
         WHERE b.organization_id = $1
           AND NOT EXISTS (SELECT 1 FROM warehouses w WHERE w.branch_id = b.id)`,
        [organizationId])
      await tx.query(
        `INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity, first_stocked_at)
         SELECT w.id, bi.variant_id, bi.quantity, bi.first_stocked_at
         FROM branch_inventory bi
         JOIN branches b ON b.id = bi.branch_id AND b.organization_id = $1
         JOIN LATERAL (SELECT id FROM warehouses WHERE branch_id = bi.branch_id
           ORDER BY priority, created_at, id LIMIT 1) w ON true
         ON CONFLICT (warehouse_id, variant_id) DO NOTHING`, [organizationId])
      if (preservedAssignments.length) {
        const live = new Set((await tx.query(
          'SELECT id FROM warehouses WHERE organization_id = $1', [organizationId]))
          .map((r: any) => r.id))
        const keep = preservedAssignments
          .filter((r: any) => live.has(r.warehouse_id))
          .map((r: any) => ({ ...r, created_at: r.created_at instanceof Date
            ? r.created_at.toISOString() : r.created_at }))
        restored.user_warehouses = await insertRows('user_warehouses', keep,
          'ON CONFLICT DO NOTHING')
      }
      // Historical lines from a pre-warehouse backup belong to their
      // branch's (single, migrated) warehouse — same as migration 0020.
      const firstWh = (branchExpr: string) =>
        `(SELECT w.id FROM warehouses w WHERE w.branch_id = ${branchExpr}
          ORDER BY w.priority, w.created_at, w.id LIMIT 1)`
      await tx.query(
        `UPDATE sale_items si SET warehouse_id = ${firstWh('s.branch_id')}
         FROM sales s WHERE s.id = si.sale_id AND s.organization_id = $1
           AND si.warehouse_id IS NULL`, [organizationId])
      await tx.query(
        `UPDATE purchase_items pi SET warehouse_id = ${firstWh('pu.branch_id')}
         FROM purchases pu WHERE pu.id = pi.purchase_id AND pu.organization_id = $1
           AND pi.warehouse_id IS NULL`, [organizationId])
      await tx.query(
        `UPDATE sale_return_items sri SET warehouse_id = ${firstWh('sr.branch_id')}
         FROM sale_returns sr WHERE sr.id = sri.sale_return_id
           AND sr.organization_id = $1 AND sri.warehouse_id IS NULL`, [organizationId])
      await tx.query(
        `UPDATE purchase_return_items pri SET warehouse_id = ${firstWh('pr.branch_id')}
         FROM purchase_returns pr WHERE pr.id = pri.purchase_return_id
           AND pr.organization_id = $1 AND pri.warehouse_id IS NULL`, [organizationId])
      await tx.query(
        `UPDATE stock_movements sm SET warehouse_id = ${firstWh('sm.branch_id')}
         WHERE sm.organization_id = $1 AND sm.warehouse_id IS NULL`, [organizationId])
      await tx.query(
        `UPDATE online_order_allocations oa SET warehouse_id = ${firstWh('oa.branch_id')}
         FROM online_orders oo
         WHERE oo.id = oa.order_id AND oo.organization_id = $1
           AND oa.warehouse_id IS NULL`, [organizationId])
      await tx.query(
        `UPDATE stock_transfers t SET
           from_warehouse_id = COALESCE(t.from_warehouse_id, ${firstWh('t.from_branch_id')}),
           to_warehouse_id = COALESCE(t.to_warehouse_id, ${firstWh('t.to_branch_id')})
         WHERE t.organization_id = $1
           AND (t.from_warehouse_id IS NULL OR t.to_warehouse_id IS NULL)`,
        [organizationId])
      // Close the sales<->online_orders cycle now that both sides exist.
      for (const sale of verified.tables.sales) {
        if (!sale.online_order_id) continue
        await tx.query(
          'UPDATE sales SET online_order_id = $2 WHERE id = $1 AND organization_id = $3',
          [sale.id, sale.online_order_id, organizationId])
      }
      return {
        restored, skippedTables: [] as string[],
        signed: verified.signed, legacyUnsigned: verified.legacyUnsigned,
        safetySnapshotId: snapshot.id as string,
      }
    })
  } catch (e: any) {
    if (e instanceof RestoreError) throw e
    if (e?.code === '42P01')
      throw new RestoreError('جدول نسخ الأمان غير موجود — طبّق هجرة 0013_backup_safety_snapshots قبل الاستعادة', 503)
    if (['23502', '23503', '23505', '23514', '22P02', '22007', '22008'].includes(e?.code))
      throw new RestoreError('بيانات النسخة لا تطابق قيود قاعدة البيانات — الاستعادة اتلغت والبيانات الحالية زي ما هي')
    throw e
  }
}

export async function listSafetySnapshots(db: Db, organizationId: string) {
  return db.query(
    `SELECT id, kind, source, checksum, size_bytes, row_count, created_at, expires_at
     FROM backup_snapshots WHERE organization_id = $1 AND expires_at > now()
     ORDER BY created_at DESC LIMIT 10`, [organizationId])
}

export async function downloadSafetySnapshot(
  db: Db, organizationId: string, snapshotId: string,
): Promise<{ backup: any; createdAt: string } | null> {
  if (!UUID_RE.test(snapshotId)) return null
  const row = (await db.query(
    `SELECT payload, created_at FROM backup_snapshots
     WHERE id = $1 AND organization_id = $2 AND expires_at > now()`,
    [snapshotId, organizationId]))[0]
  if (!row) return null
  const raw = Buffer.isBuffer(row.payload) ? row.payload
    : row.payload instanceof Uint8Array ? Buffer.from(row.payload)
    : Buffer.from(String(row.payload).replace(/^\\x/, ''), 'hex')
  const text = gunzipSync(raw, { maxOutputLength: backupLimits().maxBytes + 1 }).toString('utf8')
  return { backup: JSON.parse(text), createdAt: new Date(row.created_at).toISOString() }
}


export async function driveAccessToken(db: Db, config: DriveConfig, organizationId: string) {
  const conn = (await db.query('SELECT * FROM drive_connections WHERE organization_id = $1', [organizationId]))[0]
  if (!conn) throw new Error('درايف المحل غير مربوط')
  const accessToken = await refreshAccessToken(config, decryptToken(conn.refresh_token_encrypted, config.encryptionKey))
  const folderId = await ensureKayanFolder(accessToken, conn.folder_id)
  return { conn, accessToken, folderId }
}

export async function runDriveBackup(db: Db, config: DriveConfig, organizationId: string, kind: 'manual' | 'scheduled', opts: { pruneExcludeFileId?: string } = {}) {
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
    const pruned = await pruneBackupFiles(accessToken, folderId, keep, opts.pruneExcludeFileId).catch(() => 0)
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
