'use client'

import { useState } from 'react'
import { Minus, Plus, Printer, RotateCcw, Save, SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatEGP } from '@/lib/format'
import {
  barcodeBits,
  type BarcodeLabelItem,
  type LabelCalibration,
} from '@/lib/barcode-labels'

type Props = {
  calibration: LabelCalibration
  onChange: (cal: LabelCalibration) => void
  profiles: Record<string, LabelCalibration>
  activeProfile: string
  onSelectProfile: (name: string) => void
  onSave: (profileName: string) => void
  saving: boolean
  savedMessage: string
  onReset: () => void
  onTestPrint: () => void
  sample: BarcodeLabelItem
}

function Stepper({ label, value, min, max, step, unit, onChange }: {
  label: string; value: number; min: number; max: number; step: number; unit: string
  onChange: (v: number) => void
}) {
  const clamp = (v: number) => Math.min(max, Math.max(min, Math.round(v * 100) / 100))
  return <div className="space-y-1">
    <div className="flex items-center justify-between gap-2 text-xs font-black">
      <span>{label}</span>
      <span className="flex items-center gap-1">
        <button type="button" aria-label={`تقليل ${label}`} className="grid size-7 place-items-center rounded-lg border bg-background" onClick={() => onChange(clamp(value - step))}><Minus className="size-3.5" /></button>
        <span className="min-w-16 text-center tabular-nums" dir="ltr">{value} {unit}</span>
        <button type="button" aria-label={`زيادة ${label}`} className="grid size-7 place-items-center rounded-lg border bg-background" onClick={() => onChange(clamp(value + step))}><Plus className="size-3.5" /></button>
      </span>
    </div>
    <input type="range" aria-label={label} className="w-full accent-primary" min={min} max={max} step={step} value={value}
      onChange={e => onChange(clamp(Number(e.target.value)))} />
  </div>
}

