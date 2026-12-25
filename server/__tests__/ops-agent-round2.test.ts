// Assistant round 2: profit / expenses / top / payment split / returns /
// product sales / overview extras / anomaly alerts.
import { describe, it, expect, beforeAll } from 'vitest'
import { setupOpsSeed, type OpsSeed } from './ops-seed'
import { translateOpsQuestion } from '../../src/lib/ops-agent-translator'

let s: OpsSeed
beforeAll(async () => { s = await setupOpsSeed('ops-round2') }, 90000)

describe('round2 translator', () => {
  it('R01 مصروفات', () => expect(translateOpsQuestion('مصروفات النهارده كام؟').tool).toBe('expenses'))
  it('R02 مكسب', () => expect(translateOpsQuestion('كسبنا كام آخر 30 يوم؟').tool).toBe('profit'))
  it('R03 أكتر صنف', () => expect(translateOpsQuestion('إيه أكتر صنف بيتباع؟').tool).toBe('top_products'))
  it('R04 كاش وفيزا', () => expect(translateOpsQuestion('الكاش والفيزا كام النهارده؟').tool).toBe('payment_split'))
  it('R05 مرتجعات', () => expect(translateOpsQuestion('مرتجعات آخر 7 أيام؟').tool).toBe('returns_summary'))
  it('R06 صنف باع كام', () => expect(translateOpsQuestion('البراه باع كام النهارده؟').tool).toBe('product_sales'))
  it('R07 بيعنا كام تفضل مبيعات', () => expect(translateOpsQuestion('بيعنا كام النهارده؟').tool).toBe('sales_summary'))
  it('R08 سؤالين مكسب ومصروفات توضيح', () =>
    expect(translateOpsQuestion('المكسب كام والمصروفات كام؟').confidence).toBeLessThan(0.5))
})

describe('round2 server answers', () => {
  it('R09 مصروفات النهارده 200 بس من غير إيجار امبارح', async () => {
    const r = await s.ask('مصروفات النهارده كام؟')
    expect(r.data.tool).toBe('expenses')
    expect(r.data.answer).toContain('200')
    expect(r.data.rows.some((x: any) => x.label === 'كهرباء')).toBe(true)
  })
  it('R10 مكسب النهارده بهامش وصافي بعد المصروفات', async () => {
    const r = await s.ask('كسبنا كام النهارده؟')
    expect(r.data.tool).toBe('profit')
    // revenue net 1500-200=1300; gross items: (600-100)+(400-100)+(500-50)=1250
    // minus return gross 2*(100-10)=180 => 1070; margin 82.3%; net 1070-200=870
    expect(r.data.answer).toContain('1070')
    expect(r.data.answer).toContain('870')
  })
  it('R11 الأكثر مبيعًا آخر 30 يوم شراب سريع 60', async () => {
    const r = await s.ask('إيه أكتر صنف بيتباع آخر 30 يوم؟')
    expect(r.data.tool).toBe('top_products')
    expect(r.data.rows[0].label).toContain('شراب سريع')
    expect(r.data.rows[0].value).toContain('60')
  })
  it('R12 تحصيل كاش 1100 وفيزا 200 النهارده', async () => {
    const r = await s.ask('الكاش والفيزا كام النهارده؟')
    expect(r.data.tool).toBe('payment_split')
    expect(r.data.answer).toContain('1100')
    expect(r.data.answer).toContain('200')
  })
  it('R13 مرتجعات النهارده 200 والبراه رجع 2', async () => {
    const r = await s.ask('مرتجعات النهارده؟')
    expect(r.data.tool).toBe('returns_summary')
    expect(r.data.answer).toContain('200')
    expect(r.data.rows[0].value).toContain('2')
  })
  it('R14 البراه باع النهارده صافي 8 بعد مرتجع 2', async () => {
    const r = await s.ask('براه حريمي عرض باع كام النهارده؟')
    expect(r.data.tool).toBe('product_sales')
    expect(r.data.answer).toContain('8 قطعة')
  })
  it('R15 نظرة عامة فيها مقارنة وتحصيل ومصروفات وأكتر صنف', async () => {
    const r = await s.overview()
    expect(r.data.today.expenses).toBe(200)
    expect(r.data.today.cash).toBe(1100)
    expect(r.data.today.card).toBe(200)
    expect(r.data.today.topProduct.qty).toBeGreaterThan(0)
    expect(typeof r.data.today.comparisonPct).toBe('number')
  })
  it('R16 تنبيه بيع تحت التكلفة وخصم كبير', async () => {
    const [sale] = await s.db.query(
      `INSERT INTO sales(branch_id,invoice_no,user_id,subtotal,discount,total,paid,payment_method,status,organization_id)
       VALUES($1,'INV-ANOM',$2,1000,400,600,600,'cash','completed',$3) RETURNING id`,
      [s.branchId, s.userId, s.orgId])
    await s.db.query(
      `INSERT INTO sale_items(sale_id,variant_id,quantity,unit_price,unit_cost,total)
       VALUES($1,$2,1,5,50,5)`, [sale.id, s.variant.bra])
    const r = await s.overview()
    expect(r.data.anomalies.belowCost).toBeGreaterThanOrEqual(1)
    expect(r.data.anomalies.bigDiscount).toBeGreaterThanOrEqual(1)
    expect(r.data.alerts.some((a: any) => a.title.includes('تحت التكلفة'))).toBe(true)
  })
  it('R17 مسودة إعادة شراء من المساعد تنشأ مرة واحدة', async () => {
    const ov = await s.overview()
    const group = ov.data.reorder.filter((x: any) => x.supplierId)
    expect(group.length).toBeGreaterThan(0)
    const body = {
      supplierId: group[0].supplierId,
      idempotencyKey: `ops-${group[0].supplierId}-test`,
      items: group.map((x: any) => ({ variantId: x.variantId, quantity: (x.suggestedDozens || 1) * 12 })),
    }
    const a = await s.call('POST', '/api/intelligence/reorder-draft', body)
    const b = await s.call('POST', '/api/intelligence/reorder-draft', body)
    expect(a.status).toBeLessThan(300)
    expect(b.data.duplicate).toBe(true)
  })
})
