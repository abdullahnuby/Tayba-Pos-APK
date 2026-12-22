export function safeArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : []
}
export function safeItems<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (value && typeof value === 'object' && Array.isArray((value as {items?: unknown}).items)) return (value as {items:T[]}).items
  return []
}
export function safeNumber(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}
export function safeObject<T extends Record<string, unknown>>(value: unknown): Partial<T> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Partial<T> : {}
}
export function friendlyError(error: unknown, fallback = 'حصلت مشكلة في تحميل البيانات. جرّب التحديث مرة تانية.'): string {
  const msg = error instanceof Error ? error.message : String(error ?? '')
  if (!msg || /undefined|is not an object|is not a function|TypeError|ReferenceError|Failed to fetch|NetworkError|JSON|Unexpected token/i.test(msg)) return fallback
  return msg
}
