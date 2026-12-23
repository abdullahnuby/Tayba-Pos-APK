import { Skeleton } from '@/components/ui/skeleton'
import { PackageOpen } from 'lucide-react'
import type { Product } from './sales-types'
import { EmptyState } from '@/components/empty-state'

type Props = {
  loading: boolean
  visible: Product[]
  chooseProduct: (p: Product) => void
  money: (value: number) => string
}

export function ProductsPane({ loading, visible, chooseProduct, money }: Props) {
  return (
    <div className="pos-products-pane min-h-0 flex-1 overflow-y-auto p-2 sm:p-4 lg:p-5">
      {loading ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
          {Array.from({ length: 12 }).map((_, i) => (
            <Skeleton key={i} className="h-[112px] rounded-[20px] sm:h-[124px]" />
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
            const categoryName = p.category?.name || 'بدون تصنيف'

            return (
              <button
                key={p.id}
                type="button"
                disabled={outOfStock}
                onClick={() => chooseProduct(p)}
                aria-label={outOfStock ? `${p.name} — نفد المخزون` : `اختيار ${p.name}`}
                className="kayan-product-card group flex w-full min-w-0 flex-col disabled:cursor-not-allowed disabled:opacity-75"
              >
                <div className="flex w-full flex-nowrap items-start justify-between gap-2 pt-1 max-sm:hidden">
                  <span className="kayan-product-card__category max-sm:hidden" title={categoryName}>{categoryName}</span>
                  <span className={outOfStock ? 'shrink-0 whitespace-nowrap rounded-full bg-destructive/10 px-2 py-1 text-[11px] font-black text-destructive' : 'kayan-product-card__stock shrink-0 whitespace-nowrap'}>
                    <span className={`size-1.5 rounded-full ${outOfStock ? 'bg-destructive' : 'bg-primary'}`} />
                    {outOfStock ? 'نفد' : `${stock} متاح`}
                  </span>
                </div>

                <div className="flex w-full min-w-0 flex-1 items-center justify-center overflow-hidden px-0.5 py-1 text-center sm:min-h-[46px] sm:px-1 sm:py-2">
                  <div className="line-clamp-2 break-words text-[12.5px] font-black leading-4 sm:text-[14px] sm:leading-5" title={p.name}>
                    {p.name}
                  </div>
                </div>

                <div className="mt-auto flex w-full shrink-0 items-center justify-between gap-1 border-t border-border/60 pt-1 sm:justify-center sm:pt-2">
                  <div className="text-sm font-black leading-none text-primary sm:text-[17px]">{money(minPrice)}</div>
                  <span className={`text-[11px] font-black sm:hidden ${outOfStock ? 'text-destructive' : 'text-muted-foreground'}`}>{outOfStock ? 'نفد' : `${stock} متاح`}</span>
                </div>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
