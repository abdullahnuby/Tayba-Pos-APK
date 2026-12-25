'use client'

// «مساعد كيان» popup chat: opens over the current section (the page behind
// stays visible), never a full page. Mobile: sheet above the bottom bar.
// Desktop: floating panel in the corner. Backdrop tap, ✕, or Escape closes;
// the floating button toggles it too.
import { Suspense, lazy, useEffect } from 'react'
import { Bot, X } from 'lucide-react'
import { useAppStore } from '@/lib/store'
import { playSound } from '@/lib/sounds'

const OpsAgentSection = lazy(() =>
  import('@/components/sections/ops-agent-section').then((m) => ({ default: m.OpsAgentSection })))

export function OpsAgentPopup() {
  const open = useAppStore((s) => s.assistantOpen)
  const setOpen = useAppStore((s) => s.setAssistantOpen)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prev
    }
  }, [open, setOpen])

  if (!open) return null
  const close = () => { playSound('tap', 'إغلاق المساعد'); setOpen(false) }

  return (
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-label="شات مساعد كيان">
      <button
        type="button" aria-label="إغلاق المساعد" onClick={close}
        className="ops-popup-backdrop absolute inset-0 h-full w-full cursor-default bg-[#1e1b4b]/45 backdrop-blur-[2px]"
      />
      <div className="ops-popup-panel absolute inset-x-2 bottom-[5.5rem] flex max-h-[calc(100dvh-9rem)] flex-col overflow-hidden rounded-3xl bg-[#f6f3ff] shadow-2xl ring-1 ring-black/10 sm:inset-x-auto sm:end-4 sm:bottom-24 sm:w-[27.5rem] sm:max-w-[calc(100vw-2rem)] lg:bottom-6 lg:max-h-[calc(100dvh-3rem)]">
        <div className="flex shrink-0 items-center gap-2 bg-primary px-4 py-3 text-primary-foreground">
          <span className="flex size-9 items-center justify-center rounded-full bg-white/20">
            <Bot className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-black leading-tight">مساعد كيان</p>
            <p className="truncate text-[11px] font-bold opacity-80">مهندس تشغيل المحل — اسأل بالمصري</p>
          </div>
          <button
            type="button" onClick={close} aria-label="إغلاق شات المساعد"
            className="flex size-9 shrink-0 items-center justify-center rounded-full bg-white/20 transition hover:bg-white/30"
          >
            <X className="size-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2.5 sm:p-3">
          <Suspense fallback={<div className="flex min-h-40 items-center justify-center"><div className="size-8 animate-pulse rounded-full bg-primary/30" /></div>}>
            <OpsAgentSection variant="popup" />
          </Suspense>
        </div>
      </div>
    </div>
  )
}
