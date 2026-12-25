// Shared rich seed for the assistant 100-tests / 100-scenarios suites.
// Real Postgres (PGlite) + real handleRequest; data inserted directly so
// dates (today/yesterday/90 days ago, stale shift, stagnant stock) are exact.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { handleRequest } from '../app'
import type { Db } from '../db'

export interface OpsSeed {
  db: Db
  call: (method: string, p: string, body?: any, cookie?: string | false) =>
    Promise<{ status: number; data: any }>
  ask: (question: string) => Promise<{ status: number; data: any }>
  overview: () => Promise<{ status: number; data: any }>
  orgId: string; branchId: string; userId: string; shopCode: string
  whMen: string; whKids: string
  variant: Record<string, string>
  product: Record<string, string>
  customer: Record<string, string>
}

export async function setupOpsSeed(slug: string): Promise<OpsSeed> {
  const pg = new PGlite()
  const files = readdirSync(path.join(process.cwd(), 'db/migrations'))
    .filter((f) => f.endsWith('.sql')).sort()
  for (const f of files)
    await pg.exec(readFileSync(path.join(process.cwd(), 'db/migrations', f), 'utf8'))
  const db: Db = {
    async query(sql, params = []) {
      const res = await pg.query(sql, params as any[])
      return res.rows as any[]
    },
    async tx(fn) {
      await pg.exec('BEGIN')
      try { const out = await fn(db); await pg.exec('COMMIT'); return out }
      catch (e) { await pg.exec('ROLLBACK'); throw e }
    },
  }
  let cookie = ''
  const call = async (method: string, p: string, body?: any, useCookie: string | false = true as any) => {
    const c = useCookie === false ? '' : (typeof useCookie === 'string' ? useCookie : cookie)
    const res = await handleRequest(db, new Request(`http://test${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(c ? { cookie: c } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }))
    const setCookie = res.headers.get('set-cookie')
    if (setCookie && typeof useCookie !== 'string')
      cookie = setCookie.split(';')[0]
    return { status: res.status, data: await res.json().catch(() => null) }
  }
  const setup = await call('POST', '/api/auth/setup', {
    username: 'owner', pin: '135790', password: 'KayanTest2026',
    name: 'عبدالله', storeName: 'طيبه ستور', slug,
  }, false)
  if (setup.status !== 201) throw new Error(`setup ${setup.status} ${JSON.stringify(setup.data)}`)
  const [org] = await db.query('SELECT id, shop_code FROM organizations LIMIT 1')
  const [branch] = await db.query('SELECT id FROM branches LIMIT 1')
  const [user] = await db.query('SELECT id FROM users LIMIT 1')
  const orgId = org.id, branchId = branch.id, userId = user.id
  const cat = await call('POST', '/api/categories', { name: 'عام' })
  let categoryId = cat.data?.id
  if (!categoryId) {
    const [row] = await db.query(
      `INSERT INTO categories(name,organization_id) VALUES('عام',$1)
       ON CONFLICT DO NOTHING RETURNING id`, [orgId])
    categoryId = row?.id ?? (await db.query('SELECT id FROM categories LIMIT 1'))[0]?.id
  }
  if (!categoryId) throw new Error(`category seed failed: ${cat.status} ${JSON.stringify(cat.data)}`)

  const q = (sql: string, params: any[] = []) => db.query(sql, params)
  const one = async (sql: string, params: any[] = []) => (await q(sql, params))[0]

  // Warehouses: men's + children's, each its own capital (Abdullah's model).
  const whMen = (await one(
    `INSERT INTO warehouses(organization_id,branch_id,name,code,priority)
     VALUES($1,$2,'مخزن الرجالي','MEN',1) RETURNING id`, [orgId, branchId])).id
  const whKids = (await one(
    `INSERT INTO warehouses(organization_id,branch_id,name,code,priority)
     VALUES($1,$2,'مخزن الأطفال','KIDS',2) RETURNING id`, [orgId, branchId])).id

  const product: Record<string, string> = {}
  const variant: Record<string, string> = {}
  async function addProduct(key: string, name: string, opts: {
    size?: string; color?: string; qty: number; cost?: number; price?: number;
    min?: number; barcode?: string; stockedDaysAgo?: number; warehouse?: string;
  }) {
    const p = await one(
      `INSERT INTO products(name,category_id,organization_id) VALUES($1,$2,$3) RETURNING id`,
      [name, categoryId, orgId])
    product[key] = p.id
    const v = await one(
      `INSERT INTO product_variants(product_id,sku,barcode,size,color,cost_price,sell_price,min_quantity,organization_id,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()-($10||' days')::interval) RETURNING id`,
      [p.id, `SKU-${key}`, opts.barcode ?? null, opts.size ?? null, opts.color ?? null,
       opts.cost ?? 50, opts.price ?? 100, opts.min ?? 5, orgId, String(opts.stockedDaysAgo ?? 10)])
    variant[key] = v.id
    await q(
      `INSERT INTO branch_inventory(branch_id,variant_id,quantity,first_stocked_at)
       VALUES($1,$2,$3,now()-($4||' days')::interval)`,
      [branchId, v.id, opts.qty, String(opts.stockedDaysAgo ?? 10)])
    await q(
      `INSERT INTO warehouse_inventory(warehouse_id,variant_id,quantity,first_stocked_at)
       VALUES($1,$2,$3,now()-($4||' days')::interval)`,
      [opts.warehouse ?? whMen, v.id, Math.max(0, opts.qty), String(opts.stockedDaysAgo ?? 10)])
    return v.id
  }

  await addProduct('bra', 'براه حريمي عرض', { size: 'L', color: 'أحمر', qty: 24, barcode: '6221001', stockedDaysAgo: 80 })
  await addProduct('socks', 'شرابات أطفال', { qty: 100, cost: 20, price: 40, warehouse: whKids })
  await addProduct('pajama', 'بيجامة قطيفة', { qty: 3, min: 5 })
  await addProduct('stagnant', 'دفاية قديمة واقفة', { qty: 20, cost: 80, stockedDaysAgo: 120 })
  await addProduct('stagnant90', 'ترنج شتوي راكد', { qty: 10, cost: 60, stockedDaysAgo: 100 })
  await addProduct('fresh', 'صنف جديد لسه واصل', { qty: 10, stockedDaysAgo: 2 })
  await addProduct('negative', 'صنف سالب للمراجعة', { qty: -2 })
  await addProduct('fastZero', 'شراب سريع نفد', { qty: 0, cost: 15, price: 35, warehouse: whKids })
  await addProduct('longName', 'بيجامة حريمي قطيفة شتوي مقاس كبير بأكمام طويلة لون نبيتي غامق', { qty: 7 })

  // Stock movements for the bra: opening + purchases + return + transfer + count.
  const moves: [string, number, number][] = [
    ['OPENING_STOCK', 406, 80], ['PURCHASE', 192, 60], ['PURCHASE', 36, 40],
    ['PURCHASE_RETURN', -12, 35], ['TRANSFER_IN', 24, 20], ['TRANSFER_OUT', -24, 19],
    ['ADJUSTMENT', -2, 5], ['SALE', -10, 1],
  ]
  for (const [type, qty, days] of moves)
    await q(`INSERT INTO stock_movements(branch_id,variant_id,type,quantity,user_id,organization_id,created_at)
             VALUES($1,$2,$3,$4,$5,$6,now()-($7||' days')::interval)`,
      [branchId, variant.bra, type, qty, userId, orgId, String(days)])

  // Sales: today (Cairo), yesterday, 10 days ago, 40 days ago; split warehouses.
  let invoiceSeq = 0
  async function addSale(opts: {
    total: number; paid?: number; daysAgo?: number; cairoTime?: string;
    items?: { v: string; qty: number; total: number; wh?: string }[];
    customerId?: string; method?: string;
  }) {
    invoiceSeq++
    const when = opts.cairoTime
      ? `((now() AT TIME ZONE 'Africa/Cairo')::date + time '${opts.cairoTime}') AT TIME ZONE 'Africa/Cairo'`
      : `now()-(${'X'}||' days')::interval`
    const s = await one(
      `INSERT INTO sales(branch_id,invoice_no,user_id,customer_id,subtotal,total,paid,payment_method,status,organization_id,created_at)
       VALUES($1,$2,$3,$4,$5,$5,$6,$7,'completed',$8,${opts.cairoTime ? when : `now()-($9||' days')::interval`})
       RETURNING id`,
      opts.cairoTime
        ? [branchId, `INV-${invoiceSeq}`, userId, opts.customerId ?? null, opts.total,
           opts.paid ?? opts.total, opts.method ?? 'cash', orgId]
        : [branchId, `INV-${invoiceSeq}`, userId, opts.customerId ?? null, opts.total,
           opts.paid ?? opts.total, opts.method ?? 'cash', orgId, String(opts.daysAgo ?? 0)])
    for (const it of opts.items ?? [])
      await q(`INSERT INTO sale_items(sale_id,variant_id,quantity,unit_price,unit_cost,total,warehouse_id)
               VALUES($1,$2,$3,$4,10,$5,$6)`,
        [s.id, variant[it.v], it.qty, it.qty ? it.total / it.qty : 0, it.total, it.wh ?? whMen])
    return s.id
  }
  const saleToday = await addSale({ total: 1000, paid: 800, cairoTime: '10:00',
    items: [{ v: 'bra', qty: 10, total: 600, wh: whMen }, { v: 'socks', qty: 10, total: 400, wh: whKids }] })
  const saleLate = await addSale({ total: 500, cairoTime: '23:59', items: [{ v: 'pajama', qty: 5, total: 500 }] })
  await addSale({ total: 700, daysAgo: 1, items: [{ v: 'bra', qty: 7, total: 700 }] })
  await addSale({ total: 300, daysAgo: 10, items: [{ v: 'socks', qty: 10, total: 300, wh: whKids }] })
  await addSale({ total: 900, daysAgo: 40, items: [{ v: 'bra', qty: 9, total: 900 }] })
  // Fast seller that ran out: 60 sold in last 30 days, zero stock.
  await addSale({ total: 2100, daysAgo: 3, items: [{ v: 'fastZero', qty: 60, total: 2100, wh: whKids }] })
  // Return today against today's sale: net sales must drop by 200.
  const ret = await one(
    `INSERT INTO sale_returns(branch_id,return_no,sale_id,user_id,total,refund_method,status,organization_id,created_at)
     VALUES($1,'RET-1',$2,$3,200,'cash','completed',$4,now()) RETURNING id`,
    [branchId, saleToday, userId, orgId])
  const [saleItem] = await q('SELECT id FROM sale_items WHERE sale_id=$1 LIMIT 1', [saleToday])
  await q(`INSERT INTO sale_return_items(sale_return_id,sale_item_id,variant_id,quantity,unit_price,total)
           VALUES($1,$2,$3,2,100,200)`, [ret.id, saleItem.id, variant.bra])

  // Expenses + payment split for profit/expenses/payment questions.
  await q(`INSERT INTO expenses(branch_id,category,amount,user_id,organization_id,created_at)
           VALUES($1,'كهرباء',150,$2,$3,now()),($1,'مواصلات',50,$2,$3,now()),
                 ($1,'إيجار',999,$2,$3,now()-interval '1 day')`,
    [branchId, userId, orgId])
  await q(`INSERT INTO sale_payments(organization_id,branch_id,sale_id,method,amount)
           VALUES($1,$2,$3,'cash',600),($1,$2,$3,'card',200),($1,$2,$4,'cash',500)`,
    [orgId, branchId, saleToday, saleLate])

  // Customers: debtor, partial payer (balance already net), absent consent,
  // absent NO consent, debtor without phone, invalid phone.
  const customer: Record<string, string> = {}
  async function addCustomer(key: string, name: string, phone: string | null,
    balance: number, consent = false) {
    const c = await one(
      `INSERT INTO customers(name,phone,balance,marketing_consent,organization_id)
       VALUES($1,$2,$3,$4,$5) RETURNING id`, [name, phone, balance, consent, orgId])
    customer[key] = c.id
    return c.id
  }
  await addCustomer('debtor', 'أم يوسف', '01004445556', 750)
  await addCustomer('partial', 'حاج محمود', '+20 100 777 8899', 250)
  await addCustomer('absentOk', 'سارة الغايبة', '01112223334', 0, true)
  await addCustomer('absentNo', 'منى من غير موافقة', '01223334445', 0, false)
  await addCustomer('noPhone', 'عميل من غير رقم', null, 300)
  await addCustomer('badPhone', 'رقم ناقص', '0100', 100)
  // Absent customers last bought 60 days ago.
  await addSale({ total: 100, daysAgo: 60, customerId: customer.absentOk, items: [{ v: 'socks', qty: 2, total: 100, wh: whKids }] })
  await addSale({ total: 100, daysAgo: 60, customerId: customer.absentNo, items: [{ v: 'socks', qty: 2, total: 100, wh: whKids }] })

  // Suppliers: owed + advance (negative, must be excluded).
  const supplier = await one(
    `INSERT INTO suppliers(name,phone,balance,organization_id)
     VALUES('مورد البراه','01001112223',5000,$1) RETURNING id`, [orgId])
  await q(`INSERT INTO suppliers(name,phone,balance,organization_id)
           VALUES('مورد دفعة مقدمة','01001112224',-1000,$1)`, [orgId])
  // Purchase history gives reorder rows a supplier to order from.
  const purchase = await one(
    `INSERT INTO purchases(branch_id,invoice_no,supplier_id,user_id,subtotal,total,paid,status,organization_id)
     VALUES($1,'PUR-1',$2,$3,1000,1000,1000,'completed',$4) RETURNING id`,
    [branchId, supplier.id, userId, orgId])
  await q(`INSERT INTO purchase_items(purchase_id,variant_id,quantity,unit_cost,total)
           VALUES($1,$2,120,15,1000),($1,$3,24,50,1000)`,
    [purchase.id, variant.fastZero, variant.bra])

  // Customer requests: arrived item, not-arrived item, size-specific.
  await q(`INSERT INTO customer_requests(branch_id,organization_id,query,size,customer_name,customer_phone,status)
           VALUES($1,$2,'براه حريمي','L','أم يوسف','01004445556','open'),
                 ($1,$2,'صنف مش موجود خالص',NULL,'زبون تاني','01005556667','open'),
                 ($1,$2,'بيجامة قطيفة','XL','زبونة المقاس','01006667778','open')`,
    [branchId, orgId])

  // Online orders: new + confirmed + cancelled (cancelled excluded).
  await q(`INSERT INTO online_orders(organization_id,branch_id,order_no,status,customer_name,customer_phone,total,subtotal)
           VALUES($1,$2,'ORD-1','new','عميلة المتجر','01007778889',450,450),
                  ($1,$2,'ORD-2','confirmed','عميل تاني','01008889990',200,200),
                  ($1,$2,'ORD-3','cancelled','ملغي','01009990001',999,999)`,
    [orgId, branchId])

  // Stale open shift (>16h) for the owner.
  await q(`INSERT INTO register_sessions(branch_id,user_id,opened_at,status,organization_id)
           VALUES($1,$2,now()-interval '20 hours','open',$3)`, [branchId, userId, orgId])

  return {
    db, call, orgId, branchId, userId, shopCode: org.shop_code, whMen, whKids, variant, product, customer,
    ask: (question: string) => call('POST', '/api/ops-agent/ask', { question }),
    overview: () => call('GET', '/api/ops-agent/overview'),
  }
}
