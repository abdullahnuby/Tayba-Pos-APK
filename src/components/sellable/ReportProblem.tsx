'use client'

import { useState } from 'react'
import { Copy, Download, LifeBuoy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { useAppStore } from '@/lib/store'
import { buildSupportReport, readJson, writeJson, SELLABLE_KEYS } from '@/lib/sellable'
import { useBranches } from './use-branches'
import { errorReporter } from './offline-runtime'

const CATEGORIES = ['البيع توقف', 'طباعة / باركود', 'مخزون غلط', 'بطء أو تعليق', 'حساب أو صلاحيات', 'حاجة تانية']

/**
 * "Report a problem" — sends a sanitized report (no PINs, no
 * customer/sales data) through the client-error queue
 * (POST /api/client-errors in server mode; queued locally offline), with
 * copy/download as a fallback. It only claims "sent" when the flush
 * actually succeeded.
 */
export function ReportProblemButton({ role, compact = false }: { role: string; compact?: boolean }) {
  const [open, setOpen] = useState(false)
  const [category, setCategory] = useState(CATEGORIES[0])
  const [description, setDescription] = useState('')
  const [diagnostics, setDiagnostics] = useState(true)
  const section = useAppStore(s => s.activeSection)
  const { selected } = useBranches()

  const report = () =>
    buildSupportReport({
      category,
      description,
      section,
      role,
      online: typeof navigator !== 'undefined' ? navigator.onLine : true,
      serverMode: import.meta.env.VITE_API_MODE === 'server',
      branchLabel: selected ? `${selected.name} (${selected.code})` : undefined,
      includeDiagnostics: diagnostics,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
    })

  const remember = (text: string) => {
    const prev = readJson<Array<{ at: string; category: string; status: string }>>(SELLABLE_KEYS.supportReports, [])
    writeJson(SELLABLE_KEYS.supportReports, [{ at: new Date().toISOString(), category, status: 'جاهز للإرسال يدويًا — لا توجد قناة دعم مربوطة بعد' }, ...prev].slice(0, 20))
    return text
  }

  const [sending, setSending] = useState(false)
  const send = async () => {
    setSending(true)
    try {
      remember(report())
      errorReporter.capture(new Error(`[بلاغ مستخدم] ${category}: ${description.trim() || 'بدون وصف'}`), {
        area: 'user-report', section, role, branch: selected?.code || '',
      })
      const flush = await errorReporter.flush()
      if (flush.sent > 0 && flush.remaining === 0) {
        toast.success('وصل البلاغ للدعم')
        setOpen(false)
        setDescription('')
      } else {
        toast.info('البلاغ اتحفظ على الجهاز وهيتبعت لما الاتصال يرجع', { description: flush.error || undefined })
      }
    } finally { setSending(false) }
  }

  const copy = async () => {
    const text = remember(report())
    try {
      await navigator.clipboard.writeText(text)
      toast.success('اتنسخ البلاغ — الصقه في قناة الدعم المتفق عليها')
    } catch {
      toast.error('تعذر النسخ التلقائي — نزّل البلاغ كملف بدلًا من ذلك')
    }
  }

  const download = () => {
    const text = remember(report())
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `kayan-support-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    toast.success('اتنزّل البلاغ — ابعته لقناة الدعم المتفق عليها')
  }

  return (
    <>
      <Button variant="outline" size="sm" className="h-10 min-w-10 rounded-xl px-2.5 text-xs" onClick={() => setOpen(true)} aria-label="إبلاغ عن مشكلة">
        <LifeBuoy className="size-4" />
        {!compact && <span className="hidden sm:inline">إبلاغ مشكلة</span>}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[calc(100vw-1rem)] max-w-lg rounded-3xl p-4 sm:p-6" dir="rtl">
          <DialogHeader>
            <DialogTitle className="font-black">إبلاغ عن مشكلة</DialogTitle>
            <DialogDescription className="text-xs leading-5">
              بلاغ نظيف من غير PIN أو بيانات عملاء أو مبيعات، بيتبعت لقناة الدعم داخل البرنامج (وبيتخزن على الجهاز لو النت قاطع لحد ما يرجع). النسخ والتنزيل بدائل احتياطية.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1.5">
              {CATEGORIES.map(c => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setCategory(c)}
                  className={`rounded-full border px-3 py-1.5 text-xs font-bold ${category === c ? 'border-[#0b2a5b] bg-[#0b2a5b] text-white' : 'bg-card'}`}
                >
                  {c}
                </button>
              ))}
            </div>
            <Textarea value={description} onChange={e => setDescription(e.target.value)} placeholder="إيه اللي حصل؟ كنت بتعمل إيه وظهر لك إيه؟" className="min-h-24 rounded-2xl" />
            <label className="flex cursor-pointer items-center gap-2 rounded-2xl border p-3 text-sm font-bold">
              <input type="checkbox" className="size-5 accent-[#0b2a5b]" checked={diagnostics} onChange={e => setDiagnostics(e.target.checked)} />
              ضمّن تشخيصًا آمنًا (الشاشة، الدور، الاتصال، الفرع)
            </label>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-2xl bg-muted/50 p-3 text-[11px] leading-5">{report()}</pre>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" className="h-11 rounded-xl" onClick={download}>
              <Download className="size-4" /> تنزيل البلاغ
            </Button>
            <Button variant="outline" className="h-11 rounded-xl" onClick={() => void copy()}>
              <Copy className="size-4" /> نسخ
            </Button>
            <Button className="h-11 rounded-xl font-black" onClick={() => void send()} disabled={sending}>
              {sending ? 'جارٍ الإرسال…' : 'إرسال للدعم'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
