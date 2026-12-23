'use client'

import { useEffect, useRef, useState } from 'react'
import { Printer } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

type PrintPreviewDialogProps = {
  open: boolean
  title: string
  html: string
  onOpenChange: (open: boolean) => void
  onPrint?: (printPreviewFrame: () => void) => void | Promise<void>
  hint?: string
  /** Direct-to-printer route (roll labels): bypasses Chrome's dialog,
   *  whose paper size comes from the driver, not from @page. */
  onDirectPrint?: () => Promise<number>
  /** Exact paper the document asks for, mm — shown so the shop can compare it
   *  with the paper Chrome's print window picked before wasting a label. */
  pageMm?: { w: number; h: number }
  /** The TSPL job the printer will actually receive. Shown so the label can
   *  be checked without printing: header size, dot dimensions, byte count. */
  jobSummary?: { header: string; widthDots: number; heightDots: number; bytesPerLabel: number; copies: number }
}

export function PrintPreviewDialog({ open, title, html, onOpenChange, onPrint, hint, onDirectPrint, pageMm, jobSummary }: PrintPreviewDialogProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [directState, setDirectState] = useState<{ busy: boolean; msg: string }>({ busy: false, msg: '' })
  useEffect(() => { setDirectState({ busy: false, msg: '' }) }, [open, html])
  // A popup-blocked print from inside the preview iframe prints on the app's
  // paper, not the label's — that is how a 35×25 label ended up split over two
  // stickers. Say it instead of printing a wrong label.
  const [blocked, setBlocked] = useState(false)
  // Printing before the srcDoc frame loads prints a blank page (or the
  // previous preview); gate the button on this html actually loading.
  const [frameLoaded, setFrameLoaded] = useState(false)

  useEffect(() => {
    setFrameLoaded(false)
    if (!open) return
    // A small srcDoc can finish loading before this effect runs, so the
    // load event alone can be missed and the print button would stay on
    // "جارٍ تجهيز المعاينة…" forever. Poll readyState as well, and never
    // leave the button gated for more than a moment once content is in.
    let cancelled = false
    const check = () => {
      if (cancelled) return true
      const frame = iframeRef.current
      const doc = frame?.contentDocument
      if (doc && doc.readyState === 'complete' && doc.body && doc.body.innerHTML.trim()) {
        setFrameLoaded(true)
        return true
      }
      return false
    }
    if (check()) return
    const timer = window.setInterval(() => { if (check()) window.clearInterval(timer) }, 100)
    const fallback = window.setTimeout(() => {
      window.clearInterval(timer)
      if (!cancelled && iframeRef.current?.contentDocument?.body?.innerHTML.trim()) setFrameLoaded(true)
    }, 1500)
    return () => { cancelled = true; window.clearInterval(timer); window.clearTimeout(fallback) }
  }, [open, html])

  // Print from a top-level window holding ONLY this document, never
  // from the preview iframe, and as a real Blob-URL document — not
  // document.write into about:blank, which kept the app window's title
  // and paper settings (XP-233B, 2026-12-23: Chrome preview still a
  // large page, label small in the middle). Even so, Chrome's dialog
  // paper size ultimately comes from the printer driver: when the
  // driver offers no 35×25 paper, @page alone cannot shrink the page,
  // which is why roll labels also get the direct-print route above.
  const printPreviewFrame = () => {
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    const win = window.open(url, '_blank', 'width=520,height=420')
    if (!win) {
      URL.revokeObjectURL(url)
      setBlocked(true)
      return
    }
    setBlocked(false)
    let went = false
    const go = () => { if (went) return; went = true; win.focus(); win.print(); window.setTimeout(() => URL.revokeObjectURL(url), 60000) }
    win.addEventListener('load', () => window.setTimeout(go, 60), { once: true })
    // Blob documents can finish before the listener attaches.
    window.setTimeout(() => { if (win.document.readyState === 'complete') go() }, 400)
  }
  const directPrint = async () => {
    if (!onDirectPrint || directState.busy) return
    setDirectState({ busy: true, msg: '' })
    try {
      const n = await onDirectPrint()
      setDirectState({ busy: false, msg: `اتطبع ${n} ملصق مباشرة على الطابعة من غير حوار كروم.` })
    } catch (e) {
      setDirectState({ busy: false, msg: e instanceof Error ? e.message : 'الطباعة المباشرة فشلت' })
    }
  }
  const print = async () => {
    if (onPrint) { await onPrint(printPreviewFrame); return }
    printPreviewFrame()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-1rem)] w-[calc(100vw-1rem)] max-w-5xl flex-col gap-2 overflow-hidden rounded-2xl bg-white p-3 sm:rounded-3xl sm:p-5">
        <DialogHeader>
          <DialogTitle className="truncate text-base">{title} — معاينة قبل الطباعة</DialogTitle>
        </DialogHeader>
        {jobSummary ? <div className="shrink-0 rounded-xl bg-emerald-100 px-3 py-2 text-xs font-black text-emerald-950" dir="rtl">
          المهمة اللي بتتبعت للطابعة: <span dir="ltr">{jobSummary.header.split('\r\n')[0]}</span> · {jobSummary.widthDots}×{jobSummary.heightDots} نقطة · {jobSummary.bytesPerLabel} بايت للملصق · العدد {jobSummary.copies}
          <span className="mt-1 block font-bold">دي هي الحاجة الوحيدة اللي بتحدد المقاس — مفيش ورق USER ولا نافذة كروم في الطريق.</span>
        </div> : pageMm && <div className="shrink-0 rounded-xl bg-sky-100 px-3 py-2 text-xs font-black text-sky-950" dir="rtl">
          صفحة الطباعة: {pageMm.w}×{pageMm.h} مم · في نافذة كروم لازم «Paper size» يظهر {pageMm.w}×{pageMm.h} مم، والهوامش «Default» مش «None»، والـScale ‏100% — غير كده متطبعش.
        </div>}
        {jobSummary && <div className="shrink-0 rounded-xl bg-amber-100 px-3 py-2 text-xs font-black text-amber-900" dir="rtl">
          متطبعش الملصق من «طباعة كروم»: كروم بياخد مقاس الورق من درايفر الطابعة (USER) مش من الصفحة، فالملصق بيتحط صغير في نص ورقة كبيرة. دوس «طباعة مباشرة على الطابعة».
        </div>}
        {blocked && <div className="shrink-0 rounded-xl bg-red-100 px-3 py-2 text-xs font-black text-red-900" dir="rtl">
          المتصفح منع نافذة الطباعة، ولو طبعنا من الإطار هنا هيطبع بمقاس التطبيق مش مقاس الملصق. اسمح بالنوافذ المنبثقة لهذا الموقع ودوس «طباعة الآن» تاني.
        </div>}
        <div className="min-h-0 flex-1 overflow-hidden rounded-2xl border bg-muted/30">
          <iframe
            ref={iframeRef}
            title={title}
            srcDoc={html}
            className="h-[58dvh] w-full bg-white sm:h-[68vh]"
            sandbox="allow-modals allow-same-origin"
            onLoad={() => setFrameLoaded(true)}
          />
        </div>
        {hint && <div className="shrink-0 rounded-xl bg-amber-100 px-3 py-2 text-xs font-black text-amber-900">{hint}</div>}
        {directState.msg && <div className="shrink-0 rounded-xl bg-sky-100 px-3 py-2 text-xs font-black text-sky-900">{directState.msg}</div>}
        <DialogFooter className="shrink-0 flex-row flex-wrap gap-2 [&>button]:h-11 [&>button]:flex-1 sm:justify-between sm:[&>button]:flex-none">
          <Button variant="outline" onClick={() => onOpenChange(false)}>إغلاق</Button>
          {onDirectPrint && (
            <Button onClick={directPrint} disabled={directState.busy} className="gap-2">
              <Printer className="size-4" /> {directState.busy ? 'بيطبع مباشرة…' : 'طباعة مباشرة على الطابعة'}
            </Button>
          )}
          <Button variant={onDirectPrint ? 'outline' : 'default'} onClick={print} disabled={!frameLoaded} className="gap-2">
            <Printer className="size-4" /> {frameLoaded ? (onDirectPrint ? 'طباعة كروم' : 'طباعة الآن') : 'جارٍ تجهيز المعاينة…'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
