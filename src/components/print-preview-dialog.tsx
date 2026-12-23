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
}

export function PrintPreviewDialog({ open, title, html, onOpenChange, onPrint, hint, onDirectPrint }: PrintPreviewDialogProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [directState, setDirectState] = useState<{ busy: boolean; msg: string }>({ busy: false, msg: '' })
  useEffect(() => { setDirectState({ busy: false, msg: '' }) }, [open, html])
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
      // Popup blocked: fall back to the iframe rather than not printing.
      const frame = iframeRef.current
      if (!frame?.contentWindow) return
      frame.contentWindow.focus()
      frame.contentWindow.print()
      return
    }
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
