import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Toaster } from 'sonner'
import App from './App'
import './styles.css'
import './tablet-input-contract.css'
import { installLocalApi } from './lib/localApi'
import { ensureDailyLocalArchive } from './lib/services/archiveService'
import { NumericPadProvider } from './components/numeric-pad'

// Capacitor is intentionally imported only for native lifecycle compatibility.
// The POS remains fully functional in the browser/PWA runtime as well.

// VITE_API_MODE=server: /api/* goes to the Vercel functions + Neon (shared
// data across phones/branches). Default stays offline-first on the device.
const serverMode = import.meta.env.VITE_API_MODE === 'server'
// Light identity is locked. Remove stale theme/cache state from older builds
// so a phone cannot keep serving the beige/dark UI after a deploy.
document.documentElement.classList.remove('dark')
document.documentElement.classList.add('light')
try { localStorage.removeItem('tayba-theme') } catch { /* private mode */ }
if (serverMode && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.getRegistrations().then(regs => Promise.all(regs.map(r => r.unregister()))).catch(() => undefined)
}
if (serverMode && 'caches' in window) {
  void caches.keys().then(keys => Promise.all(keys.map(k => caches.delete(k)))).catch(() => undefined)
}
if (!serverMode) {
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
