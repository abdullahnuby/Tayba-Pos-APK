import { useCallback, useEffect, useState } from 'react'
import { LoginSection, ChangeCredentialSection } from './components/login-section'
import { SetupSection } from './components/setup-section'
import { AppShell } from './components/app-shell'
import { LicenseGate } from './components/license-gate'
import { PwaUpdateBanner } from './components/pwa-install'
import { OnlineStorefront } from './components/online-store/OnlineStorefront'
import { shopSlugFromPath } from './lib/online-store'
import type { User } from './lib/types'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { runAutomaticDesktopBackup } from './lib/services/desktopBackupService'
import { useQueryClient } from '@tanstack/react-query'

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
interface SessionUser extends User { role: 'admin'|'manager'|'cashier'; mustChangeCredential?: boolean; organizationSlug?: string; organizationShopCode?: string; shopCode?: string }

export default function App() {
  const shopSlug = typeof window !== 'undefined'
    ? ((window as any).__KAYAN_SHOP_SLUG__ as string | undefined) || shopSlugFromPath(window.location.pathname)
    : null
  if (shopSlug) return <OnlineStorefront slug={shopSlug} />
  return <PosApp />
}

function PosApp() {
  const queryClient = useQueryClient()
  const [view, setView] = useState<View>('loading')
  const [user, setUser] = useState<SessionUser | null>(null)
  const checkSession = useCallback(async () => {
    try {
      const setup = await fetch('/api/auth/setup')
      const setupData = await setup.json()
      if (setupData.needsSetup) { setView('setup'); return }
      const res = await fetch('/api/auth/me')
      const data = await res.json()
      if (res.ok && data.user) { setUser({ ...data.user, organizationShopCode: data.organization?.shopCode }); setView('app') }
      else setView('login')
    } catch { setView('login') }
  }, [])
  useEffect(() => {
    void checkSession()
    if (import.meta.env.VITE_API_MODE !== 'server') void runAutomaticDesktopBackup().catch((error) => console.warn('Automatic desktop backup failed', error))
  }, [checkSession])
  return (
    <LicenseGate>
      <PwaUpdateBanner />
      {view === 'loading' ? <div className="min-h-screen flex items-center justify-center"><div className="size-8 animate-pulse rounded-full bg-primary/30" /></div>
      : view === 'setup' ? <SetupSection onSetupComplete={checkSession} />
      : (view === 'login' || !user) ? <LoginSection onLogin={checkSession} />
      : user.mustChangeCredential ? <ChangeCredentialSection user={user} onDone={checkSession} />
      : <AppErrorBoundary><AppShell user={user} onLogout={async () => { try { await fetch('/api/auth/logout', { method: 'POST' }) } catch { /* clear locally anyway */ } finally { queryClient.clear(); setUser(null); setView('login') } }} /></AppErrorBoundary>}
    </LicenseGate>
  )
}
