'use client'

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardDescription } from '@/components/ui/card'
import { Loader2, Lock, Store, User, KeyRound, ShieldCheck } from 'lucide-react'
import { motion } from 'framer-motion'
import { toast } from 'sonner'
import { KayanBrand } from '@/components/kayan-brand'
import { PwaInstallButton } from '@/components/pwa-install'

interface LoginProps { onLogin: () => void }

const REMEMBER_KEY = 'kayan-remember-login'
interface RememberedLogin { shopCode: string; username: string }
function readRemembered(): RememberedLogin | null {
  try {
    const raw = localStorage.getItem(REMEMBER_KEY)
    if (!raw) return null
    const v = JSON.parse(raw)
    return v && typeof v.shopCode === 'string' && typeof v.username === 'string' ? v : null
  } catch { return null }
}
function saveRemembered(v: RememberedLogin | null) {
  try {
    if (v) localStorage.setItem(REMEMBER_KEY, JSON.stringify(v))
    else localStorage.removeItem(REMEMBER_KEY)
    localStorage.removeItem('kayan-organization-slug')
  } catch { /* ignore */ }
}
const strongPassword = (p: string) => p.length >= 10 && /[A-Za-z\u0600-\u06FF]/.test(p) && /\d/.test(p)
const pinError = (p: string) => !/^\d{6}$/.test(p)
  ? `PIN لازم يكون 6 أرقام بالضبط — أدخلت ${p.length} من 6`
  : (/^(.)\1{5}$/.test(p) || '0123456789'.includes(p) || '9876543210'.includes(p))
    ? 'PIN سهل التخمين، اختر 6 أرقام مختلفة'
    : ''
const cashierPin = (p: string) => !pinError(p)
const passwordError = (p: string) => p.length < 10
  ? `كلمة المرور لازم تكون 10 حروف على الأقل — أدخلت ${p.length}`
  : (!/[A-Za-z\u0600-\u06FF]/.test(p) || !/\d/.test(p))
    ? 'كلمة المرور لازم فيها حروف وأرقام'
    : ''

