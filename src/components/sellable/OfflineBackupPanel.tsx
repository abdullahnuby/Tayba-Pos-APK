'use client'

import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { DatabaseBackup, FileCheck2, FileDown, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useAppStore } from '@/lib/store'
import { readJson, writeJson, SELLABLE_KEYS } from '@/lib/sellable'
import { createJsonBackup, planRestoreDryRun, type BackupTables, type RestoreDryRunPlan } from '@/lib/offline/backup'
import { CheckRow, HonestNote, PanelCard, StateBadge } from './status-bits'

export function BackupRestorePanel({ role }: { role: string }) {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const setSection = useAppStore(s => s.setSection)
  const [busy, setBusy] = useState(false)
  const [last, setLast] = useState<{ at: string; filename?: string; location?: string } | null>(() => readJson(SELLABLE_KEYS.lastBackup, null))
  const [restoreTest, setRestoreTest] = useState<{ done: boolean; at?: string }>(() => readJson(SELLABLE_KEYS.restoreTest, { done: false }))
  const [jsonBusy, setJsonBusy] = useState('')
  const [verifyPlan, setVerifyPlan] = useState<RestoreDryRunPlan | null>(null)
  const [verifyName, setVerifyName] = useState('')
  const verifyInputRef = useRef<HTMLInputElement>(null)

  // JSON backup from the tables the API actually exposes. This is a
  // verifiable export (SHA-256, credentials stripped), not a full DB dump;
  // tables that fail to load are reported, never silently skipped.
  async function exportJsonBackup() {
    setJsonBusy('export')
    try {
      const sources: Array<[string, string]> = [
        ['products', '/api/products?pageSize=1000'],
        ['customers', '/api/customers'],
        ['suppliers', '/api/suppliers'],
        ['sales', '/api/sales?pageSize=1000'],
        ['purchases', '/api/purchases?pageSize=1000'],
        ['users', '/api/users'],
      ]
      const tables: BackupTables = {}
      const failed: string[] = []
      for (const [table, url] of sources) {
        try {
          const r = await fetch(url)
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          const data = await r.json()
          const rows = Array.isArray(data) ? data : data.items
          if (!Array.isArray(rows)) throw new Error('شكل غير متوقع')
          tables[table] = rows
        } catch {
          failed.push(table)
        }
      }
      if (!Object.keys(tables).length) throw new Error('تعذر قراءة أي جدول من الـAPI')
      const backup = await createJsonBackup(tables)
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `kayan-json-backup-${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      const record = { at: new Date().toISOString(), filename: a.download, location: 'JSON من جداول الـAPI' }
      writeJson(SELLABLE_KEYS.lastBackup, record)
      setLast(record)
      toast.success(`اتعملت نسخة JSON موقعة (${Object.values(backup.counts).reduce((s, n) => s + n, 0)} صف، ${backup.redactedFields} حقل اعتماد اتشال)`, {
        description: failed.length ? `جداول ما اتقرتش: ${failed.join('، ')}` : undefined,
      })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'فشل تصدير نسخة JSON')
    } finally {
      setJsonBusy('')
    }
  }

  async function verifyFile(file: File) {
    setJsonBusy('verify')
    setVerifyName(file.name)
    try {
      const plan = await planRestoreDryRun(await file.text())
      setVerifyPlan(plan)
      if (plan.ok) toast.success('النسخة سليمة: checksum والبنية والعدادات تمام')
      else toast.error('النسخة فيها مشاكل — شوف التفاصيل تحت')
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'تعذر التحقق من الملف')
    } finally {
      setJsonBusy('')
    }
  }

  const serverBackups = useQuery<any>({
    queryKey: ['server-backups'],
    queryFn: async () => { const r = await fetch('/api/backups'); if (!r.ok) throw new Error('backups'); return r.json() },
    enabled: serverMode, retry: false,
  })
  async function requestServerBackup() {
    try {
      const r = await fetch('/api/backups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ backupType: 'manual' }) })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || 'تعذر تسجيل طلب النسخة')
      toast.info(data.warning || 'اتسجل طلب النسخة', { description: 'سجل وصفي فقط لحد ما عامل نسخ يتربط ويكملها.' })
      serverBackups.refetch()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'تعذر تسجيل طلب النسخة') }
  }

  async function backupNow() {
    setBusy(true)
    try {
      const { saveBackupFile } = await import('@/lib/services/backupFileService')
      const result = await saveBackupFile()
      if (result.status === 'cancelled') {
        toast.info('تم إلغاء الحفظ')
        return
      }
      const record = { at: new Date().toISOString(), filename: result.filename, location: result.location }
      writeJson(SELLABLE_KEYS.lastBackup, record)
      setLast(record)
      toast.success('تم حفظ النسخة الاحتياطية', { description: result.location })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'فشل إنشاء النسخة الاحتياطية')
    } finally {
      setBusy(false)
    }
  }

  return (
    <PanelCard
      icon={<DatabaseBackup className="size-4" />}
      title="النسخ الاحتياطي والاستعادة"
      description="نسخة تقدر ترجع لها فعلًا، وتجربة استعادة موثقة — مش وعد على الورق."
      badge={<StateBadge state={last ? 'unknown' : 'needs-device'} label={last ? `آخر نسخة ${new Date(last.at).toLocaleDateString('ar-EG')}` : 'لا نسخة مسجلة من هنا'} />}
    >
      {serverMode ? (
        <div className="space-y-2">
          <HonestNote>
            سجلات النسخ على السيرفر وصفية لحد ما عامل نسخ مربوط يكملها ويتحقق منها؛ لا تُعد نسخة قابلة للاستعادة قبل حالة restore_tested بعد اختبار فعلي. نسخة JSON الموقعة تحت شغالة دلوقتي من جداول الـAPI.
          </HonestNote>
          <div className="flex flex-wrap items-center gap-2">
            <Button className="h-11 rounded-xl font-black" onClick={() => void requestServerBackup()} disabled={role !== 'admin'}>
              <ShieldCheck className="size-4" /> طلب نسخة سحابية
            </Button>
            <span className="text-xs text-muted-foreground">
              {serverBackups.data?.latest
                ? `آخر سجل: ${serverBackups.data.latest.status} — ${new Date(serverBackups.data.latest.createdAt).toLocaleString('ar-EG')}${serverBackups.data.restoreTested ? ' — استعادة مجربة' : ' — الاستعادة غير مجربة'}`
                : 'لا سجلات نسخ على السيرفر بعد'}
            </span>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button className="h-11 rounded-xl font-black" onClick={() => void backupNow()} disabled={busy || role !== 'admin'}>
            <ShieldCheck className="size-4" /> {busy ? 'جارٍ إنشاء النسخة…' : 'نسخة احتياطية دلوقتي'}
          </Button>
          <Button variant="outline" className="h-11 rounded-xl" onClick={() => setSection('sync')}>
            الاستعادة والنسخ التلقائي
          </Button>
        </div>
      )}
      {role !== 'admin' && !serverMode && <p className="text-[11px] text-muted-foreground">النسخ والاستعادة للمدير العام فقط.</p>}
      {last && (
        <div className="rounded-2xl border border-[#bbe6c9] bg-[#e8f7ee] p-3 text-xs leading-5">
          <b>آخر نسخة من الشاشة دي:</b> {new Date(last.at).toLocaleString('ar-EG')}
          {last.filename && <span className="block break-all" dir="ltr">{last.filename}</span>}
          {last.location && <span className="block break-all text-muted-foreground">{last.location}</span>}
        </div>
      )}
      <div className="rounded-2xl border bg-muted/30 p-3">
        <div className="text-sm font-black">نسخة JSON موقعة + تحقق</div>
        <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
          تصدير جداول الـAPI المتاحة بصيغة kayan-json-backup مع SHA-256 وحذف حقول الاعتماد. التحقق بيعرض خطة استعادة dry-run بس — الاستعادة الفعلية المدمرة لسه قرار سيرفر/صلاحيات، مش زرار هنا.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="outline" className="h-11 rounded-xl" onClick={() => void exportJsonBackup()} disabled={jsonBusy === 'export' || role !== 'admin'}>
            <FileDown className="size-4" /> {jsonBusy === 'export' ? 'جارٍ التصدير…' : 'تصدير نسخة JSON'}
          </Button>
          <input ref={verifyInputRef} type="file" accept=".json,application/json" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void verifyFile(f); e.currentTarget.value = '' }} />
          <Button variant="outline" className="h-11 rounded-xl" onClick={() => verifyInputRef.current?.click()} disabled={jsonBusy === 'verify'}>
            <FileCheck2 className="size-4" /> {jsonBusy === 'verify' ? 'جارٍ التحقق…' : 'التحقق من ملف نسخة'}
          </Button>
        </div>
        {verifyPlan && (
          <div className={`mt-2 rounded-2xl border p-3 text-xs leading-5 ${verifyPlan.ok ? 'border-[#bbe6c9] bg-[#e8f7ee]' : 'border-destructive/40 bg-destructive/5'}`}>
            <b>{verifyName}</b> — {verifyPlan.ok ? 'سليمة' : 'فيها مشاكل'} · {verifyPlan.totalRows} صف · checksum {verifyPlan.checksumValid ? 'صحيح' : 'غير صحيح'}
            <div className="mt-1 text-muted-foreground">
              خطة dry-run (من غير أي تعديل): {Object.entries(verifyPlan.wouldInsert).map(([t, n]) => `${t}: ${n}`).join(' · ') || 'لا جداول'}
            </div>
            {verifyPlan.errors.map((e, i) => <div key={i} className="font-bold text-destructive">• {e}</div>)}
            {verifyPlan.warnings.slice(0, 5).map((w, i) => <div key={i} className="text-[#92400e]">• {w}</div>)}
          </div>
        )}
      </div>
      <CheckRow
        checked={restoreTest.done}
        onChange={v => {
          const next = { done: v, at: v ? new Date().toISOString() : undefined }
          setRestoreTest(next)
          writeJson(SELLABLE_KEYS.restoreTest, next)
        }}
        label="جرّبت الاستعادة فعلًا على نسخة تجريبية"
        hint={restoreTest.done && restoreTest.at ? `اتسجلت ${new Date(restoreTest.at).toLocaleString('ar-EG')} — كررها دوريًا، الاستعادة اللي ما اتجربتش مش خطة.` : 'علّم هنا بس بعد استعادة حقيقية ناجحة، مش بعد إنشاء النسخة.'}
      />
    </PanelCard>
  )
}
