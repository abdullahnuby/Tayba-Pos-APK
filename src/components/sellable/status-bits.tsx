'use client'

import type { ReactNode } from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import { READINESS_LABEL, type ReadinessState } from '@/lib/sellable'

const TONES: Record<ReadinessState, string> = {
  ready: 'border-[#bbe6c9] bg-[#e8f7ee] text-[#15803d]',
  'needs-approval': 'border-[#ffd9a0] bg-[#fff1d6] text-[#d97706]',
  'needs-device': 'border-[#ffd9a0] bg-[#fff1d6] text-[#d97706]',
  'needs-account': 'border-[#cbd8ea] bg-[#eef3fb] text-[#0b2a5b]',
  'needs-server': 'border-[#cbd8ea] bg-[#eef3fb] text-[#0b2a5b]',
  unknown: 'border-border bg-muted text-muted-foreground',
}

export function StateBadge({ state, label }: { state: ReadinessState; label?: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-black', TONES[state])}>
      <span className="size-1.5 rounded-full bg-current" />
      {label ?? READINESS_LABEL[state]}
    </span>
  )
}

export function PanelCard({
  icon,
  title,
  description,
  badge,
  children,
}: {
  icon: ReactNode
  title: string
  description: string
  badge?: ReactNode
  children: ReactNode
}) {
  return (
    <Card className="min-w-0 rounded-3xl">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <CardTitle className="flex min-w-0 items-center gap-2 text-base font-black">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[#eef3fb] text-[#0b2a5b]">{icon}</span>
            {title}
          </CardTitle>
          {badge}
        </div>
        <CardDescription className="text-xs leading-5">{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  )
}

export function CheckRow({
  checked,
  onChange,
  label,
  hint,
  disabled,
}: {
  checked: boolean
  onChange?: (v: boolean) => void
  label: string
  hint?: string
  disabled?: boolean
}) {
  return (
    <label className={cn('flex items-start gap-2.5 rounded-2xl border bg-card p-3', disabled && 'opacity-60')}>
      <input
        type="checkbox"
        className="mt-0.5 size-5 shrink-0 accent-[#0b2a5b]"
        checked={checked}
        disabled={disabled || !onChange}
        onChange={e => onChange?.(e.target.checked)}
      />
      <span className="min-w-0">
        <span className="block text-sm font-bold">{label}</span>
        {hint && <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">{hint}</span>}
      </span>
    </label>
  )
}

export function HonestNote({ children }: { children: ReactNode }) {
  return <p className="rounded-2xl border border-[#ffd9a0] bg-[#fff1d6] p-3 text-xs leading-5 text-[#92400e]">{children}</p>
}
