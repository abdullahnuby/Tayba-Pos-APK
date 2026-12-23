import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attemptCheckout,
  checkoutQueueBlocker,
  offlineInputFromCheckout,
  type CheckoutContext,
  type CheckoutPayload,
} from '../checkout-offline'
import { SaleQueue } from '../sale-queue'
import { MemoryStorage } from '../storage'
import { enqueueOfflineSale, saleQueue } from '../../../components/sellable/offline-runtime'

const KEY = 'user-1-completed-cart-abc'

function payload(overrides: Partial<CheckoutPayload> = {}): CheckoutPayload {
  return {
    idempotencyKey: KEY,
    status: 'completed',
    registerSessionId: 'shift-1',
    branchId: '11111111-1111-4111-8111-111111111111',
    customerId: undefined,
    discount: 0,
    paid: 700,
    paymentMethod: 'cash',
    items: [{ variantId: 'v1', quantity: 2, unitPrice: 350, unit: 'piece', factor: 1 }],
    ...overrides,
  }
}

const serverCtx: CheckoutContext = { serverMode: true, role: 'cashier', online: true }

function harness() {
  const queue = new SaleQueue({ storage: new MemoryStorage() })
  const enqueue = vi.fn((input: Parameters<typeof queue.enqueue>[0] & { idempotencyKey: string }) =>
    queue.enqueue(input),
  )
  return { queue, enqueue }
}

const jsonResponse = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('attemptCheckout: online path untouched', () => {
  it('returns the server sale and never enqueues on success', async () => {
    const { queue, enqueue } = harness()
    const fetchFn = vi.fn(async () => jsonResponse(201, { id: 's1', invoiceNo: 'S-1', status: 'completed' }))
    const out = await attemptCheckout(payload(), serverCtx, { fetchFn: fetchFn as never, enqueue })
    expect(out).toMatchObject({ kind: 'online', sale: { invoiceNo: 'S-1' } })
    expect(enqueue).not.toHaveBeenCalled()
    expect(queue.stats().total).toBe(0)
    // The exact payload (same idempotency key) went to the server.
    const sent = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, { body: string }])[1].body)
    expect(sent.idempotencyKey).toBe(KEY)
  })
})

