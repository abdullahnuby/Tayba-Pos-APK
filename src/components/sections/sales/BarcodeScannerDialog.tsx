'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Barcode, CameraOff, CheckCircle2, Flashlight, Focus, Keyboard, Minus, Plus, RotateCcw, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  chooseBackCamera,
  FAST_SCAN_WIDTH,
  guideCropRect,
  normalizeBarcodeCode,
  rgbaToLuminances,
  scanAttemptMode,
  scanCropRect,
  supportedNativeFormats,
  type ScanCrop,
} from '@/lib/barcode-scan'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Return false when the code was read but not accepted (unknown / out of stock). */
  onScan: (code: string) => boolean | void
  /**
   * Stocktake counting: keep the camera open and report every piece.
   * The same label held in frame counts once — it must leave the frame
   * (or a different code appear) before it can count again.
   */
  continuous?: boolean
  title?: string
  hint?: string
  successLabel?: string
}

type ScannerState = 'starting' | 'scanning' | 'success' | 'rejected' | 'denied' | 'no-camera' | 'insecure' | 'error'

const STATE_TEXT: Record<Exclude<ScannerState, 'starting' | 'scanning' | 'success' | 'rejected'>, { title: string; steps: string }> = {
  denied: {
    title: 'الكاميرا مرفوضة',
    steps: 'اسمح بالكاميرا من إعدادات Safari للموقع، وبعدين اضغط إعادة المحاولة. أو اكتب الباركود يدويًا.',
  },
  'no-camera': {
    title: 'مش لاقيين كاميرا',
    steps: 'الجهاز ده مفيهوش كاميرا متاحة للمتصفح. جرّب من موبايل فيه كاميرا، أو اكتب الباركود يدويًا.',
  },
  insecure: {
    title: 'الكاميرا محتاجة اتصال آمن',
    steps: 'افتح البرنامج من رابط https، وبعدين جرّب تاني. أو اكتب الباركود يدويًا.',
  },
  error: {
    title: 'الكاميرا ما اشتغلتش',
    steps: 'اقفل أي تطبيق تاني بيستخدم الكاميرا واضغط إعادة المحاولة، أو اكتب الباركود يدويًا.',
  },
}

type ExtendedCapabilities = MediaTrackCapabilities & {
  torch?: boolean
  zoom?: { min: number; max: number; step?: number }
  focusMode?: string[]
  exposureMode?: string[]
  whiteBalanceMode?: string[]
}

type NativeBarcode = { rawValue?: string }
type NativeBarcodeDetector = {
  detect: (source: CanvasImageSource) => Promise<NativeBarcode[]>
}
type NativeBarcodeDetectorCtor = {
  new (options?: { formats?: string[] }): NativeBarcodeDetector
  getSupportedFormats?: () => Promise<string[]>
}

async function applyAdvanced(track: MediaStreamTrack, constraint: Record<string, unknown>) {
  try {
    await track.applyConstraints({ advanced: [constraint as MediaTrackConstraintSet] })
    return true
  } catch {
    return false
  }
}

async function openCameraStream(): Promise<MediaStream> {
  const baseVideo: MediaTrackConstraints = {
    facingMode: { ideal: 'environment' },
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 30, max: 30 },
  }
  let stream = await navigator.mediaDevices.getUserMedia({ video: baseVideo, audio: false })

  // Permission unlocks labels on iOS. Switch away from ultra-wide/telephoto
  // lenses, which are the usual reason close clothing labels stay blurry.
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const preferred = chooseBackCamera(devices)
    const currentId = stream.getVideoTracks()[0]?.getSettings().deviceId
    if (preferred?.deviceId && preferred.deviceId !== currentId && /back|rear|environment/i.test(preferred.label)) {
      const replacement = await navigator.mediaDevices.getUserMedia({
        video: { ...baseVideo, deviceId: { exact: preferred.deviceId } },
        audio: false,
      })
      stream.getTracks().forEach(track => track.stop())
      stream = replacement
    }
  } catch {
    // Keep the working stream if device enumeration/switching is unavailable.
  }
  return stream
}

/**
 * iOS-safe camera barcode scanner.
 * Safari has no BarcodeDetector, so ZXing decodes EAN-13/UPC/Code128/Code39;
 * where the native BarcodeDetector exists (Chrome/Android) it runs in
 * parallel and usually wins. The ZXing loop spends almost every attempt on
 * the fast path — the visible guide crop at 960px with saturated garment
 * colors whitened in the same pass that builds ZXing's luminance array (a
 * white label on red fabric otherwise loses its quiet zones to near-black
 * luminance and never decodes) — and interleaves one harder/wider attempt
 * every ~1.2s for small or off-center labels. The keyboard stays closed
 * until manual entry is requested, and continuous focus/zoom/torch are used
 * only when the device exposes them.
 */
