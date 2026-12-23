'use client'

import { Button } from '@/components/ui/button'

/**
 * Visible pagination footer: shows how many of the server total are loaded
 * and loads the next page. Replaces silent caps where rows beyond a limit
 * simply never appeared.
 */
export function LoadMore({
  loaded,
  total,
  hasMore,
  loading,
  onLoadMore,
  label = 'تحميل المزيد',
}: {
  loaded: number
  total: number
  hasMore: boolean
  loading?: boolean
  onLoadMore: () => void
  label?: string
}) {
  if (!total) return null
  return (
    <div className="flex flex-wrap items-center justify-center gap-3 py-3">
      <span className="text-xs font-bold text-muted-foreground">
        ظاهر {loaded} من {total}
      </span>
      {hasMore && (
        <Button variant="outline" className="h-11 rounded-xl font-black" disabled={loading} onClick={onLoadMore}>
          {loading ? 'جارٍ التحميل…' : label}
        </Button>
      )}
    </div>
  )
}
