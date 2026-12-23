'use client'

import { useCallback, useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { readJson, writeJson, SELLABLE_KEYS, type BranchInfo } from '@/lib/sellable'

const EVENT = 'kayan-selected-branch-changed'

export function getSelectedBranchId(): string {
  try {
    return localStorage.getItem(SELLABLE_KEYS.selectedBranch) || ''
  } catch {
    return ''
  }
}

export function setSelectedBranchId(id: string) {
  try {
    if (id) localStorage.setItem(SELLABLE_KEYS.selectedBranch, id)
    else localStorage.removeItem(SELLABLE_KEYS.selectedBranch)
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: id }))
}

/**
 * Branches from GET /api/branches (server mode). In local/offline mode that
 * endpoint does not exist, so branches are local drafts only and are
 * labelled as such — they do not split inventory by themselves.
 *
 * Selecting a branch scopes POS/purchases/stocktake/reports: main.tsx
 * appends ?branchId= to API calls and the server verifies access
 * (manager/admin any shop branch, cashier own branch only).
 */
export function useBranches() {
  const qc = useQueryClient()
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const [selectedId, setSelectedId] = useState<string>(() => getSelectedBranchId())
  const [localBranches, setLocalBranches] = useState<BranchInfo[]>(() => readJson(SELLABLE_KEYS.localBranches, []))

  useEffect(() => {
    const on = (e: Event) => setSelectedId((e as CustomEvent<string>).detail || '')
    window.addEventListener(EVENT, on)
    return () => window.removeEventListener(EVENT, on)
  }, [])

  const query = useQuery<BranchInfo[]>({
    queryKey: ['branches'],
    queryFn: async () => {
      const r = await fetch('/api/branches')
      if (!r.ok) throw new Error('branches')
      const data = await r.json()
      const rows = Array.isArray(data) ? data : data.items || []
      return rows.map((b: any) => ({ id: String(b.id), code: String(b.code || ''), name: String(b.name || ''), address: b.address ?? null, phone: b.phone ?? null }))
    },
    enabled: serverMode,
    retry: false,
  })

  const branches: BranchInfo[] = serverMode && query.data?.length ? query.data : localBranches
  const selected = branches.find(b => b.id === selectedId) || branches[0] || null

  const select = useCallback((id: string) => {
    setSelectedBranchId(id)
    // Everything branch-scoped refetches under the new branch.
    void qc.invalidateQueries()
  }, [qc])

  const addLocalBranch = useCallback((branch: BranchInfo) => {
    setLocalBranches(prev => {
      const next = [...prev.filter(b => b.code !== branch.code), branch]
      writeJson(SELLABLE_KEYS.localBranches, next)
      return next
    })
  }, [])

  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: ['branches'] }), [qc])

  return { serverMode, branches, selected, selectedId: selected?.id || '', select, addLocalBranch, refresh, isLoading: query.isLoading, apiError: serverMode && query.isError }
}
