import { barcodeBits, LABEL_SIZES, wholeLabelCopies, type BarcodeLabelItem, type LabelSizeId } from './barcode-labels'
import { formatEGP } from './format'

/**
 * Direct TSPL printing for roll label printers (Xprinter XP-233B family).
 *
 * Why this exists (2026-12-23): Chrome's print dialog takes the paper
 * size from the printer DRIVER, not from the page. Our @page{size:35mm
 * 25mm} is ignored when the driver offers no 35×25 paper (XP-233B driver
 * offers USER / 2×4), so Chrome preview showed a large page with the
 * label small in the middle, and the roll then rotated/split it across
 * two stickers. Easy Store never hits this because a native Windows app
 * sets the paper form per job through the driver.
 *
 * A web page cannot set the driver's paper. The route that bypasses
 * Chrome's dialog entirely is speaking the printer's own language:
 * TSPL `SIZE 35 mm,25 mm` + `GAP` + a BITMAP of the label, sent raw
 * over WebUSB. The printer then feeds exactly one 35×25 sticker.
 * Arabic text is rendered into the bitmap on a canvas, because TSPL
 * built-in fonts are ASCII-only.
 *
 * Honest limit: on Windows the installed printer driver usually holds
 * the USB interface, so Chrome may be refused when claiming it. That
 * failure is reported plainly and the Chrome-dialog route stays as
 * fallback (it works once USER paper is defined as 35×25 in the driver).
 */

export const LABEL_DPI = 203
export const dotsForMm = (mm: number) => Math.round((mm / 25.4) * LABEL_DPI)

/** Whole printer dots per barcode module: a fractional width makes bars
 *  bleed into the spaces and the label will not scan. */
export function barcodeModuleDots(innerWidthDots: number, modules: number): number {
  const dots = Math.floor(innerWidthDots / modules)
  if (dots < 1) throw new Error('الباركود أطول من إنه يتطبع على المقاس ده — قصّر الكود أو كبّر الملصق')
  return dots
}

/** The small Windows helper (public/kayan-label-bridge.bat). */
export const LABEL_BRIDGE_URL = 'http://localhost:9123/'

/** null when the bridge is not running on this computer. */
async function findLabelBridge(): Promise<{ printer: string } | null> {
  const abort = new AbortController()
  // Long enough to answer Chrome's one-time "local network" permission prompt.
  const timer = setTimeout(() => abort.abort(), 15000)
  try {
    const res = await fetch(LABEL_BRIDGE_URL, { signal: abort.signal })
    const json = await res.json()
    return json?.ok ? { printer: String(json.printer || '') } : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function sendToBridge(job: Uint8Array): Promise<void> {
  const res = await fetch(LABEL_BRIDGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: toBase64(job) }),
  })
  const json = await res.json().catch(() => null)
  if (!json?.ok) throw new Error(`وسيط الطباعة رجّع خطأ: ${json?.error || res.status}`)
}

/** TSPL BITMAP data: bit 0 prints a dot, bit 1 leaves it blank. */
export function packTsplBitmap(widthDots: number, heightDots: number, isBlack: (x: number, y: number) => boolean): Uint8Array {
  const widthBytes = Math.ceil(widthDots / 8)
  const out = new Uint8Array(widthBytes * heightDots).fill(0xff)
  for (let y = 0; y < heightDots; y++) {
    for (let x = 0; x < widthDots; x++) {
      if (isBlack(x, y)) out[y * widthBytes + (x >> 3)] &= ~(0x80 >> (x & 7))
    }
  }
  return out
}

export function tsplLabelHeader(widthMm: number, heightMm: number, gapMm = 2): string {
  return [
    `SIZE ${widthMm} mm,${heightMm} mm`,
    `GAP ${gapMm} mm,0 mm`,
    'DIRECTION 0',
    'REFERENCE 0,0',
    'CLS',
  ].join('\r\n') + '\r\n'
}

/** One label job: header + BITMAP + PRINT, as raw bytes. */
export function buildTsplBitmapJob(widthMm: number, heightMm: number, bitmap: Uint8Array, copies = 1): Uint8Array {
  const widthDots = dotsForMm(widthMm)
  const heightDots = dotsForMm(heightMm)
  const widthBytes = Math.ceil(widthDots / 8)
  const enc = new TextEncoder()
  const head = enc.encode(tsplLabelHeader(widthMm, heightMm) + `BITMAP 0,0,${widthBytes},${heightDots},0,`)
  const tail = enc.encode(`\r\nPRINT ${Math.max(1, Math.floor(copies))},1\r\n`)
  const job = new Uint8Array(head.length + bitmap.length + tail.length)
  job.set(head, 0)
  job.set(bitmap, head.length)
  job.set(tail, head.length + bitmap.length)
  return job
}

