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
}

export function PrintPreviewDialog({ open, title, html, onOpenChange, onPrint, hint }: PrintPreviewDialogProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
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
  // from the preview iframe: Chrome takes the paper size from the
  // top document when printing an iframe and ignores the @page size
  // inside it, so a 35×25 label came out small in the middle of a
  // large page in Chrome's preview — then rotated/split on the roll
  // (XP-233B, 2026-12-23). As its own document, @page{size:35mm 25mm}
  // is the page Chrome sends to the printer.
  const printPreviewFrame = () => {
    const win = window.open('', '_blank', 'width=520,height=420')
    if (!win) {
      // Popup blocked: fall back to the iframe rather than not printing.
      const frame = iframeRef.current
      if (!frame?.contentWindow) return
      frame.contentWindow.focus()
      frame.contentWindow.print()
      return
    }
    win.document.open()
    win.document.write(html)
    win.document.close()
    win.focus()
    const go = () => { win.focus(); win.print() }
    if (win.document.readyState === 'complete') window.setTimeout(go, 60)
    else win.addEventListener('load', () => window.setTimeout(go, 60), { once: true })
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
        <DialogFooter className="shrink-0 flex-row gap-2 [&>button]:h-11 [&>button]:flex-1 sm:justify-between sm:[&>button]:flex-none">
          <Button variant="outline" onClick={() => onOpenChange(false)}>إغلاق</Button>
          <Button onClick={print} disabled={!frameLoaded} className="gap-2">
            <Printer className="size-4" /> {frameLoaded ? 'طباعة الآن' : 'جارٍ تجهيز المعاينة…'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
