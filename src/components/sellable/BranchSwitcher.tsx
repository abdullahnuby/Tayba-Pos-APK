'use client'

import { Store } from 'lucide-react'
import { useBranches } from './use-branches'

/** Compact branch picker for the header. Selection is a UI preference until
 *  the API accepts branchId on reads — see use-branches.ts. */
export function BranchSwitcher() {
  const { branches, selected, select, isLoading } = useBranches()
  // Reserve the header slot while branches load so the top bar never shifts.
  if (!branches.length) return isLoading
    ? <span aria-hidden="true" className="hidden h-10 w-[150px] shrink-0 rounded-full border border-transparent sm:block" />
    : null
  return (
    <label className="hidden items-center gap-1.5 rounded-full border bg-secondary py-1 pe-2 ps-2.5 text-[11px] font-bold sm:flex" title="الفرع المختار للعرض — تفعيله على البيع والمخزون يحتاج دعم API">
      <Store className="size-3.5 text-[#0b2a5b]" />
      <select
        aria-label="اختيار الفرع"
        className="max-w-28 bg-transparent font-black text-[#0b2a5b] outline-none"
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
