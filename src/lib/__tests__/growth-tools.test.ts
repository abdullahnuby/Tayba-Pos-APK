import { describe, expect, it } from 'vitest'
import {
  buildMorningBrief,
  buildSupplierStatement,
  catalogImportPayload,
  catalogRowsFromInvoiceText,
  catalogRowsFromSheet,
  dataHealthChecks,
  offerPrice,
  previewCatalog,
  priceImpact,
  suggestSellPrice,
  whatsappQueueCsv,
  whatsappSegment,
} from '../growth-tools'

describe('catalog builder', () => {
  it('maps flexible Excel headers in Arabic and English', () => {
    const rows = catalogRowsFromSheet([
      { 'الصنف': 'بيجامة قطن', 'القسم': 'بيجامات حريمي', 'مقاس': 'L', 'الكمية': '١٢', 'التكلفة': '180', 'سعر البيع': 295 },
      { name: 'Socks', category: 'شرابات', qty: 48, cost: 25, sellPrice: 45 },
      { 'الصنف': '', 'الكمية': '' },
    ])
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ productName: 'بيجامة قطن', categoryName: 'بيجامات حريمي', size: 'L', quantity: 12, costPrice: 180, sellPrice: 295 })
    expect(rows[1]).toMatchObject({ productName: 'Socks', quantity: 48, costPrice: 25 })
  })

  it('parses invoice lines with ×, dozens and labelled prices without guessing', () => {
    const rows = catalogRowsFromInvoiceText([
      'فاتورة شراء رقم 55',
      'بيجامة حريمي قطن M 12 × 180',
      'شرابات أطفال 2 دستة تكلفة 25 بيع 45',
      'عباية سودا XL كمية 5',
      'الإجمالي 5000',
    ].join('\n'))
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({ quantity: 12, costPrice: 180, size: 'M' })
    expect(rows[0].sellPrice).toBeNull()
    expect(rows[0].productName).toContain('بيجامة')
    expect(rows[1]).toMatchObject({ quantity: 24, costPrice: 25, sellPrice: 45 })
    // Missing cost stays null — flagged, never invented.
    expect(rows[2].costPrice).toBeNull()
    expect(rows[2].quantity).toBe(5)
  })

  it('flags ambiguity and duplicates, and only imports safe rows', () => {
    const drafts = catalogRowsFromSheet([
      { 'الصنف': 'بيجامة', 'التصنيف': 'حريمي', 'المقاس': 'L', 'الكمية': 10, 'التكلفة': 100, 'سعر البيع': 150 },
      { 'الصنف': 'عباية', 'الكمية': 5, 'التكلفة': 300 },
      { 'الصنف': 'شرابات', 'التصنيف': 'أطفال', 'الكمية': 20 },
      { 'الصنف': 'بيجامة', 'التصنيف': 'حريمي', 'المقاس': 'L', 'الكمية': 3, 'التكلفة': 100, 'سعر البيع': 150 },
    ])
    const preview = previewCatalog(drafts, [
      { productName: 'بيجامة', size: 'L', color: '', sku: 'A1', barcode: '123' },
    ])
    expect(preview[0].duplicateOfExisting).toBe(true)
    expect(preview[1].blocking).toBe(true) // no category
    expect(preview[2].blocking).toBe(true) // no cost
    expect(preview[2].issues.join(' ')).toContain('مش هنخمّنه')
    expect(preview[3].blocking).toBe(true) // duplicate inside file
    expect(catalogImportPayload(preview)).toHaveLength(0)
    expect(catalogImportPayload(preview, true)).toHaveLength(1)
  })

  it('shared factory barcode across sizes of one product is not blocked', () => {
    const drafts = catalogRowsFromSheet([
      { 'الصنف': 'بيجامة', 'التصنيف': 'حريمي', 'المقاس': 'L', 'الباركود': '6221234567890', 'الكمية': 5, 'التكلفة': 100, 'سعر البيع': 150 },
      { 'الصنف': 'بيجامة', 'التصنيف': 'حريمي', 'المقاس': 'XL', 'الباركود': '6221234567890', 'الكمية': 4, 'التكلفة': 100, 'سعر البيع': 150 },
      { 'الصنف': 'عباية', 'التصنيف': 'حريمي', 'المقاس': 'M', 'الباركود': '6221234567890', 'الكمية': 2, 'التكلفة': 200, 'سعر البيع': 300 },
    ])
    const preview = previewCatalog(drafts, [
      { productName: 'بيجامة', size: 'M', color: '', sku: 'A-M', barcode: '6221234567890' },
    ])
    // New sizes sharing the code import fine (not duplicates of the M).
    expect(preview[0].blocking).toBe(false)
    expect(preview[0].duplicateOfExisting).toBe(false)
    expect(preview[1].blocking).toBe(false)
    // Same code on a different product is still a conflict.
    expect(preview[2].blocking).toBe(true)
  })

  it('suggests shelf prices rounded up to 5 EGP', () => {
    expect(suggestSellPrice(180, 40)).toBe(255)
    expect(suggestSellPrice(0, 40)).toBe(0)
  })
})

