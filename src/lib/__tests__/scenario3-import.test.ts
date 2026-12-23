// Scenario-3 (import/export/backup/restore) — new scenarios only:
// Arabic-decimal numbers as text, duplicate/empty Excel columns, missing
// sell price, CSV formula injection on the LOCAL export paths, export
// filters honoured offline, strict local product import, partial/empty
// JSON backups, and SQLite restore of a newer/FK-broken/no-admin file.
// Simulation only: fresh in-memory DBs, no real shop data.
import { describe, it, expect } from 'vitest'
import { v4 as uuid } from 'uuid'
import {
  parseNumber, catalogRowsFromSheet, previewCatalog, catalogImportPayload,
  whatsappQueueCsv,
} from '../growth-tools'
import { csvEscape, makeCsv } from '../api/shared'
import { createJsonBackup, verifyJsonBackup, planRestoreDryRun } from '../offline/backup'
import { seedBasics } from './fixtures'
import { query, run, replaceDatabaseBytes, exportDatabaseBytes, assertSqliteBackupSize, MAX_SQLITE_BACKUP_BYTES } from '../db/client'
import { handleCatalogRoutes } from '../api/routes/catalog-routes'
import { handlePartiesRoutes } from '../api/routes/parties-routes'

const ctx = (p: string, method = 'GET', body?: any, role = 'admin') => ({
  req: new Request(`http://local/api${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }),
  u: new URL(`http://local/api${p}`),
  p: p.split('?')[0],
  method,
  user: { id: 'u1', username: 'admin', name: 'مدير', role, active: 1 },
} as any)

describe('scenario3 excel numbers as Arabic text', () => {
  it('parses Arabic decimal/thousands separators instead of inflating x10/x100', () => {
    expect(parseNumber('١٢٫٥')).toBe(12.5)
    expect(parseNumber('١٬٢٠٠٫٥٠')).toBe(1200.5)
    expect(parseNumber('12,5')).toBe(12.5)
    expect(parseNumber('1,200.50')).toBe(1200.5)
    expect(parseNumber('12 جنيه')).toBe(12)
    expect(parseNumber('(50)')).toBe(-50)
    expect(parseNumber('1e3')).toBe(1000)
  })
  it('rejects fractions/ranges/mixed text instead of concatenating digits', () => {
    expect(parseNumber('1/2')).toBeNull()
    expect(parseNumber('12-15')).toBeNull()
    expect(parseNumber('12 جنيه 50 قرش')).toBeNull()
    expect(parseNumber('abc12')).toBeNull()
  })
})

describe('scenario3 excel duplicate/missing columns', () => {
  it('an empty duplicate/alias column never wipes a filled one; SheetJS _1 suffix still maps', () => {
    const rows = catalogRowsFromSheet([
      { 'الصنف': 'بيجامة', 'التصنيف': 'حريمي', 'الكمية': 5, 'التكلفة': 100, 'السعر': '', 'سعر البيع': '', 'سعر البيع_1': 150 },
      { 'الصنف': 'عباية', 'التصنيف': 'حريمي', 'الكميه': '٣', 'التكلفة': 200, 'سعر البيع (جنيه)': '٣٠٠' },
    ])
    expect(rows[0]).toMatchObject({ costPrice: 100, sellPrice: 150, quantity: 5 })
    expect(rows[1]).toMatchObject({ quantity: 3, sellPrice: 300 })
  })
  it('missing/negative sell price, fractional quantity and duplicate SKU in file block import', () => {
    const drafts = catalogRowsFromSheet([
      { 'الصنف': 'أ', 'التصنيف': 'حريمي', 'الكمية': 5, 'التكلفة': 100 },
      { 'الصنف': 'ب', 'التصنيف': 'حريمي', 'الكمية': 2.5, 'التكلفة': 100, 'سعر البيع': -10 },
      { 'الصنف': 'ج', 'التصنيف': 'حريمي', 'المقاس': 'L', 'SKU': 'DUP-1', 'الكمية': 5, 'التكلفة': 100, 'سعر البيع': 150 },
      { 'الصنف': 'ج', 'التصنيف': 'حريمي', 'المقاس': 'XL', 'SKU': 'dup-1', 'الكمية': 5, 'التكلفة': 100, 'سعر البيع': 150 },
    ])
    const preview = previewCatalog(drafts, [])
    expect(preview[0].blocking).toBe(true) // no sell price -> never import at 0
    expect(preview[1].blocking).toBe(true) // fractional qty / negative sell
    expect(preview[3].blocking).toBe(true) // same SKU twice in one file
    expect(catalogImportPayload(preview).map(r => r.sku)).toEqual(['DUP-1'])
  })
})

describe('scenario3 CSV injection on local export paths', () => {
  it('csvEscape/makeCsv neutralize formula cells and escape headers', () => {
    expect(csvEscape('=SUM(A1:A9)')).toBe(`"'=SUM(A1:A9)"`)
    expect(csvEscape('  +2+2')).toBe(`"'  +2+2"`)
    expect(csvEscape('@cmd')).toBe(`"'@cmd"`)
    expect(csvEscape(-5)).toBe('"-5"') // real numbers stay numbers
    const csv = makeCsv([{ 'a,b': '=x', ok: 'نص' }])
    expect(csv).toContain('"a,b"')
    expect(csv).toContain(`"'=x"`)
    expect(csv).not.toContain('"=x"')
  })
  it('whatsapp queue CSV neutralizes a formula customer name/message', () => {
    const csv = whatsappQueueCsv([{
      customer: { id: '1', name: '=HYPERLINK("x")', phone: '01001234567' } as any,
      message: '+عرض',
    }])
    expect(csv).toContain(`"'=HYPERLINK`)
    expect(csv).toContain(`"'+عرض"`)
  })
})

describe('scenario3 local export filters + CSV injection', () => {
  it('customers export honours inactiveDays/minSpend and neutralizes names', async () => {
    const { db } = await seedBasics()
    const mk = (name: string, phone: string, consent: number) => {
      const id = uuid()
      run(db, 'INSERT INTO customers(id,name,phone,marketing_consent,balance) VALUES(?,?,?,?,0)',
        [id, name, phone, consent])
      return id
    }
    const spender = mk('=عميلة صيغة', '01000000001', 1)
    const recent = mk('عميلة حديثة', '01000000002', 1)
    mk('عميلة بلا شراء', '01000000003', 1)
    const sale = (customerId: string, total: number, daysAgo: number) => run(db,
      `INSERT INTO sales(id,invoice_no,customer_id,subtotal,total,paid,payment_method,status,created_at)
       VALUES(?,?,?,?,?,?,'cash','completed',datetime('now',?))`,
      [uuid(), `INV-${uuid().slice(0, 8)}`, customerId, total, total, total, `-${daysAgo} days`])
    sale(spender, 5000, 90)
    sale(recent, 100, 1)

    const all = await handlePartiesRoutes(ctx('/customers/export.csv'))
    const allText = await all!.text()
    expect(allText).toContain(`"'=عميلة صيغة"`)
    expect(allText).not.toContain('"=عميلة')

    const filtered = await handlePartiesRoutes(
      ctx('/customers/export.csv?consent=yes&inactiveDays=30&minSpend=1000'))
    const text = await filtered!.text()
    expect(text).toContain('عميلة صيغة')
    expect(text).not.toContain('عميلة حديثة')
    expect(text).not.toContain('عميلة بلا شراء')

    const bad = await handlePartiesRoutes(ctx('/customers/export.csv?consent=banana'))
    expect(bad!.status).toBe(400)
    const badNum = await handlePartiesRoutes(ctx('/customers/export.csv?minSpend=abc'))
    expect(badNum!.status).toBe(400)
  })
})

describe('scenario3 strict local product import', () => {
  it('rejects negative/fractional/invalid numbers and >2000 rows instead of clamping', async () => {
    const { db } = await seedBasics()
    const row = {
      productName: 'صنف', categoryName: 'تصنيف', sku: 'S3-1', costPrice: 10,
      sellPrice: 20, quantity: 5,
    }
    for (const bad of [
      { ...row, sellPrice: -1 },
      { ...row, quantity: 2.5 },
      { ...row, costPrice: '١٢٫٥x' },
      { ...row, baseUnit: 'furlong' },
    ]) {
      const res = await handleCatalogRoutes(ctx('/products/import', 'POST', { rows: [bad] }))
      expect(res!.status, JSON.stringify(bad)).toBe(400)
    }
    const huge = await handleCatalogRoutes(ctx('/products/import', 'POST', {
      rows: Array.from({ length: 2001 }, (_, i) => ({ ...row, sku: `S3-${i}` })),
    }))
    expect(huge!.status).toBe(400)
    // Arabic numbers as text are accepted at face value, not x10.
    const ok = await handleCatalogRoutes(ctx('/products/import', 'POST', {
      rows: [{ ...row, sku: 'S3-AR', costPrice: '١٢٫٥', sellPrice: '٢٥', quantity: '٣' }],
    }))
    expect(ok!.status).toBe(200)
    const v = query<any>(db, "SELECT cost_price, quantity FROM product_variants WHERE sku='S3-AR'")[0]
    expect(Number(v.cost_price)).toBe(12.5)
    expect(Number(v.quantity)).toBe(3)
  })
  it('duplicate SKU inside one local import file is refused, not silently overwritten', async () => {
    const { db } = await seedBasics()
    const row = {
      productName: 'صنف', categoryName: 'تصنيف', sku: 'S3-DUP', size: 'L',
      costPrice: 10, sellPrice: 20, quantity: 5,
    }
    const res = await handleCatalogRoutes(ctx('/products/import', 'POST', {
      rows: [row, { ...row, size: 'XL', quantity: 99 }],
    }))
    expect(res!.status).toBe(400)
    expect(query<any>(db, "SELECT COUNT(*) n FROM product_variants WHERE sku='S3-DUP'")[0].n).toBe(0)
  })
})

describe('scenario3 partial/empty JSON backup verification', () => {
  it('empty tables, missing counts and duplicate ids are not "ok"', async () => {
    const empty = await createJsonBackup({ products: [] })
    expect((await verifyJsonBackup(empty)).ok).toBe(false)

    const good = await createJsonBackup({ products: [{ id: 'p1', name: 'أ' }] })
    const noCounts: any = structuredClone(good); delete noCounts.counts
    expect((await verifyJsonBackup(noCounts)).ok).toBe(false)
    const extraCount: any = structuredClone(good); extraCount.counts.sales = 3
    expect((await verifyJsonBackup(extraCount)).ok).toBe(false)

    const dup = await createJsonBackup({
      products: [{ id: 'p1' }, { id: 'p1' }],
    })
    expect((await verifyJsonBackup(dup)).ok).toBe(false)
    expect((await planRestoreDryRun(dup)).ok).toBe(false)
  })
  it('a backup still carrying credential fields is refused, and __proto__ tables cannot vanish', async () => {
    const good = await createJsonBackup({ users: [{ id: 'u1', username: 'a' }] })
    const leaky: any = structuredClone(good)
    leaky.tables.users[0].pin_hash = 'pbkdf2:secret'
    // Re-signing is trivial for a crafted file: checksum is not a signature.
    const { checksumPayload, sha256Hex } = await import('../offline/backup')
    leaky.checksum.value = await sha256Hex(checksumPayload(leaky.tables))
    expect((await verifyJsonBackup(leaky)).ok).toBe(false)

    const protoTables = JSON.parse('{"__proto__":[{"id":"x"}],"products":[{"id":"p1"}]}')
    await expect(createJsonBackup(protoTables)).rejects.toThrow()
  })
})

describe('scenario3 SQLite restore guards', () => {
  it('refuses a backup from a NEWER schema version', async () => {
    const { db } = await seedBasics()
    run(db, "UPDATE users SET role='admin'")
    run(db, "UPDATE schema_meta SET value='99' WHERE key='schema_version'")
    const bytes = await exportDatabaseBytes()
    await expect(replaceDatabaseBytes(bytes)).rejects.toThrow(/أحدث|إصدار/)
  })
  it('refuses a partial backup with broken foreign keys', async () => {
    const { db } = await seedBasics()
    run(db, "UPDATE users SET role='admin'")
    run(db, 'PRAGMA foreign_keys = OFF')
    run(db, `INSERT INTO sale_items(id,sale_id,variant_id,quantity,unit_price,unit_cost,total)
             VALUES(?,?,?,?,?,?,?)`, [uuid(), uuid(), uuid(), 1, 10, 5, 10])
    const bytes = await exportDatabaseBytes()
    await expect(replaceDatabaseBytes(bytes)).rejects.toThrow(/مرجع|علاق|تالف|غير متوافق/)
  })
  it('refuses a huge restore file before reading it whole', () => {
    expect(() => assertSqliteBackupSize(MAX_SQLITE_BACKUP_BYTES + 1)).toThrow(/256MB/)
    expect(() => assertSqliteBackupSize(1024)).not.toThrow()
  })
  it('refuses a backup with no active admin/manager (would lock the shop out)', async () => {
    const { db } = await seedBasics()
    run(db, "UPDATE users SET role='cashier', active=0")
    const bytes = await exportDatabaseBytes()
    await expect(replaceDatabaseBytes(bytes)).rejects.toThrow(/مدير|مستخدم/)
  })
})
