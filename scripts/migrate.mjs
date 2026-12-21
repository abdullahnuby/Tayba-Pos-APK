// Apply db/migrations/*.sql in order to DATABASE_URL (Neon or local Postgres).
// Usage: DATABASE_URL=postgresql://... node scripts/migrate.mjs
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import pg from 'pg'

const url = process.env.DATABASE_URL
if (!url) { console.error('DATABASE_URL is not set'); process.exit(1) }

const client = new pg.Client({
  connectionString: url,
  ssl: /neon\.tech|sslmode=require/.test(url) ? { rejectUnauthorized: true } : undefined,
})
await client.connect()
await client.query(`CREATE TABLE IF NOT EXISTS _migrations (
  name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`)
const dir = path.join(process.cwd(), 'db', 'migrations')
const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()
for (const file of files) {
  const done = await client.query('SELECT 1 FROM _migrations WHERE name = $1', [file])
  if (done.rows.length) { console.log('skip', file); continue }
  const sql = await readFile(path.join(dir, file), 'utf8')
  await client.query('BEGIN')
  try {
    await client.query(sql)
    await client.query('INSERT INTO _migrations(name) VALUES ($1)', [file])
    await client.query('COMMIT')
    console.log('applied', file)
  } catch (e) {
    await client.query('ROLLBACK')
    console.error('failed', file, e.message)
    process.exit(1)
  }
}
await client.end()
console.log('migrations up to date')
