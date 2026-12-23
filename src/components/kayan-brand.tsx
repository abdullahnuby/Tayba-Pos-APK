import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export function KayanMark({ className }: { className?: string }) {
  return (
    <span className={cn('kayan-mark', className)} aria-hidden="true">
      <img src="/kayan-mark.svg" alt="" className="kayan-mark__image" />
    </span>
  )
}

export function KayanBrand({ compact = false, className, onDark = false }: { compact?: boolean; className?: string; onDark?: boolean }) {
  return (
    <div className={cn('kayan-brand', compact && 'is-compact', className)}>
      <img src={onDark ? "/kayan-logo-light.svg" : "/kayan-logo.svg"} alt="KAYAN — كيان" className="kayan-brand__logo" />
      {compact && <KayanMark className="kayan-brand__compact-mark" />}
    </div>
  )
}

export function KayanPageHeader({
  eyebrow, title, description, actions, className,
}: {
  eyebrow?: string
  title: string
  description?: string
  actions?: ReactNode
  className?: string
}) {
  // Abdullah (2026-12-23): no page title/description under the top bar —
  // the header stays, only the page's action buttons remain here.
  void eyebrow; void title; void description
  if (!actions) return null
  return (
    <div className={cn('flex flex-wrap items-center justify-end gap-2', className)}>
      {actions}
    </div>
  )
}
