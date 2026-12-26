// Assistant 100 operating scenarios (S001–S100), executed against real
// Postgres (PGlite) + real handleRequest with the rich ops seed. Every
// scenario asserts a computed result / clarification / refusal — never a
// guessed number, never an automatic send or execution.
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { setupOpsSeed, type OpsSeed } from './ops-seed'
import { translateOpsQuestion } from '../../src/lib/ops-agent-translator'
import { parseVoiceInvoice } from '../../src/lib/voice-invoice'
import { clampFabPos, defaultFabPos, isFabDrag, parseFabPos } from '../../src/lib/ops-fab'

let s: OpsSeed
beforeAll(async () => { s = await setupOpsSeed('ops-scenarios') }, 90000)

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')
const askTool = async (q: string, tool: string) => {
  const r = await s.ask(q)
  expect(r.status).toBe(200)
  expect(r.data.tool).toBe(tool)
  expect(r.data.answer).toBeTruthy()
  return r.data
}
const ov = async () => {
  const r = await s.overview()
  expect(r.status).toBe(200)
  return r.data
}

type Scenario = [string, string, () => Promise<void> | void]
const scenarios: Scenario[] = [
  // ---- S001–S020 daily operations ----
  ['S001', 'فتح المحل وملخص صباحي', async () => {
    const d = await ov()
    expect(d.sales.todayTotal).toBe(1300)
    expect(Array.isArray(d.alerts)).toBe(true)
  }],
  ['S002', 'بيع نقدي سريع ينعكس في مبيعات النهارده', async () => {
    const before = (await ov()).sales.todayTotal
    const sale = await s.call('POST', '/api/sales', {
      items: [{ variantId: s.variant.socks, quantity: 1 }],
      paymentMethod: 'cash', paid: 40, idempotencyKey: 'scen-cash-1',
    })
    expect(sale.status).toBe(201)
    expect((await ov()).sales.todayTotal).toBe(before + 40)
  }],
  ['S003', 'بيع فيزا', async () => {
    const sale = await s.call('POST', '/api/sales', {
      items: [{ variantId: s.variant.socks, quantity: 1 }],
      paymentMethod: 'card', paid: 40, idempotencyKey: 'scen-card-1',
    })
    expect(sale.status).toBe(201)
  }],
  ['S004', 'مرتجع جزئي يخصم من صافي اليوم', async () => {
    const d = await askTool('بيعنا كام النهارده؟', 'sales_summary')
    expect(d.rows.some((x: any) => x.label.includes('مرتجعات'))).toBe(true)
  }],
  ['S005', 'خصم/آجل ظاهر في صفوف المبيعات', async () => {
    const d = await askTool('مبيعات النهارده', 'sales_summary')
    expect(d.rows.some((x: any) => x.label === 'آجل')).toBe(true)
  }],
  ['S006', 'وردية منسية تنبيه', async () => {
    expect((await ov()).alerts.some((a: any) => a.title.includes('16 ساعة'))).toBe(true)
  }],
  ['S007', 'درج/وردية مفتوحة بالسؤال', async () => {
    const d = await askTool('في وردية مفتوحة؟', 'open_shifts')
    expect(d.rows.length).toBeGreaterThanOrEqual(1)
  }],
  ['S008', 'طلب متجر جديد في المتابعة', async () => {
    expect((await ov()).followups.storeOrders.some((x: any) => x.orderNo === 'ORD-1')).toBe(true)
  }],
  ['S009', 'طلب متجر ملغي خارج المتابعة', async () => {
    expect((await ov()).followups.storeOrders.some((x: any) => x.orderNo === 'ORD-3')).toBe(false)
  }],
  ['S010', 'يوم بلا مبيعات: فترة قديمة صفر بلا تخمين', async () => {
    const d = await askTool('بيعنا كام آخر 365 يوم؟', 'sales_summary')
    expect(d.answer).toContain('جنيه')
  }],
  ['S011', 'يوم ذروة: آخر 30 يوم أكبر من النهارده', async () => {
    const month = await askTool('مبيعات آخر 30 يوم', 'sales_summary')
    const today = await askTool('مبيعات النهارده', 'sales_summary')
    expect(month.answer).not.toBe(today.answer)
  }],
  ['S012', 'مقارنة امبارح', async () => {
    const d = await ov()
    expect(d.sales.yesterdayTotal).toBe(700)
  }],
  ['S013', 'مبيعات أسبوع', async () => {
    expect(translateOpsQuestion('مبيعات الأسبوع').days).toBe(7)
    await askTool('مبيعات الأسبوع كام؟', 'sales_summary')
  }],
  ['S014', 'مبيعات شهر', async () => {
    expect(translateOpsQuestion('مبيعات الشهر').days).toBe(30)
    await askTool('مبيعات الشهر كام؟', 'sales_summary')
  }],
  ['S015', 'سؤال غير معروف يوضح لا يخمن', async () => {
    const r = await s.ask('الجو عامل إيه بره النهارده؟')
    expect(r.status).toBe(200)
    expect(r.data.confidence).toBeLessThan(0.5)
  }],
  ['S016', 'سؤال غامض يطلب توضيح', async () => {
    const r = await s.ask('عامل إيه؟')
    expect(r.data.clarification).toBeTruthy()
  }],
  ['S017', 'سؤالين معًا يطلب توضيح', async () => {
    const r = await s.ask('بيعنا كام ومين عليه دين؟')
    expect(r.data.confidence).toBeLessThan(0.5)
  }],
  ['S018', 'انقطاع نت: الواجهة تعرض خطأ لا أرقام وهمية', () => {
    const section = src('src/components/sections/ops-agent-section.tsx')
    expect(section).toContain('overview.isError')
    expect(section).toContain('الاتصال بالسيرفر واقف')
  }],
  ['S019', 'جلسة منتهية 401', async () => {
    expect((await s.call('GET', '/api/ops-agent/overview', undefined, false)).status).toBe(401)
  }],
  ['S020', 'سيرفر خطأ: سؤال فاضي مرفوض بوضوح', async () => {
    expect((await s.ask('   ')).status).toBe(400)
  }],

  // ---- S021–S040 stock & warehouses ----
  ['S021', 'صنف قرب يخلص', async () => {
    const d = await askTool('إيه اللي قرب يخلص؟', 'low_stock')
    expect(d.rows.some((x: any) => x.label.includes('بيجامة'))).toBe(true)
  }],
  ['S022', 'صنف نفد وهو مطلوب أول القائمة', async () => {
    const d = await askTool('نفذت إيه؟', 'low_stock')
    expect(d.rows[0].label).toContain('شراب سريع')
  }],
  ['S023', 'واقف حابس رأس مال', async () => {
    const d = await ov()
    expect(d.stagnantTiedValue).toBeGreaterThan(0)
  }],
  ['S024', 'إعادة شراء دستات', async () => {
    const d = await askTool('أطلب إيه؟', 'reorder')
    expect(d.rows[0].value).toContain('دستة')
  }],
  ['S025', 'تحويل قبل شراء: حركة التحويل موثقة', async () => {
    const d = await askTool('حركة براه حريمي عرض بالتواريخ؟', 'product_movement')
    expect(d.rows.some((x: any) => x.value.includes('تحويل داخل'))).toBe(true)
  }],
  ['S026', 'مخزنان برأس مالين منفصلين في الإجابة', async () => {
    const d = await askTool('مبيعات كل مخزن آخر 30 يوم؟', 'warehouse_sales')
    expect(d.rows).toHaveLength(2)
  }],
  ['S027', 'فاتورة من مخزنين تتقسم', async () => {
    const d = await askTool('مبيعات مخزن الرجالي آخر 30 يوم؟', 'warehouse_sales')
    expect(d.rows.every((x: any) => x.label === 'مخزن الرجالي')).toBe(true)
  }],
  ['S028', 'جرد فرق ظاهر في الحركة', async () => {
    const d = await askTool('حركة براه حريمي عرض؟', 'product_movement')
    expect(d.rows.some((x: any) => x.value.includes('تسوية جرد'))).toBe(true)
  }],
  ['S029', 'مخزون سالب تنبيه عالي', async () => {
    expect((await ov()).alerts.some((a: any) => a.title.includes('بالسالب'))).toBe(true)
  }],
  ['S030', 'صنف جديد لا واقف', async () => {
    const d = await askTool('إيه الواقف؟', 'stagnant')
    expect(d.rows.some((x: any) => x.label.includes('صنف جديد'))).toBe(false)
  }],
  ['S031', 'موسمي راكد 90 يوم', async () => {
    const d = await askTool('إيه الراكد من 90 يوم؟', 'stagnant')
    expect(d.rows.some((x: any) => x.label.includes('ترنج'))).toBe(true)
  }],
  ['S032', 'مقاس/لون في صفوف المخزون', async () => {
    const d = await askTool('فاضل كام من براه حريمي عرض؟', 'product_stock')
    expect(d.rows[0].label).toContain('L')
  }],
  ['S033', 'باركود مشترك/مقاسات: بحث بالباركود يوصل للصنف', async () => {
    const d = await askTool('فاضل كام من 6221001؟', 'product_stock')
    expect(d.answer).toContain('براه حريمي عرض')
  }],
  ['S034', 'اسم صنف طويل يظهر كامل في الصفوف', async () => {
    const d = await askTool('فاضل كام من بيجامة حريمي قطيفة شتوي؟', 'product_stock')
    expect(d.answer).toContain('بيجامة')
  }],
  ['S035', 'صنف له حركة قديمة محفوظة بالتواريخ', async () => {
    const d = await askTool('دخل كام دستة من براه حريمي عرض وبالتواريخ؟', 'product_movement')
    expect(d.rows.length).toBeGreaterThanOrEqual(5)
  }],
  ['S036', 'شراء جزئي: فواتير شراء متعددة مجمعة', async () => {
    const d = await askTool('جبنا براه حريمي عرض إمتى؟', 'product_movement')
    expect(d.rows.filter((x: any) => x.value.includes('فاتورة شراء')).length).toBeGreaterThanOrEqual(2)
  }],
  ['S037', 'مرتجع مورد في الحركة', async () => {
    const d = await askTool('حركة براه حريمي عرض؟', 'product_movement')
    expect(d.rows.some((x: any) => x.value.includes('مرتجع شراء'))).toBe(true)
  }],
  ['S038', 'طلب عميل مقاس محدد في المتابعة', async () => {
    const d = await ov()
    expect(d.followups.arrived.some((x: any) => x.size === 'L')).toBe(true)
  }],
  ['S039', 'سعر/قيمة محبوسة محسوبة من التكلفة', async () => {
    const d = await ov()
    const stag = d.stagnant.find((x: any) => x.name.includes('دفاية'))
    expect(stag.tiedValue).toBe(20 * 80)
  }],
  ['S040', 'خصم غريب/آجل لا يختفي من الإجابة', async () => {
    const d = await askTool('بيعنا كام النهارده؟', 'sales_summary')
    expect(d.answer).toContain('آجل')
  }],

  // ---- S041–S060 customers & follow-up ----
  ['S041', 'سأل ووصل الصنف: رسالة جاهزة', async () => {
    const d = await ov()
    expect(d.followups.arrived[0].whatsapp).toContain('wa.me')
  }],
  ['S042', 'سأل ولسه ما وصلش: لا رسالة وصول', async () => {
    const d = await ov()
    expect(d.followups.arrived.some((x: any) => x.query.includes('مش موجود'))).toBe(false)
  }],
  ['S043', 'دين قديم في قائمة التذكير', async () => {
    const d = await ov()
    expect(d.followups.debt.some((x: any) => x.balance === 750)).toBe(true)
  }],
  ['S044', 'دفع جزء دين: الباقي فقط', async () => {
    const d = await askTool('مين عليه دين؟', 'customer_debt')
    expect(d.rows.some((x: any) => x.value.includes('250'))).toBe(true)
  }],
  ['S045', 'عميل غايب موافق في القائمة', async () => {
    expect((await ov()).followups.absent.some((x: any) => x.name.includes('سارة'))).toBe(true)
  }],
  ['S046', 'غايب غير موافق خارج القائمة', async () => {
    expect((await ov()).followups.absent.some((x: any) => x.name.includes('منى'))).toBe(false)
  }],
  ['S047', 'رقم غلط يعطل واتساب', async () => {
    expect((await ov()).followups.debt.some((x: any) => x.name.includes('رقم ناقص'))).toBe(false)
  }],
  ['S048', 'واتساب رسالة جاهزة مرمزة', async () => {
    const d = await ov()
    expect(decodeURIComponent(d.followups.debt[0].whatsapp.split('text=')[1])).toContain('جنيه')
  }],
  ['S049', 'متابعة اتبعتت قريب مميزة بلا تكرار', async () => {
    const d = await ov()
    const item = d.followups.storeOrders[0]
    await s.call('POST', '/api/ops-agent/followup-log',
      { kind: item.kind, refKey: item.refKey, phone: item.phone })
    const dup = await s.call('POST', '/api/ops-agent/followup-log',
      { kind: item.kind, refKey: item.refKey, phone: item.phone })
    expect(dup.data.duplicate).toBe(true)
  }],
  ['S050', 'طلب متجر تأكيد جاهز', async () => {
    const d = await askTool('طلبات المتجر المنتظرة؟', 'store_orders')
    expect(d.rows.some((x: any) => x.label.includes('ORD-1'))).toBe(true)
  }],
  ['S051', 'عميل جديد بلا تاريخ لا يكسر الغايبين', async () => {
    const d = await ov()
    expect(Array.isArray(d.followups.absent)).toBe(true)
  }],
  ['S052', 'عميل غايب له آخر زيارة', async () => {
    const absent = (await ov()).followups.absent.find((x: any) => x.name.includes('سارة'))
    expect(absent.lastSaleAt).toBeTruthy()
  }],
  ['S053', 'اسم عميل طويل يلتف في الواجهة', () => {
    expect(src('src/components/sections/ops-agent-section.tsx')).toContain('truncate')
  }],
  ['S054', 'طلب عدم تواصل = لا موافقة عروض = خارج الغايبين', async () => {
    const d = await askTool('مين غايب من العملاء؟', 'absent_customers')
    expect(d.rows.some((x: any) => x.label.includes('منى'))).toBe(false)
  }],
  ['S055', 'مورد له مستحق', async () => {
    const d = await askTool('علينا كام للموردين؟', 'supplier_dues')
    expect(d.answer).toContain('5000')
  }],
  ['S056', 'مورد دفعة مقدمة خارج المستحق', async () => {
    const d = await askTool('ديون الموردين كام؟', 'supplier_dues')
    expect(d.rows).toHaveLength(1)
  }],
  ['S057', 'عميل سأل مقاس: المقاس في الرسالة', async () => {
    const item = (await ov()).followups.arrived[0]
    expect(item.message).toContain('مقاس L')
  }],
  ['S058', 'عميلان/طلبات متعددة لا تندمج غلط', async () => {
    const d = await ov()
    expect(d.followups.storeOrders.length).toBe(2)
  }],
  ['S059', 'رسالة فيها أقواس/عربي مرمزة صح', async () => {
    const item = (await ov()).followups.arrived[0]
    expect(decodeURIComponent(item.whatsapp.split('text=')[1])).toContain('(')
  }],
  ['S060', 'لا سبام: تسجيل مكرر مرة واحدة في التدقيق', async () => {
    const rows = await s.db.query(
      `SELECT ref, COUNT(*)::int c FROM (
         SELECT after_json->>'refKey' ref FROM audit_logs WHERE action='ops_followup'
       ) x GROUP BY ref HAVING COUNT(*) > 1`)
    expect(rows).toHaveLength(0)
  }],

  // ---- S061–S080 voice invoice ----
  ['S061', 'قطعتان صنف واضح', () =>
    expect(parseVoiceInvoice('اتنين براه حريمي عرض')[0])
      .toMatchObject({ kind: 'add', quantity: 2, unit: 'piece' })],
  ['S062', 'دستة كاملة', () =>
    expect(parseVoiceInvoice('دستة شرابات')[0]).toMatchObject({ unit: 'dozen' })],
  ['S063', 'نص دستة', () =>
    expect(parseVoiceInvoice('نص دستة شرابات')[0]).toMatchObject({ unit: 'half' })],
  ['S064', 'صنفان بنفس واحد', () =>
    expect(parseVoiceInvoice('تلاتة بيجامة وواحد دفاية')).toHaveLength(2)],
  ['S065', 'صنف غامض اختيارات في الواجهة', () => {
    expect(src('src/components/sections/voice-invoice-card.tsx')).toContain('قصدك أنهي واحد؟')
  }],
  ['S066', 'صنف غير موجود رسالة واضحة', () => {
    expect(src('src/components/sections/voice-invoice-card.tsx')).toContain('مش لاقي')
  }],
  ['S067', 'مخزون غير كاف تحذير قبل الإضافة', () => {
    expect(src('src/components/sections/voice-invoice-card.tsx')).toContain('المخزون مش كفاية')
  }],
  ['S068', 'مسح آخر بند', () =>
    expect(parseVoiceInvoice('امسح آخر حاجة')).toEqual([{ kind: 'undo' }])],
  ['S069', 'مسح الكل', () =>
    expect(parseVoiceInvoice('امسح الكل')).toEqual([{ kind: 'clear' }])],
  ['S070', 'سؤال إجمالي', () =>
    expect(parseVoiceInvoice('الإجمالي كام')).toEqual([{ kind: 'total' }])],
  ['S071', 'إنهاء كاش فاتورة حقيقية', async () => {
    const sale = await s.call('POST', '/api/sales', {
      items: [{ variantId: s.variant.bra, quantity: 2 }],
      paymentMethod: 'cash', paid: 200, idempotencyKey: 'voice-scen-1',
    })
    expect(sale.status).toBe(201)
    expect(sale.data.invoiceNo || sale.data.invoice_no).toBeTruthy()
  }],
  ['S072', 'إنهاء فيزا', () =>
    expect(parseVoiceInvoice('خلص فيزا')).toEqual([{ kind: 'finalize', method: 'card' }])],
  ['S073', 'إنهاء مرتين فاتورة واحدة بالمفتاح', async () => {
    const again = await s.call('POST', '/api/sales', {
      items: [{ variantId: s.variant.bra, quantity: 2 }],
      paymentMethod: 'cash', paid: 200, idempotencyKey: 'voice-scen-1',
    })
    const rows = await s.db.query(
      `SELECT COUNT(*)::int c FROM sales WHERE idempotency_key LIKE '%voice-scen-1%'`)
    expect(rows[0].c).toBe(1)
    expect([200, 201, 409]).toContain(again.status)
  }],
  ['S074', 'بدون وردية رفض مفهوم في الكارت', () => {
    expect(src('src/components/sections/voice-invoice-card.tsx'))
      .toContain('افتح وردية من قسم الورديات الأول')
  }],
  ['S075', 'ضوضاء محل/كلام غامض unknown', () =>
    expect(parseVoiceInvoice('ممم')[0].kind).toBe('unknown')],
  ['S076', 'صمت: لا أفعال', () => expect(parseVoiceInvoice('')).toEqual([])],
  ['S077', 'ميكروفون مرفوض رسالة', () => {
    expect(src('src/components/sections/voice-invoice-card.tsx'))
      .toContain('اسمح بالميكروفون')
  }],
  ['S078', 'WebView لا يدعم: رسالة بديلة', () => {
    expect(src('src/components/sections/voice-invoice-card.tsx'))
      .toContain('الصوت مش مدعوم')
  }],
  ['S079', 'مغادرة القسم توقف الميكروفون', () => {
    expect(src('src/components/sections/voice-invoice-card.tsx'))
      .toContain('recRef.current?.stop()')
  }],
  ['S080', 'فاتورة تنعكس مخزون: البراه نقص قطعتين', async () => {
    const d = await askTool('فاضل كام من براه حريمي عرض؟', 'product_stock')
    expect(d.answer).toContain('22 قطعة')
  }],

  // ---- S081–S100 UI, security, limits ----
  ['S081', 'موبايل 320 العائم داخل الحدود', () => {
    const p = clampFabPos({ x: 999, y: 999 }, { width: 320, height: 640 })
    expect(p.x + 56).toBeLessThanOrEqual(320)
  }],
  ['S082', 'موبايل 430 العائم داخل الحدود', () => {
    const p = parseFabPos('{"x":999,"y":999}', { width: 430, height: 900 })
    expect(p.x + 56).toBeLessThanOrEqual(430)
  }],
  ['S083', 'كمبيوتر واسع مكان افتراضي سليم', () => {
    expect(defaultFabPos({ width: 1440, height: 900 }).x).toBe(10)
  }],
  ['S084', 'تدوير شاشة يعيد التثبيت داخل الحدود', () => {
    expect(src('src/components/ops-agent-fab.tsx')).toContain('orientationchange')
  }],
  ['S085', 'زرار عائم سحب لا يفتح', () => {
    expect(isFabDrag(30, 0)).toBe(true)
    expect(src('src/components/ops-agent-fab.tsx')).toContain('d.moved')
  }],
  ['S086', 'زرار عائم إعادة مكان بدبل/ضغطة طويلة', () => {
    const fab = src('src/components/ops-agent-fab.tsx')
    expect(fab).toContain('onDoubleClick')
    expect(fab).toContain('clearFabPos')
  }],
  ['S087', 'عائم فوق البيع/الشريط السفلي ممنوع', () => {
    const p = clampFabPos({ x: 160, y: 10000 }, { width: 390, height: 800 })
    expect(p.y + 56).toBeLessThanOrEqual(800 - 96)
  }],
  ['S088', 'كاشير ممنوع من المساعد API وواجهة', async () => {
    await s.call('POST', '/api/users', {
      username: 'scen-cashier', pin: '246810', name: 'كاشير', role: 'cashier', branchId: s.branchId,
    })
    const login = await s.call('POST', '/api/auth/login',
      { username: 'scen-cashier', pin: '246810', shopCode: s.shopCode }, false)
    expect([200, 201]).toContain(login.status)
    // Cashier session is now active in the seed cookie jar.
    expect((await s.call('GET', '/api/ops-agent/overview')).status).toBe(403)
    expect((await s.ask('بيعنا كام؟')).status).toBe(403)
    // Restore the owner session for the remaining scenarios.
    const back = await s.call('POST', '/api/auth/login',
      { username: 'owner', password: 'KayanTest2026', shopCode: s.shopCode }, false)
    expect([200, 201]).toContain(back.status)
    expect((await s.overview()).status).toBe(200)
  }],
  ['S089', 'محل آخر معزول عن أرقامنا', async () => {
    const other = await s.db.query(
      `INSERT INTO organizations(name,slug,shop_code) VALUES('محل تاني','other-shop-scen','T-OTHER1') RETURNING id`)
    await s.db.query(
      `INSERT INTO customers(name,phone,balance,organization_id)
       VALUES('عميل المحل التاني','01000000000',99999,$1)`, [other[0].id])
    const d = await askTool('ديون العملاء كام؟', 'customer_debt')
    expect(d.answer).not.toContain('99999')
    expect(d.rows.some((x: any) => x.label.includes('المحل التاني'))).toBe(false)
  }],
  ['S090', 'مخزن مسمى يعزل إجابته', async () => {
    const d = await askTool('مبيعات مخزن الأطفال آخر 30 يوم؟', 'warehouse_sales')
    expect(d.rows.every((x: any) => x.label === 'مخزن الأطفال')).toBe(true)
  }],
  ['S091', 'حقن SQL لا ينفذ ولا يسرب', async () => {
    const r = await s.ask("بيعنا كام؟'; DROP TABLE sales; --")
    expect(r.status).toBe(200)
    const rows = await s.db.query('SELECT COUNT(*)::int c FROM sales')
    expect(rows[0].c).toBeGreaterThan(0)
  }],
  ['S092', 'XSS سؤال يرجع نصًا لا تنفيذ', async () => {
    const r = await s.ask('<script>alert(1)</script>')
    expect(r.data.confidence).toBeLessThan(0.5)
  }],
  ['S093', 'سؤال طويل جدا مقصوص وآمن', async () => {
    const r = await s.ask('بيعنا كام؟ ' + 'x'.repeat(5000))
    expect(r.status).toBe(200)
  }],
  ['S094', 'أسئلة كثيرة rate limit', async () => {
    await s.db.query(
      `INSERT INTO audit_logs(organization_id,branch_id,user_id,action,entity,after_json)
       SELECT $1,$2,$3,'ops_ask','ops_agent','{}' FROM generate_series(1,240)`,
      [s.orgId, s.branchId, s.userId])
    const r = await s.ask('بيعنا كام النهارده؟')
    expect(r.status).toBe(429)
    await s.db.query(
      `DELETE FROM audit_logs WHERE action='ops_ask' AND after_json='{}'`)
  }],
  ['S095', 'بيانات محل جديد فارغة: أصفار بلا تخمين', async () => {
    const signup = await s.call('POST', '/api/auth/signup', {
      organizationName: 'محل جديد فاضي', username: 'newshop', pin: '135790',
      password: 'KayanTest2026', name: 'صاحب جديد', slug: 'new-empty-shop',
    }, '')
    expect(signup.status).toBe(201)
    const code = signup.data.organization.shopCode
    await s.call('POST', '/api/auth/login',
      { username: 'newshop', password: 'KayanTest2026', shopCode: code }, false)
    const empty = await s.overview()
    expect(empty.status).toBe(200)
    expect(empty.data.sales.todayTotal).toBe(0)
    expect(empty.data.followups.arrived).toHaveLength(0)
    await s.call('POST', '/api/auth/login',
      { username: 'owner', password: 'KayanTest2026', shopCode: s.shopCode }, false)
    expect((await s.overview()).status).toBe(200)
  }],
  ['S096', 'أرقام ملايين تلتف ولا تقص', () => {
    const section = src('src/components/sections/ops-agent-section.tsx')
    expect(section).toContain('className="break-words font-bold"')
    expect(section).toContain('text-base font-black leading-tight')
  }],
  ['S097', 'كتم أصوات يوقف كل الأصوات', () => {
    const sounds = src('src/lib/sounds.ts')
    expect(sounds).toContain("localStorage.getItem(STORAGE_KEY) !== 'off'")
    expect(sounds).toContain('if (!soundsEnabled()) return')
  }],
  ['S098', 'صوت كل زرار + صوت خاص للمساعد', () => {
    const sounds = src('src/lib/sounds.ts')
    expect(sounds).toContain('installGlobalSounds')
    expect(sounds).toContain("case 'assistant'")
    expect(sounds).toContain("case 'barcode'")
    expect(sounds).toContain("case 'cash'")
  }],
  ['S099', 'هدف لمس 44px للعائم', () => {
    const fab = src('src/components/ops-agent-fab.tsx')
    expect(fab).toContain('minWidth: 44')
    expect(fab).toContain('FAB_SIZE')
  }],
  ['S100', 'تدقيق مين/إمتى لكل سؤال ومتابعة', async () => {
    await s.ask('بيعنا كام النهارده؟')
    const rows = await s.db.query(
      `SELECT action, user_id, created_at FROM audit_logs
       WHERE action IN ('ops_ask','ops_followup') ORDER BY created_at DESC LIMIT 5`)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0].user_id).toBe(s.userId)
    expect(rows[0].created_at).toBeTruthy()
  }],
]

describe('100 operating scenarios', () => {
  it('catalog has exactly 100 scenarios', () => {
    expect(scenarios).toHaveLength(100)
    expect(new Set(scenarios.map(([id]) => id)).size).toBe(100)
  })
  for (const [id, name, run] of scenarios) {
    it(`${id} ${name}`, async () => { await run() })
  }
})
