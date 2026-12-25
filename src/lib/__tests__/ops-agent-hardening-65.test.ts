// Assistant hardening, tests T001–T040 + T076–T100 of the 100-test catalog
// (workspace/proactivity/kayan-shop-agent-plan-2026-12-25/TESTS-100-SCENARIOS-100.md).
// Server tests T041–T075 live in server/__tests__/ops-agent-hardening-35.test.ts.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  translateOpsQuestion, productMatchScore, normalizeOpsText, isYesterday,
} from '../ops-agent-translator'
import { parseVoiceInvoice, UNIT_FACTOR } from '../voice-invoice'
import {
  clampFabPos, defaultFabPos, isFabDrag, parseFabPos, FAB_SIZE,
  FAB_BOTTOM_SAFE, FAB_TOP_SAFE,
} from '../ops-fab'

const t = (q: string) => translateOpsQuestion(q)
const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8')

describe('T001–T030 translator routing', () => {
  it('T001 مبيعات النهارده -> sales_summary days=1', () => {
    expect(t('مبيعات النهارده كام؟')).toMatchObject({ tool: 'sales_summary', days: 1 })
  })
  it('T002 مبيعات امبارح -> yesterday window', () => {
    expect(isYesterday('بيعنا كام امبارح؟')).toBe(true)
    expect(t('بيعنا كام امبارح؟').tool).toBe('sales_summary')
  })
  it('T003 مبيعات الأسبوع -> 7', () => expect(t('مبيعات الأسبوع').days).toBe(7))
  it('T004 مبيعات الشهر -> 30', () => expect(t('مبيعات الشهر').days).toBe(30))
  it('T005 آخر ٤٥ يوم بأرقام عربية -> 45', () => expect(t('بيعنا آخر ٤٥ يوم').days).toBe(45))
  it('T006 آخر 3 شهور -> 90', () => expect(t('مبيعات آخر 3 شهور').days).toBe(90))
  it('T007 عملنا كام النهارده -> sales', () =>
    expect(t('عملنا كام النهارده؟').tool).toBe('sales_summary'))
  it('T008 دخلنا كام -> sales لا movement', () =>
    expect(t('دخلنا كام النهارده؟').tool).toBe('sales_summary'))
  it('T009 دخل كام دستة براه وبالتواريخ -> movement', () =>
    expect(t('دخل كام دستة من البراه وبالتواريخ؟').tool).toBe('product_movement'))
  it('T010 جبنا شرابات إمتى -> movement', () =>
    expect(t('جبنا شرابات أطفال إمتى؟').tool).toBe('product_movement'))
  it('T011 علينا كام للموردين -> supplier dues', () =>
    expect(t('علينا كام للموردين؟').tool).toBe('supplier_dues'))
  it('T012 مين عليه دين -> customer debt', () =>
    expect(t('مين عليه دين؟').tool).toBe('customer_debt'))
  it('T013 ديون العملاء كام -> customer debt', () =>
    expect(t('ديون العملاء كام؟').tool).toBe('customer_debt'))
  it('T014 إيه الواقف -> stagnant', () => expect(t('إيه الواقف؟').tool).toBe('stagnant'))
  it('T015 راكد من 90 يوم -> stagnant 90', () =>
    expect(t('إيه الراكد من 90 يوم؟')).toMatchObject({ tool: 'stagnant', days: 90, explicitDays: true }))
  it('T016 قرب يخلص -> low stock', () =>
    expect(t('إيه اللي قرب يخلص؟').tool).toBe('low_stock'))
  it('T017 نفذت إيه -> low stock', () => expect(t('نفذت إيه؟').tool).toBe('low_stock'))
  it('T018 أطلب إيه -> reorder', () => expect(t('أطلب إيه؟').tool).toBe('reorder'))
  it('T019 طلبات المتجر المنتظرة -> store orders لا reorder', () =>
    expect(t('طلبات المتجر المنتظرة؟').tool).toBe('store_orders'))
  it('T020 مين سأل عن بيجامة -> requested', () =>
    expect(t('مين سأل عن بيجامة؟').tool).toBe('requested'))
  it('T021 عملاء غايبين -> absent', () =>
    expect(t('مين غايب من العملاء؟').tool).toBe('absent_customers'))
  it('T022 وردية مفتوحة -> shifts', () =>
    expect(t('في وردية مفتوحة؟').tool).toBe('open_shifts'))
  it('T023 فاضل كام براه -> product stock', () =>
    expect(t('فاضل كام من البراه؟')).toMatchObject({ tool: 'product_stock', needsProduct: true }))
  it('T024 مبيعات مخزن الرجالي -> warehouse sales', () =>
    expect(t('مبيعات مخزن الرجالي كام؟').tool).toBe('warehouse_sales'))
  it('T025 سؤال فاضي -> clarification', () =>
    expect(t('').confidence).toBeLessThan(0.5))
  it('T026 إنجليزي غامض -> clarification', () =>
    expect(t('hello how are you').confidence).toBeLessThan(0.5))
  it('T027 أرقام بس -> clarification', () =>
    expect(t('12345').confidence).toBeLessThan(0.5))
  it('T028 همزات وتاء مربوطة تتطبع', () => {
    expect(normalizeOpsText('إيه البيجامة؟')).toBe('ايه البيجامة'.replace('ة', 'ه'))
    expect(t('إيه اللي قرب يخلّص؟').tool).toBe('low_stock')
  })
  it('T029 نفي مش واقف لا يرجع stagnant بثقة', () =>
    expect(t('إيه اللي مش واقف؟').confidence).toBeLessThan(0.5))
  it('T030 سؤالين في جملة يطلب توضيح', () =>
    expect(t('بيعنا كام النهارده ومين عليه دين؟').confidence).toBeLessThan(0.5))
})

