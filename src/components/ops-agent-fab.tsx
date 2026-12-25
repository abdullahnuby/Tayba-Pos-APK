'use client'

// Floating «مساعد كيان» button: visible in every section (manager only),
// draggable by finger or mouse, position remembered per device, badge with
// the operations-alert count, its own sound. Tap opens the assistant;
// dragging never opens it by accident; double-tap / long-press resets the
// position. It stays above the mobile bottom bar and below the header, so
// it never covers the POS center button.
import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Bot } from 'lucide-react'
import { useAppStore } from '@/lib/store'
import {
  FAB_SIZE, clampFabPos, clearFabPos, defaultFabPos, isFabDrag,
  loadFabPos, saveFabPos, type FabPos,
} from '@/lib/ops-fab'
import { playSound } from '@/lib/sounds'

const viewport = () => ({ width: window.innerWidth, height: window.innerHeight })

export function OpsAgentFab({ role }: { role: 'admin' | 'manager' | 'cashier' }) {
  const setSection = useAppStore((s) => s.setSection)
  const activeSection = useAppStore((s) => s.activeSection)
  const [pos, setPos] = useState<FabPos | null>(null)
  const dragRef = useRef<{ startX: number; startY: number; orig: FabPos; moved: boolean } | null>(null)
  const longPressRef = useRef<number | null>(null)

  // Alert badge shares the assistant overview cache; manager-only endpoint.
  const overview = useQuery<any>({
    queryKey: ['ops-agent-overview'],
    queryFn: async () => {
      const r = await fetch('/api/ops-agent/overview')
      const j = await r.json().catch(() => null)
      if (!r.ok) throw new Error(j?.error || 'ops')
      return j
    },
    retry: false,
    refetchInterval: 60_000,
    enabled: role !== 'cashier',
  })
  const alertCount = overview.data?.alerts?.length ?? 0

  useEffect(() => {
    setPos(loadFabPos(viewport()))
    const onResize = () => setPos((p) => (p ? clampFabPos(p, viewport()) : p))
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [])

  if (role === 'cashier' || !pos) return null

  const reset = () => {
    clearFabPos()
    setPos(defaultFabPos(viewport()))
    playSound('assistant')
  }

  return (
    <button
      type="button"
      data-sound="none"
      aria-label={alertCount > 0
        ? `مساعد كيان — ${alertCount} تنبيه تشغيل. اسحب لتغيير مكانه`
        : 'مساعد كيان. اسحب لتغيير مكانه'}
      title="مساعد كيان — اسحب لتغيير مكانه، دوس مرتين لإرجاعه"
      className="fixed z-50 flex touch-none select-none items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg shadow-primary/40 ring-2 ring-white/70 transition-shadow active:shadow-xl"
      style={{
        width: FAB_SIZE, height: FAB_SIZE,
        left: pos.x, top: pos.y,
        minWidth: 44, minHeight: 44,
      }}
      onPointerDown={(e) => {
        dragRef.current = { startX: e.clientX, startY: e.clientY, orig: pos, moved: false }
        ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
        longPressRef.current = window.setTimeout(() => {
          if (dragRef.current && !dragRef.current.moved) reset()
        }, 700)
      }}
      onPointerMove={(e) => {
        const d = dragRef.current
        if (!d) return
        const dx = e.clientX - d.startX
        const dy = e.clientY - d.startY
        if (isFabDrag(dx, dy)) {
          d.moved = true
          if (longPressRef.current) window.clearTimeout(longPressRef.current)
          setPos(clampFabPos({ x: d.orig.x + dx, y: d.orig.y + dy }, viewport()))
        }
      }}
      onPointerUp={(e) => {
        const d = dragRef.current
        dragRef.current = null
        if (longPressRef.current) window.clearTimeout(longPressRef.current)
        if (!d) return
        if (d.moved) {
          saveFabPos(clampFabPos(
            { x: d.orig.x + (e.clientX - d.startX), y: d.orig.y + (e.clientY - d.startY) },
            viewport()))
          playSound('tap', 'مساعد')
        } else {
          playSound('assistant')
          if (activeSection !== 'ops-agent') setSection('ops-agent')
          else window.scrollTo({ top: 0, behavior: 'smooth' })
        }
      }}
      onPointerCancel={() => {
        dragRef.current = null
        if (longPressRef.current) window.clearTimeout(longPressRef.current)
      }}
      onDoubleClick={(e) => { e.preventDefault(); reset() }}
    >
      <Bot className="size-7" />
      {alertCount > 0 && (
        <span
          aria-hidden
          className="absolute -top-1 -end-1 inline-flex min-w-5 items-center justify-center rounded-full bg-[#dc2626] px-1 text-[10px] font-black text-white ring-2 ring-white"
        >
          {alertCount}
        </span>
      )}
    </button>
  )
}