export function LabelCalibrationPanel({ calibration: cal, onChange, profiles, activeProfile, onSelectProfile, onSave, saving, savedMessage, onReset, onTestPrint, sample }: Props) {
  const [profileName, setProfileName] = useState(activeProfile)
  const set = (patch: Partial<LabelCalibration>) => onChange({ ...cal, ...patch })
  const swapped = cal.rotation === 90 || cal.rotation === 270
  const contentW = swapped ? cal.heightMm : cal.widthMm
  const contentH = swapped ? cal.widthMm : cal.heightMm
  // Live preview: fit the page into ~300px wide, mm-accurate proportions.
  const scale = Math.min(300 / cal.widthMm, 220 / cal.heightMm, 6)
  const { code, bits } = barcodeBits(sample.barcode)
  const namePx = 9 * cal.fontScale * scale * 0.55
  const metaPx = 7 * cal.fontScale * scale * 0.55
  const pricePx = 10 * cal.fontScale * scale * 0.55

  return <div className="space-y-4 rounded-2xl border bg-muted/30 p-3 sm:p-4">
    <div className="flex flex-wrap items-center gap-2">
      <SlidersHorizontal className="size-5 text-primary" />
      <h3 className="text-base font-black">تظبيط ملصق الباركود</h3>
      <span className="text-xs font-bold text-muted-foreground">ظبّط من هنا من غير ما تعدّل في الطابعة — جرّب ملصق اختبار واحد لحد ما يطلع مظبوط، وبعدين احفظ.</span>
    </div>

    <div className="grid gap-4 lg:grid-cols-[minmax(0,340px)_1fr]">
      {/* Live preview */}
      <div className="space-y-2">
        <div className="grid place-items-center rounded-xl bg-[#eef0f4] p-4" dir="ltr">
          <div className="relative shrink-0 overflow-hidden rounded-[2mm] border border-dashed border-[#9aa3b2] bg-white shadow-sm"
            style={{ width: cal.widthMm * scale, height: cal.heightMm * scale }}>
            <div className="absolute flex flex-col justify-center text-center text-black"
              style={{
                left: `calc(50% + ${cal.offsetXMm * scale}px)`,
                top: `calc(50% + ${cal.offsetYMm * scale}px)`,
                width: contentW * scale,
                height: contentH * scale,
                transform: `translate(-50%,-50%) rotate(${cal.rotation}deg)`,
                padding: `${cal.marginYMm * scale}px ${cal.marginXMm * scale}px`,
                boxSizing: 'border-box',
              }}>
              <div className="truncate font-extrabold leading-tight" style={{ fontSize: namePx }}>{sample.productName}</div>
              <div className="truncate leading-tight text-[#333]" style={{ fontSize: metaPx }}>{sample.size || 'مقاس عام'}{sample.color ? ` · ${sample.color}` : ''}</div>
              <div style={{ margin: `${0.3 * scale}px ${1.5 * scale}px` }}>
                {bits
                  ? <svg viewBox={`0 0 ${bits.length} 45`} preserveAspectRatio="none" shapeRendering="crispEdges" className="block w-full bg-white" style={{ height: cal.barcodeHeightMm * scale }} role="img" aria-label={`باركود ${code}`}>
                      {bits.split('').map((b, i) => b === '1' ? <rect key={i} x={i} y={0} width={1} height={34} fill="#000" /> : null)}
                      <text x={bits.length / 2} y={42} fontSize="7" textAnchor="middle" fontFamily="monospace" fill="#000">{code}</text>
                    </svg>
                  : <div style={{ fontSize: metaPx }}>بدون باركود صالح</div>}
              </div>
              <div className="font-extrabold leading-tight" style={{ fontSize: pricePx }}>{formatEGP(sample.sellPrice)} ج.م</div>
              <div className="truncate leading-tight text-[#333]" style={{ fontSize: metaPx }}>{sample.sku}</div>
            </div>
          </div>
        </div>
        <p className="text-center text-[11px] font-bold text-muted-foreground">
          المعاينة بالمقاس النسبي الحقيقي — الصفحة {cal.widthMm}×{cal.heightMm} مم، الدوران {cal.rotation}°
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          {[0, 90, 180, 270].map(deg => (
            <Button key={deg} type="button" size="sm" variant={cal.rotation === deg ? 'default' : 'outline'}
              onClick={() => set({ rotation: deg as LabelCalibration['rotation'] })}>
              دوران {deg}°
            </Button>
          ))}
        </div>
      </div>

      {/* Controls */}
      <div className="grid gap-x-5 gap-y-3 sm:grid-cols-2">
        <Stepper label="عرض الصفحة" value={cal.widthMm} min={15} max={120} step={0.5} unit="مم" onChange={v => set({ widthMm: v })} />
        <Stepper label="ارتفاع الصفحة" value={cal.heightMm} min={10} max={120} step={0.5} unit="مم" onChange={v => set({ heightMm: v })} />
        <Stepper label="هامش يمين وشمال" value={cal.marginXMm} min={0} max={12} step={0.2} unit="مم" onChange={v => set({ marginXMm: v })} />
        <Stepper label="هامش فوق وتحت" value={cal.marginYMm} min={0} max={12} step={0.2} unit="مم" onChange={v => set({ marginYMm: v })} />
        <Stepper label="إزاحة يمين (+) / شمال (−)" value={cal.offsetXMm} min={-20} max={20} step={0.5} unit="مم" onChange={v => set({ offsetXMm: v })} />
        <Stepper label="إزاحة تحت (+) / فوق (−)" value={cal.offsetYMm} min={-20} max={20} step={0.5} unit="مم" onChange={v => set({ offsetYMm: v })} />
        <Stepper label="حجم الخط" value={Math.round(cal.fontScale * 100)} min={60} max={160} step={5} unit="%" onChange={v => set({ fontScale: v / 100 })} />
        <Stepper label="ارتفاع الباركود" value={cal.barcodeHeightMm} min={3} max={30} step={0.5} unit="مم" onChange={v => set({ barcodeHeightMm: v })} />
      </div>
    </div>

    <div className="flex flex-wrap items-end gap-2">
      <div className="space-y-1">
        <label className="text-xs font-black" htmlFor="label-printer-profile">إعدادات الطابعة</label>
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
      <Button type="button" variant="outline" onClick={onReset}><RotateCcw className="me-2 size-4" />رجوع للافتراضي</Button>
      {savedMessage && <span className="text-xs font-black text-emerald-700">{savedMessage}</span>}
    </div>
    <p className="text-[11px] font-bold leading-5 text-muted-foreground">
      لو الملصق طالع لافف: جرّب دوران 90 أو 270. لو مقصوص من ناحية: كبّر الهامش من الناحية دي أو زحزح بالإزاحة عكسها.
      لو الطابعة عارضة ورق بالعكس (30×50 بدل 50×30): خلي العرض 30 والارتفاع 50 مع دوران 90.
      الإعدادات بتتحفظ لكل محل ولكل طابعة بالاسم، وبتتطبق على طباعة الملصقات من مركز الطباعة وفواتير الشراء.
    </p>
  </div>
}
