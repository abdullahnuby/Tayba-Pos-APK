// Postgres access for the cloud API (Neon in production, any Postgres locally).
// DATABASE_URL is read from the server environment only — never shipped to the client.
import pg from 'pg'

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>
}

let pool: pg.Pool | null = null
let cached: Db | null = null

export function getDb(): Db {
  if (!pool) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error('DATABASE_URL is not set')
    // TLS for every non-local database, not only Neon: a DATABASE_URL
    // without sslmode must not silently downgrade to a plaintext link.
    let local = false
    try { local = ['localhost', '127.0.0.1', '::1'].includes(new URL(url).hostname) } catch { /* keep TLS */ }
    pool = new pg.Pool({
      connectionString: url,
      ssl: local ? undefined : { rejectUnauthorized: true },
      max: 5,
    })
  }
  // One wrapper per process: schema-ensure caches key on Db identity
  // (WeakMap), so a fresh wrapper per request re-ran ~40 DDL statements
  // under a global advisory lock on EVERY request, public ones included.
  if (!cached) cached = wrap(pool)
  return cached
}

function wrap(client: pg.Pool | pg.PoolClient): Db {
  return {
    async query(sql, params = []) {
      const res = await client.query(sql, params as any[])
      return res.rows
    },
    async tx(fn) {
      if (!('connect' in client)) throw new Error('nested transaction')
      const c = await (client as pg.Pool).connect()
      try {
        await c.query('BEGIN')
        const out = await fn(wrap(c))
        await c.query('COMMIT')
        return out
      } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined)
        throw e
      } finally {
        c.release()
      }
    },
  }
}