function PinInput({ id, value, onChange, error }: {
  id: string; value: string; onChange: (v: string) => void; error?: string
}) {
  return <>
    <div className="relative">
      <Lock className="pointer-events-none absolute right-3 top-1/2 size-5 -translate-y-1/2 text-muted-foreground" />
      <Input id={id} type="password" inputMode="numeric" pattern="[0-9]*" maxLength={6}
        value={value} onChange={e => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
        placeholder="••••••" dir="ltr" autoComplete="new-password" aria-invalid={!!error}
        aria-describedby={`${id}-hint`}
        className={`h-14 bg-white pr-11 text-center text-2xl font-black tracking-[0.45em] ${error ? 'border-destructive focus-visible:ring-destructive/30' : ''}`} />
      <span dir="ltr" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-xs font-black text-muted-foreground">{value.length}/6</span>
    </div>
    <p id={`${id}-hint`} className={`text-xs font-semibold ${error ? 'text-destructive' : 'text-muted-foreground'}`}>
      {error || 'دوس على الحقل واكتب 6 أرقام من لوحة أرقام الموبايل'}
    </p>
  </>
}

/**
 * Store-bound login: store code + username + secret. Admins/managers use a
 * strong password, cashiers a 6-digit PIN. Legacy 4-digit PINs still get
 * their owner in once, into the forced credential-upgrade screen.
 */
export function LoginSection({ onLogin }: LoginProps) {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const [mode, setMode] = useState<'login' | 'signup'>('login')
  const [remembered] = useState<RememberedLogin | null>(() => readRemembered())
  const [remember, setRemember] = useState(Boolean(remembered))
  const [username, setUsername] = useState(remembered?.username || '')
  const [secret, setSecret] = useState('')
  const [password, setPassword] = useState('')
  const [pin, setPin] = useState('')
  const [shopCode, setShopCode] = useState(remembered?.shopCode || '')
  const [storeName, setStoreName] = useState('')
  const [ownerName, setOwnerName] = useState('')
  const [planCode, setPlanCode] = useState<'trial' | 'basic' | 'growth'>('trial')
  const [loading, setLoading] = useState(false)

  async function submitLogin(e: React.FormEvent) {
    e.preventDefault()
    if (serverMode && !shopCode.trim()) { toast.error('أدخل كود المحل'); return }
    if (!username.trim() || !secret) { toast.error('أدخل اسم المستخدم وكلمة المرور أو PIN'); return }
    setLoading(true)
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: username.trim(), password: secret, pin: secret,
          ...(shopCode.trim() ? { shopCode: shopCode.trim().toUpperCase() } : {}),
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error(data.error || 'فشل تسجيل الدخول'); return }
      // «حفظ البيانات» stores only shop code + username on this device.
      // The password/PIN is never stored by us; the browser password
      // manager may offer to save it via the autocomplete attributes.
      saveRemembered(remember
        ? { shopCode: data.user?.shopCode || shopCode.trim().toUpperCase(), username: username.trim() }
        : null)
      toast.success(`أهلاً ${(data.user?.name ?? data.name)}!`)
      onLogin()
    } catch { toast.error('تعذر تسجيل الدخول — تحقق من الاتصال') }
    finally { setLoading(false) }
  }

  async function submitSignup(e: React.FormEvent) {
    e.preventDefault()
    if (!storeName.trim() || !ownerName.trim() || !/^[a-z0-9._-]{3,40}$/.test(username.trim().toLowerCase())
      || !strongPassword(password) || !cashierPin(pin)) {
      toast.error('اسم المتجر واسمك واسم مستخدم إنجليزي وكلمة مرور قوية (10+ حروف وأرقام) وPIN تشغيلي 6 أرقام مطلوبة')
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
          password, pin, planCode,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error(data.error || 'فشل إنشاء المتجر'); return }
      const newCode = data.organization?.shopCode || data.organization?.shop_code || ''
      if (newCode) saveRemembered({ shopCode: newCode, username: username.trim().toLowerCase() })
      toast.success(`اتعمل متجرك! كود المحل: ${newCode} — احفظه، هتحتاجه في كل دخول`, { duration: 12000 })
      onLogin()
    } catch { toast.error('تعذر إنشاء المتجر — تحقق من الاتصال') }
    finally { setLoading(false) }
  }

  const shopCodeField = (
    <div className="space-y-2">
      <Label htmlFor="login-shop-code">كود المحل *</Label>
      <div className="relative">
        <Store className="absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input id="login-shop-code" name="shopCode" value={shopCode} onChange={e => setShopCode(e.target.value.toUpperCase())} placeholder="مثال: T-8F3K7Q" dir="ltr" className="h-12 ps-9 text-left font-mono tracking-widest" autoComplete="organization" autoCapitalize="characters" spellCheck={false} />
      </div>
      <p className="text-xs text-muted-foreground">
        الدخول مربوط بمحلك: كود المحل + اسم المستخدم + كلمة المرور (للأدمن) أو PIN 6 أرقام (للكاشير).
      </p>
    </div>
  )
  const rememberField = (
    <label htmlFor="remember-login" className="flex cursor-pointer items-start gap-2.5 rounded-2xl border bg-background px-3 py-2.5">
      <input id="remember-login" type="checkbox" checked={remember}
        onChange={e => { setRemember(e.target.checked); if (!e.target.checked) saveRemembered(null) }}
        className="mt-0.5 size-5 shrink-0 accent-[#7c3aed]" style={{ appearance: 'auto', WebkitAppearance: 'auto' } as any} />
      <span className="min-w-0">
        <span className="block text-sm font-bold">حفظ البيانات</span>
        <span className="block text-xs leading-5 text-muted-foreground">كود المحل واسم المستخدم على الجهاز ده بس — كلمة المرور يحفظها متصفحك لو وافقت</span>
      </span>
    </label>
  )

  const pinField = (
    <div className="space-y-2">
      <Label htmlFor="signup-pin">PIN تشغيلي — 6 أرقام (للوردية وموافقة المدير)</Label>
      <PinInput id="signup-pin" value={pin} onChange={setPin} error={pin ? pinError(pin) : ''} />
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
              {serverMode && shopCodeField}
              <div className="space-y-2"><Label htmlFor="login-username">اسم المستخدم</Label><div className="relative"><User className="absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input id="login-username" name="username" value={username} onChange={e => setUsername(e.target.value)} placeholder="اسم المستخدم" className="pr-9 h-12" autoComplete="username" /></div></div>
              <div className="space-y-2">
                <Label htmlFor="login-secret">كلمة المرور / PIN الكاشير</Label>
                <div className="relative">
                  <KeyRound className="absolute right-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input id="login-secret" name="password" type="password" value={secret} onChange={e => setSecret(e.target.value)}
                    placeholder="الأدمن: كلمة المرور — الكاشير: PIN 6 أرقام" className="pr-9 h-12" autoComplete="current-password" />
                </div>
              </div>
              {serverMode && rememberField}
              <Button type="submit" className="w-full h-14 text-base font-bold rounded-2xl" disabled={loading || !secret || (serverMode && !shopCode.trim())}>{loading ? <><Loader2 className="size-5 animate-spin" /> جارٍ الدخول...</> : 'دخول'}</Button>
              {serverMode && <Button type="button" variant="outline" className="w-full h-12 rounded-2xl font-bold" onClick={() => setMode('signup')}>متجر جديد؟ أنشئ حسابك وتجربة 14 يوم</Button>}
            </form>
          ) : (
            <form onSubmit={submitSignup} className="space-y-4">
              <div className="space-y-2"><Label htmlFor="signup-store">اسم المتجر *</Label><Input id="signup-store" value={storeName} onChange={e => setStoreName(e.target.value)} placeholder="مثال: طيبه ستور" className="h-12" /></div>
              <div className="space-y-2"><Label htmlFor="signup-owner">اسمك *</Label><Input id="signup-owner" value={ownerName} onChange={e => setOwnerName(e.target.value)} placeholder="الاسم الكامل" className="h-12" autoComplete="name" /></div>
              <div className="space-y-2"><Label htmlFor="signup-username">اسم المستخدم *</Label><Input id="signup-username" value={username} onChange={e => setUsername(e.target.value)} placeholder="admin" dir="ltr" className="h-12 text-left" autoComplete="username" /><p className="text-xs text-muted-foreground">حروف إنجليزية صغيرة وأرقام، ومربوط بمحلك بس.</p></div>
              <div className="space-y-2">
                <Label htmlFor="signup-password">كلمة مرور الأدمن *</Label>
                <Input id="signup-password" type="password" value={password} onChange={e => setPassword(e.target.value)}
                  placeholder="10 حروف على الأقل، حروف وأرقام" className="h-12" autoComplete="new-password" />
              </div>
              {pinField}
              <p className="rounded-2xl border bg-background px-3 py-2.5 text-xs leading-5 text-muted-foreground">
                كود المحل بيتولّد تلقائيًا وعشوائيًا عند الإنشاء (حرف من اسم المحل + 6 رموز) وهيظهر لك فورًا، وهتلاقيه دايمًا في لوحة الإدارة. الدخول بعد كده بكود المحل + اسم المستخدم.
              </p>
              <div className="space-y-2">
                <Label>الخطة بعد التجربة</Label>
                <div className="grid grid-cols-3 gap-1.5">
                  {([['trial', 'تجربة'], ['basic', 'أساسي'], ['growth', 'نمو']] as const).map(([code, label]) => (
                    <button key={code} type="button" onClick={() => setPlanCode(code)} aria-pressed={planCode === code} className={`h-11 rounded-xl border text-sm font-black ${planCode === code ? 'border-[#0b2a5b] bg-[#0b2a5b] text-white' : 'bg-card'}`}>{label}</button>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">14 يوم تجربة في كل الحالات.</p>
              </div>
              <Button type="submit" className="w-full h-14 text-base font-bold rounded-2xl" disabled={loading || !strongPassword(password) || !cashierPin(pin)}>{loading ? <><Loader2 className="size-5 animate-spin" /> جارٍ إنشاء المتجر...</> : 'إنشاء المتجر وبدء التجربة'}</Button>
              <Button type="button" variant="outline" className="w-full h-12 rounded-2xl font-bold" onClick={() => setMode('login')}>عندي حساب — دخول</Button>
            </form>
          )}
          <div className="mt-5 border-t border-violet-100 pt-4"><PwaInstallButton /></div>
        </CardContent>
      </Card>
    </motion.div>
  </div>
}

/** Forced credential upgrade after the auth-hardening migration. */
export function ChangeCredentialSection({ user, onDone }: {
  user: { name: string; role: string; organizationSlug?: string; organizationShopCode?: string; shopCode?: string }
  onDone: () => void
}) {
  const isCashier = user.role === 'cashier'
  const [current, setCurrent] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [pin, setPin] = useState('')
  const [loading, setLoading] = useState(false)
  const [tried, setTried] = useState(false)
  const [formError, setFormError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setTried(true)
    setFormError('')
    if (!current || (!isCashier && (passwordError(newPassword) || newPassword !== confirm)) || pinError(pin)) {
      toast.error('راجع الحقول المعلّمة بالأحمر تحت كل حقل')
      return
    }
    setLoading(true)
    try {
      const res = await fetch('/api/auth/change-credential', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentSecret: current, newPassword, newPin: pin }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const msg = data.error || 'فشل تحديث بيانات الدخول'
        setFormError(msg)
        toast.error(msg)
        return
      }
      toast.success('اتحدثت بيانات الدخول، أهلاً بيك!')
      onDone()
    } catch { setFormError('تعذر الاتصال — اللي كتبته محفوظ، جرّب تاني'); toast.error('تعذر الاتصال') }
    finally { setLoading(false) }
  }

  const currentError = tried && !current ? 'أدخل PIN الحالي قبل التحديث' : ''
  const newPasswordError = (tried || newPassword) ? passwordError(newPassword) : ''
  const confirmError = (tried || confirm) && newPassword !== confirm ? 'كلمة المرور الجديدة مش متطابقة — اكتبها زي ما هي بالضبط' : ''
  const newPinError = (tried || pin) ? pinError(pin) : ''
  return <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-[#eef3fb] via-background to-[#fff1d6] p-4">
    <div className="w-full max-w-md">
      <Card className="shadow-2xl border-border/50">
        <CardHeader className="text-center pb-4 pt-8">
          <ShieldCheck className="mx-auto size-10 text-[#7c3aed]" />
          <CardDescription className="text-base mt-2">
            أهلاً {user.name} — حدّث بيانات دخولك مرة واحدة عشان حسابك يبقى مربوط بمحلك وبأمان أقوى.
            {(user.organizationShopCode || user.shopCode) ? <> كود محلك: <b dir="ltr" className="font-mono">{user.organizationShopCode || user.shopCode}</b></> : null}
          </CardDescription>
        </CardHeader>
        <CardContent className="pb-8">
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="cc-current">{isCashier ? 'PIN الحالي' : 'PIN الحالي (قبل التحديث)'}</Label>
              <Input id="cc-current" type="password" inputMode="numeric" value={current} onChange={e => setCurrent(e.target.value)}
                aria-invalid={!!currentError} className={`h-12 ${currentError ? 'border-destructive' : ''}`} autoComplete="current-password" />
              {currentError && <p className="text-xs font-semibold text-destructive">{currentError}</p>}
            </div>
            {!isCashier && <>
              <div className="space-y-2">
                <Label htmlFor="cc-password">كلمة مرور جديدة قوية *</Label>
                <Input id="cc-password" type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)}
                  placeholder="10 حروف على الأقل، حروف وأرقام" aria-invalid={!!newPasswordError}
                  className={`h-12 ${newPasswordError ? 'border-destructive' : ''}`} autoComplete="new-password" />
                {newPasswordError
                  ? <p className="text-xs font-semibold text-destructive">{newPasswordError}</p>
                  : <p className="text-xs text-muted-foreground">10 حروف على الأقل، وفيها حروف وأرقام</p>}
              </div>
              <div className="space-y-2">
                <Label htmlFor="cc-confirm">تأكيد كلمة المرور *</Label>
                <Input id="cc-confirm" type="password" value={confirm} onChange={e => setConfirm(e.target.value)}
                  aria-invalid={!!confirmError} className={`h-12 ${confirmError ? 'border-destructive' : ''}`} autoComplete="new-password" />
                {confirmError && <p className="text-xs font-semibold text-destructive">{confirmError}</p>}
              </div>
            </>}
            <div className="space-y-2">
              <Label htmlFor="cc-pin">{isCashier ? 'PIN جديد — 6 أرقام *' : 'PIN تشغيلي جديد — 6 أرقام (للوردية والموافقات) *'}</Label>
              <PinInput id="cc-pin" value={pin} onChange={setPin} error={newPinError} />
            </div>
            {formError && <p role="alert" className="rounded-2xl border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm font-bold text-destructive">{formError}</p>}
            <Button type="submit" className="w-full h-14 text-base font-bold rounded-2xl" disabled={loading}>
              {loading ? <><Loader2 className="size-5 animate-spin" /> جارٍ الحفظ...</> : 'حفظ والدخول'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  </div>
}
