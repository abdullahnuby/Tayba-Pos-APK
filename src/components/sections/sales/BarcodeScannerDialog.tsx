'use client'

import { useEffect, useRef, useState } from 'react'
import { Barcode, CameraOff, Flashlight, Keyboard, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onScan: (code: string) => void
}

type ScannerState = 'starting' | 'scanning' | 'denied' | 'no-camera' | 'insecure' | 'error'

const STATE_TEXT: Record<Exclude<ScannerState, 'starting' | 'scanning'>, { title: string; steps: string }> = {
  denied: {
    title: 'الكاميرا مرفوضة',
    steps: 'اسمح بالكاميرا من إعدادات المتصفح: اضغط أيقونة القفل جنب العنوان ← أذونات الموقع ← الكاميرا ← سماح، وبعدين افتح الماسح تاني. أو اكتب الباركود يدويًا تحت.',
  },
  'no-camera': {
    title: 'مش لاقيين كاميرا',
    steps: 'الجهاز ده مفيهوش كاميرا متاحة للمتصفح. جرّب من موبايل فيه كاميرا، أو اكتب الباركود يدويًا تحت، أو وصّل قارئ باركود USB.',
  },
  insecure: {
    title: 'الكاميرا محتاجة اتصال آمن',
    steps: 'المتصفح بيمنع الكاميرا على الروابط غير الآمنة. افتح البرنامج من رابط https (رابط Vercel) أو من نفس الجهاز، وبعدين جرّب تاني. أو اكتب الباركود يدويًا تحت.',
  },
  error: {
    title: 'الكاميرا ما اشتغلتش',
    steps: 'اقفل أي تطبيق تاني بيستخدم الكاميرا وجرّب تاني، أو اكتب الباركود يدويًا تحت.',
  },
}

/**
 * Camera barcode scanner for the phone POS.
 * Uses ZXing (works on Android Chrome and iOS Safari, unlike the
 * native BarcodeDetector which iOS lacks). Decodes EAN-13/UPC/
 * Code128/Code39/QR. On a successful read it vibrates, closes,
 * and hands the code to the same scanBarcode() path the USB
 * scanner uses, so the item lands in the invoice immediately.
 */
export function BarcodeScannerDialog({ open, onOpenChange, onScan }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const controlsRef = useRef<{ stop: () => void } | null>(null)
  const doneRef = useRef(false)
  const [state, setState] = useState<ScannerState>('starting')
  const [manual, setManual] = useState('')
  const [torchOn, setTorchOn] = useState(false)
  const [hasTorch, setHasTorch] = useState(false)

  useEffect(() => {
    if (!open) return
    doneRef.current = false
    setState('starting')
    setManual('')
    setTorchOn(false)
    setHasTorch(false)

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setState('insecure')
      return
    }

    let cancelled = false
    ;(async () => {
      try {
        const { BrowserMultiFormatReader } = await import('@zxing/browser')
        if (cancelled || !videoRef.current) return
        const reader = new BrowserMultiFormatReader()
        const controls = await reader.decodeFromConstraints(
          {
            video: {
              facingMode: { ideal: 'environment' },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          },
          videoRef.current,
          (result) => {
            if (!result || doneRef.current) return
            doneRef.current = true
            const code = result.getText().trim()
            try { navigator.vibrate?.(80) } catch { /* no-op */ }
            controlsRef.current?.stop()
            onOpenChange(false)
            if (code) onScan(code)
          },
        )
        if (cancelled) { controls.stop(); return }
        controlsRef.current = controls
        setState('scanning')
        const track = videoRef.current?.srcObject instanceof MediaStream
          ? videoRef.current.srcObject.getVideoTracks()[0]
          : undefined
        const caps = track?.getCapabilities?.() as { torch?: boolean } | undefined
        setHasTorch(Boolean(caps?.torch))
      } catch (err) {
        if (cancelled) return
        const name = err instanceof Error ? err.name : ''
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') setState('denied')
        else if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') setState('no-camera')
        else setState('error')
      }
    })()

    return () => {
      cancelled = true
      controlsRef.current?.stop()
      controlsRef.current = null
      const stream = videoRef.current?.srcObject
      if (stream instanceof MediaStream) stream.getTracks().forEach(t => t.stop())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const toggleTorch = async () => {
    const stream = videoRef.current?.srcObject
    if (!(stream instanceof MediaStream)) return
    const track = stream.getVideoTracks()[0]
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn } as MediaTrackConstraintSet] })
      setTorchOn(v => !v)
    } catch { /* torch unsupported on this device */ }
  }

  const submitManual = () => {
    const code = manual.trim()
    if (!code) return
    onOpenChange(false)
    onScan(code)
  }

  const blocked = state !== 'starting' && state !== 'scanning'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md overflow-hidden rounded-3xl p-0">
        <DialogHeader className="px-4 pt-4">
          <DialogTitle className="flex items-center gap-2 text-base font-black">
            <Barcode className="size-5 text-primary" /> مسح باركود بالكاميرا
          </DialogTitle>
        </DialogHeader>

        <div className="relative mx-4 overflow-hidden rounded-2xl bg-black">
          <video
            ref={videoRef}
            className="aspect-[4/3] w-full object-cover"
            playsInline
            muted
            autoPlay
          />
          {/* scan frame */}
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="relative h-[38%] w-[82%] rounded-xl border-2 border-white/90 shadow-[0_0_0_999px_rgba(0,0,0,.45)]">
              <div className="absolute inset-x-3 top-1/2 h-0.5 -translate-y-1/2 bg-red-500/90" />
            </div>
          </div>
          {state === 'starting' && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/60 text-sm font-black text-white">
              بنفتح الكاميرا…
            </div>
          )}
          {blocked && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 p-4 text-center text-white">
              <CameraOff className="size-8" />
              <div className="font-black">{STATE_TEXT[state].title}</div>
              <p className="text-xs leading-5 text-white/85">{STATE_TEXT[state].steps}</p>
            </div>
          )}
          {hasTorch && state === 'scanning' && (
            <button
              type="button"
              onClick={toggleTorch}
              aria-label="تشغيل الكشاف"
              className={`absolute bottom-3 end-3 flex size-11 items-center justify-center rounded-full ${torchOn ? 'bg-amber-400 text-black' : 'bg-white/20 text-white'}`}
            >
              <Flashlight className="size-5" />
            </button>
          )}
        </div>

        <p className="px-4 text-center text-xs font-bold text-muted-foreground">
          وجّه الكاميرا على باركود المنتج وهيتضاف للفاتورة على طول
        </p>

        <div className="flex items-center gap-2 px-4 pb-4">
          <div className="relative min-w-0 flex-1">
            <Keyboard className="absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              value={manual}
              onChange={e => setManual(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') submitManual() }}
              inputMode="numeric"
              placeholder="أو اكتب الباركود يدويًا"
              className="h-11 w-full rounded-xl border bg-background ps-9 pe-3 text-sm font-bold outline-none focus:ring-2 focus:ring-ring/25"
            />
          </div>
          <Button type="button" className="h-11 rounded-xl font-black" disabled={!manual.trim()} onClick={submitManual}>
            إضافة
          </Button>
          <Button type="button" variant="outline" size="icon" className="size-11 rounded-xl" onClick={() => onOpenChange(false)} aria-label="إغلاق الماسح">
            <X className="size-4" />
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
