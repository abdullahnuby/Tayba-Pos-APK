'use client'

import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, Minus, Plus, Printer, RotateCcw, Save, ScanSearch, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatEGP } from '@/lib/format'
import {
  barcodeBits, labelPrinterPresets, presetForPrinterName, rotateLabelCalibration,
  type BarcodeLabelItem, type LabelCalibration, type LabelPrinterPreset, type LabelSizeId,
} from '@/lib/barcode-labels'

type Props = {
  calibration: LabelCalibration
  labelSize: LabelSizeId
  onChange: (cal: LabelCalibration) => void
  profiles: Record<string, LabelCalibration>
  activeProfile: string
  onSelectProfile: (name: string) => void
  onSave: (profileName: string) => void
  saving: boolean
  savedMessage: string
  onReset: () => void
  onLabelSizeChange?: (size: LabelSizeId) => void
  onTestPrint: () => void
  sample: BarcodeLabelItem
  hasSavedCalibration?: boolean
}

const LOCAL_PRINTER_KEY = 'kayan-label-printer'
const PX_PER_MM = 96 / 25.4 // CSS reference pixel: preview at 1:1 ≈ real size

function Stepper({ label, value, min, max, step, unit, onChange }: {
  label: string; value: number; min: number; max: number; step: number; unit: string
  onChange: (v: number) => void
}) {
  const clamp = (v: number) => Math.min(max, Math.max(min, Math.round(v * 100) / 100))
  return <div className="space-y-1">
    <div className="flex items-center justify-between gap-2 text-xs font-black">
      <span>{label}</span>
      <span className="flex items-center gap-1">
        <button type="button" aria-label={`تقليل ${label}`} className="grid size-11 place-items-center rounded-lg border bg-background" onClick={() => onChange(clamp(value - step))}><Minus className="size-3.5" /></button>
        <span className="min-w-16 text-center tabular-nums" dir="ltr">{value} {unit}</span>
        <button type="button" aria-label={`زيادة ${label}`} className="grid size-11 place-items-center rounded-lg border bg-background" onClick={() => onChange(clamp(value + step))}><Plus className="size-3.5" /></button>
      </span>
    </div>
    <input type="range" aria-label={label} className="w-full accent-primary" min={min} max={max} step={step} value={value}
      onChange={e => onChange(clamp(Number(e.target.value)))} />
  </div>
}

