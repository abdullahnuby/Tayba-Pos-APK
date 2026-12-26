/**
 * Minimal synchronous key/value storage abstraction for the offline modules.
 *
 * The default adapter is localStorage (available in the browser, Electron and
 * Capacitor WebView). Tests and non-DOM callers inject MemoryStorage instead,
 * so none of the offline logic depends on a real browser.
 */
export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export class MemoryStorage implements KeyValueStorage {
  private map = new Map<string, string>()
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
}

let sharedMemory: MemoryStorage | null = null

/** localStorage when usable, otherwise a process-wide in-memory fallback. */
export function defaultStorage(): KeyValueStorage {
  try {
    if (typeof localStorage !== 'undefined') {
      const probe = '__kayan_offline_probe__'
      localStorage.setItem(probe, '1')
      localStorage.removeItem(probe)
      return localStorage
    }
  } catch {
    // Private mode / quota / disabled storage: fall through to memory so
    // selling never crashes because persistence is unavailable. Callers can
    // detect this via isPersistentStorage().
  }
  if (!sharedMemory) sharedMemory = new MemoryStorage()
  return sharedMemory
}

export function isPersistentStorage(storage: KeyValueStorage): boolean {
  return !(storage instanceof MemoryStorage)
}

/**
 * localStorage when it is merely full/private-mode-write-blocked but still
 * readable. defaultStorage() falls back to memory in that case, which is
 * fine for caches/drafts but fatal for the sale queue: existing queued
 * sales would vanish from view and new ones would "save" into memory only.
 * The queue uses this instead so reads see the real queue and a failed
 * write surfaces as an error the seller can act on. Null only when
 * localStorage is absent or unreadable (disabled storage).
 */
export function readableLocalStorage(): KeyValueStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    localStorage.getItem('__kayan_offline_probe__')
    return localStorage
  } catch {
    return null
  }
}

/** Read + JSON.parse, returning null on missing/corrupt data (never throws). */
export function readJson<T>(storage: KeyValueStorage, key: string): T | null {
  try {
    const raw = storage.getItem(key)
    if (!raw) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function writeJson(storage: KeyValueStorage, key: string, value: unknown): void {
  storage.setItem(key, JSON.stringify(value))
}

/** Deterministic JSON with sorted object keys (arrays keep their order). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

/**
 * cyrb53 fingerprint of the stable string form. Used only to detect
 * "same idempotency key, different payload" locally — it is NOT a
 * cryptographic hash and must not be used for security decisions.
 */
export function payloadFingerprint(value: unknown): string {
  const str = stableStringify(value)
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
}

export function newId(prefix = 'id'): string {
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  return `${prefix}_${uuid}`
}

export { roundMoney } from '../money'
