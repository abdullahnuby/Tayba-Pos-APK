import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { Brain, PackageSearch, ShoppingCart, TimerReset } from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP } from '@/lib/format'
import { useAppStore } from '@/lib/store'

export function IntelligencePanel() {
  const qc = useQueryClient()
  const setSection = useAppStore(s => s.setSection)
  const [days, setDays] = useState(60)
  const { data, isLoading, isError } = useQuery<any>({
    queryKey: ['intelligence', days],
    queryFn: async () => {
      const r = await fetch(`/api/intelligence?stagnantDays=${days}`)
      if (!r.ok) throw new Error('intelligence')
      return r.json()
    },
  })
  const closeRequested = useMutation({
    mutationFn: async ({ ids, status }: any) => {
      const r = await fetch('/api/customer-requests/close', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, status }),
      })
      const j = await r.json().catch(() => null)
      if (!r.ok) throw new Error(j?.error || 'تعذر إقفال الطلب')
      return j
    },
    onSuccess: (j: any) => {
      toast.success(j.status === 'fulfilled'
        ? `اتقفل ${j.closed} طلب — بلّغ العملاء إن الصنف وصل`
        : `اتجاهل ${j.closed} طلب`)
      qc.invalidateQueries({ queryKey: ['intelligence'] })
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const draft = useMutation({
    mutationFn: async (g: any) => {
      const r = await fetch('/api/intelligence/reorder-draft', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          supplierId: g.supplierId,
          items: g.items.map((x: any) => ({ variantId: x.variantId, quantity: x.suggestedQty, unitCost: x.costPrice })),
          idempotencyKey: crypto.randomUUID(),
        }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error)
      return j
    },
    onSuccess: j => {
      toast.success(`اتعملت مسودة شراء ${j.invoiceNo}`)
      qc.invalidateQueries({ queryKey: ['purchases'] })
      setSection('purchases')
    },
    onError: (e: Error) => toast.error(e.message),
  })

  if (isError) return null

  // Same card footprint while loading as loaded (min-h below), so the
  // dashboard does not jump when the analysis lands.
  const list = (title: string, icon: any, items: any[], render: (x: any) => React.ReactNode) => (
    <Card className="min-w-0">
      <CardContent className="min-h-[248px] p-3">
        <h3 className="mb-2 flex items-center gap-2 text-sm font-black">
          {icon}{title}<Badge variant="secondary">{items?.length || 0}</Badge>
        </h3>
        <div className="space-y-1.5">
          {isLoading ? (
            <div aria-hidden="true" className="space-y-1.5">
              {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-9 rounded-lg" />)}
            </div>
          ) : items?.length ? items.slice(0, 5).map(render)
            : <p className="text-xs text-muted-foreground">مفيش حاجة دلوقتي.</p>}
        </div>
      </CardContent>
    </Card>
  )

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex min-w-0 items-center gap-2 text-base font-black">
          <Brain className="size-5 shrink-0 text-primary" />
          <span className="break-words">ذكاء المحل{data?.branchName ? ` — فرع ${data.branchName}` : ''}</span>
        </h2>
        <div className="ms-auto flex gap-1">
          {[45, 60, 90].map(d => (
            <Button key={d} size="sm" variant={days === d ? 'default' : 'outline'} onClick={() => setDays(d)}>
              واقف {d} يوم
            </Button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2 2xl:grid-cols-4">
        {list('عملاء سألوا (آخر 90 يوم)', <PackageSearch className="size-4" />, data?.requested || [], (x: any) => (
          <div key={x.query + x.size + x.color} className="rounded-lg bg-muted/60 px-2 py-1.5 text-xs">
            <div className="flex justify-between gap-2">
              <span className="min-w-0 break-words">{x.query}{x.size ? ' · ' + x.size : ''}{x.color ? ' · ' + x.color : ''}</span>
              <b className="shrink-0">{x.requests} مرة</b>
            </div>
            {(x.customers || []).filter((c: any) => c.name || c.phone).slice(0, 3).map((c: any, i: number) => (
              <div key={i} className="mt-0.5 flex justify-between gap-2 text-muted-foreground">
                <span className="min-w-0 truncate">{c.name || 'عميل'}</span>
                {c.phone && (
                  <a dir="ltr" className="shrink-0 py-1 font-bold text-primary"
                    href={`https://wa.me/20${String(c.phone).replace(/^0/, '')}`} target="_blank" rel="noreferrer">
                    {c.phone}
                  </a>
                )}
              </div>
            ))}
            {!!x.ids?.length && (
              <div className="mt-1.5 flex gap-1.5">
                <Button size="sm" className="h-10 flex-1 text-[11px]" disabled={closeRequested.isPending}
                  onClick={() => closeRequested.mutate({ ids: x.ids, status: 'fulfilled' })}>
                  اتجاب — إقفال
                </Button>
                <Button size="sm" variant="outline" className="h-10 flex-1 text-[11px]" disabled={closeRequested.isPending}
                  onClick={() => closeRequested.mutate({ ids: x.ids, status: 'dismissed' })}>
                  تجاهل
                </Button>
              </div>
            )}
          </div>
        ))}
        {list('قرب ينفد', <TimerReset className="size-4" />, data?.lowCoverage || [], (x: any) => (
          <div key={x.variantId} className="flex justify-between gap-2 rounded-lg bg-muted/60 px-2 py-1.5 text-xs">
            <span className="min-w-0 truncate">{x.name}</span>
            <b className="shrink-0">{x.quantity} · {x.coverageDays ?? '—'} يوم</b>
          </div>
        ))}
        {list(`واقف — ما تعيدش شراه${data?.stagnantTotal > 5 ? ` (${data.stagnantTotal})` : ''}`,
          <PackageSearch className="size-4" />, data?.stagnant || [], (x: any) => (
            <div key={x.variantId} className="flex justify-between gap-2 rounded-lg bg-muted/60 px-2 py-1.5 text-xs">
              <span className="min-w-0 truncate">{x.name}</span>
              <b className="shrink-0">{x.quantity} · {formatEGP(x.tiedValue)} ج.م</b>
            </div>
          ))}
        <Card className="min-w-0">
          <CardContent className="min-h-[248px] p-3">
            <h3 className="mb-2 flex items-center gap-2 text-sm font-black">
              <ShoppingCart className="size-4" /> مسودة إعادة شراء
              <Badge variant="secondary">{data?.bySupplier?.length || 0}</Badge>
            </h3>
            <div className="space-y-2">
              {isLoading ? (
                <div aria-hidden="true" className="space-y-2">
                  <Skeleton className="h-20 rounded-lg" />
                  <Skeleton className="h-20 rounded-lg" />
                </div>
              ) : data?.bySupplier?.length ? data.bySupplier.slice(0, 3).map((g: any) => (
                <div key={g.supplierId} className="rounded-lg bg-muted/60 p-2 text-xs">
                  <div className="flex justify-between gap-2">
                    <b className="min-w-0 break-words">{g.supplierName || 'مورد'}</b>
                    <span className="shrink-0">{g.items.length} صنف · {formatEGP(g.estimatedCost)} ج.م</span>
                  </div>
                  <Button size="sm" className="mt-2 w-full" disabled={draft.isPending} onClick={() => draft.mutate(g)}>
                    اعمل مسودة شراء للمراجعة
                  </Button>
                </div>
              )) : <p className="text-xs text-muted-foreground">مفيش اقتراحات شراء دلوقتي.</p>}
            </div>
          </CardContent>
        </Card>
      </div>
    </section>
  )
}