describe('attemptCheckout: network failure queues with the same key', () => {
  it('fetch throws (offline / lost response) -> queued once, retry dedupes', async () => {
    const { queue, enqueue } = harness()
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const out = await attemptCheckout(payload(), serverCtx, { fetchFn: fetchFn as never, enqueue })
    expect(out).toEqual({ kind: 'queued', idempotencyKey: KEY, deduped: false })
    const queued = queue.get(KEY)
    expect(queued?.status).toBe('pending')
    expect(queued?.payload).toMatchObject({
      shiftId: 'shift-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      paymentMethod: 'cash',
      total: 700,
      items: [{ variantId: 'v1', quantity: 2, unitPrice: 350 }],
    })

    // Cashier double-submit / retry of the same physical sale: no duplicate.
    const again = await attemptCheckout(payload(), serverCtx, { fetchFn: fetchFn as never, enqueue })
    expect(again).toEqual({ kind: 'queued', idempotencyKey: KEY, deduped: true })
    expect(queue.stats().pending).toBe(1)
  })

  it('known offline in server mode queues without burning a fetch', async () => {
    const { enqueue } = harness()
    const fetchFn = vi.fn(async () => jsonResponse(201, {}))
    const out = await attemptCheckout(payload(), { ...serverCtx, online: false }, {
      fetchFn: fetchFn as never,
      enqueue,
    })
    expect(out.kind).toBe('queued')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('hung connection aborts on timeout and queues instead of blocking the sale', async () => {
    const { queue, enqueue } = harness()
    const fetchFn = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          )
        }),
    )
    const out = await attemptCheckout(payload(), serverCtx, {
      fetchFn: fetchFn as never,
      enqueue,
      timeoutMs: 10,
    })
    expect(out.kind).toBe('queued')
    expect(queue.get(KEY)?.status).toBe('pending')
  })

  it('5xx and unreadable success body queue; the sale outcome is unknown', async () => {
    for (const response of [
      jsonResponse(500, { error: 'boom' }),
      jsonResponse(502, null),
      jsonResponse(503, null),
      { ok: true, status: 201, json: async () => { throw new SyntaxError('html') } } as unknown as Response,
    ]) {
      const { queue, enqueue } = harness()
      const out = await attemptCheckout(payload(), serverCtx, {
        fetchFn: (async () => response) as never,
        enqueue,
      })
      expect(out.kind).toBe('queued')
      expect(queue.stats().pending).toBe(1)
    }
  })

  it('pack lines keep factor and per-piece price for sync pricing', async () => {
    const input = offlineInputFromCheckout(
      payload({
        paid: 3400,
        items: [{ variantId: 'v1', quantity: 12, unitPrice: 283.33, unit: 'dozen', factor: 12 }],
      }),
    )
    expect(input.items).toEqual([{ variantId: 'v1', quantity: 12, unitPrice: 283.33, factor: 12, unit: 'dozen' }])
    const { queue, enqueue } = harness()
    const out = await attemptCheckout(
      payload({ paid: 3400, items: [{ variantId: 'v1', quantity: 12, unitPrice: 283.33, factor: 12 }] }),
      serverCtx,
      { fetchFn: (async () => { throw new TypeError('offline') }) as never, enqueue },
    )
    expect(out.kind).toBe('queued')
    expect(queue.get(KEY)?.payload.items[0].factor).toBe(12)
  })

  it('enqueue failure surfaces an error instead of a false offline confirmation', async () => {
    const out = await attemptCheckout(payload(), serverCtx, {
      fetchFn: (async () => { throw new TypeError('offline') }) as never,
      enqueue: () => { throw new Error('QuotaExceededError') },
    })
    expect(out.kind).toBe('error')
    if (out.kind === 'error') expect(out.message).toContain('تعذّر حفظ الفاتورة أوفلاين')
  })
})

describe('attemptCheckout: definitive server answers never queue', () => {
  it.each([
    [400, { error: 'كمية غير صالحة' }],
    [401, { error: 'غير مصرح' }],
    [402, { error: 'انتهت فترة التجربة' }],
    [403, { error: 'صلاحية غير كافية' }],
    [404, { error: 'صنف غير موجود في متجرك' }],
    [409, { error: 'المخزون لا يكفي للصنف PJ-001' }],
    [409, { error: 'افتح وردية أولًا قبل البيع' }],
  ])('HTTP %s surfaces and does not enqueue', async (status, body) => {
    const { queue, enqueue } = harness()
    const out = await attemptCheckout(payload(), serverCtx, {
      fetchFn: (async () => jsonResponse(status, body)) as never,
      enqueue,
    })
    expect(out).toMatchObject({ kind: 'error', status, message: body.error })
    expect(enqueue).not.toHaveBeenCalled()
    expect(queue.stats().total).toBe(0)
  })

  it('manager-approval 403 keeps its flag for the approval dialog', async () => {
    const { enqueue } = harness()
    const out = await attemptCheckout(payload({ discount: 200, paid: 500 }), serverCtx, {
      fetchFn: (async () =>
        jsonResponse(403, { error: 'خصم أكبر من 5% يحتاج موافقة المدير', needsManagerApproval: true })) as never,
      enqueue,
    })
    expect(out).toMatchObject({ kind: 'error', needsManagerApproval: true })
    expect(enqueue).not.toHaveBeenCalled()
  })
})

