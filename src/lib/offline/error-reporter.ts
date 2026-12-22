/**
 * Client error reporter with aggressive sanitization.
 *
 * Reports contain only: error name, sanitized message/stack (truncated),
 * route path (no query string), app version, online flag, timestamp.
 * Never collected: tokens, PINs, passwords, phone numbers, emails, customer
 * data, localStorage/session contents, form values. Sanitization runs on
 * every string, including context values, and sensitive context keys are
 * dropped entirely.
 *
 * Reports queue locally (capped, deduped by fingerprint) and flush in one
 * batch to the expected endpoint POST /api/client-errors when online.
 * The endpoint itself is server work — see docs/offline-sync-backup-status.md.
 */
import {
  defaultStorage,
  newId,
  payloadFingerprint,
  readJson,
  writeJson,
  type KeyValueStorage,
} from './storage'

export const ERROR_QUEUE_KEY = 'kayan-client-errors-v1'
export const CLIENT_ERRORS_ENDPOINT = '/api/client-errors'
export const MAX_QUEUED_REPORTS = 50
const MAX_MESSAGE_LEN = 500
const MAX_STACK_LEN = 2000

export interface ErrorReport {
  id: string
  fingerprint: string
  at: string
  name: string
  message: string
  stack: string | null
  route: string | null
  appVersion: string | null
  online: boolean | null
  context: Record<string, string | number | boolean>
  count: number
}

const SENSITIVE_KEY =
  /(pin|password|passwd|secret|token|api[_-]?key|authorization|credential|phone|email|address|customer|balance)/i

/** Scrub secrets/PII patterns out of free text (messages, stacks, URLs). */
export function sanitizeText(text: string, maxLen = MAX_MESSAGE_LEN): string {
  let out = String(text ?? '')
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [redacted]')
  out = out.replace(
    /\b(password|passwd|pin|token|secret|api[_-]?key|authorization)\b\s*[:=]\s*\S+/gi,
    '$1=[redacted]',
  )
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
  // Phone / card-like digit runs (7+ digits, allowing spaces and dashes).
  out = out.replace(/\+?\d[\d\s-]{6,}\d/g, '[number]')
  // URL query strings can carry tokens/ids: keep only the path.
  out = out.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/g, '$1?[redacted]')
  out = out.replace(/([?&](?:token|key|secret|pin|password)=)[^&\s]*/gi, '$1[redacted]')
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out
}

export function sanitizeContext(
  context: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  if (!context) return out
  for (const [key, value] of Object.entries(context)) {
    if (SENSITIVE_KEY.test(key)) continue
    if (typeof value === 'string') out[key] = sanitizeText(value, 200)
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value
    // Objects/arrays are dropped: they are where PII hides.
  }
  return out
}

/** Route path only — never the query string or hash. */
export function currentRoute(): string | null {
  try {
    if (typeof location !== 'undefined') return location.pathname || null
  } catch {
    /* non-DOM */
  }
  return null
}

export interface ErrorReporterOptions {
  storage?: KeyValueStorage
  endpoint?: string
  appVersion?: string
  fetchFn?: typeof fetch
  getAuthToken?: () => string | null | Promise<string | null>
  now?: () => number
  isOnline?: () => boolean | null
  route?: () => string | null
}

export class ErrorReporter {
  private storage: KeyValueStorage
  private endpoint: string
  private appVersion: string | null
  private fetchFn: typeof fetch
  private getAuthToken?: ErrorReporterOptions['getAuthToken']
  private now: () => number
  private isOnline: () => boolean | null
  private route: () => string | null

  constructor(options: ErrorReporterOptions = {}) {
    this.storage = options.storage ?? defaultStorage()
    this.endpoint = options.endpoint ?? CLIENT_ERRORS_ENDPOINT
    this.appVersion = options.appVersion ?? null
    this.fetchFn = options.fetchFn ?? ((...args) => fetch(...args))
    this.getAuthToken = options.getAuthToken
    this.now = options.now ?? (() => Date.now())
    this.isOnline =
      options.isOnline ??
      (() => (typeof navigator !== 'undefined' ? navigator.onLine : null))
    this.route = options.route ?? currentRoute
  }

