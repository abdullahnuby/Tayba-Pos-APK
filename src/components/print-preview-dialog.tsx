'use client'

import { useEffect, useRef } from 'react'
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

  useEffect(() => {
    if (!open) return
    const frame = iframeRef.current
    if (!frame) return
    const focus = () => frame.contentWindow?.focus()
    frame.addEventListener('load', focus)
    return () => frame.removeEventListener('load', focus)
  }, [open, html])

  const printPreviewFrame = () => {
    const frame = iframeRef.current
    if (!frame?.contentWindow) return
    frame.contentWindow.focus()
    frame.contentWindow.print()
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
          />
        </div>
        {hint && <div className="shrink-0 rounded-xl bg-amber-100 px-3 py-2 text-xs font-black text-amber-900">{hint}</div>}
        <DialogFooter className="shrink-0 flex-row gap-2 [&>button]:h-11 [&>button]:flex-1 sm:justify-between sm:[&>button]:flex-none">
          <Button variant="outline" onClick={() => onOpenChange(false)}>إغلاق</Button>
          <Button onClick={print} className="gap-2">
            <Printer className="size-4" /> طباعة الآن
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
