/**
 * POS checkout -> offline sale queue wiring.
 *
 * Rule (deliberately narrow): a completed checkout falls back to the
 * offline queue ONLY when the network/server path failed without a
 * definitive server answer — fetch threw (offline, DNS, abort/timeout,
 * response lost after the server may have committed), the body was
 * unreadable, or the server/gateway answered 5xx.
 *
 * Every definitive server answer is surfaced to the cashier and never
 * queued: 4xx validation, 401/403 auth or manager-approval, 402
 * subscription, 404, 409 stock/shift conflicts. Queueing those would
 * either bypass a permission/discount/stock decision or park a sale the
 * sync endpoint will terminally reject.
 *
 * The queued sale reuses the checkout payload's exact idempotencyKey, so
 * if the server did apply the sale and only the response was lost, the
 * later POST /api/sync/sales-batch dedupes against that same key instead
 * of creating a second invoice (server checks both the sync receipt and
 * an already-applied online sale with this key).
 *
 * Local mode (VITE_API_MODE != 'server') never queues: /api/sales is
 * served by the on-device database there, it works without a network,
 * and there is no sync endpoint to drain the queue into.
 */
import type { OfflineSaleInput } from './sale-queue'
import { roundMoney } from '../money'

export interface CheckoutPayloadItem {
  variantId: string
  quantity: number
  unitPrice: number
  factor?: number
  [key: string]: unknown
}

export interface CheckoutPayload {
  idempotencyKey?: string
  status?: string
  registerSessionId?: string
  customerId?: string
  branchId?: string
  date?: string
  discount?: number
  paid?: number
  paymentMethod?: string
  payments?: Array<{ method: string; amount: number }>
  resumeDraftId?: string
  managerApproved?: boolean
  taxRate?: number
  taxInclusive?: boolean
  items?: CheckoutPayloadItem[]
  [key: string]: unknown
}

export interface CheckoutContext {
  /** Server mode only: local mode must never queue (see header). */
  serverMode: boolean
  role: 'admin' | 'manager' | 'cashier'
  /** navigator.onLine at submit time; undefined = unknown, try the fetch. */
  online?: boolean
}

export type CheckoutOutcome<Sale = unknown> =
  | { kind: 'online'; sale: Sale }
  | { kind: 'queued'; idempotencyKey: string; deduped: boolean }
  | {
      kind: 'error'
      message: string
      status?: number
      needsManagerApproval?: boolean
    }

export interface CheckoutDeps {
  fetchFn?: typeof fetch
  /** Enqueue with the payload's idempotency key (offline-runtime helper). */
  enqueue: (input: OfflineSaleInput & { idempotencyKey: string }) => { deduped: boolean }
  timeoutMs?: number
  endpoint?: string
}

export const CHECKOUT_TIMEOUT_MS = 15_000

const money = (v: unknown) => roundMoney(Number(v) || 0)

/**
 * Reasons a completed sale must NOT be queued even when the network
 * failed. Returns an Arabic cashier-facing reason, or null when queueing
 * is safe. Checked only at queue time — the online attempt always runs
 * first (except the known-offline fast path), so none of this changes
 * online behavior.
 */
export function checkoutQueueBlocker(
  payload: CheckoutPayload,
  context: CheckoutContext,
): string | null {
  if (!context.serverMode) return 'الوضع المحلي لا يستخدم طابور المزامنة'
  if (payload.status === 'draft') {
    return 'تعليق الفاتورة يحتاج اتصالًا — لم تُحفظ أوفلاين'
  }
  if (!payload.idempotencyKey) return 'لا يوجد مفتاح منع تكرار للفاتورة'
  const items = payload.items ?? []
  if (!items.length) return 'الفاتورة فارغة'
  if (payload.resumeDraftId) {
    // The sync contract cannot void the resumed draft; queueing would
    // leave it resumable and sellable a second time.
    return 'الفاتورة المستأنفة من مسودة تحتاج اتصالًا حتى لا تتكرر — لم تُحفظ أوفلاين، أعد المحاولة عند رجوع النت'
  }
  if (payload.date) {
    // Historical (paper) sale: the queue stamps createdAt=now and the
    // sync endpoint derives the sale date from it, losing the real date.
    return 'المبيعات السابقة بتاريخ ورقي تحتاج اتصالًا — لم تُحفظ أوفلاين، أعد المحاولة عند رجوع النت'
  }
  const paymentMethod = payload.paymentMethod ?? 'cash'
  if (paymentMethod === 'credit' && !payload.customerId) {
    return 'البيع الآجل يحتاج عميلًا'
  }
  const subtotal = money(items.reduce((s, i) => s + (Number(i.lineTotalCents) > 0
    ? Number(i.lineTotalCents) / 100
    : i.quantity * i.unitPrice), 0))
  const discount = money(payload.discount)
  const net = money(Math.max(0, subtotal - discount))
  const taxRate = Math.max(0, Number(payload.taxRate) || 0)
  const total = payload.taxInclusive || taxRate <= 0 ? net
    : money(net + roundMoney(net * taxRate / 100))
  if (discount < 0 || discount > subtotal) return 'خصم غير صالح'
  if (context.role === 'cashier' && subtotal > 0 && discount / subtotal > 0.05) {
    // Same 5% rule the server enforces online AND at sync time. Manager
    // approval is verified by the server with a PIN; it cannot be
    // verified offline and the PIN is never stored in the queue, so
    // queueing would only park a sale sync will reject.
    return 'خصم أكبر من 5% يحتاج موافقة المدير على السيرفر — لم تُحفظ الفاتورة أوفلاين، أعد المحاولة عند رجوع النت أو قلّل الخصم'
  }
  const allocations = Array.isArray(payload.payments) ? payload.payments : null
  const paidTotal = allocations
    ? money(allocations.reduce((sum, payment) => sum + money(payment.amount), 0))
    : paymentMethod === 'credit' ? 0 : money(payload.paid)
  const nonCash = allocations
    ? money(allocations.filter(payment => payment.method !== 'cash')
        .reduce((sum, payment) => sum + money(payment.amount), 0))
    : (paymentMethod === 'card' || paymentMethod === 'transfer') ? paidTotal : 0
  // Cash may overpay in a split payment too — the excess is the
  // customer's change, recorded at sync. Only card/transfer are capped.
  if (nonCash > total) {
    return 'المدفوع بالبطاقة/التحويل أكبر من الإجمالي — صحّح المبلغ قبل الحفظ'
  }
  if (paidTotal < total && !payload.customerId) {
    return 'الدفع الجزئي/الآجل يحتاج عميلًا عشان المتبقي يتسجل عليه'
  }
  return null
}

