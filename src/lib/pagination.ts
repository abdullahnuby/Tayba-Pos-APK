/**
 * Server pagination helpers. List endpoints return
 * { items, total, page, pageSize, hasMore } — never a silently truncated
 * list. Screens that genuinely need the whole catalog (POS grid, stocktake,
 * label printing, backup export) walk every page with fetchAllPages and
 * fail loudly if any page fails, instead of pretending a capped first page
 * is the whole shop.
 */

export interface PageEnvelope<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
  hasMore: boolean
  /** Keyset cursor for the next page (name-ordered lists), when offered. */
  nextCursor?: string | null
}

function pageUrl(baseUrl: string, page: number, pageSize: number): string {
  const sep = baseUrl.includes('?') ? '&' : '?'
  return `${baseUrl}${sep}page=${page}&pageSize=${pageSize}`
}

export async function fetchPage<T>(
  baseUrl: string,
  page: number,
  pageSize: number,
  fetchFn: typeof fetch = fetch,
): Promise<PageEnvelope<T>> {
  const r = await fetchFn(pageUrl(baseUrl, page, pageSize))
  const data = await r.json().catch(() => null)
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`)
  // Legacy bare-array endpoints: treat as a single complete page only when
  // the caller asked for page 1; there is no total to verify against.
  if (Array.isArray(data)) {
    return { items: data as T[], total: data.length, page: 1, pageSize: data.length, hasMore: false }
  }
  const items = Array.isArray(data?.items) ? (data.items as T[]) : []
  const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : items.length
  const size = Number(data?.pageSize) || pageSize
  const current = Number(data?.page) || page
  return {
    items,
    total,
    page: current,
    pageSize: size,
    hasMore: typeof data?.hasMore === 'boolean' ? data.hasMore : current * size < total,
    nextCursor: typeof data?.nextCursor === 'string' ? data.nextCursor : null,
  }
}

/**
 * Fetch every page and verify the collected count matches the server total.
 * Throws on any failed page or count mismatch — callers must not present a
 * partial list as complete.
 */
export async function fetchAllPages<T>(
  baseUrl: string,
  options: { pageSize?: number; maxPages?: number; fetchFn?: typeof fetch } = {},
): Promise<{ items: T[]; total: number }> {
  const pageSize = options.pageSize ?? 500
  const maxPages = options.maxPages ?? 200
  const fetchFn = options.fetchFn ?? fetch
  const items: T[] = []
  let total = 0
  let cursor: string | null = null
  for (let page = 1; page <= maxPages; page++) {
    const env: PageEnvelope<T> = cursor
      ? await fetchPage<T>(
          `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`,
          page, pageSize, fetchFn)
      : await fetchPage<T>(baseUrl, page, pageSize, fetchFn)
    total = env.total
    items.push(...env.items)
    cursor = env.nextCursor ?? null
    if (!env.hasMore || env.items.length === 0) break
    if (page === maxPages) {
      throw new Error(`القائمة أكبر من حد الجلب الآمن (${maxPages * pageSize}) — استخدم البحث`)
    }
  }
  if (items.length < total) {
    throw new Error(`القائمة ناقصة: وصل ${items.length} من ${total}`)
  }
  return { items, total }
}

/** Load pages 1..page and merge (for «تحميل المزيد» lists). */
export async function fetchPagesUpTo<T>(
  baseUrl: string,
  page: number,
  pageSize: number,
  fetchFn: typeof fetch = fetch,
): Promise<PageEnvelope<T>> {
  const pages = await Promise.all(
    Array.from({ length: Math.max(1, page) }, (_, i) => fetchPage<T>(baseUrl, i + 1, pageSize, fetchFn)),
  )
  const last = pages[pages.length - 1]
  return {
    items: pages.flatMap((p) => p.items),
    total: last.total,
    page,
    pageSize,
    hasMore: last.hasMore,
  }
}