describe('data health checks', () => {
  const products = [
    {
      id: 'p1', name: 'بيجامة', category_name: 'حريمي',
      variants: [
        { id: 'v1', size: 'L', barcode: '111', costPrice: 100, sellPrice: 0, quantity: 5 },
        { id: 'v2', size: 'M', barcode: '111', costPrice: 100, sellPrice: 90, quantity: 3 },
        { id: 'v3', size: 'S', barcode: '', costPrice: 0, sellPrice: 50, quantity: 2 },
      ],
    },
    { id: 'p2', name: 'عباية', category_name: '', variants: [{ id: 'v4', barcode: '222', costPrice: 300, sellPrice: 320, quantity: -1 }] },
  ]
  const customers = [
    { id: 'c1', name: 'منى', phone: '01001234567' },
    { id: 'c2', name: 'منى أحمد', phone: '+201001234567' },
    { id: 'c3', name: 'سارة', phone: '123' },
  ]

  it('finds duplicate barcodes/phones, missing prices and negative stock', () => {
    const issues = dataHealthChecks(products, customers)
    const titles = issues.map(i => i.title).join(' | ')
    expect(titles).toContain('باركود 111 مكرر')
    expect(titles).toContain('من غير سعر بيع')
    expect(titles).toContain('أقل من التكلفة')
    expect(titles).toContain('من غير باركود')
    expect(titles).toContain('سالب')
    expect(titles).toContain('مسجل لـ 2 عميل')
    expect(issues[0].severity).toBe('high')
    const missingSell = issues.find(i => i.id === 'sell-missing-v1')
    expect(missingSell?.fix).toBe('suggest-sell-price')
    expect(missingSell?.suggestedSellPrice).toBe(140)
  })
})

describe('price and offer impact', () => {
  it('previews margin, labels and scaled dozen prices', () => {
    const impact = priceImpact({
      costPrice: 100, currentSellPrice: 150, newSellPrice: 180, quantity: 12,
      quarterDozenPrice: 420, halfDozenPrice: 800, dozenPrice: 1500,
    })
    expect(impact.oldMarginPercent).toBe(50)
    expect(impact.newMarginPercent).toBe(80)
    expect(impact.labelsToReprint).toBe(12)
    expect(impact.stockRevenueNew).toBe(2160)
    expect(impact.scaledPackPrices.dozen).toBe(1800)
    expect(impact.warnings.join(' ')).toContain('إعادة طباعة')
  })

  it('warns below cost and computes offer prices', () => {
    const impact = priceImpact({ costPrice: 100, currentSellPrice: 150, newSellPrice: 90, quantity: 0 })
    expect(impact.warnings.join(' ')).toContain('أقل من التكلفة')
    expect(offerPrice(200, 25)).toBe(150)
  })
})

describe('morning brief', () => {
  it('summarizes yesterday, low stock, requests and overdue dues', () => {
    const brief = buildMorningBrief({
      today: '2026-12-22',
      sales: [
        { status: 'completed', total: 500, createdAt: '2026-12-21T10:00:00+02:00' },
        { status: 'completed', total: 300, createdAt: '2026-12-21T18:00:00+02:00' },
        { status: 'completed', total: 999, createdAt: '2026-12-20T10:00:00+02:00' },
        { status: 'voided', total: 700, createdAt: '2026-12-21T12:00:00+02:00' },
      ],
      intelligence: {
        lowCoverage: [{ name: 'بيجامة', quantity: 2, coverageDays: 3 }],
        requested: [{ query: 'عباية سودا', size: 'XL', requests: 4 }],
        stagnant: [{ name: 'شرابات', quantity: 40, tiedValue: 1000 }],
        bySupplier: [{ supplierName: 'مورد أ', items: [{}, {}], estimatedCost: 2000 }],
      },
      supplierDues: [
        { supplierName: 'مورد أ', amount: 1500, dueDate: '2026-12-20' },
        { supplierName: 'مورد ب', amount: 800, dueDate: '2027-01-20' },
      ],
    })
    expect(brief.yesterdayInvoices).toBe(2)
    expect(brief.yesterdaySalesTotal).toBe(800)
    expect(brief.requested[0].query).toContain('عباية سودا')
    expect(brief.supplierDueSoon).toHaveLength(1)
    expect(brief.supplierDueSoon[0].overdue).toBe(true)
    expect(brief.headline).toContain('امبارح 2 فاتورة')
  })
})

