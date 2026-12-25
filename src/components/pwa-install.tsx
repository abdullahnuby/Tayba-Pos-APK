'use client'

import { useEffect, useState } from 'react'
import { CheckCircle2, Download, RefreshCw, Share, Smartphone, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { KAYAN_APK_DOWNLOAD_URL, isNativeShell, shouldShowApkDownload } from '@/lib/apk-download'
import {
  PWA_UPDATE_EVENT,
  applyPwaUpdate,
  currentStandaloneSignals,
  detectInstallPlatform,
  hasWaitingPwaUpdate,
  installInstructions,
  installPromptState,
  isStandaloneDisplay,
  promptAppInstall,
  subscribeInstallPrompt,
} from '@/lib/pwa'

/* The deferred install prompt is captured at app start in lib/pwa
 * (initInstallPromptCapture in main.tsx) so it is never lost when this
 * button mounts late (drawer) or not at all (seller lands in the POS). */
function useInstallState() {
  const [, setTick] = useState(0)
  useEffect(() => subscribeInstallPrompt(() => setTick((tick) => tick + 1)), [])
  const { canPrompt, installed: installedFlag } = installPromptState()
  const installed = installedFlag || isStandaloneDisplay(currentStandaloneSignals())
  return { installed, canPrompt }
}

/**
 * Direct Android APK download. One tap starts downloading the file —
 * no store, no preview page. The APK is the server-mode shell, so it
 * shares the exact same data as the web app. Hidden on iOS (an APK
 * cannot install there) and inside the APK itself.
 */
export function ApkDownloadButton({ compact = false, className }: { compact?: boolean; className?: string }) {
  const platform =
    typeof navigator === 'undefined'
      ? 'other'
      : detectInstallPlatform(navigator.userAgent, navigator.maxTouchPoints)
  if (!shouldShowApkDownload(platform, isNativeShell())) return null
  return (
    <div className={className}>
      <Button
        asChild
        variant="outline"
        className={cn(
          'w-full rounded-2xl border-emerald-300 bg-emerald-50 font-black text-emerald-800 hover:bg-emerald-100',
          compact ? 'h-10 text-sm' : 'h-12 text-base',
        )}
      >
        <a href={KAYAN_APK_DOWNLOAD_URL} download="kayan-pos.apk" rel="noopener">
          <Smartphone className="size-5" />
          تحميل تطبيق أندرويد APK
        </a>
      </Button>
      {!compact && (
        <p className="mt-1.5 text-center text-[11px] font-bold text-muted-foreground">
          تحميل مباشر على طول — ونفس بيانات البرنامج بالظبط
        </p>
      )}
    </div>
  )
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
      <div className={className}>
        <div
          className={cn(
            'flex items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-3 text-sm font-bold text-emerald-700',
            compact ? 'h-10' : 'h-12 justify-center',
          )}
          role="status"
        >
          <CheckCircle2 className="size-4 shrink-0" />
          <span>تطبيق كيان مثبّت على جهازك</span>
        </div>
        <ApkDownloadButton compact={compact} className="mt-2" />
      </div>
    )
  }

  const onClick = async () => {
    if (canPrompt) {
      setBusy(true)
      const outcome = await promptAppInstall()
      setBusy(false)
      // The native prompt is single-use: after a dismissal it is gone,
      // so show the manual steps right away instead of leaving a button
      // that silently changed meaning.
      if (outcome === 'unavailable' || outcome === 'dismissed') setShowSteps(true)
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
      <ApkDownloadButton compact={compact} className="mt-2" />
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
