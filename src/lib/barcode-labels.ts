import { formatEGP } from './format'
import { escapeHtml } from './utils'

export interface BarcodeLabelItem {
  productName: string
  sku: string
  barcode?: string | null
  size?: string | null
  color?: string | null
  sellPrice: number
  copies: number
}

export const LABEL_SIZES = [
  { id: '38x25', label: 'ملصق رول 38×25 مم', w: 38, h: 25 },
  { id: '50x30', label: 'ملصق رول 50×30 مم', w: 50, h: 30 },
  { id: '58x40', label: 'ملصق رول 58×40 مم', w: 58, h: 40 },
  { id: 'a4', label: 'ورق A4 — شبكة ملصقات', w: 0, h: 0 },
] as const

export type LabelSizeId = (typeof LABEL_SIZES)[number]['id']

/**
 * Printer settings that keep one roll label on one physical label.
 *
 * Seen on an Xprinter XP-233B with a 50×30 roll: Chrome only offered the
 * driver's "USER" and "2x4" papers, and picking USER printed cropped with
 * blank labels. USER is not a size by itself — it is whatever width/height
 * and orientation were last saved in the driver, and Chrome lays the label
 * out on that page, so @page alone cannot rescue a wrong driver paper.
 * The preview sheet is the tell: it must be wide and short, exactly the
 * label; a tall portrait sheet means the driver paper/orientation is wrong
 * and printing will crop and feed blank stickers.
 */
export function labelPrintHint(labelSize: LabelSizeId) {
  const size = LABEL_SIZES.find(x => x.id === labelSize)
  if (!size || size.id === 'a4') return 'في نافذة الطابعة اختر A4 والحجم الفعلي 100% وهوامش بلا حدود.'
  return `لو مقاس ${size.w}×${size.h} مش ظاهر وظهر USER بس: من Printing Preferences للطابعة عرّف USER بالعرض ${size.w} مم والارتفاع ${size.h} مم، والاتجاه Portrait (مش Landscape رغم إن العرض أكبر)، ونوع الوسائط Labels with gaps. وبعدين في كروم اختر USER، والهوامش None، وScale ‏100%، واقفل الترويسة والتذييل. معاينة كروم لازم تبقى عريضة وقصيرة قد الملصق؛ لو الورقة طويلة واقفة ما تطبعش، مقاس أو اتجاه التعريف غلط وهيطلع مقصوص وملصقات فاضية.`
}

const EAN_L = ['0001101','0011001','0010011','0111101','0100011','0110001','0101111','0111011','0110111','0001011']
const EAN_G = ['0100111','0110011','0011011','0100001','0011101','0111001','0000101','0010001','0001001','0010111']
const EAN_R = ['1110010','1100110','1101100','1000010','1011100','1001110','1010000','1000100','1001000','1110100']
const EAN_PARITY = ['LLLLLL','LLGLGG','LLGGLG','LLGGGL','LGLLGG','LGGLLG','LGGGLL','LGLGLG','LGLGGL','LGGLGL']

const CODE39: Record<string, string> = {
  '0':'nnnwwnwnn','1':'wnnwnnnnw','2':'nnwwnnnnw','3':'wnwwnnnnn','4':'nnnwwnnnw','5':'wnnwwnnnn','6':'nnwwwnnnn','7':'nnnwnnwnw','8':'wnnwnnwnn','9':'nnwwnnwnn',
  A:'wnnnnwnnw',B:'nnwnnwnnw',C:'wnwnnwnnn',D:'nnnnwwnnw',E:'wnnnwwnnn',F:'nnwnwwnnn',G:'nnnnnwwnw',H:'wnnnnwwnn',I:'nnwnnwwnn',J:'nnnnwwwnn',
  K:'wnnnnnnww',L:'nnwnnnnww',M:'wnwnnnnwn',N:'nnnnwnnww',O:'wnnnwnnwn',P:'nnwnwnnwn',Q:'nnnnnnwww',R:'wnnnnnwwn',S:'nnwnnnwwn',T:'nnnnwnwwn',
  U:'wwnnnnnnw',V:'nwwnnnnnw',W:'wwwnnnnnn',X:'nwnnwnnnw',Y:'wwnnwnnnn',Z:'nwwnwnnnn','-':'nwnnnnwnw','.':'wwnnnnwnn',' ':'nwwnnnwnn','$':'nwnwnwnnn','/':'nwnwnnnwn','+':'nwnnnwnwn','%':'nnnwnwnwn','*':'nwnnwnwnn',
}