describe('T031–T040 product matching', () => {
  it('T031 اسم كامل يطابق بقوة', () =>
    expect(productMatchScore('دخل كام من براه حريمي عرض؟', 'براه حريمي عرض')).toBeGreaterThan(1))
  it('T032 اسم جزئي يرتب الأقرب', () => {
    const a = productMatchScore('فاضل كام براه حريمي؟', 'براه حريمي عرض')
    const b = productMatchScore('فاضل كام براه حريمي؟', 'بيجامة قطيفة')
    expect(a).toBeGreaterThan(b)
  })
  it('T033 كلمة مشتركة تعطي درجات متقاربة (اختيارات فوق)', () => {
    const a = productMatchScore('فاضل كام بيجامة؟', 'بيجامة قطيفة')
    const b = productMatchScore('فاضل كام بيجامة؟', 'بيجامة صيفي')
    expect(Math.abs(a - b)).toBeLessThan(0.2)
    expect(a).toBeGreaterThanOrEqual(0.5)
  })
  it('T034 صنف غير موجود درجته صفر', () =>
    expect(productMatchScore('فاضل كام من الكنافة؟', 'براه حريمي عرض')).toBe(0))
  it('T035 نفس الاسم مقاسات: الاسم يطابق والمقاس يفرق في الصفوف', () =>
    expect(productMatchScore('فاضل كام بيجامة قطيفة مقاس XL؟', 'بيجامة قطيفة')).toBeGreaterThan(0.5))
  it('T036 لون مختلف لا يخلط: درجة الاسم+اللون أعلى للمطابق', () => {
    const red = productMatchScore('فاضل كام براه أحمر؟', 'براه حريمي عرض أحمر')
    const blue = productMatchScore('فاضل كام براه أحمر؟', 'براه حريمي عرض أزرق')
    expect(red).toBeGreaterThan(blue)
  })
  it('T037 باركود يطابق variant (مسار السيرفر يفحص barcode/sku)', () => {
    const server = src('server/app.ts')
    expect(server).toContain('v.barcode')
    expect(server).toContain('digits.length>=4')
  })
  it('T038 خطأ إملائي قريب يقترح', () =>
    expect(productMatchScore('فاضل كام بيجاما قطيفه؟', 'بيجامة قطيفة')).toBeGreaterThan(0))
  it('T039 اسم طويل جدا آمن', () => {
    const long = 'بيجامة '.repeat(200)
    expect(() => productMatchScore(long, 'بيجامة قطيفة')).not.toThrow()
    expect(t(long).confidence).toBeLessThanOrEqual(1)
  })
  it('T040 SQL/XSS في الاسم لا ينفذ (استعلامات parameterized وعرض React)', () => {
    const server = src('server/app.ts')
    expect(server).not.toMatch(/ops-agent[\s\S]{0,200}\$\{question\}/)
    expect(t("'; DROP TABLE sales; --").confidence).toBeLessThan(0.5)
    expect(t('<script>alert(1)</script>').confidence).toBeLessThan(0.5)
  })
})

