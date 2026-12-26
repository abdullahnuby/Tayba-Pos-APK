'use client'

import { CloudOff, Wifi } from 'lucide-react'
import { useAppStore } from '@/lib/store'
import { useOfflineStatus } from './offline-runtime'

/** Header sync badge for every role. Managers/admins tap through to the
 *  launch hub queue; cashiers just see the state (POS wiring is pending). */
export function OfflineStatusBadge({ role }: { role: string }) {
  const status = useOfflineStatus()
  const openSettings = useAppStore(s => s.openSettings)
  const pending = status.stats.pending + status.stats.failed + status.stats.syncing
  const conflict = status.stats.conflict
  const storageFull = !status.queuePersistence.ok
  const label = storageFull
    ? 'تخزين الجهاز مليان — الفواتير مش محفوظة'
    : conflict
    ? `${conflict} تعارض مزامنة`
    : pending
      ? `${pending} فاتورة معلقة`
      : status.online
        ? 'متصل'
        : 'غير متصل'
  const tone = storageFull
    ? 'border-red-300 bg-red-50 text-red-700'
    : conflict
    ? 'border-[#ffd9a0] bg-[#fff1d6] text-[#d97706]'
    : pending || !status.online
      ? 'border-[#ffd9a0] bg-[#fff1d6] text-[#d97706]'
      : 'border-[#bbe6c9] bg-[#e8f7ee] text-[#15803d]'
  return (
    <button
      type="button"
      onClick={() => { if (role !== 'cashier') openSettings('backup') }}
      className={`hidden items-center gap-1.5 min-h-10 rounded-full border px-3 py-1 text-xs font-black sm:flex ${tone}`}
      title={storageFull ? 'فضّي مساحة على الجهاز وما تقفلش التطبيق لحد ما الفواتير تتحفظ/تتزامن' : status.catalog ? `كاش الكتالوج: ${status.catalog.productCount} منتج` : 'كاش الكتالوج فاضي'}
      aria-label={`حالة المزامنة: ${label}`}
    >
      {status.online ? <Wifi className="size-3.5" /> : <CloudOff className="size-3.5" />}
      {label}
    </button>
  )
}
