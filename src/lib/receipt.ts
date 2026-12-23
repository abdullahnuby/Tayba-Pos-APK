import { formatDateTime, formatEGP, paymentMethodLabel } from './format'
import { escapeHtml } from './utils'

export interface ReceiptSale {
  invoiceNo: string
  date?: string
  subtotal?: number
  discount?: number
  taxRate?: number
  taxAmount?: number
  taxInclusive?: boolean
  total: number
  paid: number
  change?: number
  paymentMethod?: string
  payments?: Array<{ method: string; amount: number }>
  customer?: { name?: string | null } | null
  user?: { name?: string | null } | null
  items?: Array<{
    quantity: number
    unitPrice?: number
    total: number
    product_name?: string
    sku?: string
    variant?: {
      sku?: string | null
      size?: string | null
      color?: string | null
      product?: { name?: string | null } | null
    } | null
  }>
}

export interface ReceiptStore {
  storeName?: string
  storeAddress?: string
  storePhone?: string
  taxNumber?: string
  receiptFooter?: string
}

/** Full money breakdown shared by the 80mm receipt and the A4 invoice:
 *  subtotal, discount, VAT, total, paid (per method), change/remaining,
 *  plus the shop identity from settings — never a hardcoded brand. */
export function buildReceiptHtml(sale: ReceiptSale, store: ReceiptStore, paper: '80mm' | 'a4'): string {
  const storeName = store.storeName || 'المحل'
  const subtotal = Number(sale.subtotal ?? (sale.items || []).reduce((s, i) => s + Number(i.total || 0), 0))
  const discount = Number(sale.discount || 0)
  const taxAmount = Number(sale.taxAmount || 0)
  const total = Number(sale.total || 0)
  const paid = Number(sale.paid || 0)
  const change = Number(sale.change ?? Math.max(0, paid - total))
  const remaining = Math.max(0, total - paid)
  const rows = (sale.items || []).map(item => {
    const name = item.product_name || item.variant?.product?.name || 'صنف'
    const meta = [item.sku || item.variant?.sku, item.variant?.size, item.variant?.color]
      .filter(Boolean).join(' · ')
    return `<tr><td>${escapeHtml(name)}${meta ? `<div class="muted">${escapeHtml(meta)}</div>` : ''}</td>`
      + `<td>${item.quantity}</td>`
      + (paper === 'a4' ? `<td>${formatEGP(Number(item.unitPrice ?? (item.quantity ? item.total / item.quantity : 0)))} ج.م</td>` : '')
      + `<td>${formatEGP(item.total)} ج.م</td></tr>`
  }).join('')
  const paymentRows = (sale.payments?.length
    ? sale.payments
    : paid > 0 && sale.paymentMethod && sale.paymentMethod !== 'credit'
      ? [{ method: sale.paymentMethod, amount: Math.min(paid, total) }]
      : [])
    .map(p => `<div class="row"><span>مدفوع ${escapeHtml(paymentMethodLabel(p.method))}</span><b>${formatEGP(p.amount)} ج.م</b></div>`)
    .join('')
  const totals = [
    `<div class="row"><span>المجموع قبل الخصم</span><b>${formatEGP(subtotal)} ج.م</b></div>`,
    discount > 0 ? `<div class="row"><span>الخصم</span><b>- ${formatEGP(discount)} ج.م</b></div>` : '',
    taxAmount > 0
      ? `<div class="row"><span>ضريبة القيمة المضافة${sale.taxRate ? ` ${sale.taxRate}%` : ''}${sale.taxInclusive ? ' (شاملة في السعر)' : ''}</span><b>${sale.taxInclusive ? '' : '+ '}${formatEGP(taxAmount)} ج.م</b></div>`
      : '',
    `<div class="row grand"><span>الإجمالي</span><b>${formatEGP(total)} ج.م</b></div>`,
    paymentRows,
    `<div class="row"><span>إجمالي المدفوع</span><b>${formatEGP(paid)} ج.م</b></div>`,
    change > 0 ? `<div class="row"><span>الباقي للعميل</span><b>${formatEGP(change)} ج.م</b></div>` : '',
    remaining > 0 ? `<div class="row"><span>المتبقي على العميل</span><b>${formatEGP(remaining)} ج.م</b></div>` : '',
  ].join('')
  const headMeta = [
    store.storeAddress ? `<div class="meta">${escapeHtml(store.storeAddress)}</div>` : '',
    store.storePhone ? `<div class="meta" dir="ltr">${escapeHtml(store.storePhone)}</div>` : '',
    store.taxNumber ? `<div class="meta">السجل الضريبي: ${escapeHtml(store.taxNumber)}</div>` : '',
  ].join('')
  const footer = store.receiptFooter
    ? escapeHtml(store.receiptFooter)
    : `شكرًا لتعاملكم مع ${escapeHtml(storeName)}`
  const page = paper === '80mm'
    ? '@page{size:80mm auto;margin:4mm}'
    : '@page{size:A4;margin:8mm}'
  return `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>`
    + `body{font-family:Arial,sans-serif;margin:0;padding:${paper === 'a4' ? '24px' : '12px'};color:#111}`
    + `.sheet{max-width:${paper === 'a4' ? '780px' : '420px'};margin:auto}`
    + `.head{text-align:center;border-bottom:1px dashed #777;padding-bottom:12px}`
    + `.title{font-size:${paper === 'a4' ? '26px' : '22px'};font-weight:800}`
    + `.meta{font-size:11px;color:#555;margin-top:3px}`
    + `table{width:100%;border-collapse:collapse;margin-top:14px}`
    + `th,td{padding:7px;border-bottom:1px solid #eee;text-align:right;font-size:12px}`
    + `.muted{font-size:9px;color:#777}`
    + `.totals{margin-top:14px${paper === 'a4' ? ';margin-right:auto;width:320px' : ''}}`
    + `.row{display:flex;justify-content:space-between;padding:4px 0;font-size:13px}`
    + `.grand{border-top:1px solid #222;margin-top:6px;padding-top:8px;font-weight:800;font-size:16px}`
    + `.foot{text-align:center;margin-top:16px;font-size:11px;color:#555}`
    + `@media print{${page}body{padding:0}.sheet{max-width:none}}`
    + `</style></head><body><div class="sheet">`
    + `<div class="head"><div class="title">${escapeHtml(storeName)}</div>${headMeta}`
    + `<div>فاتورة مبيعات</div>`
    + `<div class="meta">${escapeHtml(sale.invoiceNo)} · ${escapeHtml(formatDateTime(sale.date || ''))}${sale.user?.name ? ` · ${escapeHtml(sale.user.name)}` : ''}</div>`
    + `<div class="meta">العميل: ${escapeHtml(sale.customer?.name || 'عميل نقدي')} · الدفع: ${escapeHtml(paymentMethodLabel(sale.paymentMethod || 'cash'))}</div></div>`
    + `<table><thead><tr><th>الصنف</th><th>الكمية</th>${paper === 'a4' ? '<th>سعر الوحدة</th>' : ''}<th>الإجمالي</th></tr></thead><tbody>${rows}</tbody></table>`
    + `<div class="totals">${totals}</div>`
    + `<div class="foot">${footer}</div>`
    + `</div></body></html>`
}
