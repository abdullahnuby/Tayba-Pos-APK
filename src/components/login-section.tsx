'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardDescription } from '@/components/ui/card'
import { Loader2, Lock, Store, User } from 'lucide-react'
import { openNumericPad } from '@/components/numeric-pad'
import { motion } from 'framer-motion'
import { toast } from 'sonner'
import { KayanBrand } from '@/components/kayan-brand'
import { PwaInstallButton } from '@/components/pwa-install'

interface LoginProps { onLogin: () => void }

const SLUG_KEY = 'kayan-organization-slug'

/**
 * Login + self-serve signup (server mode).
 * organizationSlug is optional: only needed when the same username+PIN
 * exists in more than one store — the server answers
 * 409 ORGANIZATION_SLUG_REQUIRED and we then reveal + focus the field.
 */
export function LoginSection({ onLogin }: LoginProps) {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const [mode, setMode] = useState<'login' | 'signup'>('login')
  const [username, setUsername] = useState('')
  const [pin, setPin] = useState('')
  const [slug, setSlug] = useState(() => { try { return localStorage.getItem(SLUG_KEY) || '' } catch { return '' } })
  const [slugNeeded, setSlugNeeded] = useState(false)
  const [showSlug, setShowSlug] = useState(Boolean(slug))
  const [storeName, setStoreName] = useState('')
  const [ownerName, setOwnerName] = useState('')
  const [planCode, setPlanCode] = useState<'trial' | 'basic' | 'growth'>('trial')
  const [loading, setLoading] = useState(false)

  const pinValid = /^\d{4,8}$/.test(pin)

  async function submitLogin(e: React.FormEvent) {
    e.preventDefault()
    if (!username || !pinValid) { toast.error('أدخل اسم المستخدم وPIN من 4 إلى 8 أرقام'); return }
    if (slugNeeded && !slug.trim()) { toast.error('أدخل كود المتجر (slug) للدخول'); return }
    setLoading(true)
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), pin, ...(slug.trim() ? { organizationSlug: slug.trim().toLowerCase() } : {}) }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        if (res.status === 409 && data.code === 'ORGANIZATION_SLUG_REQUIRED') {
          setSlugNeeded(true)
          setShowSlug(true)
          toast.error('اسم المستخدم موجود في أكثر من متجر — أدخل كود المتجر')
          setTimeout(() => document.getElementById('login-slug')?.focus(), 50)
          return
        }
        toast.error(data.error || 'فشل تسجيل الدخول')
        return
      }
      try {
        const usedSlug = data.user?.organizationSlug || slug.trim()
        if (usedSlug) localStorage.setItem(SLUG_KEY, usedSlug)
      } catch { /* ignore */ }
      toast.success(`أهلاً ${(data.user?.name ?? data.name)}!`)
      onLogin()
    } catch { toast.error('تعذر تسجيل الدخول — تحقق من الاتصال') }
    finally { setLoading(false) }
  }

  async function submitSignup(e: React.FormEvent) {
    e.preventDefault()
    if (!storeName.trim() || !ownerName.trim() || !/^[a-z0-9._-]{3,40}$/.test(username.trim().toLowerCase()) || !pinValid) {
      toast.error('اسم المتجر واسمك واسم مستخدم إنجليزي وPIN من 4 إلى 8 أرقام مطلوبة')
      return
    }
    setLoading(true)
    try {
      const res = await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          organizationName: storeName.trim(),
          username: username.trim().toLowerCase(),
          name: ownerName.trim(),
          pin,
          planCode,
          ...(slug.trim() ? { slug: slug.trim().toLowerCase() } : {}),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error(data.error || 'فشل إنشاء المتجر'); return }
      try { if (data.organization?.slug) localStorage.setItem(SLUG_KEY, data.organization.slug) } catch { /* ignore */ }
      toast.success(`اتعمل متجرك! كود المتجر: ${data.organization?.slug || slug} — تجربة 14 يوم بدأت`)
      onLogin()
    } catch { toast.error('تعذر إنشاء المتجر — تحقق من الاتصال') }
    finally { setLoading(false) }
  }

  const pinField = (
    <div className="space-y-2">
      <Label htmlFor="login-pin">PIN</Label>
      <button type="button" id="login-pin" onClick={() => openNumericPad({ value: pin, title: 'PIN الدخول — 4 إلى 8 أرقام', decimal: false, maxLength: 8, password: true, onCommit: setPin })} className={`flex h-14 w-full items-center justify-center rounded-2xl border bg-background px-3 text-lg font-black ${pin ? 'tracking-[0.65em]' : 'tracking-normal'}`} style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }} aria-label="إدخال PIN من 4 إلى 8 أرقام">
        <Lock className="me-2 size-5 text-muted-foreground" />{pin ? '•'.repeat(pin.length) : 'أدخل PIN'}
      </button>
      <div className="mt-2 flex items-center justify-center gap-3" aria-label="حالة PIN">{[0, 1, 2, 3].map(i => <span key={i} className={`size-3 rounded-full border-2 ${pin.length > i ? 'border-primary bg-primary' : 'border-muted-foreground/30 bg-transparent'}`} />)}</div>
    </div>
  )

  const slugField = (
    <div className="space-y-2">
      <Label htmlFor="login-slug">كود المتجر {slugNeeded ? '*' : '(اختياري)'}</Label>
      <div className="relative">
        <Store className="absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input id="login-slug" value={slug} onChange={e => setSlug(e.target.value)} placeholder="store-slug" dir="ltr" className="h-12 ps-9 text-left" autoComplete="organization" />
      </div>
      <p className="text-xs text-muted-foreground">{mode === 'signup' ? 'لو سبته فاضي هنولّده من اسم المتجر، وهيظهر لك بعد الإنشاء.' : 'محتاجه بس لو اسم المستخدم موجود في أكتر من متجر.'}</p>
    </div>
  )

  return <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-[#eef3fb] via-background to-[#fff1d6] p-4">
    <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: .5, ease: 'easeOut' }} className="w-full max-w-md">
      <Card className="shadow-2xl border-border/50">
        <CardHeader className="text-center pb-6 pt-8">
          <KayanBrand className="mx-auto justify-center [&_.kayan-brand__logo]:w-[250px]" />
          <CardDescription className="text-base mt-1">{mode === 'signup' ? 'إنشاء متجر جديد — تجربة 14 يوم' : 'نظام تشغيل المتجر'}</CardDescription>
        </CardHeader>
        <CardContent className="pb-8">
          {mode === 'login' ? (
            <form onSubmit={submitLogin} className="space-y-4">
              <div className="space-y-2"><Label htmlFor="login-username">اسم المستخدم</Label><div className="relative"><User className="absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input id="login-username" value={username} onChange={e => setUsername(e.target.value)} placeholder="اسم المستخدم" className="pr-9 h-12" autoComplete="username" /></div></div>
              {pinField}
              {showSlug ? slugField : (
                <button type="button" className="text-xs font-bold text-[#0b2a5b] underline-offset-2 hover:underline" onClick={() => setShowSlug(true)}>عندي كود متجر (slug)</button>
              )}
              <Button type="submit" className="w-full h-14 text-base font-bold rounded-2xl" disabled={loading || !pinValid}>{loading ? <><Loader2 className="size-5 animate-spin" /> جارٍ الدخول...</> : 'دخول'}</Button>
              {serverMode && <Button type="button" variant="outline" className="w-full h-12 rounded-2xl font-bold" onClick={() => setMode('signup')}>متجر جديد؟ أنشئ حسابك وتجربة 14 يوم</Button>}
            </form>
          ) : (
            <form onSubmit={submitSignup} className="space-y-4">
              <div className="space-y-2"><Label htmlFor="signup-store">اسم المتجر *</Label><Input id="signup-store" value={storeName} onChange={e => setStoreName(e.target.value)} placeholder="مثال: طيبه ستور" className="h-12" /></div>
              <div className="space-y-2"><Label htmlFor="signup-owner">اسمك *</Label><Input id="signup-owner" value={ownerName} onChange={e => setOwnerName(e.target.value)} placeholder="الاسم الكامل" className="h-12" autoComplete="name" /></div>
              <div className="space-y-2"><Label htmlFor="signup-username">اسم المستخدم *</Label><Input id="signup-username" value={username} onChange={e => setUsername(e.target.value)} placeholder="admin" dir="ltr" className="h-12 text-left" autoComplete="username" /><p className="text-xs text-muted-foreground">حروف إنجليزية صغيرة وأرقام.</p></div>
              {pinField}
              {slugField}
              <div className="space-y-2">
                <Label>الخطة بعد التجربة</Label>
                <div className="grid grid-cols-3 gap-1.5">
                  {([['trial', 'تجربة'], ['basic', 'أساسي'], ['growth', 'نمو']] as const).map(([code, label]) => (
                    <button key={code} type="button" onClick={() => setPlanCode(code)} aria-pressed={planCode === code} className={`h-11 rounded-xl border text-sm font-black ${planCode === code ? 'border-[#0b2a5b] bg-[#0b2a5b] text-white' : 'bg-card'}`}>{label}</button>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">14 يوم تجربة في كل الحالات، والدفع لما بوابة الدفع تتربط — مفيش خصم دلوقتي.</p>
              </div>
              <Button type="submit" className="w-full h-14 text-base font-bold rounded-2xl" disabled={loading || !pinValid}>{loading ? <><Loader2 className="size-5 animate-spin" /> جارٍ إنشاء المتجر...</> : 'إنشاء المتجر وبدء التجربة'}</Button>
              <Button type="button" variant="outline" className="w-full h-12 rounded-2xl font-bold" onClick={() => setMode('login')}>عندي حساب — دخول</Button>
            </form>
          )}
          <div className="mt-5 border-t border-violet-100 pt-4"><PwaInstallButton /></div>
        </CardContent>
      </Card>
    </motion.div>
  </div>
}
