// Operations agent (layered assistant) against real Postgres (PGlite):
// overview alerts/follow-up drafts, Egyptian ask -> computed answer,
// follow-up logging, manager-only gate.
import { describe, it, expect, beforeAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

let db: Db
let cookie = ''

function wrap(pg: PGlite): Db {
  const self: Db = {
    async query(sql, params = []) {
      const res = await pg.query(sql, params as any[])
      return res.rows as any[]
    },
    async tx(fn) {
      await pg.exec('BEGIN')
      try {
        const out = await fn(self)
        await pg.exec('COMMIT')
        return out
      } catch (e) {
        await pg.exec('ROLLBACK')
        throw e
      }
    },
  }
  return self
}

async function call(method: string, p: string, body?: any, useCookie = true) {
  const res = await handleRequest(db, new Request(`http://test${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(useCookie && cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }))
  const setCookie = res.headers.get('set-cookie')
  if (setCookie) cookie = setCookie.split(';')[0]
  return { status: res.status, data: await res.json().catch(() => null) }
}

beforeAll(async () => {
  const pg = new PGlite()
  const files = readdirSync(path.join(process.cwd(), 'db/migrations'))
    .filter((f) => f.endsWith('.sql')).sort()
  for (const f of files) {
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  }
  db = wrap(pg)
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'عبدالله', storeName: 'طيبه ستور', slug: 'ops-test',
  }, false)
  expect(setup.status).toBe(201)
  const cat = await call('POST', '/api/categories', { name: 'حريمي' })
  expect(cat.status).toBe(201)
  const product = await call('POST', '/api/products', {
    name: 'براه حريمي عرض', categoryId: cat.data.id,
    variants: [{ size: 'L', costPrice: 50, sellPrice: 100, quantity: 24 }],
  })
  expect(product.status).toBe(201)
  const asked = await call('POST', '/api/customer-requests', {
    query: 'براه حريمي', customerName: 'أم يوسف', customerPhone: '01004445556',
  })
  expect(asked.status).toBe(201)
}, 60000)

describe('ops agent', () => {
  it('rejects unauthenticated access', async () => {
    expect((await call('GET', '/api/ops-agent/overview', undefined, false)).status).toBe(401)
    expect((await call('POST', '/api/ops-agent/ask', { question: 'بيعنا كام؟' }, false)).status).toBe(401)
  })

  it('overview carries alerts and arrived-item follow-up draft', async () => {
    const r = await call('GET', '/api/ops-agent/overview')
    expect(r.status).toBe(200)
    expect(r.data.sales.todayTotal).toBe(0)
    expect(Array.isArray(r.data.alerts)).toBe(true)
    const arrived = r.data.followups.arrived
    expect(arrived.length).toBe(1)
    expect(arrived[0].matchedProduct).toBe('براه حريمي عرض')
    expect(arrived[0].whatsapp).toContain('https://wa.me/201004445556')
    expect(arrived[0].contactedAt).toBeNull()
  })

  it('ask answers product movement with dates and dozens from data', async () => {
    const r = await call('POST', '/api/ops-agent/ask', {
      question: 'دخل كام دستة من براه حريمي عرض وبالتواريخ؟',
    })
    expect(r.status).toBe(200)
    expect(r.data.tool).toBe('product_movement')
    expect(r.data.answer).toContain('24 قطعة')
    expect(r.data.answer).toContain('2 دستة')
    expect(r.data.rows.length).toBeGreaterThan(0)
  })

  it('ask sales + unknown phrasing clarifies instead of guessing', async () => {
    const sales = await call('POST', '/api/ops-agent/ask', { question: 'بيعنا كام النهارده؟' })
    expect(sales.data.tool).toBe('sales_summary')
    expect(sales.data.answer).toContain('0 جنيه')
    const unknown = await call('POST', '/api/ops-agent/ask', { question: 'عامل إيه يا صاحبي' })
    expect(unknown.data.confidence).toBeLessThan(0.5)
    expect(unknown.data.clarification).toBeTruthy()
  })

  it('follow-up log marks the customer contacted (no repeat spam)', async () => {
    const before = await call('GET', '/api/ops-agent/overview')
    const item = before.data.followups.arrived[0]
    const log = await call('POST', '/api/ops-agent/followup-log', {
      kind: item.kind, refKey: item.refKey, phone: item.phone,
    })
    expect(log.status).toBe(200)
    const after = await call('GET', '/api/ops-agent/overview')
    expect(after.data.followups.arrived[0].contactedAt).toBeTruthy()
  })
})
