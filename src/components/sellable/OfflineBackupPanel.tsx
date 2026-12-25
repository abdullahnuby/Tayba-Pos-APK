'use client'
import { apiUrl } from '../../lib/api-base'

import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { DatabaseBackup, FileCheck2, FileDown, HardDrive, ShieldCheck, Unlink } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { readJson, writeJson, SELLABLE_KEYS } from '@/lib/sellable'
import { createJsonBackup, planRestoreDryRun, type BackupTables, type RestoreDryRunPlan } from '@/lib/offline/backup'
import { CheckRow, HonestNote, PanelCard, StateBadge } from './status-bits'

export function BackupRestorePanel({ role }: { role: string }) {
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const [busy, setBusy] = useState(false)
  const [last, setLast] = useState<{ at: string; filename?: string; location?: string } | null>(() => readJson(SELLABLE_KEYS.lastBackup, null))
  const [restoreTest, setRestoreTest] = useState<{ done: boolean; at?: string }>(() => readJson(SELLABLE_KEYS.restoreTest, { done: false }))
  const [jsonBusy, setJsonBusy] = useState('')
  const [verifyPlan, setVerifyPlan] = useState<RestoreDryRunPlan | null>(null)
  const [verifyName, setVerifyName] = useState('')
  const verifyInputRef = useRef<HTMLInputElement>(null)

  // JSON export from the tables the API exposes (SHA-256, credentials
  // stripped). Every page is fetched and verified against the server
  // total; if any table is incomplete the export ABORTS with an error —
  // a partial file must never be reported as a successful backup.
  // The restorable full backup is the Drive copy / «نسخة كاملة» below.
  async function exportJsonBackup() {
    setJsonBusy('export')
    try {
      const { fetchAllPages } = await import('@/lib/pagination')
      const sources: Array<[string, string]> = [
        ['products', '/api/products'],
        ['customers', '/api/customers'],
        ['suppliers', '/api/suppliers'],
        ['sales', '/api/sales'],
        ['purchases', '/api/purchases'],
        ['saleReturns', '/api/sale-returns'],
        ...(serverMode ? [['onlineOrders', '/api/online-orders'] as [string, string]] : []),
        ['categories', '/api/categories'],
        ['brands', '/api/brands'],
        ['users', '/api/users'],
      ]
      const tables: BackupTables = {}
      const failed: string[] = []
      for (const [table, url] of sources) {
        try {
          if (table === 'categories' || table === 'brands' || table === 'users') {
            const r = await fetch(url)
            if (!r.ok) throw new Error(`HTTP ${r.status}`)
            const data = await r.json()
            const rows = Array.isArray(data) ? data : data.items
            if (!Array.isArray(rows)) throw new Error('شكل غير متوقع')
            tables[table] = rows
          } else {
            tables[table] = (await fetchAllPages(url, { pageSize: 500 })).items as any[]
          }
        } catch {
          failed.push(table)
        }
      }
      if (failed.length) {
        throw new Error(`التصدير اتوقف: جداول ناقصة أو ما اتقرتش (${failed.join('، ')}) — ما اتعملش ملف ناقص واتقال عليه نجاح`)
      }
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
      toast.success(`اتعمل تصدير JSON مكتمل وموقع (${Object.values(backup.counts).reduce((s, n) => s + n, 0)} صف، ${backup.redactedFields} حقل اعتماد اتشال)`)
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

  const safetySnapshots = useQuery<any>({
    queryKey: ['safety-snapshots'],
    queryFn: async () => { const r = await fetch('/api/backups/safety-snapshots'); if (!r.ok) throw new Error('safety'); return r.json() },
    enabled: serverMode && role === 'admin', retry: false,
  })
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

  const drive = useQuery<any>({
    queryKey: ['drive-status'],
    queryFn: async () => { const r = await fetch('/api/drive/status'); if (!r.ok) throw new Error('drive'); return r.json() },
    enabled: serverMode && role === 'admin', retry: false,
  })
  const [driveBusy, setDriveBusy] = useState('')
  useEffect(() => {
    const v = new URLSearchParams(window.location.search).get('drive')
    if (v === 'connected') toast.success('اتربط درايف محلك، النسخة اليومية هتروح لفولدر KAYAN عندك')
    else if (v === 'error') toast.error('ربط درايف ما كملش، حاول تاني')
    if (v) window.history.replaceState(null, '', window.location.pathname)
  }, [])
  async function driveConnect() {
    setDriveBusy('connect')
    try {
      const r = await fetch('/api/drive/connect', { method: 'POST' })
      const data = await r.json().catch(() => ({}))
      if (!r.ok || !data.url) throw new Error(data.error || 'تعذر بدء ربط درايف')
      window.location.href = data.url
    } catch (e) { toast.error(e instanceof Error ? e.message : 'تعذر ربط درايف'); setDriveBusy('') }
  }
  async function driveBackupNow() {
    setDriveBusy('backup')
    try {
      const r = await fetch('/api/drive/backup-now', { method: 'POST' })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || 'فشلت النسخة')
      toast.success(`اترفعت نسخة محلك لدرايفك: ${data.fileName}`)
      drive.refetch()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'فشلت النسخة') }
    finally { setDriveBusy('') }
  }
  async function driveChooseFolder() {
    const picker = drive.data?.picker
    if (!picker?.configured) { toast.error('اختيار فولدر معين مستني إعداد Google Picker من إدارة المنصة؛ النسخ بتروح لفولدر KAYAN دلوقتي'); return }
    setDriveBusy('folder')
    try {
      const r = await fetch('/api/drive/picker-token', { method: 'POST' })
      const data = await r.json().catch(() => ({}))
      if (!r.ok || !data.accessToken) throw new Error(data.error || 'تعذر فتح اختيار الفولدر')
      await new Promise<void>((resolve, reject) => {
        const w = window as any
        const open = () => {
          const view = new w.google.picker.DocsView(w.google.picker.ViewId.FOLDERS)
            .setSelectFolderEnabled(true).setMimeTypes('application/vnd.google-apps.folder')
          new w.google.picker.PickerBuilder()
            .setAppId(picker.appId).setOAuthToken(data.accessToken).setDeveloperKey(picker.apiKey)
            .addView(view).setTitle('اختر فولدر النسخ في درايفك')
            .setCallback(async (res: any) => {
              if (res.action === w.google.picker.Action.PICKED && res.docs?.[0]) {
                const doc = res.docs[0]
                const save = await fetch('/api/drive/folder', {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ folderId: doc.id, folderName: doc.name }),
                })
                const saved = await save.json().catch(() => ({}))
                if (save.ok) { toast.success(`النسخ هتروح لفولدر: ${saved.folder?.name || doc.name}`); drive.refetch() }
                else toast.error(saved.error || 'تعذر حفظ الفولدر')
              }
              resolve()
            }).build().setVisible(true)
        }
        if (w.gapi?.load) w.gapi.load('picker', open)
        else {
          const script = document.createElement('script')
          script.src = 'https://apis.google.com/js/api.js'
          script.onload = () => w.gapi.load('picker', open)
          script.onerror = () => reject(new Error('تعذر تحميل اختيار فولدر جوجل'))
          document.body.appendChild(script)
        }
      })
    } catch (e) { toast.error(e instanceof Error ? e.message : 'تعذر اختيار الفولدر') }
    finally { setDriveBusy('') }
  }
  async function driveDisconnect() {
    if (!window.confirm('فصل درايف محلك؟ النسخ اليومية هتقف، والملفات اللي اترفعت قبل كده هتفضل في درايفك.')) return
    setDriveBusy('disconnect')
    try {
      const r = await fetch('/api/drive/connect', { method: 'DELETE' })
      if (!r.ok) throw new Error('تعذر فصل درايف')
      toast.success('اتفصل درايف محلك')
      drive.refetch()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'تعذر فصل درايف') }
    finally { setDriveBusy('') }
  }

  const driveBackups = useQuery<any>({
    queryKey: ['drive-backups'],
    queryFn: async () => { const r = await fetch('/api/drive/backups'); if (!r.ok) throw new Error('drive-backups'); return r.json() },
    enabled: serverMode && role === 'admin' && Boolean(drive.data?.connected), retry: false,
  })
  async function driveRestore(file: { id: string; name: string }) {
    const typed = window.prompt(
      `استعادة «${file.name}» هتستبدل بيانات محلك الحالية ببيانات النسخة دي.\nقبلها هنعمل نسخة أمان من الوضع الحالي على درايفك.\nاكتب RESTORE للتأكيد:`)
    if (typed !== 'RESTORE') { if (typed !== null) toast.error('الاستعادة اتلغت — التأكيد مش مظبوط'); return }
    setDriveBusy('restore')
    try {
      const r = await fetch('/api/drive/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: file.id, confirm: 'RESTORE' }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || 'فشلت الاستعادة')
      toast.success(`اتستعادت النسخة ${data.fileName} — نسخة الأمان قبلها: ${data.safetyFileName}`, { duration: 12000 })
      safetySnapshots.refetch()
      drive.refetch(); driveBackups.refetch()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'فشلت الاستعادة') }
    finally { setDriveBusy('') }
  }
  async function exportFullBackup() {
    setJsonBusy('full')
    try {
      const r = await fetch('/api/backups/export')
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'فشل تصدير النسخة الكاملة')
      const blob = await r.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `kayan-backup-${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      const record = { at: new Date().toISOString(), filename: a.download, location: 'نسخة كاملة قابلة للاستعادة' }
      writeJson(SELLABLE_KEYS.lastBackup, record)
      setLast(record)
      toast.success('اتنزلت نسخة كاملة قابلة للاستعادة من البرنامج')
    } catch (e) { toast.error(e instanceof Error ? e.message : 'فشل تصدير النسخة الكاملة') }
    finally { setJsonBusy('') }
  }
  const restoreInputRef = useRef<HTMLInputElement>(null)
  async function restoreFromFile(file: File) {
    if (file.size > 64 * 1024 * 1024) { toast.error('حجم ملف النسخة أكبر من الحد المسموح (64MB) — استخدم استعادة درايف لنسخة أصغر أو كلم إدارة المنصة'); return }
    let backup: any
    try { backup = JSON.parse(await file.text()) }
    catch { toast.error('الملف مش JSON صالح'); return }
    if (backup?.format !== 'kayan-shop-backup') {
      toast.error('دي مش نسخة كاملة قابلة للاستعادة — استخدم ملف «نسخة كاملة» أو نسخة درايف')
      return
    }
    const typed = window.prompt(
      `استعادة «${file.name}» (${backup.exportedAt || ''}) هتستبدل بيانات محلك الحالية.\nقبلها هتتخزن نسخة أمان موقعة من الوضع الحالي على السيرفر.\nالنسخ القديمة غير الموقعة استعادتها لأدمن المنصة فقط.\nاكتب RESTORE للتأكيد:`)
    if (typed !== 'RESTORE') { if (typed !== null) toast.error('الاستعادة اتلغت — التأكيد مش مظبوط'); return }
    setJsonBusy('restore')
    try {
      const r = await fetch('/api/backups/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backup, confirm: 'RESTORE' }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data.error || 'فشلت الاستعادة')
      toast.success('اتستعادت النسخة بنجاح واتخزنت نسخة أمان قبلها — حدّث الصفحة عشان تشوف البيانات', { duration: 12000 })
      safetySnapshots.refetch()
    } catch (e) { toast.error(e instanceof Error ? e.message : 'فشلت الاستعادة') }
    finally { setJsonBusy('') }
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
            نسخة درايف والنسخة الكاملة تحت قابلتين للاستعادة من هنا فعلًا (موقعة HMAC من السيرفر، لمحلك بس، وقبل أي استعادة بتتخزن نسخة أمان من الوضع الحالي). النسخ القديمة غير الموقعة استعادتها لأدمن المنصة فقط. طلب «نسخة سحابية» الوصفي لسه سجل بس لحد ما عامل نسخ يتربط.
          </HonestNote>
          <div className="space-y-2 rounded-2xl border bg-card p-3">
            <div className="flex items-center gap-2 text-sm font-black">
              <HardDrive className="size-4 text-[#0b2a5b]" /> درايف محلك (Google Drive)
            </div>
            {drive.data?.connected ? (
              <>
                <p className="text-xs leading-5 text-muted-foreground">
                  مربوط بـ <b dir="ltr">{drive.data.connection.email || 'حساب جوجل'}</b> — نسخة يومية لبيانات محلك بس بتترفع لفولدر <b>{drive.data.connection.folderName || 'KAYAN'}</b> في درايفك.
                  {drive.data.connection.lastBackupAt
                    ? <> آخر نسخة: {new Date(drive.data.connection.lastBackupAt).toLocaleString('ar-EG')} — {drive.data.connection.lastBackupStatus === 'completed' ? 'ناجحة' : 'فشلت'}{drive.data.connection.lastFileName ? <> (<span dir="ltr">{drive.data.connection.lastFileName}</span>)</> : null}</>
                    : ' لسه ما اتعملتش نسخة.'}
                  {drive.data.connection.lastBackupError ? <span className="block font-bold text-destructive">{drive.data.connection.lastBackupError}</span> : null}
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button className="h-11 rounded-xl font-black" onClick={() => void driveBackupNow()} disabled={Boolean(driveBusy) || role !== 'admin'}>
                    {driveBusy === 'backup' ? 'جارٍ الرفع…' : 'نسخة الآن'}
                  </Button>
                  <Button variant="outline" className="h-11 rounded-xl" onClick={() => void driveChooseFolder()} disabled={Boolean(driveBusy) || role !== 'admin'}>
                    اختيار/تغيير الفولدر
                  </Button>
                  <Button variant="outline" className="h-11 rounded-xl" onClick={() => void driveDisconnect()} disabled={Boolean(driveBusy) || role !== 'admin'}>
                    <Unlink className="size-4" /> فصل الربط
                  </Button>
                </div>
                {Array.isArray(driveBackups.data?.items) && driveBackups.data.items.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-black">نسخ على درايفك — استعادة بضغطة (قبلها نسخة أمان تلقائيًا)</div>
                    {driveBackups.data.items.slice(0, 7).map((f: any) => (
                      <div key={f.id} className="flex flex-wrap items-center gap-2 rounded-xl border bg-muted/30 px-3 py-2 text-xs">
                        <span dir="ltr" className="font-bold">{f.name}</span>
                        <span className="text-muted-foreground">
                          {f.createdTime ? new Date(f.createdTime).toLocaleString('ar-EG') : ''}
                          {f.size ? ` · ${(f.size / 1024).toFixed(0)} KB` : ''}
                        </span>
                        <Button variant="outline" className="ms-auto h-9 rounded-xl font-black"
                          disabled={Boolean(driveBusy) || role !== 'admin'}
                          onClick={() => void driveRestore(f)}>
                          {driveBusy === 'restore' ? 'جارٍ الاستعادة…' : 'استعادة'}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : drive.data && !drive.data.configured ? (
              <p className="text-xs leading-5 text-muted-foreground">
                ربط درايف جاهز في البرنامج ومستني إعداد OAuth من إدارة المنصة، فالربط لسه مش شغال. أول ما يتفعل هيظهر زرار الربط هنا.
              </p>
            ) : (
              <>
                <p className="text-xs leading-5 text-muted-foreground">
                  اربط Google Drive الخاص بمحلك، وكل يوم نسخة من بيانات محلك بس هتترفع لفولدر KAYAN عندك. البرنامج يقدر يشوف الملفات اللي هو عملها بس.
                </p>
                <Button className="h-11 rounded-xl font-black" onClick={() => void driveConnect()} disabled={Boolean(driveBusy) || role !== 'admin'}>
                  {driveBusy === 'connect' ? 'جارٍ التحويل لجوجل…' : 'ربط Google Drive'}
                </Button>
              </>
            )}
          </div>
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
          {Array.isArray(safetySnapshots.data?.items) && safetySnapshots.data.items.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-black">نسخ أمان قبل الاستعادة (على السيرفر، آخر 5 لمدة 30 يوم)</div>
              {safetySnapshots.data.items.slice(0, 5).map((snap: any) => (
                <div key={snap.id} className="flex flex-wrap items-center gap-2 rounded-xl border bg-muted/30 px-3 py-2 text-xs">
                  <span className="font-bold">{new Date(snap.createdAt).toLocaleString('ar-EG')}</span>
                  <span className="text-muted-foreground">{snap.rowCount} صف · {(snap.sizeBytes / 1024).toFixed(0)} KB</span>
                  <a className="ms-auto font-black text-primary underline" href={apiUrl(`/api/backups/safety-snapshots/${snap.id}/download`)}>
                    تنزيل نسخة الأمان
                  </a>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button className="h-11 rounded-xl font-black" onClick={() => void backupNow()} disabled={busy || role !== 'admin'}>
            <ShieldCheck className="size-4" /> {busy ? 'جارٍ إنشاء النسخة…' : 'نسخة احتياطية دلوقتي'}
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
          «نسخة كاملة» هي اللي بتتستعاد فعلًا من البرنامج (نفس صيغة نسخة درايف). تصدير JSON الموقع للمراجعة والتحقق، وبيتوقف لو أي جدول ناقص بدل ما يطلع ملف مقطوع ويتقال نجح.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="outline" className="h-11 rounded-xl" onClick={() => void exportJsonBackup()} disabled={jsonBusy === 'export' || role !== 'admin'}>
            <FileDown className="size-4" /> {jsonBusy === 'export' ? 'جارٍ التصدير…' : 'تصدير نسخة JSON'}
          </Button>
          <input ref={verifyInputRef} type="file" accept=".json,application/json" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void verifyFile(f); e.currentTarget.value = '' }} />
          <Button variant="outline" className="h-11 rounded-xl" onClick={() => verifyInputRef.current?.click()} disabled={jsonBusy === 'verify'}>
            <FileCheck2 className="size-4" /> {jsonBusy === 'verify' ? 'جارٍ التحقق…' : 'التحقق من ملف نسخة'}
          </Button>
          {serverMode && (
            <>
              <Button className="h-11 rounded-xl font-black" onClick={() => void exportFullBackup()} disabled={jsonBusy === 'full' || role !== 'admin'}>
                <FileDown className="size-4" /> {jsonBusy === 'full' ? 'جارٍ التصدير…' : 'تنزيل نسخة كاملة'}
              </Button>
              <input ref={restoreInputRef} type="file" accept=".json,application/json" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void restoreFromFile(f); e.currentTarget.value = '' }} />
              <Button variant="outline" className="h-11 rounded-xl font-black text-destructive" onClick={() => restoreInputRef.current?.click()} disabled={jsonBusy === 'restore' || role !== 'admin'}>
                {jsonBusy === 'restore' ? 'جارٍ الاستعادة…' : 'استعادة من ملف نسخة كاملة'}
              </Button>
            </>
          )}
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
