// One numeric parser for every import path (Excel sheet, catalog builder,
// local + cloud product import). Numbers arrive as TEXT from spreadsheets
// typed in Egypt: Arabic-Indic digits (١٢٣), Arabic decimal separator
// (١٢٫٥ = 12.5), Arabic thousands separator (١٬٢٠٠), decimal comma
// (12,5), thousands commas (1,200.50), a trailing currency word
// (12 جنيه), accounting negatives ((50)) and scientific notation (1e3).
// The old per-path parsers stripped every non-digit, so ١٢٫٥ silently
// became 125 and 1/2 became 12. Anything ambiguous returns null so the
// caller flags the row instead of importing a guessed price/quantity.

export function normalizeArabicDigits(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
}

/** Parse a number that may be Arabic-formatted text. Null = not a number. */
export function parseArabicNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
  let text = normalizeArabicDigits(raw).trim()
  if (!text) return null

  // Accounting negative: (50) = -50. A trailing minus (50-) is the same
  // convention in some exported sheets.
  let sign = 1
  if (/^\(.*\)$/.test(text)) { sign = -1; text = text.slice(1, -1).trim() }
  else if (/^-/.test(text)) { sign = -1; text = text.slice(1).trim() }
  else if (/\+$/.test(text) || /-$/.test(text)) {
    if (/-$/.test(text)) sign = -1
    text = text.slice(0, -1).trim()
  } else if (/^\+/.test(text)) text = text.slice(1).trim()

  // One trailing currency word is decoration; anything else textual
  // (12 جنيه 50 قرش, abc12, 1/2, 12-15) is ambiguous -> null.
  text = text.replace(/\s*(جنيه|ج\.م\.?|EGP|LE|ج)$/i, '').trim()
  text = text.replace(/٬/g, ',').replace(/٫/g, '.')
  if (!text || !/^[\d.,\seE+-]+$/.test(text)) return null

  // Scientific notation typed as text (Excel sometimes exports 1.2E3).
  if (/[eE]/.test(text)) {
    if (!/^\d+(?:\.\d+)?[eE][+-]?\d+$/.test(text)) return null
    const n = sign * Number(text)
    return Number.isFinite(n) ? n : null
  }

  // Space thousands only in strict 3-digit groups (1 200 500), never
  // "12 50" which is pounds+piasters, not 1250.
  if (/\s/.test(text)) {
    if (!/^\d{1,3}(?:[  ]\d{3})+(?:\.\d+)?$/.test(text)) return null
    text = text.replace(/\s/g, '')
  }

  if (text.includes(',') && text.includes('.')) {
    // 1,200.50 — commas are thousands, dot is decimal. The reverse
    // European shape 1.200,50 is accepted too.
    if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(text)) text = text.replace(/,/g, '')
    else if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(text)) {
      text = text.replace(/\./g, '').replace(',', '.')
    } else return null
  } else if (text.includes(',')) {
    if (/^\d{1,3}(?:,\d{3})+$/.test(text)) text = text.replace(/,/g, '') // 1,200
    else if (/^\d+,\d{1,2}$/.test(text)) text = text.replace(',', '.') // 12,5
    else return null
  }
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null
  const n = sign * Number(text)
  return Number.isFinite(n) ? n : null
}
