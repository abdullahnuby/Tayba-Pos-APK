'use client'

import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Landmark, Printer, Wallet } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { toast } from 'sonner'
import { useAppStore } from '@/lib/store'
import {
  EMPTY_READINESS,
  etaState,
  paymentState,
  printerState,
  readJson,
  writeJson,
  SELLABLE_KEYS,
  type IntegrationReadiness,
} from '@/lib/sellable'
import { CheckRow, HonestNote, PanelCard, StateBadge } from './status-bits'

const PAYMENT_METHODS = ['كاش', 'فيزا / ماكينة دفع', 'إنستا باي', 'محفظة إلكترونية', 'تحويل بنكي', 'آجل']

export function IntegrationsPanel() {
  const openSettings = useAppStore(s => s.openSettings)
  const [readiness, setReadiness] = useState<IntegrationReadiness>(() => {
    const saved = readJson<Partial<IntegrationReadiness>>(SELLABLE_KEYS.integrations, {})
    return {
      eta: { ...EMPTY_READINESS.eta, ...saved.eta },
      payment: { ...EMPTY_READINESS.payment, ...saved.payment },
      printers: { ...EMPTY_READINESS.printers, ...saved.printers },
    }
  })
  const [methods, setMethods] = useState<string[]>(() => readJson(SELLABLE_KEYS.paymentMethods, ['كاش']))

  const settings = useQuery<Record<string, string>>({
    queryKey: ['store-settings'],
    queryFn: async () => (await fetch('/api/store-settings')).json(),
    retry: false,
  })

  let deviceConfig: Record<string, string> = {}
  try {
    deviceConfig = JSON.parse(localStorage.getItem('kayan-device-config-v1') || '{}')
  } catch { /* ignore */ }

  const update = (next: IntegrationReadiness) => {
    setReadiness(next)
    writeJson(SELLABLE_KEYS.integrations, next)
  }
  const toggleMethod = (m: string) => {
    const next = methods.includes(m) ? methods.filter(x => x !== m) : [...methods, m]
    setMethods(next)
    writeJson(SELLABLE_KEYS.paymentMethods, next)
  }

  const taxNumber = settings.data?.storeTaxNumber || settings.data?.taxNumber || ''
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const etaStatus = useQuery<any>({ queryKey: ['eta-status'], queryFn: async () => { const r = await fetch('/api/integrations/eta/status'); if (!r.ok) throw new Error('eta'); return r.json() }, enabled: serverMode, retry: false })
  const payStatus = useQuery<any>({ queryKey: ['payments-status'], queryFn: async () => { const r = await fetch('/api/integrations/payments/status'); if (!r.ok) throw new Error('pay'); return r.json() }, enabled: serverMode, retry: false })
  const hwStatus = useQuery<any>({ queryKey: ['hardware-status'], queryFn: async () => { const r = await fetch('/api/integrations/hardware/status'); if (!r.ok) throw new Error('hw'); return r.json() }, enabled: serverMode, retry: false })
  async function hardwareTestJob() {
    try {
      const r = await fetch('/api/hardware/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceType: 'printer_80', jobType: 'test', payload: { note: 'اختبار من إعدادات الأجهزة والطباعة' } }) })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || 'تعذر إنشاء مهمة الاختبار')
      toast.info('اتسجلت مهمة اختبار طابعة في الطابور', { description: 'ده مش إثبات طباعة — الإثبات لما عميل الجهاز يؤكد الإتمام وتشوف الورقة.' })
      hwStatus.refetch()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'تعذر إنشاء مهمة الاختبار') }
  }

  return (
    <div className="space-y-4">
      <PanelCard
        icon={<Landmark className="size-4" />}
        title="الفاتورة/الإيصال الإلكتروني ETA"
        description="تجهيز الامتثال الضريبي المصري خطوة خطوة. لا يُسوَّق كـ«متوافق» قبل اعتماد فعلي وربط مجرّب."
        badge={<StateBadge state={etaState(readiness)} />}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <CheckRow checked={Boolean(taxNumber)} disabled label="رقم التسجيل الضريبي مضبوط" hint={taxNumber ? 'موجود في إعدادات المحل' : 'غير مضبوط — املأه من إعدادات المحل أولًا'} />
          <CheckRow checked={readiness.eta.certificate} onChange={v => update({ ...readiness, eta: { ...readiness.eta, certificate: v } })} label="شهادة/توقيع إلكتروني جاهز" hint="من جهة اعتماد رسمية، باسم المنشأة" />
          <CheckRow checked={readiness.eta.testEnv} onChange={v => update({ ...readiness, eta: { ...readiness.eta, testEnv: v } })} label="بيئة اختبار ETA شغالة" hint="إرسال تجريبي ومرتجعات قبل الإنتاج" />
          <CheckRow checked={readiness.eta.egsCodes} onChange={v => update({ ...readiness, eta: { ...readiness.eta, egsCodes: v } })} label="أكواد EGS/GS1 مُدارة للأصناف" hint="كل صنف له كود صحيح قبل الإرسال" />
        </div>
        {etaStatus.data && <p className="rounded-2xl border bg-muted/30 p-3 text-xs leading-5"><b>حالة السيرفر:</b> {etaStatus.data.configured ? 'مهيأ بمفاتيح — غير معتمد بعد' : 'غير مهيأ بمفاتيح ETA'} · معتمد رسميًا: لا · مستندات في الطابور: {Object.entries(etaStatus.data.queue || {}).map(([k, v]) => `${k}: ${v}`).join('، ') || 'لا شيء'}<br />{etaStatus.data.disclaimer}</p>}
        <HonestNote>
          حتى لو كل الخانات اتعلّمت، الإرسال الفعلي والاعتماد الرسمي لسه ما حصلوش: طابور المستندات موجود على السيرفر، والاعتماد وشهادة التوقيع وبيئة الاختبار خطوات خارجية. لا يُسوَّق كمتوافق قبل قبول فعلي.
        </HonestNote>
        <Button variant="outline" className="h-10 rounded-xl text-xs" onClick={() => openSettings('shop')}>إعدادات المحل والضريبة</Button>
      </PanelCard>

      <PanelCard
        icon={<Wallet className="size-4" />}
        title="طرق الدفع والتسوية"
        description="إيه اللي المحل بيقبله فعلًا، وإيه اللي محتاج حساب بوابة دفع عشان يبقى آلي."
        badge={<StateBadge state={paymentState(readiness, methods)} label={methods.length ? `${methods.length} طريقة مفعّلة محليًا` : undefined} />}
      >
        <div className="flex flex-wrap gap-1.5">
          {PAYMENT_METHODS.map(m => (
            <button
              key={m}
              type="button"
              onClick={() => toggleMethod(m)}
              aria-pressed={methods.includes(m)}
              className={`rounded-full border px-3 py-2 text-xs font-black ${methods.includes(m) ? 'border-[#0b2a5b] bg-[#0b2a5b] text-white' : 'bg-card'}`}
            >
              {m}
            </button>
          ))}
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <CheckRow checked={readiness.payment.gatewayAccount} onChange={v => update({ ...readiness, payment: { ...readiness.payment, gatewayAccount: v } })} label="حساب بوابة/ماكينة دفع مربوط" hint="التكامل الآلي يحتاج حساب وشريك دفع + تطوير سيرفر" />
          <CheckRow checked={readiness.payment.settlementChecked} onChange={v => update({ ...readiness, payment: { ...readiness.payment, settlementChecked: v } })} label="تسوية نهاية اليوم بتتطابق" hint="كاش/فيزا/إنستا باي/محفظة مقابل الوردية" />
        </div>
        {payStatus.data && <p className="rounded-2xl border bg-muted/30 p-3 text-xs leading-5"><b>حالة السيرفر:</b> المزود {payStatus.data.provider} · مربوط: لا · طلبات دفع معلقة: {payStatus.data.queue?.pending ?? 0}<br />{payStatus.data.disclaimer}</p>}
        <p className="text-[11px] leading-4 text-muted-foreground">اختيار الطرق هنا تفضيل محلي للعرض والتدريب؛ بوابة الدفع نفسها تحتاج حساب مزود ومفاتيح واتفاق تجاري.</p>
      </PanelCard>

      <PanelCard
        icon={<Printer className="size-4" />}
        title="الطابعات والأجهزة"
        description="الجاهزية الحقيقية بتتثبت على جهاز المحل: طباعة إيصال وملصق وفتح درج ومسح باركود."
        badge={<StateBadge state={printerState(readiness)} />}
      >
        <div className="grid gap-2 sm:grid-cols-2">
          <CheckRow checked={Boolean(deviceConfig.receiptPrinter)} disabled label="طابعة إيصال معرّفة على هذا الجهاز" hint={deviceConfig.receiptPrinter || 'غير معرّفة — من شاشة الأجهزة'} />
          <CheckRow checked={Boolean(deviceConfig.labelPrinter)} disabled label="طابعة ملصقات باركود معرّفة" hint={deviceConfig.labelPrinter || 'غير معرّفة — من شاشة الأجهزة'} />
          <CheckRow checked={readiness.printers.receipt} onChange={v => update({ ...readiness, printers: { ...readiness.printers, receipt: v } })} label="اختبار طباعة إيصال نجح على الجهاز" hint="58/80مم كما هي عند العميل فعلًا" />
          <CheckRow checked={readiness.printers.labels} onChange={v => update({ ...readiness, printers: { ...readiness.printers, labels: v } })} label="اختبار ملصق باركود اتمسح ورجع صح" />
          <CheckRow checked={readiness.printers.drawer} onChange={v => update({ ...readiness, printers: { ...readiness.printers, drawer: v } })} label="درج النقد بيفتح مع البيع" />
          <CheckRow checked={readiness.printers.scanner} onChange={v => update({ ...readiness, printers: { ...readiness.printers, scanner: v } })} label="قارئ/كاميرا الباركود اتجربت في المحل" hint="في إضاءة وضوضاء المحل الحقيقية" />
        </div>
        {hwStatus.data && <p className="rounded-2xl border bg-muted/30 p-3 text-xs leading-5"><b>حالة السيرفر:</b> أجهزة مدعومة كطابور مهام ({(hwStatus.data.supportedDevices || []).join('، ')}) · متأكد على جهاز حقيقي: لا<br />{hwStatus.data.disclaimer}</p>}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" className="h-10 rounded-xl text-xs" onClick={() => openSettings('devices')}>تعريف واختبار الأجهزة</Button>
          {serverMode && <Button variant="outline" className="h-10 rounded-xl text-xs" onClick={() => void hardwareTestJob()}>تسجيل مهمة اختبار طابعة</Button>}
        </div>
      </PanelCard>
    </div>
  )
}
