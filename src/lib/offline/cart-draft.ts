/**
 * Local POS cart draft.
 *
 * The cart used to live only in component state: navigating to another
 * section or refreshing the page wiped a half-rung sale. The draft is
 * persisted per organization + user + branch, so on a shared device the
 * next cashier (or another branch) never inherits someone else's cart.
 * Drafts older than 24h are dropped instead of resurrected at stale
 * prices.
 */
import { defaultStorage, readJson, writeJson, type KeyValueStorage } from './storage'

export const CART_DRAFT_KEY_PREFIX = 'kayan-pos-cart-draft-v1'
export const CART_DRAFT_TTL_MS = 24 * 60 * 60 * 1000

export interface CartDraftScope {
  organizationId: string | null
  userId: string
  branchId: string | null
}

export interface CartDraftLine {
  variantId: string
  name: string
  sku: string
  size: string | null
  color: string | null
  price: number
  quantity: number
  max: number
  unit: string
  factor: number
  packLabel?: string
}

export interface CartDraft {
  version: 1
  savedAt: string
  cart: CartDraftLine[]
  discount: number
  customerId: string
  pickedCustomer: { id: string; name: string; phone?: string | null } | null
  cartIdemKey: string
  resumedDraftId: string | null
}

export function cartDraftKey(scope: CartDraftScope): string {
  return [
    CART_DRAFT_KEY_PREFIX,
    scope.organizationId || '',
    scope.userId || '',
    scope.branchId || '',
  ].join(':')
}

function sanitizeLine(raw: unknown): CartDraftLine | null {
  if (!raw || typeof raw !== 'object') return null
  const line = raw as Record<string, unknown>
  const variantId = String(line.variantId ?? '')
  const price = Number(line.price)
  const quantity = Math.floor(Number(line.quantity))
  const factor = Math.max(1, Math.trunc(Number(line.factor) || 1))
  if (!variantId || !Number.isFinite(price) || price < 0 || quantity < 1) return null
  const max = Math.max(0, Math.floor(Number(line.max) || 0))
  // Stock at save time bounds the restored packs: a draft for 5 dozen
  // with 24 pieces in stock must not resurrect as a 60-piece cart.
  const clampedQuantity = max > 0
    ? Math.min(quantity, Math.max(1, Math.floor(max / factor)))
    : quantity
  return {
    variantId,
    name: String(line.name ?? ''),
    sku: String(line.sku ?? ''),
    size: line.size == null ? null : String(line.size),
    color: line.color == null ? null : String(line.color),
    price,
    quantity: clampedQuantity,
    max,
    unit: String(line.unit || 'piece'),
    factor,
    ...(line.packLabel ? { packLabel: String(line.packLabel) } : {}),
  }
}

export function loadCartDraft(
  scope: CartDraftScope,
  options: { storage?: KeyValueStorage; now?: () => number } = {},
): CartDraft | null {
  if (!scope.userId) return null
  const storage = options.storage ?? defaultStorage()
  const draft = readJson<CartDraft>(storage, cartDraftKey(scope))
  if (!draft || draft.version !== 1 || !Array.isArray(draft.cart)) return null
  const savedAt = Date.parse(draft.savedAt)
  const now = (options.now ?? Date.now)()
  // Future-dated (device clock was ahead at save time): the TTL check
  // alone would keep it alive until real time catches up — days of
  // stale prices. Small skew is tolerated, beyond that it is dropped.
  if (!Number.isFinite(savedAt) || savedAt - now > 5 * 60_000
    || now - savedAt > CART_DRAFT_TTL_MS) {
    storage.removeItem(cartDraftKey(scope))
    return null
  }
  const cart = draft.cart.map(sanitizeLine).filter((l): l is CartDraftLine => l !== null).slice(0, 200)
  if (!cart.length) return null
  const subtotal = cart.reduce((sum, l) => sum + l.price * l.quantity, 0)
  return {
    version: 1,
    savedAt: draft.savedAt,
    cart,
    discount: Math.min(subtotal, Math.max(0, Number(draft.discount) || 0)),
    customerId: String(draft.customerId ?? ''),
    pickedCustomer: draft.pickedCustomer && draft.pickedCustomer.id
      ? {
          id: String(draft.pickedCustomer.id),
          name: String(draft.pickedCustomer.name ?? ''),
          phone: draft.pickedCustomer.phone ?? null,
        }
      : null,
    cartIdemKey: String(draft.cartIdemKey || ''),
    resumedDraftId: draft.resumedDraftId ? String(draft.resumedDraftId) : null,
  }
}

/** Persist the draft; an empty cart clears it (sale done / cart emptied). */
export function saveCartDraft(
  scope: CartDraftScope,
  draft: Omit<CartDraft, 'version' | 'savedAt'>,
  options: { storage?: KeyValueStorage; now?: () => number } = {},
): void {
  if (!scope.userId) return
  const storage = options.storage ?? defaultStorage()
  if (!draft.cart.length) {
    storage.removeItem(cartDraftKey(scope))
    return
  }
  writeJson(storage, cartDraftKey(scope), {
    version: 1,
    savedAt: new Date((options.now ?? Date.now)()).toISOString(),
    ...draft,
    cart: draft.cart.slice(0, 200),
  } satisfies CartDraft)
}

export function clearCartDraft(
  scope: CartDraftScope,
  options: { storage?: KeyValueStorage } = {},
): void {
  ;(options.storage ?? defaultStorage()).removeItem(cartDraftKey(scope))
}