describe('whatsapp segments', () => {
  const customers = [
    { id: '1', name: 'منى', phone: '01001234567', marketingConsent: true, lastVisitAt: '2026-10-01', totalPurchases: 3000, balance: 0 },
    { id: '2', name: 'سارة', phone: '01007654321', marketingConsent: false, lastVisitAt: '2026-10-01', totalPurchases: 5000, balance: 0 },
    { id: '3', name: 'هبة', phone: '01111234567', marketingConsent: true, lastVisitAt: '2026-12-20', totalPurchases: 200, balance: 150 },
    { id: '4', name: 'نور', phone: '', marketingConsent: true, lastVisitAt: null, totalPurchases: 9000, balance: 0 },
  ]

  it('only includes consented customers with a valid phone', () => {
    expect(whatsappSegment(customers, 'allConsented', { today: '2026-12-22' }).map(c => c.id)).toEqual(['1', '3'])
    expect(whatsappSegment(customers, 'inactive60', { today: '2026-12-22' }).map(c => c.id)).toEqual(['1'])
    expect(whatsappSegment(customers, 'highSpend', { today: '2026-12-22', minSpend: 1000 }).map(c => c.id)).toEqual(['1'])
    expect(whatsappSegment(customers, 'hasBalance', { today: '2026-12-22' }).map(c => c.id)).toEqual(['3'])
  })

  it('exports a draft queue that is clearly not sent', () => {
    const segment = whatsappSegment(customers, 'allConsented', { today: '2026-12-22' })
    const csv = whatsappQueueCsv(segment.map(customer => ({ customer, message: `أهلًا ${customer.name}` })))
    expect(csv).toContain('مسودة — لم تُرسل')
    expect(csv).toContain('01001234567')
  })
})

describe('supplier statement', () => {
  it('builds a running ledger and FIFO open invoices with due alerts', () => {
    const statement = buildSupplierStatement({
      today: '2026-12-22',
      termsDays: 14,
      purchases: [
        { invoiceNo: 'PUR-1', date: '2026-11-20', total: 1000, paid: 400, status: 'completed' },
        { invoiceNo: 'PUR-2', date: '2026-12-15', total: 2000, paid: 0, status: 'completed' },
        { invoiceNo: 'PUR-3', date: '2026-12-16', total: 500, paid: 0, status: 'voided' },
      ],
      payments: [
        { date: '2026-11-20', amount: 400, method: 'cash' },
        { date: '2026-12-01', amount: 300, method: 'transfer' },
      ],
    })
    expect(statement.totalPurchases).toBe(3000)
    expect(statement.totalPaid).toBe(700)
    expect(statement.balance).toBe(2300)
    expect(statement.entries.at(-1)?.balance).toBe(2300)
    expect(statement.openInvoices).toHaveLength(2)
    expect(statement.openInvoices[0]).toMatchObject({ invoiceNo: 'PUR-1', remaining: 300, overdue: true })
    expect(statement.openInvoices[1]).toMatchObject({ invoiceNo: 'PUR-2', remaining: 2000, overdue: false, dueDate: '2026-12-29' })
  })
})

describe('whatsapp segment hygiene (item 19)', () => {
  const base = { marketingConsent: true, balance: 0 }
  const customers = [
    { ...base, id: 'ok', name: 'منى', phone: '01001234567', lastVisitAt: '2026-09-01', totalPurchases: 500 },
    { ...base, id: 'dup', name: 'منى تانية', phone: '+201001234567', lastVisitAt: '2026-09-01', totalPurchases: 100 },
    { ...base, id: 'landline', name: 'أرضي', phone: '0951234567', lastVisitAt: '2026-09-01', totalPurchases: 500 },
    { ...base, id: 'fake', name: 'وهمي', phone: '01312345678', lastVisitAt: '2026-09-01', totalPurchases: 500 },
    { ...base, id: 'never', name: 'لسه ما اشترتش', phone: '01111234567', lastVisitAt: null, totalPurchases: 0 },
  ]
  it('excludes invalid numbers and dedupes by phone', () => {
    expect(whatsappSegment(customers, 'allConsented', { today: '2026-12-22' }).map(c => c.id))
      .toEqual(['ok', 'never'])
  })
  it('inactive segments exclude never-bought customers', () => {
    expect(whatsappSegment(customers, 'inactive30', { today: '2026-12-22' }).map(c => c.id))
      .toEqual(['ok'])
  })
})

describe('morning brief cairo day', () => {
  it('counts late-evening Cairo sales on the Cairo day, not the UTC day', () => {
    const brief = buildMorningBrief({
      today: '2026-12-22',
      sales: [
        // 23:30 Cairo on the 21st = 21:30 UTC on the 21st
        { status: 'completed', total: 100, createdAt: '2026-12-21T21:30:00.000Z' },
        // 00:30 Cairo on the 22nd = 22:30 UTC on the 21st — not yesterday
        { status: 'completed', total: 200, createdAt: '2026-12-21T22:30:00.000Z' },
      ],
      intelligence: { branchName: 'الأقصر', lowCoverage: [], requested: [], stagnant: [], bySupplier: [] },
      supplierDues: [],
    })
    expect(brief.yesterdayInvoices).toBe(1)
    expect(brief.yesterdaySalesTotal).toBe(100)
    expect(brief.branchName).toBe('الأقصر')
    expect(brief.headline).toContain('فرع الأقصر')
  })
})