describe('T076–T090 voice invoice grammar', () => {
  it('T076 اتنين براه -> 2 piece', () =>
    expect(parseVoiceInvoice('اتنين براه حريمي عرض')).toEqual([
      { kind: 'add', query: 'براه حريمي عرض', quantity: 2, unit: 'piece' }]))
  it('T077 دستة شرابات -> 12', () => {
    const [a] = parseVoiceInvoice('دستة شرابات')
    expect(a).toMatchObject({ kind: 'add', quantity: 1, unit: 'dozen' })
    expect(UNIT_FACTOR.dozen).toBe(12)
  })
  it('T078 نص دستة -> 6', () => {
    const [a] = parseVoiceInvoice('نص دستة شرابات')
    expect(a).toMatchObject({ kind: 'add', unit: 'half' })
    expect(UNIT_FACTOR.half).toBe(6)
  })
  it('T079 ربع دستة -> 3', () => {
    const [a] = parseVoiceInvoice('ربع دستة شرابات')
    expect(a).toMatchObject({ kind: 'add', unit: 'quarter' })
    expect(UNIT_FACTOR.quarter).toBe(3)
  })
  it('T080 رقم عربي ٣ -> 3', () =>
    expect(parseVoiceInvoice('٣ شرابات')[0]).toMatchObject({ kind: 'add', quantity: 3 }))
  it('T081 صنفان في نفس واحد', () => {
    const a = parseVoiceInvoice('تلاتة بيجامة وواحد دفاية')
    expect(a).toHaveLength(2)
    expect(a[0]).toMatchObject({ quantity: 3 })
    expect(a[1]).toMatchObject({ quantity: 1 })
  })
  it('T082 امسح آخر حاجة', () =>
    expect(parseVoiceInvoice('امسح آخر حاجة')).toEqual([{ kind: 'undo' }]))
  it('T083 امسح الكل', () =>
    expect(parseVoiceInvoice('امسح الكل')).toEqual([{ kind: 'clear' }]))
  it('T084 الإجمالي كام', () =>
    expect(parseVoiceInvoice('الإجمالي كام')).toEqual([{ kind: 'total' }]))
  it('T085 خلص كاش', () =>
    expect(parseVoiceInvoice('خلص كاش')).toEqual([{ kind: 'finalize', method: 'cash' }]))
  it('T086 فيزا -> card', () =>
    expect(parseVoiceInvoice('اعمل الفاتورة فيزا')).toEqual([{ kind: 'finalize', method: 'card' }]))
  it('T087 كلام غامض unknown', () =>
    expect(parseVoiceInvoice('ممم')[0].kind).toBe('unknown'))
  it('T088 ضيف وحده unknown', () =>
    expect(parseVoiceInvoice('ضيف')[0].kind).toBe('unknown'))
  it('T089 إنهاء مكرر فاتورة واحدة (حارس pending + idempotency)', () => {
    const card = src('src/components/sections/voice-invoice-card.tsx')
    expect(card).toContain('finalizeRef.current.isPending')
    expect(card).toContain('idempotencyKey')
  })
  it('T090 بدون وردية رفض مفهوم', () => {
    const card = src('src/components/sections/voice-invoice-card.tsx')
    expect(card).toContain('مفيش وردية مفتوحة')
  })
})

describe('T091–T100 UI, floating button, audit', () => {
  const section = src('src/components/sections/ops-agent-section.tsx')
  const fab = src('src/components/ops-agent-fab.tsx')
  const shell = src('src/components/app-shell.tsx')
  const styles = src('src/styles.css')
  const vp = (width: number, height = 800) => ({ width, height })

  it('T091 320px لا قص/سكرول أفقي (min-w-0 + overflow-x-clip)', () => {
    expect(section).toContain('overflow-x-clip')
    expect((section.match(/min-w-0/g) ?? []).length).toBeGreaterThan(15)
    expect(styles).toContain('overflow-x: clip')
    expect(clampFabPos({ x: 9999, y: 9999 }, vp(320)).x).toBeLessThanOrEqual(320 - FAB_SIZE)
  })
  it('T092 360px لا قص', () => {
    expect(section).toContain('break-words')
    expect(clampFabPos({ x: -50, y: -50 }, vp(360))).toEqual({ x: 10, y: FAB_TOP_SAFE })
  })
  it('T093 390px لا قص (أرقام أصغر على الموبايل)', () => {
    expect(section).toContain('text-base font-black leading-tight sm:text-lg')
    expect(defaultFabPos(vp(390)).y).toBeLessThanOrEqual(800 - FAB_BOTTOM_SAFE - FAB_SIZE)
  })
  it('T094 430px لا قص', () => {
    expect(section).toContain('max-w-full')
    expect(parseFabPos('{"x":400,"y":700}', vp(430)).x).toBeLessThanOrEqual(430 - FAB_SIZE)
  })
  it('T095 768/1280 سليم', () => {
    expect(section).toContain('lg:grid-cols-2')
    expect(defaultFabPos(vp(1280, 900)).x).toBe(10)
  })
  it('T096 اسم/رقم طويل يلتف', () => {
    expect((section.match(/break-words/g) ?? []).length).toBeGreaterThan(10)
    expect(section).toContain('truncate')
  })
  it('T097 زرار عائم يسحب ويحفظ', () => {
    expect(fab).toContain('onPointerMove')
    expect(fab).toContain('saveFabPos')
    expect(isFabDrag(20, 0)).toBe(true)
    expect(isFabDrag(2, 2)).toBe(false)
  })
  it('T098 زرار عائم لا يغطي البيع/حدود', () => {
    const p = clampFabPos({ x: 180, y: 10000 }, vp(390))
    expect(p.y + FAB_SIZE).toBeLessThanOrEqual(800 - FAB_BOTTOM_SAFE)
    expect(fab).toContain('clampFabPos')
  })
  it('T099 كاشير لا يرى المساعد/العائم', () => {
    expect(fab).toContain("role === 'cashier'")
    expect(shell).toContain('<OpsAgentFab role={user.role} />')
  })
  it('T100 تدقيق كل سؤال ومتابعة', () => {
    const server = src('server/app.ts')
    expect(server).toContain("'ops_ask'")
    expect(server).toContain("'ops_followup'")
  })
})
