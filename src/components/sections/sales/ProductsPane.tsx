import { Skeleton } from '@/components/ui/skeleton'
import { PackageOpen } from 'lucide-react'
import type { Product } from './sales-types'
import { EmptyState } from '@/components/empty-state'

type Props = {
  loading: boolean
  visible: Product[]
  chooseProduct: (p: Product) => void
  onOpenUnits?: (p: Product) => void
  money: (value: number) => string
}

export function ProductsPane({ loading, visible, chooseProduct, onOpenUnits, money }: Props) {
  return (
    <div className="pos-products-pane min-h-0 flex-1 overflow-y-auto p-2 sm:p-4 lg:p-5">
      {loading ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
          {Array.from({ length: 12 }).map((_, i) => (
            <Skeleton key={i} className="h-[156px] rounded-[20px]" />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <EmptyState
          title="لا توجد أصناف مطابقة"
          description="جرّب كلمة بحث أخرى أو غيّر التصنيف. يمكنك أيضًا إدخال الباركود مباشرة."
          icon={PackageOpen}
          className="mx-auto max-w-xl"
        />
      ) : (
        <div className="pos-product-grid grid grid-cols-3 gap-1.5 sm:gap-3 xl:grid-cols-4 2xl:grid-cols-5">
          {visible.map(p => {
            const stock = p.variants.reduce((s, v) => s + v.quantity, 0)
            const minPrice = p.variants.length ? Math.min(...p.variants.map(v => v.sellPrice)) : 0
            const outOfStock = stock === 0
            const hasPack = p.variants.some(v => v.quantity > 0 && ((v.quarterDozenPrice ?? 0) > 0 || (v.halfDozenPrice ?? 0) > 0 || (v.dozenPrice ?? 0) > 0))
            const categoryName = p.category?.name || 'بدون تصنيف'

            return (
              <button
                key={p.id}
                type="button"
                disabled={outOfStock}
                onClick={() => chooseProduct(p)}
                aria-label={outOfStock ? `${p.name} — نفد المخزون` : `اختيار ${p.name}`}
                className="kayan-product-card group flex w-full flex-col disabled:cursor-not-allowed disabled:opacity-55"
              >
                {hasPack && onOpenUnits && (
                  <span
                    role="button"
                    tabIndex={0}
                    aria-label={`وحدات ودستة ${p.name}`}
                    onClick={e => { e.stopPropagation(); onOpenUnits(p) }}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onOpenUnits(p) } }}
                    className="kayan-pack-chip absolute start-1 top-1 z-10 inline-flex h-4 items-center rounded-full bg-amber-100 px-1.5 text-[9px] font-black leading-none text-amber-800 shadow-sm active:scale-95" style={{ height: 16, lineHeight: 1 }}
                  >دستة</span>
                )}
                <div className="flex w-full items-start justify-between gap-2 pt-1 max-sm:hidden">
                  <span className="kayan-product-card__category max-sm:hidden" title={categoryName}>{categoryName}</span>
                  <span className={outOfStock ? 'rounded-full bg-destructive/10 px-2 py-1 text-[10px] font-black text-destructive' : 'kayan-product-card__stock'}>
                    <span className={`size-1.5 rounded-full ${outOfStock ? 'bg-destructive' : 'bg-primary'}`} />
                    {outOfStock ? 'نفد' : `${stock} متاح`}
                  </span>
                </div>

                <div className={`flex w-full flex-1 items-center justify-center px-0.5 text-center sm:min-h-[72px] sm:px-1 sm:py-3 ${hasPack && onOpenUnits ? "pb-1 pt-4" : "py-1"}`}>
                  <div className="line-clamp-2 text-[12.5px] font-black leading-4 sm:line-clamp-3 sm:text-[15px] sm:leading-6" title={p.name}>
                    {p.name}
                  </div>
                </div>

                <div className="mt-auto flex w-full items-center justify-between gap-1 border-t border-border/60 pt-1 sm:justify-center sm:pt-2">
                  <div className="text-sm font-black leading-none text-primary sm:text-[17px]">{money(minPrice)}</div>
                  <span className={`text-[9px] font-black sm:hidden ${outOfStock ? 'text-destructive' : 'text-muted-foreground'}`}>{outOfStock ? 'نفد' : `${stock} متاح`}</span>
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
