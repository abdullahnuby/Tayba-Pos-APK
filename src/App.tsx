import { Suspense, lazy, useCallback, useEffect, useState } from 'react'
import { LicenseGate } from './components/license-gate'
import { PwaUpdateBanner } from './components/pwa-install'
import { shopSlugFromPath } from './lib/online-store'
import type { User } from './lib/types'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { clearOfflineSession, loadOfflineSession, saveOfflineSession } from './lib/offline/session'
import { setOfflineScope } from './components/sellable/offline-runtime'

// Code-split entry points: a storefront customer (or the login screen)
// must not download the whole POS, and the POS must not download the
// storefront. Sections split further inside AppShell.
const OnlineStorefront = lazy(() =>
  import('./components/online-store/OnlineStorefront').then(m => ({ default: m.OnlineStorefront })))
const AppShell = lazy(() =>
  import('./components/app-shell').then(m => ({ default: m.AppShell })))
const LoginSection = lazy(() =>
  import('./components/login-section').then(m => ({ default: m.LoginSection })))
const ChangeCredentialSection = lazy(() =>
  import('./components/login-section').then(m => ({ default: m.ChangeCredentialSection })))
const SetupSection = lazy(() =>
  import('./components/setup-section').then(m => ({ default: m.SetupSection })))

class AppErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean; message: string }> {
  state = { hasError: false, message: '' }
  static getDerivedStateFromError(error: unknown) { return { hasError: true, message: error instanceof Error ? error.message : 'حدث خطأ غير متوقع' } }
  componentDidCatch(error: Error, _info: ErrorInfo) { console.error('Tayba POS render error', error) }
  render() {
    if (!this.state.hasError) return this.props.children
    return <div dir="rtl" className="min-h-screen flex items-center justify-center p-6 bg-background"><div className="w-full max-w-lg rounded-3xl border bg-card p-8 text-center shadow-lg"><div className="text-2xl font-black">حدث خطأ في الشاشة</div><p className="mt-2 text-sm text-muted-foreground">{this.state.message || 'تعذر عرض هذه الصفحة.'}</p><button className="mt-5 h-12 rounded-2xl bg-primary px-6 font-bold text-primary-foreground" onClick={() => { this.setState({ hasError: false, message: '' }); window.location.reload() }}>إعادة تحميل</button></div></div>
  }
}

type View = 'loading' | 'setup' | 'login' | 'app'
interface SessionUser extends User {
  role: 'admin' | 'manager' | 'cashier'
  mustChangeCredential?: boolean
  organizationSlug?: string
  organizationShopCode?: string
  shopCode?: string
  organizationId?: string | null
  branchId?: string | null
  /** True when running on the local snapshot because the network is down. */
  offlineSession?: boolean
}

const Loading = () => (
  <div className="min-h-screen flex items-center justify-center">
    <div className="size-8 animate-pulse rounded-full bg-primary/30" />
  </div>
)

export default function App() {
  const shopSlug = typeof window !== 'undefined'
    ? document.querySelector<HTMLMetaElement>('meta[name="kayan-shop-slug"]')?.content
      || shopSlugFromPath(window.location.pathname)
    : null
  if (shopSlug) {
    return (
      <Suspense fallback={<Loading />}>
        <OnlineStorefront slug={shopSlug} />
      </Suspense>
    )
  }
  return <PosApp />
}

function PosApp() {
  const queryClient = useQueryClient()
  const [view, setView] = useState<View>('loading')
  const [user, setUser] = useState<SessionUser | null>(null)

  const enterApp = useCallback((nextUser: SessionUser) => {
    if (nextUser.role === 'cashier') {
      try { localStorage.removeItem('kayan-selected-branch-v1') } catch { /* ignore */ }
    }
    setOfflineScope({
      organizationId: nextUser.organizationId ?? null,
      userId: nextUser.id,
      branchId: nextUser.branchId ?? null,
      role: nextUser.role,
    })
    setUser(nextUser)
    setView('app')
  }, [])

  const checkSession = useCallback(async () => {
    try {
      const setup = await fetch('/api/auth/setup')
      const setupData = await setup.json().catch(() => null)
      if (setup.ok && setupData?.needsSetup) { setView('setup'); return }
      const res = await fetch('/api/auth/me')
      const data = await res.json().catch(() => null)
      if (res.ok && data?.user) {
        const nextUser: SessionUser = {
          ...data.user,
          organizationId: data.user.organizationId ?? data.user.organization_id ?? data.organization?.id ?? null,
          branchId: data.user.branchId ?? data.user.branch_id ?? null,
          organizationShopCode: data.organization?.shopCode,
        }
        // Snapshot for offline reopening (no credential stored).
        if (!nextUser.mustChangeCredential) saveOfflineSession(nextUser as any)
        enterApp(nextUser)
        return
      }
      if (res.status === 401 || res.status === 403) {
        // Definitive server answer: the session is gone. Never fall back
        // to the local snapshot, and drop it so it cannot resurrect.
        clearOfflineSession()
        setOfflineScope(null)
        setUser(null)
        setView('login')
        return
      }
      throw new Error(`HTTP ${res.status}`)
    } catch {
      // Network failure (offline reopen / server unreachable): reopen on
      // the local snapshot so the seller can keep selling into the queue.
      const snapshot = loadOfflineSession()
      if (snapshot) {
        enterApp({ ...(snapshot.user as unknown as SessionUser), offlineSession: true })
        return
      }
      setView('login')
    }
  }, [enterApp])

  useEffect(() => {
    void checkSession()
    if (import.meta.env.VITE_API_MODE !== 'server') {
      void import('./lib/services/desktopBackupService')
        .then(m => m.runAutomaticDesktopBackup())
        .catch((error) => console.warn('Automatic desktop backup failed', error))
    }
  }, [checkSession])

  // When connectivity returns while on an offline snapshot, re-verify the
  // real session (and refresh the snapshot) without interrupting selling.
  useEffect(() => {
    if (!user?.offlineSession) return
    const onOnline = () => { void checkSession() }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [user?.offlineSession, checkSession])

  return (
    <LicenseGate>
      <PwaUpdateBanner />
      {user?.offlineSession && view === 'app' && (
        <div dir="rtl" className="bg-[#92400e] px-4 py-2 text-center text-xs font-black text-white">
          وضع الأوفلاين — جلستك المحلية شغالة والفواتير بتتحفظ على الجهاز وتتزامن أول ما النت يرجع
        </div>
      )}
      <Suspense fallback={<Loading />}>
        {view === 'loading' ? <Loading />
        : view === 'setup' ? <SetupSection onSetupComplete={checkSession} />
        : (view === 'login' || !user) ? <LoginSection onLogin={checkSession} />
        : user.mustChangeCredential ? <ChangeCredentialSection user={user} onDone={checkSession} />
        : <AppErrorBoundary><AppShell user={user} onLogout={async () => {
            try { await fetch('/api/auth/logout', { method: 'POST' }) } catch { /* clear locally anyway */ }
            finally {
              clearOfflineSession()
              setOfflineScope(null)
              queryClient.clear()
              setUser(null)
              setView('login')
            }
          }} /></AppErrorBoundary>}
      </Suspense>
    </LicenseGate>
  )
}
