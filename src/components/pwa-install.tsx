'use client'

import { useEffect, useState } from 'react'
import { CheckCircle2, Download, RefreshCw, Share, Smartphone, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  PWA_UPDATE_EVENT,
  applyPwaUpdate,
  currentStandaloneSignals,
  detectInstallPlatform,
  hasWaitingPwaUpdate,
  installInstructions,
  isStandaloneDisplay,
  type BeforeInstallPromptEvent,
} from '@/lib/pwa'

/* The browser fires beforeinstallprompt once, possibly before React mounts
 * the login screen, so the deferred prompt lives at module level and every
 * install button instance subscribes to it. */
let deferredPrompt: BeforeInstallPromptEvent | null = null
let installedFlag = false
const listeners = new Set<() => void>()
let listening = false

function notify() {
  listeners.forEach((listener) => listener())
}

function ensureListening() {
  if (listening || typeof window === 'undefined') return
  listening = true
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    deferredPrompt = event as BeforeInstallPromptEvent
    notify()
  })
  window.addEventListener('appinstalled', () => {
    installedFlag = true
    deferredPrompt = null
    notify()
  })
}

function useInstallState() {
  const [, setTick] = useState(0)
  useEffect(() => {
    ensureListening()
    const listener = () => setTick((tick) => tick + 1)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])
  const installed = installedFlag || isStandaloneDisplay(currentStandaloneSignals())
  return { installed, canPrompt: deferredPrompt !== null }
}

async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferredPrompt) return 'unavailable'
  const prompt = deferredPrompt
  deferredPrompt = null
  notify()
  try {
    await prompt.prompt()
    const choice = await prompt.userChoice
    if (choice.outcome === 'accepted') installedFlag = true
    notify()
    return choice.outcome
  } catch {
    return 'unavailable'
  }
}

/**
 * Clear "install the app" affordance for the login screen and the app
 * drawer/sidebar. Uses the native prompt when Chrome/Edge offer it and
 * falls back to short manual steps (iOS Safari has no install prompt).
 */
export function PwaInstallButton({ compact = false, className }: { compact?: boolean; className?: string }) {
  const { installed, canPrompt } = useInstallState()
  const [showSteps, setShowSteps] = useState(false)
  const [busy, setBusy] = useState(false)
  const platform =
    typeof navigator === 'undefined'
      ? 'other'
      : detectInstallPlatform(navigator.userAgent, navigator.maxTouchPoints)

  if (installed) {
    return (
      <div
        className={cn(
          'flex items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-3 text-sm font-bold text-emerald-700',
          compact ? 'h-10' : 'h-12 justify-center',
          className,
        )}
        role="status"
      >
        <CheckCircle2 className="size-4 shrink-0" />
        <span>تطبيق كيان مثبّت على جهازك</span>
      </div>
    )
  }

  const onClick = async () => {
    if (canPrompt) {
      setBusy(true)
      const outcome = await promptInstall()
      setBusy(false)
      if (outcome === 'unavailable') setShowSteps(true)
      return
    }
    setShowSteps((value) => !value)
  }

  return (
    <div className={className}>
      <Button
        type="button"
        variant="outline"
        onClick={onClick}
        disabled={busy}
        aria-expanded={showSteps}
        className={cn(
          'w-full rounded-2xl border-violet-300 bg-violet-50 font-black text-violet-800 hover:bg-violet-100',
          compact ? 'h-10 text-sm' : 'h-12 text-base',
        )}
      >
        <Download className="size-5" />
        {busy ? 'جارٍ فتح التثبيت…' : 'تثبيت تطبيق كيان'}
        {!compact && <Smartphone className="size-4 opacity-70" />}
      </Button>
      {!compact && (
        <p className="mt-1.5 text-center text-[11px] font-bold text-muted-foreground">
          أندرويد وآيفون وكمبيوتر — من غير متجر تطبيقات، ونفس بياناتك بالظبط
        </p>
      )}
      {showSteps && (
        <ol className="mt-2 space-y-1.5 rounded-2xl border border-violet-200 bg-white/80 p-3 text-right text-xs font-bold leading-5 text-violet-900">
          {installInstructions(platform).map((step, index) => (
            <li key={step} className="flex items-start gap-2">
              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-violet-600 text-[11px] font-black text-white">
                {index + 1}
              </span>
              <span>
                {step}
                {platform === 'ios' && index === 1 && <Share className="ms-1 inline size-3.5 align-[-2px]" />}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/**
 * "Update available" banner. The new service worker waits until the seller
 * taps update, so a deploy never swaps the UI mid-sale.
 */
export function PwaUpdateBanner() {
  const [visible, setVisible] = useState(() => hasWaitingPwaUpdate())
  useEffect(() => {
    const onUpdate = () => setVisible(true)
    window.addEventListener(PWA_UPDATE_EVENT, onUpdate)
    return () => window.removeEventListener(PWA_UPDATE_EVENT, onUpdate)
  }, [])
  if (!visible) return null
  return (
    <div
      className="fixed inset-x-3 bottom-24 z-50 mx-auto flex max-w-md items-center gap-2 rounded-2xl border border-violet-200 bg-white/95 p-2.5 shadow-xl backdrop-blur lg:bottom-6"
      role="status"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-violet-100 text-violet-700">
        <RefreshCw className="size-4" />
      </span>
      <p className="min-w-0 flex-1 text-xs font-black leading-4 text-violet-950">
        فيه تحديث جديد لكيان
        <span className="block font-bold text-muted-foreground">حدّث لما تخلص الفاتورة الحالية</span>
      </p>
      <Button type="button" size="sm" className="h-9 shrink-0 rounded-xl font-black" onClick={applyPwaUpdate}>
        تحديث الآن
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 shrink-0"
        aria-label="تأجيل التحديث"
        onClick={() => setVisible(false)}
      >
        <X className="size-4" />
      </Button>
    </div>
  )
}
