import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Toaster } from 'sonner'
import App from './App'
import '@fontsource-variable/cairo'
import './styles.css'
import './tablet-input-contract.css'
import { NumericPadProvider } from './components/numeric-pad'
import { initInstallPromptCapture, registerServiceWorker } from './lib/pwa'
import { Capacitor } from '@capacitor/core'
import { resolveApiUrl, runtimeApiBase, runtimeServerMode } from './lib/api-base'
import { installGlobalSounds } from './lib/sounds'

// Capacitor is intentionally imported only for native lifecycle compatibility.
// The POS remains fully functional in the browser/PWA runtime as well.

// VITE_API_MODE=server: /api/* goes to the Vercel functions + Neon (shared
// data across phones/branches). Default stays offline-first on the device.
const isNativeShell = Capacitor.isNativePlatform()
const serverMode = runtimeServerMode(import.meta.env.VITE_API_MODE, isNativeShell)
// Light identity is locked. Remove stale theme/cache state from older builds
// so a phone cannot keep serving the beige/dark UI after a deploy.
document.documentElement.classList.remove('dark')
document.documentElement.classList.add('light')
try { localStorage.removeItem('tayba-theme') } catch { /* private mode */ }
// Installable PWA. sw.js is network-first for the shell and never caches
// /api/*, so deploys land on the next online load and money data is never
// served stale; the cached shell is only an offline fallback.
// Capture Chrome's one-shot install prompt before React mounts, so the
// in-app install button works even when the seller lands in the POS.
initInstallPromptCapture()
// Every button has its own sound, desktop and mobile (header speaker mutes).
installGlobalSounds()
registerServiceWorker()
if (serverMode) {
  // Manager branch switcher is real: the selected branch rides on every
  // branch-scoped API call as ?branchId= (server verifies access; cashiers
  // never set it — cleared on cashier login). Offline sync is excluded:
  // each queued sale carries the branch it was rung up in, and a stale
  // selected branch must not fail or re-home the whole batch.
  const originalFetch = window.fetch.bind(window)
  const apiBase = runtimeApiBase(import.meta.env.VITE_API_BASE_URL, isNativeShell)
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const raw = typeof input === 'string' ? input
        : input instanceof URL ? input.href : input.url
      const url = new URL(raw, location.origin)
      const selected = localStorage.getItem('kayan-selected-branch-v1') || ''
      if (url.origin === location.origin && url.pathname.startsWith('/api/')) {
        if (/^[0-9a-f-]{36}$/i.test(selected) && !url.searchParams.has('branchId')
          && !/^\/api\/(auth|branches|shop|billing|admin|drive|backups|client-errors|onboarding|sync)/.test(url.pathname))
          url.searchParams.set('branchId', selected)
        // Bundled Capacitor shell: /api/* must reach the production
        // server (same database as the web app), with the session
        // cookie attached cross-site.
        const target = resolveApiUrl(url.pathname + url.search, apiBase, location.origin)
        if (target !== url.pathname + url.search) {
          if (typeof input !== 'string' && !(input instanceof URL))
            input = new Request(target, input)
          else input = target
          init = { ...init, credentials: 'include' }
        } else if (url.searchParams.has('branchId')) {
          input = url.pathname + url.search
        }
      }
    } catch { /* fall through with the original request */ }
    return originalFetch(input as any, init)
  }
}
if (!serverMode) {
  // Local mode only: sql.js + the whole local API stay out of the server
  // bundle (login/storefront/POS on Vercel never download them).
  const [{ installLocalApi }, { ensureDailyLocalArchive }] = await Promise.all([
    import('./lib/localApi'),
    import('./lib/services/archiveService'),
  ])
  installLocalApi()
  void ensureDailyLocalArchive().catch(() => undefined)
}
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
        <NumericPadProvider />
        <Toaster position="bottom-center" richColors offset={{ bottom: 96 }} mobileOffset={{ bottom: 96 }} />
          </QueryClientProvider>
  </React.StrictMode>,
)