/** Map the exact checkout payload onto the queue input, same key. */
export function offlineInputFromCheckout(
  payload: CheckoutPayload,
): OfflineSaleInput & { idempotencyKey: string } {
  return {
    idempotencyKey: String(payload.idempotencyKey),
    customerId: payload.customerId ?? null,
    shiftId: payload.registerSessionId ?? null,
    ...(payload.branchId ? { branchId: payload.branchId } : {}),
    paymentMethod: payload.paymentMethod ?? 'cash',
    paid: money(payload.paid),
    ...(payload.payments?.length ? { payments: payload.payments } : {}),
    items: (payload.items ?? []).map((i) => ({
      variantId: i.variantId,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      ...(i.factor && i.factor > 1 ? { factor: i.factor } : {}),
      ...(typeof i.unit === 'string' && i.unit ? { unit: i.unit } : {}),
    })),
    discount: money(payload.discount),
    // Keep an explicit 0: no-VAT terms the customer paid under must not
    // turn into "unknown" and get shop VAT added at sync.
    ...(payload.taxRate != null && Number.isFinite(Number(payload.taxRate))
      ? { taxRate: Math.max(0, Math.min(100, Number(payload.taxRate))), taxInclusive: Boolean(payload.taxInclusive) }
      : {}),
    note: 'بيع نقطة بيع — اتحفظ أوفلاين بعد فشل الشبكة',
  }
}

function queueSale<Sale>(
  payload: CheckoutPayload,
  context: CheckoutContext,
  deps: CheckoutDeps,
): CheckoutOutcome<Sale> {
  const blocker = checkoutQueueBlocker(payload, context)
  if (blocker) return { kind: 'error', message: blocker }
  try {
    const { deduped } = deps.enqueue(offlineInputFromCheckout(payload))
    return { kind: 'queued', idempotencyKey: String(payload.idempotencyKey), deduped }
  } catch (e) {
    // Storage full / same key with a different payload: never pretend the
    // sale was saved. The caller keeps the cart so nothing is lost.
    return {
      kind: 'error',
      message: `النت قطع وتعذّر حفظ الفاتورة أوفلاين على الجهاز: ${e instanceof Error ? e.message : String(e)} — الفاتورة لسه في السلة، ما تسلّمش البضاعة قبل ما تتحفظ`,
    }
  }
}

/**
 * Run one checkout attempt. Never throws for expected failures; the
 * caller renders `online` as the normal sale, `queued` as the explicit
 * offline confirmation, and `error` as a toast (manager-approval errors
 * keep their flag so the existing approval dialog still opens).
 */
export async function attemptCheckout<Sale = unknown>(
  payload: CheckoutPayload,
  context: CheckoutContext,
  deps: CheckoutDeps,
): Promise<CheckoutOutcome<Sale>> {
  // Known offline in server mode: don't burn a fetch (and a timeout)
  // proving it. Blocked sales still try the fetch in case onLine is
  // wrong, then surface the blocker reason.
  if (context.serverMode && context.online === false && !checkoutQueueBlocker(payload, context)) {
    return queueSale(payload, context, deps)
  }

  const fetchFn = deps.fetchFn ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? CHECKOUT_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetchFn(deps.endpoint ?? '/api/sales', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
  } catch {
    // No answer at all: offline / DNS / abort-timeout / lost response.
    // The sale may already be applied server-side; the shared
    // idempotency key is what makes queueing it safe.
    if (!context.serverMode) {
      return { kind: 'error', message: 'تعذر حفظ الفاتورة' }
    }
    return queueSale(payload, context, deps)
  } finally {
    clearTimeout(timer)
  }

  const body = (await response.json().catch(() => null)) as
    | (Record<string, unknown> & { error?: string; needsManagerApproval?: boolean })
    | null

  if (response.ok && body) return { kind: 'online', sale: body as Sale }

  if (context.serverMode && (response.status >= 500 || (response.ok && !body))) {
    // 5xx / gateway failure / unreadable success body: no definitive
    // answer about this sale, same treatment as a network failure.
    return queueSale(payload, context, deps)
  }

  return {
    kind: 'error',
    message: body?.error || 'تعذر حفظ الفاتورة',
    status: response.status,
    needsManagerApproval: Boolean(body?.needsManagerApproval),
  }
}
