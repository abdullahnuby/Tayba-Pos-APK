/**
 * PWA install helpers: platform detection, standalone detection and the
 * service-worker registration with a seller-controlled update flow.
 */

export type InstallPlatform = 'ios' | 'android' | 'desktop' | 'other'

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}

/** Which manual-install instructions to show when no native prompt exists. */
export function detectInstallPlatform(userAgent: string, maxTouchPoints = 0): InstallPlatform {
  const ua = userAgent || ''
  // iPadOS 13+ reports as Macintosh but is touch-first.
  if (/iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && maxTouchPoints > 1)) return 'ios'
  if (/android/i.test(ua)) return 'android'
  if (/windows|macintosh|linux|cros/i.test(ua)) return 'desktop'
  return 'other'
}

export function installInstructions(platform: InstallPlatform): string[] {
  switch (platform) {
    case 'ios':
      return [
        'افتح كيان في متصفح سفاري.',
        'دوس زر المشاركة (المربع والسهم لفوق).',
        'اختار «إضافة إلى الشاشة الرئيسية».',
        'دوس «إضافة» — هتلاقي أيقونة كيان على شاشتك.',
      ]
    case 'android':
      return [
        'افتح كيان في متصفح كروم.',
        'دوس قائمة النقاط التلاتة فوق.',
        'اختار «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».',
        'أكّد التثبيت — هتلاقي أيقونة كيان على شاشتك.',
      ]
    case 'desktop':
      return [
        'افتح كيان في كروم أو إيدج.',
        'دوس أيقونة التثبيت في شريط العنوان، أو قائمة المتصفح.',
        'اختار «تثبيت كيان».',
        'هيتفتح كتطبيق مستقل من سطح المكتب.',
      ]
    default:
      return [
        'افتح قائمة المتصفح.',
        'اختار «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».',
        'أكّد التثبيت — هتلاقي أيقونة كيان على جهازك.',
      ]
  }
}

export interface StandaloneSignals {
  displayModeStandalone: boolean
  displayModeMinimalUi?: boolean
  navigatorStandalone?: boolean
}

/** True when already running as an installed app (no install button needed). */
export function isStandaloneDisplay(signals: StandaloneSignals): boolean {
  return Boolean(
    signals.displayModeStandalone || signals.displayModeMinimalUi || signals.navigatorStandalone,
  )
}

export function currentStandaloneSignals(): StandaloneSignals {
  if (typeof window === 'undefined') return { displayModeStandalone: false }
  return {
    displayModeStandalone: window.matchMedia?.('(display-mode: standalone)').matches ?? false,
    displayModeMinimalUi: window.matchMedia?.('(display-mode: minimal-ui)').matches ?? false,
    navigatorStandalone: Boolean(
      (window.navigator as Navigator & { standalone?: boolean }).standalone,
    ),
  }
}

export const PWA_UPDATE_EVENT = 'kayan:pwa-update-ready'

let waitingWorker: ServiceWorker | null = null
let reloadOnControllerChange = false

/**
 * Register the service worker (production http/https only — never inside
 * Capacitor/Electron file runtimes or the Vite dev server). Updates do NOT
 * auto-activate: they wait for applyPwaUpdate() from the in-app banner so a
 * deploy cannot swap the UI in the middle of a sale.
 */
export function registerServiceWorker(): void {
  if (typeof window === 'undefined' || !import.meta.env.PROD) return
  if (!('serviceWorker' in navigator)) return
  if (!/^https?:$/.test(window.location.protocol)) return

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!reloadOnControllerChange) return
    reloadOnControllerChange = false
    window.location.reload()
  })

  const announce = (worker: ServiceWorker | null) => {
    if (!worker) return
    waitingWorker = worker
    window.dispatchEvent(new CustomEvent(PWA_UPDATE_EVENT))
  }

  void navigator.serviceWorker
    .register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .then((registration) => {
      if (registration.waiting && navigator.serviceWorker.controller) announce(registration.waiting)
      registration.addEventListener('updatefound', () => {
        const installing = registration.installing
        if (!installing) return
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            announce(registration.waiting || installing)
          }
        })
      })
      // Check for a new deploy when the seller returns to the app.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void registration.update().catch(() => undefined)
      })
    })
    .catch(() => undefined)
}

export function hasWaitingPwaUpdate(): boolean {
  return waitingWorker !== null
}

/** Activate the waiting update and reload once it takes control. */
export function applyPwaUpdate(): void {
  if (!waitingWorker) {
    window.location.reload()
    return
  }
  reloadOnControllerChange = true
  waitingWorker.postMessage({ type: 'SKIP_WAITING' })
  waitingWorker = null
  // Safety net: if controllerchange never fires, reload anyway shortly.
  window.setTimeout(() => {
    if (reloadOnControllerChange) {
      reloadOnControllerChange = false
      window.location.reload()
    }
  }, 3000)
}
