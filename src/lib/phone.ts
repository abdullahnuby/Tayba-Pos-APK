/** Arabic-Indic (٠١٢) and Persian (۰۱۲) digits are the same digits:
 *  one customer typed on a different keyboard is one identity. */
export function toLatinDigits(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
}
const phoneDigits = (raw: unknown) => toLatinDigits(raw).replace(/\D/g, '')
function canonicalEgyptianDigits(d: string): string {
  if (d.startsWith('0020')) return '0' + d.slice(4)
  if (d.startsWith('20') && d.length === 12) return '0' + d.slice(2)
  return d
}

export function normalizePhone(raw: unknown): string | null {
  const d = canonicalEgyptianDigits(phoneDigits(raw))
  return d.length >= 7 && d.length <= 15 ? d : null
}
export const isValidPhone = (raw: unknown) => !String(raw || '').trim() || normalizePhone(raw) !== null

/** Strict Egyptian mobile: 01[0125] + 8 digits (store orders, WhatsApp). */
export function normalizeEgyptianMobile(raw: unknown): string | null {
  const d = canonicalEgyptianDigits(phoneDigits(raw))
  return /^01[0125]\d{8}$/.test(d) ? d : null
}
export const isEgyptianMobile = (raw: unknown) => normalizeEgyptianMobile(raw) !== null