export function BarcodeScannerDialog({ open, onOpenChange, onScan, continuous = false, title, hint, successLabel }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const doneRef = useRef(false)
  // Continuous counting: the last counted code and when decoding last saw
  // nothing. A label still in frame keeps decoding successfully, so it is
  // only re-armed after ~600ms of no decode (label moved away) or when a
  // different code is read.
  const lastCodeRef = useRef('')
  const absentSinceRef = useRef(0)
  const manualInputRef = useRef<HTMLInputElement>(null)
  const [state, setState] = useState<ScannerState>('starting')
  const [manual, setManual] = useState('')
  const [manualOpen, setManualOpen] = useState(false)
  const [torchOn, setTorchOn] = useState(false)
  const [hasTorch, setHasTorch] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number } | null>(null)
  const [slow, setSlow] = useState(false)
  const [foundCode, setFoundCode] = useState('')
  const [attempt, setAttempt] = useState(0)

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
  }, [])

  const noteNoCode = useCallback(() => {
    if (!continuous || !lastCodeRef.current) return
    const now = performance.now()
    if (!absentSinceRef.current) absentSinceRef.current = now
    else if (now - absentSinceRef.current > 600) {
      lastCodeRef.current = ''
      absentSinceRef.current = 0
    }
  }, [continuous])

  const finish = useCallback((rawCode: string, manual = false) => {
    const code = normalizeBarcodeCode(rawCode)
    if (!code || doneRef.current) return
    if (continuous && !manual && code === lastCodeRef.current) {
      // Same label still in frame: already counted, keep waiting for it to leave.
      absentSinceRef.current = 0
      return
    }
    doneRef.current = true
    lastCodeRef.current = code
    absentSinceRef.current = 0
    setFoundCode(code)
    if (continuous) {
      const accepted = onScan(code) !== false
      setState(accepted ? 'success' : 'rejected')
      try { navigator.vibrate?.(accepted ? 80 : [60, 40, 60]) } catch { /* iOS Safari has no vibrate */ }
      window.setTimeout(() => {
        doneRef.current = false
        setState(current => (current === 'success' || current === 'rejected' ? 'scanning' : current))
      }, 550)
      return
    }
    // Ask the caller first: only an accepted scan (item actually added /
    // barcode written) closes the scanner. A rejected code keeps the
    // camera open so the seller can aim again instead of reopening it.
    const accepted = onScan(code) !== false
    setState(accepted ? 'success' : 'rejected')
    try { navigator.vibrate?.(accepted ? 80 : [60, 40, 60]) } catch { /* iOS Safari has no vibrate */ }
    window.setTimeout(() => {
      if (accepted) {
        stopCamera()
        onOpenChange(false)
      } else {
        doneRef.current = false
        setState(current => (current === 'rejected' ? 'scanning' : current))
      }
    }, accepted ? 140 : 700)
  }, [continuous, onOpenChange, onScan, stopCamera])

  useEffect(() => {
    if (!open) return
    // The seller may open the scanner while POS search is focused. Blur first
    // so iOS dismisses its keyboard instead of covering the camera.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    doneRef.current = false
    lastCodeRef.current = ''
    absentSinceRef.current = 0
    setState('starting')
    setManual('')
    setManualOpen(false)
    setTorchOn(false)
    setHasTorch(false)
    setZoom(1)
    setZoomRange(null)
    setSlow(false)
    setFoundCode('')

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setState('insecure')
      return
    }

    let cancelled = false
    let timer = 0
    const slowTimer = window.setTimeout(() => setSlow(true), 6000)

    ;(async () => {
      try {
        // ZXing is precached for offline, but if its chunk still cannot
        // load (old SW cache), native BarcodeDetector alone must keep
        // scanning instead of the whole camera failing before it opens.
        const NativeDetectorCtor = (window as unknown as { BarcodeDetector?: NativeBarcodeDetectorCtor }).BarcodeDetector
        const zxing = await import('@zxing/library').catch(() => null)
        if (!zxing && !NativeDetectorCtor) throw new Error('barcode decoder unavailable')
        const stream = await openCameraStream()
        if (cancelled) {
          stream.getTracks().forEach(track => track.stop())
          return
        }
        streamRef.current = stream
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        video.setAttribute('playsinline', 'true')
        await video.play()

        const track = stream.getVideoTracks()[0]
        const caps = (track?.getCapabilities?.() ?? {}) as ExtendedCapabilities
        setHasTorch(Boolean(caps.torch))
        if (caps.focusMode?.includes('continuous')) void applyAdvanced(track, { focusMode: 'continuous' })
        if (caps.exposureMode?.includes('continuous')) void applyAdvanced(track, { exposureMode: 'continuous' })
        if (caps.whiteBalanceMode?.includes('continuous')) void applyAdvanced(track, { whiteBalanceMode: 'continuous' })
        if (caps.zoom && caps.zoom.max > caps.zoom.min) {
          const initial = Math.min(caps.zoom.max, Math.max(caps.zoom.min, 1.5))
          setZoomRange({ min: caps.zoom.min, max: caps.zoom.max })
          if (await applyAdvanced(track, { zoom: initial })) setZoom(initial)
        }

        const makeReader = (tryHarder: boolean) => {
          if (!zxing) return null
          const hints = new Map()
          hints.set(zxing.DecodeHintType.POSSIBLE_FORMATS, [
            zxing.BarcodeFormat.EAN_13,
            zxing.BarcodeFormat.UPC_A,
            zxing.BarcodeFormat.EAN_8,
            zxing.BarcodeFormat.UPC_E,
            zxing.BarcodeFormat.CODE_128,
            zxing.BarcodeFormat.CODE_39,
            zxing.BarcodeFormat.ITF,
          ])
          if (tryHarder) hints.set(zxing.DecodeHintType.TRY_HARDER, true)
          const reader = new zxing.MultiFormatReader()
          reader.setHints(hints)
          return reader
        }
        // TRY_HARDER only on the rare escalation attempts: on the fast path
        // it just makes every failed attempt slower while the seller aims.
        const fastReader = makeReader(false)
        const hardReader = makeReader(true)
        const canvas = document.createElement('canvas')
        const context = canvas.getContext('2d', { willReadFrequently: true })

        const tryDecode = (crop: ScanCrop, maxWidth: number, whiten: boolean, reader: ReturnType<typeof makeReader>) => {
          if (!context || !zxing || !reader) return
          // Never upscale: a small crop decoded at native size is faster and
          // no less readable than the same pixels stretched to 960px.
          const targetWidth = Math.min(maxWidth, crop.width)
          const targetHeight = Math.max(1, Math.round(targetWidth * crop.height / crop.width))
          if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
            canvas.width = targetWidth
            canvas.height = targetHeight
          }
          context.drawImage(video, crop.x, crop.y, crop.width, crop.height, 0, 0, targetWidth, targetHeight)
          const image = context.getImageData(0, 0, targetWidth, targetHeight)
          const luminances = rgbaToLuminances(image.data, targetWidth, targetHeight, whiten)
          const bitmap = new zxing.BinaryBitmap(new zxing.HybridBinarizer(new zxing.RGBLuminanceSource(luminances, targetWidth, targetHeight)))
          finish(reader.decode(bitmap).getText())
        }

        let attempt = 0
        const decodeFrame = () => {
          if (cancelled || !fastReader) return // native-only mode
          if (doneRef.current) {
            // Continuous mode: a scan just landed and is being shown.
            // Keep the loop alive so the next piece can be read without
            // restarting the camera.
            timer = window.setTimeout(decodeFrame, 60)
            return
          }
          const startedAt = performance.now()
          try {
            if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) {
              const guide = guideCropRect(video.videoWidth, video.videoHeight)
              switch (scanAttemptMode(attempt)) {
                case 'guide-hires':
                  tryDecode(guide, 1400, true, hardReader)
                  break
                case 'full-frame':
                  tryDecode({ x: 0, y: 0, width: video.videoWidth, height: video.videoHeight }, 1280, true, hardReader)
                  break
                case 'wide-crop':
                  tryDecode(scanCropRect(video.videoWidth, video.videoHeight), 1200, true, hardReader)
                  break
                case 'guide-plain':
                  // In case whitening ever hurts a colored-bar label.
                  tryDecode(guide, FAST_SCAN_WIDTH, false, hardReader)
                  break
                default:
                  // Fast path, nearly every attempt: whitened guide crop.
                  // Whitening is what makes labels on red/colored garments
                  // read, and it is harmless on neutral labels.
                  tryDecode(guide, FAST_SCAN_WIDTH, true, fastReader)
              }
            }
          } catch {
            // NotFound/Checksum/Format exceptions are expected between frames.
            noteNoCode()
          }
          attempt += 1
          // Pace to roughly camera frame rate instead of a fixed 90ms pause:
          // a slow failed attempt is followed almost immediately by the next
          // frame, a fast one waits for a genuinely new frame.
          const elapsed = performance.now() - startedAt
          timer = window.setTimeout(decodeFrame, Math.min(50, Math.max(10, 50 - elapsed)))
        }

        // Native BarcodeDetector (Chrome/Android/desktop) decodes in
        // hardware-accelerated code and usually beats ZXing; Safari does not
        // expose it, so iPhone simply keeps the ZXing loop above.
        const NativeDetector = NativeDetectorCtor
        if (NativeDetector) {
          void (async () => {
            try {
              const supported = await NativeDetector.getSupportedFormats?.().catch(() => undefined)
              const formats = supportedNativeFormats(supported)
              if (!formats.length) return
              const detector = new NativeDetector({ formats })
              while (!cancelled) {
                if (doneRef.current) {
                  // Continuous scan being shown; wait, do not exit the loop.
                  await new Promise(resolve => window.setTimeout(resolve, 60))
                  continue
                }
                if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) {
                  const found = await detector.detect(video).catch(() => [] as NativeBarcode[])
                  const code = found.find(barcode => barcode.rawValue)?.rawValue
                  if (code) {
                    finish(code)
                    if (!continuous) return
                  } else {
                    noteNoCode()
                  }
                }
                await new Promise(resolve => window.setTimeout(resolve, 60))
              }
            } catch {
              // Native detection is an accelerator only; ZXing keeps running.
            }
          })()
        }

        setState('scanning')
        decodeFrame()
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
      window.clearTimeout(timer)
      window.clearTimeout(slowTimer)
      stopCamera()
    }
  }, [attempt, continuous, finish, noteNoCode, open, stopCamera])

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    if (await applyAdvanced(track, { torch: !torchOn })) setTorchOn(value => !value)
  }

  const changeZoom = async (next: number) => {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track || !zoomRange) return
    const clamped = Math.min(zoomRange.max, Math.max(zoomRange.min, next))
    if (await applyAdvanced(track, { zoom: clamped })) setZoom(clamped)
  }

  const focusAtTap = async (event: React.PointerEvent<HTMLVideoElement>) => {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const rect = event.currentTarget.getBoundingClientRect()
    const point = {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    }
    await applyAdvanced(track, { pointsOfInterest: [point], focusMode: 'single-shot' })
    window.setTimeout(() => void applyAdvanced(track, { focusMode: 'continuous' }), 900)
  }

  const openManual = () => {
    setManualOpen(true)
    window.setTimeout(() => manualInputRef.current?.focus(), 50)
  }

  const submitManual = () => {
    if (!manual.trim()) return
    finish(manual, true)
    if (continuous) setManual('')
  }

  const blocked = state === 'denied' || state === 'no-camera' || state === 'insecure' || state === 'error'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        className="top-2 max-h-[calc(100dvh-1rem)] max-w-md translate-y-0 overflow-y-auto rounded-3xl p-0"
      >
        <DialogHeader className="px-4 pt-4">
          <DialogTitle className="flex items-center gap-2 text-base font-black">
            <Barcode className="size-5 text-primary" /> {title || 'مسح باركود بالكاميرا'}
          </DialogTitle>
          <DialogDescription className="text-xs font-bold">
            {hint || 'قرّب الملصق لحد ما الباركود يملى الإطار، واضغط على الصورة للتركيز.'}
          </DialogDescription>
        </DialogHeader>

        <div className="relative mx-4 overflow-hidden rounded-2xl bg-black">
          <video
            ref={videoRef}
            className="aspect-[4/3] w-full touch-manipulation object-cover"
            playsInline
            muted
            autoPlay
            onPointerDown={focusAtTap}
          />
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="relative h-[46%] w-[92%] rounded-xl border-2 border-white/95 shadow-[0_0_0_999px_rgba(0,0,0,.42)]">
              <div className="absolute inset-x-3 top-1/2 h-0.5 -translate-y-1/2 bg-[#d92d20]" />
            </div>
          </div>
          {state === 'starting' && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/60 text-sm font-black text-white">
              بنفتح الكاميرا…
            </div>
          )}
          {(state === 'success' || state === 'rejected') && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/55 text-white">
              {state === 'success'
                ? <CheckCircle2 className="size-10 text-emerald-400" />
                : <CameraOff className="size-10 text-red-400" />}
              <div className="font-black">{state === 'rejected' ? 'الكود ده مش مقبول' : continuous ? (successLabel || 'اتعدّت قطعة') : 'اتقرأ الباركود'}</div>
              <div dir="ltr" className="font-mono text-sm font-black">{foundCode}</div>
            </div>
          )}
          {blocked && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 p-4 text-center text-white">
              <CameraOff className="size-8" />
              <div className="font-black">{STATE_TEXT[state].title}</div>
              <p className="text-xs leading-5 text-white/85">{STATE_TEXT[state].steps}</p>
              <Button type="button" size="sm" className="mt-1 rounded-xl font-black" onClick={() => setAttempt(value => value + 1)}>
                <RotateCcw className="size-4" /> إعادة المحاولة
              </Button>
            </div>
          )}
          {state === 'scanning' && (
            <div className="absolute bottom-3 start-3 flex items-center gap-2">
              {hasTorch && (
                <button
                  type="button"
                  onClick={toggleTorch}
                  aria-label="تشغيل الكشاف"
                  className={`flex size-11 items-center justify-center rounded-full ${torchOn ? 'bg-[#f59e0b] text-black' : 'bg-white/25 text-white backdrop-blur'}`}
                >
                  <Flashlight className="size-5" />
                </button>
              )}
              <span className="flex items-center gap-1 rounded-full bg-black/45 px-2.5 py-1.5 text-[11px] font-black text-white backdrop-blur">
                <Focus className="size-3.5" /> اضغط للتركيز
              </span>
            </div>
          )}
          {state === 'scanning' && zoomRange && (
            <div dir="ltr" className="absolute bottom-3 end-3 flex items-center gap-1 rounded-full bg-black/45 p-1 text-white backdrop-blur">
              <button type="button" aria-label="تصغير" className="flex size-9 items-center justify-center rounded-full bg-white/20" onClick={() => void changeZoom(zoom - 0.5)}>
                <Minus className="size-4" />
              </button>
              <span className="min-w-10 text-center text-xs font-black">{zoom.toFixed(1)}×</span>
              <button type="button" aria-label="تكبير" className="flex size-9 items-center justify-center rounded-full bg-white/20" onClick={() => void changeZoom(zoom + 0.5)}>
                <Plus className="size-4" />
              </button>
            </div>
          )}
        </div>

        <p className="px-4 text-center text-xs font-bold leading-5 text-muted-foreground" aria-live="polite">
          {state === 'scanning' && slow
            ? 'لسه ما اتقراش: ابعد سنة لو الصورة مبهتة، ثبّت إيدك، وخلّي النور على الملصق من غير لمعة.'
            : continuous
              ? 'كل قطعة بتتعدّ مرة واحدة. ابعد الملصق عن الكاميرا قبل القطعة اللي بعدها، ولما تخلص اضغط إنهاء المسح.'
              : 'EAN-13 وCode128 شغالين. أول ما يتقرأ الماسح هيقفل على طول.'}
        </p>

        <div className="px-4 pb-4">
          {manualOpen ? (
            <div className="flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Keyboard className="absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  ref={manualInputRef}
                  value={manual}
                  onChange={event => setManual(event.target.value)}
                  onKeyDown={event => { if (event.key === 'Enter') submitManual() }}
                  inputMode="text"
                  autoCapitalize="characters"
                  autoComplete="off"
                  enterKeyHint="done"
                  dir="ltr"
                  aria-label="اكتب الباركود أو SKU يدويًا" placeholder="اكتب الباركود أو SKU"
                  className="h-12 w-full rounded-xl border bg-background ps-9 pe-3 text-left font-mono text-base font-bold outline-none focus:ring-2 focus:ring-ring/25"
                />
              </div>
              <Button type="button" className="h-12 rounded-xl font-black" disabled={!manual.trim()} onClick={submitManual}>
                {continuous ? 'عدّها' : 'إضافة'}
              </Button>
              {continuous && (
                <Button type="button" variant="outline" className="h-12 rounded-xl font-black" onClick={() => onOpenChange(false)}>
                  <X className="size-4" /> إنهاء
                </Button>
              )}
            </div>
          ) : (
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="h-12 flex-1 rounded-xl font-black" onClick={openManual}>
                <Keyboard className="size-4" /> إدخال يدوي
              </Button>
              <Button type="button" variant="outline" className="h-12 rounded-xl font-black" onClick={() => onOpenChange(false)}>
                <X className="size-4" /> {continuous ? 'إنهاء المسح' : 'إغلاق'}
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