function drawLabelCanvas(item: BarcodeLabelItem, widthMm: number, heightMm: number, rotate180: boolean): HTMLCanvasElement {
  const w = dotsForMm(widthMm)
  const h = dotsForMm(heightMm)
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, w, h)
  if (rotate180) {
    ctx.translate(w, h)
    ctx.rotate(Math.PI)
  }
  ctx.fillStyle = '#000'
  ctx.strokeStyle = '#000'
  const pad = Math.round(w * 0.06)
  const innerW = w - pad * 2
  // Easy Store 35×25 layout: barcode on top, code + price under it,
  // product name (with size/color) at the bottom.
  const { code, bits } = barcodeBits(item.barcode)
  const barsH = Math.round(h * 0.42)
  const barsY = Math.round(h * 0.08)
  if (bits) {
    const moduleW = barcodeModuleDots(innerW, bits.length)
    const startX = Math.floor((w - moduleW * bits.length) / 2)
    for (let i = 0; i < bits.length; i++) {
      if (bits[i] === '1') ctx.fillRect(startX + i * moduleW, barsY, moduleW, barsH)
    }
  } else {
    ctx.font = `bold ${Math.round(h * 0.1)}px Arial`
    ctx.textAlign = 'center'
    ctx.fillText('بدون باركود صالح', w / 2, barsY + barsH / 2)
  }
  const price = Number.isFinite(Number(item.sellPrice)) && Number(item.sellPrice) > 0 ? `${formatEGP(item.sellPrice)} جنيه` : 'بدون سعر'
  const codeText = code || item.sku
  ctx.textBaseline = 'middle'
  const fitFont = (text: string, base: number, maxW: number, family = 'Arial') => {
    let size = base
    ctx.font = `bold ${size}px ${family}`
    while (size > 8 && ctx.measureText(text).width > maxW) {
      size -= 1
      ctx.font = `bold ${size}px ${family}`
    }
    return size
  }
  const midY = barsY + barsH + Math.round(h * 0.13)
  fitFont(codeText, Math.round(h * 0.11), innerW * 0.62, 'monospace')
  ctx.textAlign = 'left'
  ctx.direction = 'ltr'
  ctx.fillText(codeText, pad, midY)
  fitFont(price, Math.round(h * 0.13), innerW * 0.42)
  ctx.textAlign = 'right'
  ctx.direction = 'rtl'
  ctx.fillText(price, w - pad, midY)
  const nameLine = [item.productName, item.size, item.color].filter(Boolean).join(' ')
  fitFont(nameLine, Math.round(h * 0.115), innerW)
  ctx.textAlign = 'center'
  ctx.direction = 'rtl'
  ctx.fillText(nameLine, w / 2, h - Math.round(h * 0.12), innerW)
  return canvas
}

export function labelBitmapBytes(item: BarcodeLabelItem, widthMm: number, heightMm: number, rotate180 = false): Uint8Array {
  const canvas = drawLabelCanvas(item, widthMm, heightMm, rotate180)
  const ctx = canvas.getContext('2d')!
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return packTsplBitmap(canvas.width, canvas.height, (x, y) => img.data[(y * canvas.width + x) * 4] < 128)
}

/**
 * Send labels straight to the printer over WebUSB. Throws an Arabic,
 * user-readable error when the browser/driver refuses — never pretends
 * it printed.
 */
