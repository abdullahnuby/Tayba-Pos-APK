'use client'

import { Store } from 'lucide-react'
import { useBranches } from './use-branches'

/** Header branch picker (manager/admin): selection scopes sales,
 *  purchases, stocktake and reports via ?branchId= on API calls. */
export function BranchSwitcher() {
  const { branches, selected, select, isLoading } = useBranches()
  // Reserve the header slot while branches load so the top bar never shifts.
  if (!branches.length) return isLoading
    ? <span aria-hidden="true" className="h-10 w-[110px] shrink-0 rounded-full border border-transparent sm:w-[150px]" />
    : null
  return (
    <label className="flex items-center gap-1.5 rounded-full border bg-secondary py-1 pe-2 ps-2.5 text-[11px] font-bold" title="الفرع الحالي للبيع والشراء والجرد والتقارير">
      <Store className="size-3.5 text-[#0b2a5b]" />
      <select
        aria-label="اختيار الفرع"
        className="max-w-20 bg-transparent font-black text-[#0b2a5b] outline-none sm:max-w-28"
        value={selected?.id || ''}
        onChange={e => select(e.target.value)}
      >
        {branches.map(b => (
          <option key={b.id} value={b.id}>
            {b.name}{b.localOnly ? ' (مسودة محلية)' : ''}
          </option>
        ))}
      </select>
    </label>
  )
}
