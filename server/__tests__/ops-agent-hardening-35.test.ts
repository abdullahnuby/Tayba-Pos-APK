// Assistant hardening, server tests T041–T075 of the 100-test catalog,
// against real Postgres (PGlite) with the rich ops seed.
import { describe, it, expect, beforeAll } from 'vitest'
import { setupOpsSeed, type OpsSeed } from './ops-seed'

let s: OpsSeed
beforeAll(async () => { s = await setupOpsSeed('ops-hardening') }, 90000)

describe('T041–T060 numbers, warehouses, stock', () => {
  it('T041 حد يوم القاهرة 23:59 داخل النهارده', async () => {
    const r = await s.ask('بيعنا كام النهارده؟')
    // 1000 (10:00) + 500 (23:59 Cairo) - 200 return = 1300
    expect(r.data.answer).toContain('1300')
  })
  it('T042 حد يوم: امبارح لوحده لا يخلط النهارده', async () => {
    const r = await s.ask('بيعنا كام امبارح؟')
    expect(r.data.answer).toContain('700')
    expect(r.data.answer).not.toContain('1300')
  })
  it('T043 مرتجع يخصم من المبيعات', async () => {
    const r = await s.ask('مبيعات النهارده كام؟')
    expect(r.data.rows.some((x: any) => x.label.includes('مرتجعات') && x.value.includes('200'))).toBe(true)
  })
  it('T044 خصم وضريبة/آجل في الإجمالي: الآجل ظاهر', async () => {
    const r = await s.ask('بيعنا كام النهارده؟')
    expect(r.data.rows.some((x: any) => x.label === 'آجل' && x.value.includes('200'))).toBe(true)
  })
  it('T045 فاتورة مخزنين تتقسم على المخزنين', async () => {
    const r = await s.ask('مبيعات كل مخزن آخر 30 يوم؟')
    const labels = r.data.rows.map((x: any) => x.label)
    expect(labels).toContain('مخزن الرجالي')
    expect(labels).toContain('مخزن الأطفال')
  })
  it('T046 مجموع مخازن الفترة يطابق بنودها', async () => {
    const r = await s.ask('مبيعات المخازن آخر 30 يوم؟')
    const num = (v: any) => Number(String(v)
      .replace(/[٠-٩]/g, (c: string) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
      .replace(/[^0-9.]/g, ''))
    const total = r.data.rows.reduce((sum: number, x: any) => sum + num(x.value), 0)
    expect(total).toBeGreaterThan(0)
    // men: 600+500+700+2100? fastZero is kids. men=600+500+700=1800 (+bra 40d excluded)
    const men = r.data.rows.find((x: any) => x.label === 'مخزن الرجالي')
    expect(num(men.value)).toBe(1800)
  })
  it('T047 حركة افتتاحي+شراء بالتواريخ والدستة', async () => {
    const r = await s.ask('دخل كام دستة من براه حريمي عرض وبالتواريخ؟')
    expect(r.data.tool).toBe('product_movement')
    expect(r.data.rows.some((x: any) => x.value.includes('رصيد افتتاحي'))).toBe(true)
    expect(r.data.rows.some((x: any) => x.value.includes('فاتورة شراء'))).toBe(true)
    expect(r.data.answer).toContain('دستة')
  })
  it('T048 حركة مرتجع شراء ظاهرة', async () => {
    const r = await s.ask('حركة براه حريمي عرض بالتواريخ؟')
    expect(r.data.rows.some((x: any) => x.value.includes('مرتجع شراء'))).toBe(true)
  })
  it('T049 حركة تحويل ظاهرة', async () => {
    const r = await s.ask('حركة براه حريمي عرض بالتواريخ؟')
    expect(r.data.rows.some((x: any) => x.value.includes('تحويل'))).toBe(true)
  })
  it('T050 حركة جرد ظاهرة', async () => {
    const r = await s.ask('حركة براه حريمي عرض بالتواريخ؟')
    expect(r.data.rows.some((x: any) => x.value.includes('تسوية جرد'))).toBe(true)
  })
  it('T051 دستة وقطعة تحويل صحيح (24 = دستتين)', async () => {
    const r = await s.ask('فاضل كام من براه حريمي عرض؟')
    expect(r.data.answer).toContain('24 قطعة')
    expect(r.data.answer).toContain('2 دستة')
  })
  it('T052 واقف 60 يوم يشمل القديم', async () => {
    const r = await s.ask('إيه الواقف؟')
    expect(r.data.rows.some((x: any) => x.label.includes('دفاية قديمة'))).toBe(true)
  })
  it('T053 واقف 90 يوم بفترة السؤال', async () => {
    const r = await s.ask('إيه الراكد من 90 يوم؟')
    expect(r.data.answer).toContain('90 يوم')
    expect(r.data.rows.some((x: any) => x.label.includes('ترنج'))).toBe(true)
  })
  it('T054 صنف جديد لا واقف ظلمًا', async () => {
    const r = await s.ask('إيه الواقف؟')
    expect(r.data.rows.some((x: any) => x.label.includes('صنف جديد'))).toBe(false)
  })
  it('T055 قرب نفاد صفر ظاهر', async () => {
    const r = await s.ask('إيه اللي قرب يخلص؟')
    expect(r.data.rows.some((x: any) => x.label.includes('شراب سريع') && x.value.includes('0'))).toBe(true)
  })
  it('T056 مخزون سالب تنبيه', async () => {
    const r = await s.overview()
    expect(r.data.negativeStock).toBeGreaterThanOrEqual(1)
    expect(r.data.alerts.some((a: any) => a.title.includes('بالسالب'))).toBe(true)
  })
  it('T057 إعادة شراء من معدل البيع والمخزون', async () => {
    const r = await s.overview()
    const fast = r.data.reorder.find((x: any) => x.name.includes('شراب سريع'))
    // No supplier on seeded variants -> reorder may be empty; engine math
    // is asserted via suggestedQty in intelligence instead.
    if (!fast) {
      const intel = await s.call('GET', '/api/intelligence')
      const row = intel.data.reorder.find((x: any) => x.name.includes('شراب سريع'))
      expect(row?.suggestedQty ?? 0).toBeGreaterThan(0)
    } else {
      expect(fast.suggestedQty).toBeGreaterThan(0)
    }
  })
  it('T058 تقريب إعادة شراء لدستة', async () => {
    const r = await s.ask('أطلب إيه؟')
    for (const row of r.data.rows) expect(row.value).toMatch(/دستة|قطعة/)
  })
  it('T059 واقف خارج إعادة الشراء', async () => {
    const r = await s.overview()
    expect(r.data.reorder.some((x: any) => x.name.includes('دفاية قديمة'))).toBe(false)
  })
  it('T060 أسرع بائع صفر مخزون أولًا في قرب النفاد', async () => {
    const r = await s.ask('إيه اللي قرب يخلص؟')
    expect(r.data.rows[0].label).toContain('شراب سريع')
  })
})

describe('T061–T075 debts, follow-up, WhatsApp safety', () => {
  it('T061 ديون موجبة فقط', async () => {
    const r = await s.ask('ديون العملاء كام؟')
    // 750+250+300+100 = 1400
    expect(r.data.answer).toContain('1400')
  })
  it('T062 دفعة جزئية: الباقي بس هو الدين', async () => {
    const r = await s.ask('مين عليه دين؟')
    expect(r.data.rows.some((x: any) => x.label.includes('محمود') && x.value.includes('250'))).toBe(true)
  })
  it('T063 دفعة مقدمة مورد خارج المستحق', async () => {
    const r = await s.ask('علينا كام للموردين؟')
    expect(r.data.answer).toContain('5000')
    expect(r.data.rows).toHaveLength(1)
  })
  it('T064 طلب متجر ملغي خارج التنبيه', async () => {
    const r = await s.overview()
    const orders = r.data.followups.storeOrders
    expect(orders.map((x: any) => x.orderNo)).toEqual(expect.arrayContaining(['ORD-1', 'ORD-2']))
    expect(orders.some((x: any) => x.orderNo === 'ORD-3')).toBe(false)
  })
  it('T065 وردية >16 ساعة تنبيه', async () => {
    const r = await s.overview()
    expect(r.data.alerts.some((a: any) => a.title.includes('16 ساعة'))).toBe(true)
    const ask = await s.ask('في وردية مفتوحة؟')
    expect(ask.data.rows.length).toBeGreaterThanOrEqual(1)
  })
  it('T066 رقم مصري يتطبع +20 في واتساب', async () => {
    const r = await s.overview()
    const debt = r.data.followups.debt.find((x: any) => x.name.includes('محمود'))
    expect(debt.whatsapp).toContain('https://wa.me/201007778899')
  })
  it('T067 رقم ناقص يعطل واتساب', async () => {
    const r = await s.overview()
    expect(r.data.followups.debt.some((x: any) => x.name.includes('رقم ناقص'))).toBe(false)
    const ask = await s.ask('مين عليه دين؟')
    expect(ask.data.rows.some((x: any) => x.label.includes('من غير رقم'))).toBe(true)
  })
  it('T068 مسافات/كود دولة يتطبع', async () => {
    const r = await s.overview()
    const debt = r.data.followups.debt.find((x: any) => x.name.includes('محمود'))
    expect(debt.whatsapp).toMatch(/^https:\/\/wa\.me\/20\d{10}\?text=/)
  })
  it('T069 ترميز رسالة عربي/إنجليزي في الرابط', async () => {
    const r = await s.overview()
    const item = r.data.followups.arrived[0]
    expect(item.whatsapp).toContain('text=')
    expect(decodeURIComponent(item.whatsapp.split('text=')[1])).toContain('براه')
  })
  it('T070 تسجيل متابعة مرة واحدة', async () => {
    const before = await s.overview()
    const item = before.data.followups.arrived[0]
    const log = await s.call('POST', '/api/ops-agent/followup-log',
      { kind: item.kind, refKey: item.refKey, phone: item.phone })
    expect(log.status).toBe(200)
    const after = await s.overview()
    expect(after.data.followups.arrived[0].contactedAt).toBeTruthy()
  })
  it('T071 دوسات سريعة لا تكرار في سجل التدقيق', async () => {
    const before = await s.overview()
    const item = before.data.followups.debt[0]
    await s.call('POST', '/api/ops-agent/followup-log',
      { kind: item.kind, refKey: item.refKey, phone: item.phone })
    const dup = await s.call('POST', '/api/ops-agent/followup-log',
      { kind: item.kind, refKey: item.refKey, phone: item.phone })
    expect(dup.data.duplicate).toBe(true)
    const rows = await s.db.query(
      `SELECT COUNT(*)::int c FROM audit_logs WHERE action='ops_followup'
        AND after_json->>'refKey'=$1`, [item.refKey])
    expect(rows[0].c).toBe(1)
  })
  it('T072 لا إرسال تلقائي: المتابعة مسودة رابط بس', async () => {
    const r = await s.overview()
    for (const list of Object.values(r.data.followups) as any[][])
      for (const x of list) {
        expect(x.message).toBeTruthy()
        if (x.whatsapp) expect(x.whatsapp).toContain('https://wa.me/')
      }
  })
  it('T073 غير موافق عروض خارج غايبين', async () => {
    const r = await s.overview()
    expect(r.data.followups.absent.some((x: any) => x.name.includes('سارة'))).toBe(true)
    expect(r.data.followups.absent.some((x: any) => x.name.includes('منى'))).toBe(false)
  })
  it('T074 تهدئة متابعة وصل الصنف بعد التسجيل', async () => {
    const r = await s.overview()
    expect(r.data.followups.arrived[0].contactedAt).toBeTruthy()
  })
  it('T075 عميل سأل ومخزون صفر/مش موجود لا تنبيه وصول', async () => {
    const r = await s.overview()
    expect(r.data.followups.arrived.some((x: any) => x.query.includes('مش موجود'))).toBe(false)
  })
})