export async function printLabelsDirect(
  items: BarcodeLabelItem[],
  labelSize: LabelSizeId,
  rotate180 = false,
): Promise<number> {
  const size = LABEL_SIZES.find(x => x.id === labelSize)
  if (!size || size.id === 'a4') throw new Error('الطباعة المباشرة للرول بس — اختر مقاس ملصق رول')
  const printable = items.map(i => ({ ...i, copies: wholeLabelCopies(i.copies) })).filter(i => i.copies > 0)
  if (!printable.length) throw new Error('مفيش ملصقات للطباعة')
  const bridge = await findLabelBridge()
  if (bridge) {
    if (!bridge.printer) throw new Error('وسيط الطباعة شغال بس مش لاقي طابعة XP-233B على الويندوز')
    let sent = 0
    for (const item of printable) {
      await sendToBridge(buildTsplBitmapJob(size.w, size.h, labelBitmapBytes(item, size.w, size.h, rotate180), item.copies))
      sent += item.copies
    }
    return sent
  }
  const usb = (navigator as any).usb
  if (!usb?.requestDevice) throw new Error('المتصفح ده مش بيدعم الطباعة المباشرة USB — استخدم طباعة كروم')
  let device: any
  try {
    device = await usb.requestDevice({ filters: [{ classCode: 7 }] })
  } catch {
    throw new Error('ما اخترتش طابعة — اختر XP-233B من القائمة')
  }
  try {
    await device.open()
    if (!device.configuration) await device.selectConfiguration(1)
    const iface = device.configuration.interfaces.find((i: any) =>
      i.alternates.some((a: any) => a.interfaceClass === 7)) || device.configuration.interfaces[0]
    await device.claimInterface(iface.interfaceNumber)
    const alt = iface.alternates[0]
    const endpoint = alt.endpoints.find((e: any) => e.direction === 'out')
    if (!endpoint) throw new Error('no-out-endpoint')
    let printed = 0
    for (const item of printable) {
      const job = buildTsplBitmapJob(size.w, size.h, labelBitmapBytes(item, size.w, size.h, rotate180), item.copies)
      for (let off = 0; off < job.length; off += 16384) {
        await device.transferOut(endpoint.endpointNumber, job.slice(off, off + 16384))
      }
      printed += item.copies
    }
    try { await device.releaseInterface(iface.interfaceNumber) } catch { /* closing anyway */ }
    try { await device.close() } catch { /* done */ }
    return printed
  } catch (e) {
    try { await device.close() } catch { /* ignore */ }
    if (e instanceof Error && e.message === 'no-out-endpoint') {
      throw new Error('الطابعة المختارة مش طابعة ملصقات USB — اختر XP-233B')
    }
    throw new Error('ويندوز ماسك الطابعة. نزّل kayan-label-bridge.bat من ‎/kayan-label-bridge.bat على كمبيوتر المحل وشغّله مرة واحدة، وبعدها دوس «طباعة مباشرة» تاني')
  }
}

/** Exactly what one label job contains — for checking without printing. */
export function labelJobSummary(widthMm: number, heightMm: number, copies = 1) {
  const widthDots = dotsForMm(widthMm)
  const heightDots = dotsForMm(heightMm)
  const widthBytes = Math.ceil(widthDots / 8)
  return {
    header: tsplLabelHeader(widthMm, heightMm).trim(),
    widthDots,
    heightDots,
    bytesPerLabel: widthBytes * heightDots,
    copies,
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/**
 * Desktop build: send the same TSPL job to the printer through the Windows
 * spooler as RAW data. The driver never renders it, so its paper form
 * (USER) cannot stretch the label: the printer's firmware reads
 * `SIZE 35 mm,25 mm` + `GAP` and feeds exactly one sticker.
 *
 * This is the only route on Windows that is fully code-controlled: Chrome's
 * dialog always prints on the driver's paper, and WebUSB is usually refused
 * while the driver owns the USB interface.
 */
export async function printLabelsViaDesktop(
  printerName: string,
  items: BarcodeLabelItem[],
  labelSize: LabelSizeId,
  rotate180 = false,
): Promise<number> {
  const api = (typeof window !== 'undefined' ? (window as unknown as { taybaDevices?: { printTspl?: (p: string, d: string) => Promise<{ ok: boolean }> } }).taybaDevices : undefined)
  if (!api?.printTspl) throw new Error('الطباعة المباشرة محتاجة نسخة الديسكتوب من البرنامج — المتصفح لوحده مش بيوصل للطابعة')
  if (!printerName.trim()) throw new Error('اختار «طابعة ملصقات الباركود» في إعدادات الأجهزة الأول')
  const size = LABEL_SIZES.find(x => x.id === labelSize)
  if (!size || size.id === 'a4') throw new Error('الطباعة المباشرة للرول بس — اختر مقاس ملصق رول')
  const printable = items.map(i => ({ ...i, copies: wholeLabelCopies(i.copies) })).filter(i => i.copies > 0)
  if (!printable.length) throw new Error('مفيش ملصقات للطباعة')
  let printed = 0
  for (const item of printable) {
    const job = buildTsplBitmapJob(size.w, size.h, labelBitmapBytes(item, size.w, size.h, rotate180), item.copies)
    await api.printTspl(printerName, toBase64(job))
    printed += item.copies
  }
  return printed
}
