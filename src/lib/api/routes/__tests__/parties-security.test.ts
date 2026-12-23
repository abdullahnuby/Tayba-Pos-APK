// Local-mode item 18 + cashier scoping: editing a customer must keep the
// normalized phone and marketing consent, a cashier cannot flip consent
// or pull the customer base, suppliers are manager-only.
import { describe, it, expect } from 'vitest'
import { seedBasics } from '../../../__tests__/fixtures'
import { handlePartiesRoutes } from '../parties-routes'
import { query, run } from '../../../db/client'
import { v4 as uuid } from 'uuid'

const manager = { id: 'mgr', username: 'mgr', name: 'مدير', role: 'manager', active: 1 }
const cashier = { id: 'cash', username: 'cash', name: 'كاشير', role: 'cashier', active: 1 }

async function call(method: string, p: string, user: any, body?: any) {
  const req = new Request(`http://local${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const res = await handlePartiesRoutes({
    req, u: new URL(req.url), p: p.split('?')[0], method, user,
  } as any)
  if (!res) throw new Error(`no route for ${method} ${p}`)
  return { status: res.status, data: await res.json().catch(() => null) }
}

describe('local parties security', () => {
  it('customer edit keeps normalized phone and consent (item 18)', async () => {
    const { db } = await seedBasics()
    const id = uuid()
    run(db, `INSERT INTO customers(id,name,phone,phone_normalized,marketing_consent,consent_at,consent_source)
             VALUES(?,?,?,?,1,?,?)`,
      [id, 'سارة', '01012345678', '01012345678', '2026-01-01T00:00:00Z', 'pos'])
    const edited = await call('PATCH', `/customers/${id}`, manager, {
      name: 'سارة محمد', phone: '+20 101 234 5678', address: 'الأقصر',
      notes: '', marketingConsent: true,
    })
    expect(edited.status).toBe(200)
    expect(edited.data.phone).toBe('01012345678')
    expect(edited.data.marketingConsent).toBe(true)
    const row = query<any>(db, 'SELECT * FROM customers WHERE id=?', [id])[0]
    expect(row.phone_normalized).toBe('01012345678')
    expect(row.marketing_consent).toBe(1)
    expect(row.consent_at).toBe('2026-01-01T00:00:00Z')
    // Turning consent off in the edit actually turns it off.
    const off = await call('PATCH', `/customers/${id}`, manager, {
      name: 'سارة محمد', phone: '01012345678', marketingConsent: false,
    })
    expect(off.data.marketingConsent).toBe(false)
    expect(query<any>(db, 'SELECT marketing_consent, consent_at FROM customers WHERE id=?', [id])[0]
      .consent_at).toBeNull()
    // Another customer's number is refused, not silently duplicated.
    const other = uuid()
    run(db, 'INSERT INTO customers(id,name,phone,phone_normalized) VALUES(?,?,?,?)',
      [other, 'منى', '01099998888', '01099998888'])
    const dup = await call('PATCH', `/customers/${id}`, manager, {
      name: 'سارة محمد', phone: '01099998888', marketingConsent: false,
    })
    expect(dup.status).toBe(409)
  })

  it('cashier cannot flip consent or pull the customer base', async () => {
    const { db } = await seedBasics()
    const id = uuid()
    run(db, `INSERT INTO customers(id,name,phone,phone_normalized,address,marketing_consent)
             VALUES(?,?,?,?,?,0)`, [id, 'عميلة', '01055554444', '01055554444', 'عنوان سري'])
    expect((await call('GET', '/customers', cashier)).data).toEqual([])
    const found = await call('GET', '/customers?q=عميلة', cashier)
    expect(found.data).toHaveLength(1)
    expect(found.data[0].address).toBeUndefined()
    expect(found.data[0].totalPurchases).toBeUndefined()
    const dup = await call('POST', '/customers', cashier, {
      name: 'عميلة', phone: '01055554444', marketingConsent: true,
    })
    expect(dup.data.duplicate).toBe(true)
    expect(query<any>(db, 'SELECT marketing_consent FROM customers WHERE id=?', [id])[0]
      .marketing_consent).toBe(0)
    expect((await call('GET', '/suppliers', cashier)).status).toBe(403)
  })

  it('name search returns only matches for cashier and manager', async () => {
    const { db } = await seedBasics()
    for (const [name, phone] of [['سارة أحمد', '01001110001'], ['منى خالد', '01001110002'], ['هبة سامي', '01001110003']]) {
      run(db, 'INSERT INTO customers(id,name,phone,phone_normalized) VALUES(?,?,?,?)',
        [uuid(), name, phone, phone])
    }
    const cashierFound = await call('GET', `/customers?q=${encodeURIComponent('سارة')}`, cashier)
    expect(cashierFound.data.map((c: any) => c.name)).toEqual(['سارة أحمد'])
    const managerFound = await call('GET', `/customers?q=${encodeURIComponent('منى')}`, manager)
    expect(managerFound.data.map((c: any) => c.name)).toEqual(['منى خالد'])
    const wild = await call('GET', '/customers?q=%25%25', cashier)
    expect(wild.data).toEqual([])
  })

  it('customer-asked groups Arabic variants; cashier sees no phones', async () => {
    await seedBasics()
    await call('POST', '/customer-requests', cashier,
      { query: 'بيجامة قطيفة', size: 'XL', customerName: 'سارة', customerPhone: '01001234567' })
    await call('POST', '/customer-requests', cashier,
      { query: 'بيجامه قطيفه', size: 'xl', customerName: 'منى', customerPhone: '01009998877' })
    await call('POST', '/customer-requests', cashier,
      { query: 'شراب أطفال ٨', customerPhone: '01007776655' })
    await call('POST', '/customer-requests', cashier,
      { query: 'شراب اطفال 8', customerPhone: '01007776655' })
    const mgr = await call('GET', '/customer-requests', manager)
    expect(mgr.data.items).toHaveLength(2)
    const group = mgr.data.items.find((i: any) => i.requests === 2 && i.customers.length === 2)
    expect(group).toBeTruthy()
    expect(group.customers.map((c: any) => c.phone).sort())
      .toEqual(['01001234567', '01009998877'])
    const cashierView = await call('GET', '/customer-requests', cashier)
    expect(cashierView.data.items).toHaveLength(2)
    for (const item of cashierView.data.items) expect(item.customers).toEqual([])
    expect(JSON.stringify(cashierView.data)).not.toContain('01001234567')
  })
})