  private loadQueue(): ErrorReport[] {
    const raw = readJson<ErrorReport[]>(this.storage, ERROR_QUEUE_KEY)
    return Array.isArray(raw) ? raw : []
  }

  private saveQueue(reports: ErrorReport[]): void {
    writeJson(this.storage, ERROR_QUEUE_KEY, reports.slice(-MAX_QUEUED_REPORTS))
  }

  pending(): ErrorReport[] {
    return this.loadQueue()
  }

  /** Capture an error into the local queue. Returns the (deduped) report. */
  capture(error: unknown, context?: Record<string, unknown>): ErrorReport {
    const err = error instanceof Error ? error : new Error(String(error))
    const message = sanitizeText(err.message || err.name)
    const route = this.route()
    const fingerprint = payloadFingerprint({ name: err.name, message, route })
    const queue = this.loadQueue()
    const existing = queue.find((r) => r.fingerprint === fingerprint)
    if (existing) {
      existing.count++
      existing.at = new Date(this.now()).toISOString()
      this.saveQueue(queue)
      return existing
    }
    const report: ErrorReport = {
      id: newId('err'),
      fingerprint,
      at: new Date(this.now()).toISOString(),
      name: sanitizeText(err.name || 'Error', 100),
      message,
      stack: err.stack ? sanitizeText(err.stack, MAX_STACK_LEN) : null,
      route: route ? sanitizeText(route.split('?')[0].split('#')[0], 200) : null,
      appVersion: this.appVersion,
      online: this.isOnline(),
      context: sanitizeContext(context),
      count: 1,
    }
    queue.push(report)
    this.saveQueue(queue)
    return report
  }

  /**
   * Send queued reports. On 2xx the sent reports are removed; on any
   * failure they stay queued for the next flush. Never throws.
   */
  async flush(): Promise<{ sent: number; remaining: number; error: string | null }> {
    const queue = this.loadQueue()
    if (queue.length === 0) return { sent: 0, remaining: 0, error: null }
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      const token = this.getAuthToken ? await this.getAuthToken() : null
      if (token) headers.Authorization = `Bearer ${token}`
      const response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reports: queue }),
      })
      if (!response.ok) {
        return { sent: 0, remaining: queue.length, error: `HTTP ${response.status}` }
      }
      // Remove only what was sent; reports captured during the flush stay.
      const sentIds = new Set(queue.map((r) => r.id))
      const remaining = this.loadQueue().filter((r) => !sentIds.has(r.id))
      this.saveQueue(remaining)
      return { sent: queue.length, remaining: remaining.length, error: null }
    } catch (error) {
      return {
        sent: 0,
        remaining: queue.length,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  clear(): void {
    this.storage.removeItem(ERROR_QUEUE_KEY)
  }
}

interface ErrorEventTarget {
  addEventListener(type: string, listener: (event: any) => void): void
  removeEventListener(type: string, listener: (event: any) => void): void
}

/**
 * Hook window 'error' + 'unhandledrejection' into the reporter.
 * Returns an uninstall function. Opt-in: nothing is installed by import.
 */
export function installGlobalErrorHandlers(
  reporter: ErrorReporter,
  target: ErrorEventTarget | undefined =
    typeof window !== 'undefined' ? (window as unknown as ErrorEventTarget) : undefined,
): () => void {
  if (!target) return () => {}
  const onError = (event: any) => reporter.capture(event?.error ?? event?.message ?? 'unknown error')
  const onRejection = (event: any) => reporter.capture(event?.reason ?? 'unhandled rejection')
  target.addEventListener('error', onError)
  target.addEventListener('unhandledrejection', onRejection)
  return () => {
    target.removeEventListener('error', onError)
    target.removeEventListener('unhandledrejection', onRejection)
  }
}