describe('attemptCheckout: queue blockers preserve cashier/discount/payment limits', () => {
  const offlineFetch = (async () => { throw new TypeError('offline') }) as never

  it('cashier discount over 5% is not queued (manager approval cannot be verified offline)', async () => {
    const { queue, enqueue } = harness()
    const out = await attemptCheckout(payload({ discount: 200, paid: 500 }), serverCtx, {
      fetchFn: offlineFetch,
      enqueue,
    })
    expect(out.kind).toBe('error')
    if (out.kind === 'error') expect(out.message).toContain('موافقة المدير')
    expect(queue.stats().total).toBe(0)
  })

  it('manager discount over 5% queues; cashier discount within 5% queues', async () => {
    const a = harness()
    expect(
      (await attemptCheckout(payload({ discount: 200, paid: 500 }), { ...serverCtx, role: 'manager' }, {
        fetchFn: offlineFetch,
        enqueue: a.enqueue,
      })).kind,
    ).toBe('queued')
    const b = harness()
    expect(
      (await attemptCheckout(payload({ discount: 35, paid: 665 }), serverCtx, {
        fetchFn: offlineFetch,
        enqueue: b.enqueue,
      })).kind,
    ).toBe('queued')
  })

  it('drafts, historical sales, resumed drafts and overpaid card sales are not queued', async () => {
    const cases: Partial<CheckoutPayload>[] = [
      { status: 'draft' },
      { date: '2026-12-20' },
      { resumeDraftId: 'draft-1' },
      { paymentMethod: 'card', paid: 701 },
      { paymentMethod: 'credit', customerId: undefined, paid: 0 },
    ]
    for (const overrides of cases) {
      const { queue, enqueue } = harness()
      const out = await attemptCheckout(payload(overrides), { ...serverCtx, role: 'manager' }, {
        fetchFn: offlineFetch,
        enqueue,
      })
      expect(out.kind).toBe('error')
      expect(queue.stats().total).toBe(0)
    }
  })

  it('credit sale with a customer queues', async () => {
    const { enqueue } = harness()
    const out = await attemptCheckout(
      payload({ paymentMethod: 'credit', customerId: 'cust-1', paid: 0 }),
      serverCtx,
      { fetchFn: offlineFetch, enqueue },
    )
    expect(out.kind).toBe('queued')
  })

  it('blocker check is pure and local mode always blocks', () => {
    expect(checkoutQueueBlocker(payload(), serverCtx)).toBeNull()
    expect(checkoutQueueBlocker(payload(), { ...serverCtx, serverMode: false })).toBeTruthy()
  })
})

describe('attemptCheckout: local mode never queues', () => {
  it('network-looking failure surfaces; known-offline still tries the local API', async () => {
    const { queue, enqueue } = harness()
    const localCtx: CheckoutContext = { serverMode: false, role: 'cashier', online: false }
    const out = await attemptCheckout(payload(), localCtx, {
      fetchFn: (async () => { throw new TypeError('local api error') }) as never,
      enqueue,
    })
    expect(out.kind).toBe('error')
    expect(queue.stats().total).toBe(0)

    const ok = await attemptCheckout(payload(), localCtx, {
      fetchFn: (async () => jsonResponse(201, { id: 'local-1', status: 'completed' })) as never,
      enqueue,
    })
    expect(ok.kind).toBe('online')
  })
})

describe('offline runtime enqueue used by checkout', () => {
  it('dedupes the same checkout sale and keeps factor/branch/shift', () => {
    const input = offlineInputFromCheckout(
      payload({ paid: 3400, items: [{ variantId: 'v1', quantity: 12, unitPrice: 283.33, factor: 12 }] }),
    )
    expect(enqueueOfflineSale(input).deduped).toBe(false)
    expect(enqueueOfflineSale(input).deduped).toBe(true)
    expect(saleQueue.stats().pending).toBe(1)
    expect(saleQueue.get(KEY)?.payload).toMatchObject({
      shiftId: 'shift-1',
      branchId: '11111111-1111-4111-8111-111111111111',
      items: [{ variantId: 'v1', quantity: 12, unitPrice: 283.33, factor: 12 }],
    })
  })
})
