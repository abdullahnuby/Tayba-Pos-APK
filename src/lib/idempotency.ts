/**
 * Stable idempotency keys for one physical document draft.
 *
 * The key must survive a retry of the SAME draft (network cut after the
 * server committed) so the server dedupes instead of creating a second
 * invoice/return, but it must change when the draft itself changes —
 * otherwise an edited retry would silently return the old document.
 * Callers keep a per-draft nonce (rotated after success / on a fresh
 * draft) and pass the exact payload being submitted.
 */

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`
}

/** FNV-1a 64-bit fingerprint of a payload, as hex. */
export function payloadFingerprint(payload: unknown): string {
  const text = stableStringify(payload)
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

export function stableIdempotencyKey(prefix: string, nonce: string, payload: unknown): string {
  return `${prefix}-${nonce}-${payloadFingerprint(payload)}`.slice(0, 128)
}