export function LabelCalibrationPanel({ calibration: cal, labelSize, onChange, profiles, activeProfile, onSelectProfile, onSave, saving, savedMessage, onReset, onLabelSizeChange, onTestPrint, sample, hasSavedCalibration }: Props) {
  const [profileName, setProfileName] = useState(activeProfile)
  const [zoom, setZoom] = useState(1.6)
  const [printerName, setPrinterName] = useState('')
  const [detectMsg, setDetectMsg] = useState('')
  const appliedSaved = useRef(false)
  const set = (patch: Partial<LabelCalibration>) => onChange({ ...cal, ...patch })
  const presets = labelPrinterPresets(labelSize)
  const swapped = cal.rotation === 90 || cal.rotation === 270
  const contentW = swapped ? cal.heightMm : cal.widthMm
  const contentH = swapped ? cal.widthMm : cal.heightMm
  const scale = PX_PER_MM * zoom
  const { code, bits } = barcodeBits(sample.barcode)
  const fontPx = (base: number) => base * cal.fontScale * cal.contentScale * zoom * 1.35

  const applyPreset = (preset: LabelPrinterPreset, detectedName?: string) => {
    if (preset.labelSize !== labelSize) onLabelSizeChange?.(preset.labelSize)
    onChange({ ...preset.calibration })
    setProfileName(preset.profileName)
    const name = detectedName || preset.name
    setPrinterName(name)
    try { localStorage.setItem(LOCAL_PRINTER_KEY, JSON.stringify({ name, presetId: preset.id })) } catch { /* private mode */ }
  }

  // Saved printer on this device: re-apply its preset automatically.
  useEffect(() => {
    if (appliedSaved.current) return
    appliedSaved.current = true
    try {
      const saved = JSON.parse(localStorage.getItem(LOCAL_PRINTER_KEY) || 'null')
      const preset = presets.find(p => p.id === saved?.presetId) || presetForPrinterName(saved?.name, labelSize)
      if (preset) {
        setPrinterName(saved.name || preset.name)
        if (hasSavedCalibration) {
          // Saved shop calibration wins over the device preset.
          setDetectMsg(`طابعة محفوظة على الجهاز ده: ${saved.name || preset.name} — معايرة المحل المحفوظة شغالة ومش هتتدهس بالبريسيت.`)
        } else {
          setDetectMsg(`طابعة محفوظة على الجهاز ده: ${saved.name || preset.name} — اتطبق بريسيتها.`)
          if (preset.labelSize !== labelSize) onLabelSizeChange?.(preset.labelSize)
          onChange({ ...preset.calibration })
          setProfileName(preset.profileName)
        }
      }
    } catch { /* no saved printer */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * Browsers deliberately hide installed printer names from web pages.
   * The one real route is WebUSB: with the user's permission Chrome can
   * show USB devices and we read the product name. If that is unavailable
   * or refused we say so plainly and fall back to the saved choice.
   */
  const detectPrinter = async () => {
    const usb = (navigator as any).usb
    if (!usb?.requestDevice) {
      setDetectMsg('المتصفح ده مش بيكشف اسم الطابعة للمواقع (حماية خصوصية)، وWebUSB مش متاح فيه. اختر طابعتك من البريسيتات تحت مرة واحدة وهتتحفظ على الجهاز.')
      return
    }
    try {
      const device = await usb.requestDevice({ filters: [{ classCode: 7 }, {}] })
      const name = [device.manufacturerName, device.productName].filter(Boolean).join(' ').trim() || 'طابعة USB'
      const preset = presetForPrinterName(name, labelSize)
      if (preset) {
        applyPreset(preset, name)
        setDetectMsg(`اتعرفنا على الطابعة: ${name} — اتطبق بريسيتها الجاهز واتحفظت على الجهاز.`)
      } else {
        setPrinterName(name)
        try { localStorage.setItem(LOCAL_PRINTER_KEY, JSON.stringify({ name, presetId: '' })) } catch { /* ignore */ }
        setDetectMsg(`اتعرفنا على الطابعة: ${name}، بس مالهاش بريسيت جاهز عندنا لسه — ظبّط بالإعدادات تحت واحفظها باسمها.`)
        setProfileName(name.slice(0, 60))
      }
    } catch {
      setDetectMsg('ما تمش اختيار طابعة. المتصفح مش بيكشف الطابعات من غير إذنك — دوس «تعرّف على الطابعة» واختارها، أو اختر البريسيت الجاهز تحت وهيتحفظ.')
    }
  }

  const ruler = (mm: number) => Array.from({ length: Math.floor(mm / 5) + 1 }, (_, i) => i * 5)

  return <div className="space-y-4 rounded-2xl border bg-muted/30 p-3 sm:p-4">
    <div className="flex flex-wrap items-center gap-2">
      <SlidersHorizontal className="size-5 text-primary" />
      <h3 className="text-base font-black">تظبيط ملصق الباركود</h3>
      <span className="text-xs font-bold text-muted-foreground">١) اختر الطابعة أو البريسيت ٢) اطبع ملصق اختبار ٣) لو محتاج، عدّل واحفظ — من غير ما تعدّل في الطابعة.</span>
    </div>

    {/* Printer detection + presets */}
    <div className="space-y-2 rounded-xl border bg-background p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={detectPrinter}><ScanSearch className="me-2 size-4" />تعرّف على الطابعة</Button>
        {printerName && <span className="flex items-center gap-1 text-xs font-black text-emerald-700"><CheckCircle2 className="size-4" />{printerName}</span>}
        <span className="text-[11px] font-bold text-muted-foreground">المتصفح بيحجب أسماء الطابعات؛ التعرف بيتم بإذنك عبر USB، واختيارك بيتحفظ على الجهاز.</span>
      </div>
      {detectMsg && <p className="text-xs font-bold leading-5">{detectMsg}</p>}
      {presets.length > 0 && <div className="grid gap-2 sm:grid-cols-3">
        {presets.map(preset => {
          const active = JSON.stringify(cal) === JSON.stringify(preset.calibration)
          return <button key={preset.id} type="button" onClick={() => applyPreset(preset)}
            className={`rounded-xl border p-3 text-right ${active ? 'border-primary bg-primary/10 ring-1 ring-primary' : 'bg-background hover:border-primary/50'}`}>
            <span className="block text-sm font-black">{preset.name}{active ? ' ✓' : ''}</span>
            <span className="mt-1 block text-[11px] font-bold leading-4 text-muted-foreground">{preset.description}</span>
          </button>
        })}
      </div>}
    </div>

    <div className="grid gap-4 lg:grid-cols-[minmax(0,380px)_1fr]">
      {/* True-size preview with mm rulers */}
      <div className="space-y-2">
        <div className="overflow-auto rounded-xl bg-[#eef0f4] p-4" dir="ltr">
          <div className="mx-auto w-fit">
            <div className="relative mb-1 h-3 text-[8px] font-bold text-[#667085]" style={{ width: cal.widthMm * scale }}>
              {ruler(cal.widthMm).map(mm => <span key={mm} className="absolute -translate-x-1/2" style={{ left: mm * scale }}>{mm}</span>)}
            </div>
            <div className="relative shrink-0 overflow-hidden rounded-[2mm] border-2 border-dashed border-[#9aa3b2] bg-white shadow-sm"
              style={{ width: cal.widthMm * scale, height: cal.heightMm * scale }}>
              <div className="absolute flex flex-col justify-center text-center text-black"
                style={{
                  left: `calc(50% + ${cal.offsetXMm * scale}px)`,
                  top: `calc(50% + ${cal.offsetYMm * scale}px)`,
                  width: contentW * scale, height: contentH * scale,
                  transform: `translate(-50%,-50%) rotate(${cal.rotation}deg) scale(${cal.contentScale})`,
                  padding: `${cal.marginYMm * scale}px ${cal.marginXMm * scale}px`,
                  boxSizing: 'border-box',
                }}>
                {labelSize === '35x25' ? <>
                  {/* Easy Store 3.5×2.5: barcode, code + price, name */}
                  <div style={{ margin: `${0.3 * scale}px ${1 * scale}px` }}>
                    {bits
                      ? <svg viewBox={`0 0 ${bits.length} 34`} preserveAspectRatio="none" shapeRendering="crispEdges" className="block w-full bg-white" style={{ height: cal.barcodeHeightMm * scale }} role="img" aria-label={`باركود ${code}`}>
                          {bits.split('').map((b, i) => b === '1' ? <rect key={i} x={i} y={0} width={1} height={34} fill="#000" /> : null)}
                        </svg>
                      : <div style={{ fontSize: fontPx(7) }}>بدون باركود صالح</div>}
                  </div>
                  <div className="flex items-baseline justify-center" dir="ltr" style={{ gap: 4 * scale }}>
                    <span className="truncate font-mono font-bold" style={{ fontSize: fontPx(7) }}>{code || sample.sku}</span>
                    <span className="font-extrabold leading-tight" style={{ fontSize: fontPx(9.5) }}>{formatEGP(sample.sellPrice)} جنيه</span>
                  </div>
                  <div className="flex items-center justify-center" style={{ gap: 1.5 * scale }}>
                    <div className="min-w-0 truncate font-extrabold leading-tight" style={{ fontSize: fontPx(8.5) }}>{[sample.productName, sample.color].filter(Boolean).join(' ')}</div>
                    {sample.size && <span className="size-badge-preview shrink-0 rounded border border-black font-black leading-tight" style={{ fontSize: fontPx(8.5), padding: `0 ${1.2 * scale}px` }}>{sample.size}</span>}
                  </div>
                </> : <>
                <div className="truncate font-extrabold leading-tight" style={{ fontSize: fontPx(9) }}>{sample.productName}</div>
                <div className="truncate leading-tight text-[#333]" style={{ fontSize: fontPx(7) }}>{sample.size || 'مقاس عام'}{sample.color ? ` · ${sample.color}` : ''}</div>
                <div style={{ margin: `${0.3 * scale}px ${1.5 * scale}px` }}>
                  {bits
                    ? <svg viewBox={`0 0 ${bits.length} 45`} preserveAspectRatio="none" shapeRendering="crispEdges" className="block w-full bg-white" style={{ height: cal.barcodeHeightMm * scale }} role="img" aria-label={`باركود ${code}`}>
                        {bits.split('').map((b, i) => b === '1' ? <rect key={i} x={i} y={0} width={1} height={34} fill="#000" /> : null)}
                        <text x={bits.length / 2} y={42} fontSize="7" textAnchor="middle" fontFamily="monospace" fill="#000">{code}</text>
                      </svg>
                    : <div style={{ fontSize: fontPx(7) }}>بدون باركود صالح</div>}
                </div>
                <div className="font-extrabold leading-tight" style={{ fontSize: fontPx(10) }}>{formatEGP(sample.sellPrice)} جنيه</div>
                <div className="truncate leading-tight text-[#333]" style={{ fontSize: fontPx(7) }}>{sample.sku}</div>
                </>}
              </div>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <span className="text-[11px] font-black">تكبير المعاينة:</span>
          {[1, 1.6, 2.2].map(z => (
            <Button key={z} type="button" size="sm" variant={zoom === z ? 'default' : 'outline'} onClick={() => setZoom(z)}>
              {z === 1 ? 'مقاس حقيقي 1:1' : `${z}×`}
            </Button>
          ))}
        </div>
        <p className="text-center text-[11px] font-bold text-muted-foreground">
          الصفحة المرسلة للطابعة {cal.widthMm}×{cal.heightMm} مم · المحتوى {contentW}×{contentH} مم · دوران {cal.rotation}° · مقياس المحتوى {Math.round(cal.contentScale * 100)}%
        </p>
        <p className="text-center text-[11px] font-black text-sky-900">
          فحص قبل الطباعة: على «مقاس حقيقي 1:1» قيس الملصق بالمسطرة على الشاشة — لازم يطلع {cal.widthMm} مم عرض و{cal.heightMm} مم طول بالمسطرة.
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          {[0, 90, 180, 270].map(deg => (
            <Button key={deg} type="button" size="sm" variant={cal.rotation === deg ? 'default' : 'outline'}
              onClick={() => onChange(rotateLabelCalibration(cal, deg as LabelCalibration['rotation']))}>
              دوران {deg}°
            </Button>
          ))}
        </div>
      </div>

      {/* Controls */}
      <div className="space-y-3">
        <div className="grid gap-x-5 gap-y-3 sm:grid-cols-2">
          <Stepper label="مقياس المحتوى كله" value={Math.round(cal.contentScale * 100)} min={50} max={180} step={2} unit="%" onChange={v => set({ contentScale: v / 100 })} />
          <Stepper label="ارتفاع الباركود" value={cal.barcodeHeightMm} min={3} max={20} step={0.5} unit="مم" onChange={v => set({ barcodeHeightMm: v })} />
          <Stepper label="حجم الخط" value={Math.round(cal.fontScale * 100)} min={60} max={160} step={5} unit="%" onChange={v => set({ fontScale: v / 100 })} />
          <Stepper label="هامش يمين وشمال" value={cal.marginXMm} min={0} max={10} step={0.5} unit="مم" onChange={v => set({ marginXMm: v })} />
          <Stepper label="إزاحة يمين (+) / شمال (−)" value={cal.offsetXMm} min={-15} max={15} step={0.5} unit="مم" onChange={v => set({ offsetXMm: v })} />
          <Stepper label="إزاحة تحت (+) / فوق (−)" value={cal.offsetYMm} min={-15} max={15} step={0.5} unit="مم" onChange={v => set({ offsetYMm: v })} />
        </div>
        <details className="rounded-xl border bg-background p-3">
          <summary className="cursor-pointer text-xs font-black">إعدادات متقدمة — مقاس الصفحة المرسلة للطابعة</summary>
          <div className="mt-3 grid gap-x-5 gap-y-3 sm:grid-cols-2">
            <Stepper label="عرض الصفحة" value={cal.widthMm} min={15} max={120} step={0.5} unit="مم" onChange={v => set({ widthMm: v })} />
            <Stepper label="ارتفاع الصفحة" value={cal.heightMm} min={10} max={120} step={0.5} unit="مم" onChange={v => set({ heightMm: v })} />
            <Stepper label="هامش فوق وتحت" value={cal.marginYMm} min={0} max={10} step={0.5} unit="مم" onChange={v => set({ marginYMm: v })} />
          </div>
          <p className="mt-2 text-[11px] font-bold leading-5 text-muted-foreground">خلي مقاس الصفحة قد الورق اللي الطابعة عارضاه بالظبط؛ اختلاف المقاس هو اللي بيصغّر الملصق ويلفّه.</p>
        </details>
      </div>
    </div>

    <div className="flex flex-wrap items-end gap-2">
      <div className="space-y-1">
        <label className="text-xs font-black" htmlFor="label-printer-profile">إعدادات محفوظة</label>
        <select id="label-printer-profile" className="h-11 rounded-xl border bg-background px-3 text-sm font-bold" value={activeProfile}
          onChange={e => { onSelectProfile(e.target.value); setProfileName(e.target.value) }}>
          {Object.keys(profiles).map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </div>
      <div className="space-y-1">
        <label className="text-xs font-black" htmlFor="label-printer-name">اسم الطابعة للحفظ</label>
        <Input id="label-printer-name" className="h-11 w-44" value={profileName} maxLength={60}
          onChange={e => setProfileName(e.target.value)} placeholder="مثال: XP-233B المحل" />
      </div>
      <Button type="button" onClick={onTestPrint}><Printer className="me-2 size-4" />طباعة ملصق اختبار واحد</Button>
      <Button type="button" variant="secondary" disabled={saving || !profileName.trim()} onClick={() => onSave(profileName.trim())}>
        <Save className="me-2 size-4" />{saving ? 'جارٍ الحفظ…' : 'حفظ الإعدادات'}
      </Button>
      <Button type="button" variant="outline" onClick={onReset}><RotateCcw className="me-2 size-4" />بريسيت XP-233B الجاهز</Button>
      {savedMessage && <span className="text-xs font-black text-emerald-700">{savedMessage}</span>}
    </div>
    <p className="text-[11px] font-bold leading-5 text-muted-foreground">
      ملصق الاختبار بيطبع بإطار عشان تعرف القص من مرة واحدة.
      في نافذة كروم: المقاس لازم يظهر 35×25 مم، والهوامش «Default» مش «None» (‏«None» بيخلي كروم يتجاهل مقاس الصفحة ويوسّط الملصق على ورق الطابعة الكبير، وده اللي بيقسّمه على ملصقين)، والـScale ‏100% مش Fit to page، واقفل الترويسة والتذييل.
      الافتراضي XP-233B هو 35×25 (3.5×2.5) زي Easy Store من غير لف. لو طلع مقلوب اختر بريسيت «لو طالع مقلوب»، ولو صغير كبّر «مقياس المحتوى كله».
    </p>
  </div>
}