function code39Bits(raw: string) {
  const clean = raw.toUpperCase().replace(/[^0-9A-Z\-. $/+%]/g, '')
  if (!clean) return ''
  return `*${clean}*`.split('').map(ch => CODE39[ch].split('').map((w, i) => (i % 2 === 0 ? '1' : '0').repeat(w === 'w' ? 3 : 1)).join('') + '0').join('')
}

export function normalizeBarcode(code: string | null | undefined) {
  const clean = String(code || '').replace(/\s+/g, '')
  if (/^\d{12}$/.test(clean)) {
    const digits = clean.split('').map(Number)
    const check = (10 - (digits.reduce((sum, digit, i) => sum + digit * (i % 2 ? 3 : 1), 0) % 10)) % 10
    return clean + check
  }
  return clean
}

export function validEAN13(code: string | null | undefined) {
  const normalized = normalizeBarcode(code)
  if (!/^\d{13}$/.test(normalized)) return false
  const digits = normalized.split('').map(Number)
  const check = digits.slice(0, 12).reduce((sum, digit, i) => sum + digit * (i % 2 ? 3 : 1), 0)
  return (10 - (check % 10)) % 10 === digits[12]
}

/** Labels are physical pieces: never print a fraction or a negative stock balance. */
export function wholeLabelCopies(quantity: number | null | undefined) {
  const value = Number(quantity)
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

export function countBarcodeLabels(items: BarcodeLabelItem[]) {
  return items.reduce((sum, item) => sum + wholeLabelCopies(item.copies), 0)
}

export function barcodeBits(rawCode: string | null | undefined) {
  const code = normalizeBarcode(rawCode)
  if (!/^\d{13}$/.test(code)) return { code, bits: code39Bits(code) }
  const digits = code.split('').map(Number)
  const bits = `101${digits.slice(1, 7).map((digit, i) => EAN_PARITY[digits[0]][i] === 'L' ? EAN_L[digit] : EAN_G[digit]).join('')}01010${digits.slice(7).map(digit => EAN_R[digit]).join('')}101`
  return { code, bits }
}

function barcodeSymbol(rawCode: string | null | undefined, id: string) {
  const { code, bits } = barcodeBits(rawCode)
  if (!bits) return { id, viewBox: '0 0 100 45', content: `<text x="50" y="27" font-size="9" text-anchor="middle" font-family="Arial">بدون باركود صالح</text>` }
  const rects = bits.split('').map((bit, i) => bit === '1' ? `<rect x="${i}" y="0" width="1" height="38" fill="#000"/>` : '').join('')
  return {
    id,
    viewBox: `0 0 ${bits.length} 45`,
    content: `${rects}<text x="${bits.length / 2}" y="44" font-size="7" text-anchor="middle" font-family="monospace" fill="#000">${escapeHtml(code)}</text>`,
  }
}

export function buildBarcodeLabelsHtml(items: BarcodeLabelItem[], labelSize: LabelSizeId) {
  const size = LABEL_SIZES.find(x => x.id === labelSize) || LABEL_SIZES[1]
  const printable = items
    .map(item => ({ ...item, copies: wholeLabelCopies(item.copies) }))
    .filter(item => item.copies > 0)

  // Define each distinct barcode once and <use> it for every copy. Printing the
  // whole stock (or a large purchase) therefore stays light instead of
  // repeating hundreds of SVG rectangles for every single label.
  const symbols = printable.map((item, index) => barcodeSymbol(item.barcode, `barcode-${index}`))
  const defs = `<svg aria-hidden="true" style="position:absolute;width:0;height:0;overflow:hidden"><defs>${symbols.map(symbol => `<symbol id="${symbol.id}" viewBox="${symbol.viewBox}">${symbol.content}</symbol>`).join('')}</defs></svg>`
  const labels = printable.flatMap((item, index) => Array.from({ length: item.copies }).map(() => `
      <div class="label">
        <div class="name">${escapeHtml(item.productName)}</div>
        <div class="meta">${escapeHtml(item.size || 'مقاس عام')}${item.color ? ` · ${escapeHtml(item.color)}` : ''}</div>
        <div class="bars"><svg xmlns="http://www.w3.org/2000/svg" viewBox="${symbols[index].viewBox}" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="باركود ${escapeHtml(normalizeBarcode(item.barcode))}"><use href="#${symbols[index].id}"/></svg></div>
        <div class="price">${formatEGP(item.sellPrice)} ج.م</div>
        <div class="meta">${escapeHtml(item.sku)}</div>
      </div>`)).join('')

  if (size.id === 'a4') {
    return `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Arial;margin:0;padding:8mm;color:#111}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6mm}.label{border:1px solid #ccc;border-radius:2mm;padding:3mm;text-align:center;break-inside:avoid}.name{font-weight:800;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta{font-size:9px;color:#444}.bars{margin:2mm 4mm}.bars svg{width:100%;height:11mm;display:block;background:#fff}.price{font-weight:800;font-size:13px}@media screen and (max-width:640px){body{padding:8px}.grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.label{min-width:0;padding:8px 6px}.bars{margin:6px 2px}}@media print{@page{size:A4;margin:5mm}body{padding:0}}</style></head><body>${defs}<div class="grid">${labels}</div></body></html>`
  }

  // One label = one page, anchored to the page's top-left corner.
  // The label box is a hair smaller than the page in both directions: at
  // exactly the page size, browser/driver rounding overflows onto a second
  // page, which on a roll prints a blank label between every two labels
  // and splits content across stickers. The page box itself is LTR even
  // though the text is Arabic: in an RTL page a fixed-width block is flush
  // to the right edge, so on any driver paper wider than the label the
  // content was pushed to the far edge and cropped by the print head
  // (seen on the XP-233B: label content at the top-right of Chrome's
  // preview, then cut off at the sticker edge). Arabic lines stay RTL
  // inside the label via direction:rtl on the label itself.
  const compact = size.h <= 25
  const roomy = size.h >= 40
  return `<!doctype html><html dir="ltr" lang="ar"><head><meta charset="utf-8"><style>@page{size:${size.w}mm ${size.h}mm;margin:0}html,body{margin:0;padding:0}body{font-family:Arial;color:#111;direction:ltr}.label{direction:rtl;width:calc(${size.w}mm - 0.4mm);height:calc(${size.h}mm - 0.4mm);margin:0 auto 0 0;padding:1mm 2.5mm;box-sizing:border-box;text-align:center;overflow:hidden;break-inside:avoid;page-break-inside:avoid;break-after:page;page-break-after:always;display:flex;flex-direction:column;justify-content:center}.label:last-child{break-after:auto;page-break-after:auto}@media screen{body{background:#f3f4f6;padding:6mm 0}.label{background:#fff;margin:0 auto 4mm;border:1px dashed #bbb;border-radius:2mm}}.name{font-weight:800;font-size:${compact ? 8.5 : roomy ? 11 : 10}px;line-height:1.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta{font-size:${compact ? 7 : 7.5}px;color:#333;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bars{margin:.4mm 1mm}.bars svg{width:100%;height:${compact ? 7 : roomy ? 12 : 9}mm;display:block;background:#fff}.price{font-weight:800;font-size:${compact ? 9.5 : roomy ? 12 : 11}px;line-height:1.15}</style></head><body>${defs}${labels}</body></html>`
}
