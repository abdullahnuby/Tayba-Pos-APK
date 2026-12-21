// Postgres access for the cloud API (Neon in production, any Postgres locally).
// DATABASE_URL is read from the server environment only — never shipped to the client.
import pg from 'pg'

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>
}

let pool: pg.Pool | null = null

export function getDb(): Db {
  if (!pool) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error('DATABASE_URL is not set')
    pool = new pg.Pool({
      connectionString: url,
      // Neon requires TLS; local Postgres usually does not offer it.
      ssl: /neon\.tech|sslmode=require/.test(url) ? { rejectUnauthorized: true } : undefined,
      max: 5,
    })
  }
  return wrap(pool)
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
