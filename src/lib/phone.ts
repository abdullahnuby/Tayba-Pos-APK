export function normalizePhone(raw: unknown): string | null {
  let d = String(raw || '').replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))).replace(/\D/g, '')
  if (!d) return null
  if (d.startsWith('0020')) d = '0' + d.slice(4)
  else if (d.startsWith('20') && d.length === 12) d = '0' + d.slice(2)
  return d.length >= 7 && d.length <= 15 ? d : null
}
export const isValidPhone = (raw: unknown) => !String(raw || '').trim() || normalizePhone(raw) !== null
