'use client'

import { useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { Database, Download, FileSpreadsheet, FolderOpen, RefreshCw, ShieldCheck, Trash2, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { ProductExcelTools } from './ProductExcelTools'
import { deleteDesktopBackup, isDesktopBackupAvailable, listDesktopBackups, openDesktopBackupFolder, type BackupEntry } from '@/lib/services/desktopBackupService'
import { saveBackupFile, type BackupSaveResult } from '@/lib/services/backupFileService'

export function SyncSection({ user }: { user?: { role: string } }) {
  const isAdmin = user?.role === 'admin'
  const restoreInputRef = useRef<HTMLInputElement>(null)
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [backupBusy, setBackupBusy] = useState(false)
  const [lastBackup, setLastBackup] = useState<BackupSaveResult | null>(null)
  const serverMode = import.meta.env.VITE_API_MODE === 'server'
  const desktopBackupEnabled = !serverMode && isDesktopBackupAvailable()

  const backups = useQuery<BackupEntry[]>({
    queryKey: ['desktop-backups'],
    queryFn: listDesktopBackups,
    enabled: desktopBackupEnabled,
  })

  const reconciliation = useQuery<any>({
    queryKey: ['reconciliation'],
    queryFn: async () => { const r=await fetch('/api/reconciliation'); if(!r.ok) throw new Error('reconciliation'); return r.json() },
    refetchInterval: 30000,
  })

  const health = useQuery<any>({
    queryKey: ['infrastructure-health'],
    queryFn: async () => { const r=await fetch('/api/infrastructure/health'); if(!r.ok) throw new Error('health'); return r.json() },
    refetchInterval: 30000,
  })

  async function downloadLocalBackup() {
    setBackupBusy(true)
    try {
      const result = await saveBackupFile()
      if (result.status === 'cancelled') {
        toast.info('تم إلغاء الحفظ', { description: result.note })
        return
      }
      setLastBackup(result)
      toast.success(result.status === 'saved' ? 'تم حفظ النسخة الاحتياطية' : 'تم تجهيز النسخة الاحتياطية', {
        description: `${result.location}${result.note ? ` — ${result.note}` : ''}`,
        duration: 12000,
      })
    } catch(e){ toast.error(e instanceof Error?e.message:'فشل إنشاء النسخة الاحتياطية') }
    finally{ setBackupBusy(false) }
  }

  async function restoreFromFile(file: File) {
    if (!isAdmin) { toast.error('الاستعادة للمدير العام فقط'); return }
    if (file.size > 256 * 1024 * 1024) { toast.error('حجم ملف النسخة أكبر من 256MB — الملف ده مش نسخة كيان صالحة'); return }
    if (!window.confirm(`استعادة «${file.name}» (${(file.size/1024/1024).toFixed(2)} MB) ستستبدل قاعدة البيانات الحالية بالكامل. أكمل؟`)) return
    setRestoreBusy(true)
    try {
      const bytes=new Uint8Array(await file.arrayBuffer())
      const { restoreDatabaseBytes, createLocalArchive }=await import('@/lib/services/archiveService')
      // Safety net: keep a copy of the CURRENT data before it is replaced, so a wrong
      // file never means lost data. If this copy cannot be made, stop — do not restore blind.
      try { await createLocalArchive('pre-restore') } catch { throw new Error('تعذر أخذ نسخة أمان من البيانات الحالية قبل الاستعادة، لذلك تم إيقاف الاستعادة.') }
      await restoreDatabaseBytes(bytes)
      toast.success('تمت الاستعادة بنجاح. سيتم إعادة تحميل البرنامج.')
      setTimeout(()=>window.location.reload(),500)
    } catch(e){ toast.error(e instanceof Error?e.message:'النسخة الاحتياطية غير صالحة') }
    finally{ setRestoreBusy(false) }
  }

  const dbState=health.data?.localDatabase ? 'جاهزة' : 'غير متاحة'

  return <div className="space-y-6 pb-24">
    <Card className="rounded-3xl border-primary/20 bg-primary/[0.02]">
      <CardHeader><div className="flex items-center gap-2"><ShieldCheck className="size-5 text-primary"/><CardTitle className="text-base">حالة قاعدة البيانات</CardTitle></div><CardDescription>{serverMode ? 'فحص الاتصال بقاعدة Neon وسلامة البيانات المشتركة.' : 'فحص سريع لحالة التخزين المحلي وإصدار مخطط البيانات.'}</CardDescription></CardHeader>
      <CardContent><div className="overflow-x-auto"><table className="kayan-tech-table"><thead><tr><th>البند</th><th>القيمة</th><th>الحالة</th></tr></thead><tbody><tr><td>{serverMode?'قاعدة Neon':'قاعدة التشغيل'}</td><td className="font-black">{dbState}</td><td><Badge variant={health.data?.localDatabase?'default':'destructive'}>{health.data?.localDatabase?'جاهزة':'غير متاحة'}</Badge></td></tr><tr><td>الإصدار</td><td className="kt-num font-black">{health.data?.schemaVersion ?? '—'}</td><td>—</td></tr><tr><td>الاتصال</td><td className="font-black">{health.data?.online ? 'متصل' : 'Offline'}</td><td><Badge variant={health.data?.online?'default':'secondary'}>{health.data?.online?'متصل':'غير متصل'}</Badge></td></tr></tbody></table></div><Button variant="outline" className="mt-4 rounded-xl" onClick={()=>health.refetch()}><RefreshCw className="me-2 size-4"/> فحص الحالة</Button></CardContent>
    </Card>

    <Card className="rounded-3xl">
      <CardHeader><div className="flex items-center gap-2"><Database className="size-5"/><CardTitle className="text-base">نسخة احتياطية كاملة</CardTitle></div><CardDescription>{serverMode ? 'في وضع السيرفر لا تُستعاد نسخة SQLite من المتصفح حتى لا تتفرع البيانات؛ النسخ الاحتياطي السحابي من Neon، وExcel متاح تحت للمنتجات.' : 'ملف SQLite يحتوي على بيانات المحل كاملة، ويمكن استعادته على نسخة أخرى من البرنامج.'}</CardDescription></CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-2"><Button className="h-12 rounded-xl" onClick={()=>void downloadLocalBackup()} disabled={backupBusy||serverMode||!isAdmin}><Download className="me-2 size-4"/>{backupBusy?'جارٍ إنشاء النسخة...':'حفظ نسخة احتياطية'}</Button><input ref={restoreInputRef} type="file" accept=".sqlite,.db" className="hidden" onChange={e=>{const f=e.target.files?.[0];if(f)void restoreFromFile(f);e.currentTarget.value='' }}/><Button variant="outline" className="h-12 rounded-xl" disabled={restoreBusy||serverMode||!isAdmin} onClick={()=>restoreInputRef.current?.click()}><Upload className="me-2 size-4"/>{restoreBusy?'جارٍ الاستعادة...':'استعادة نسخة SQLite'}</Button>{desktopBackupEnabled&&<Button variant="outline" className="h-12 rounded-xl" onClick={()=>void openDesktopBackupFolder()}><FolderOpen className="me-2 size-4"/>فتح مجلد النسخ</Button>}</div>
        {lastBackup&&<div className="overflow-x-auto rounded-2xl border border-[#bbe6c9] bg-[#e8f7ee] p-2 text-sm"><table className="kayan-tech-table"><thead><tr><th>البند</th><th>القيمة</th></tr></thead><tbody><tr><td className="font-bold">آخر نسخة تم إنشاؤها</td><td className="break-all text-xs text-muted-foreground" dir="ltr">{lastBackup.filename}</td></tr><tr><td>المكان</td><td><b className="break-all text-xs">{lastBackup.location}</b></td></tr><tr><td>الحجم</td><td className="kt-num text-[11px] text-muted-foreground">{(lastBackup.size/1024/1024).toFixed(2)} MB{lastBackup.note?` · ${lastBackup.note}`:''}</td></tr></tbody></table></div>}
        {desktopBackupEnabled&&<div className="rounded-2xl border p-4"><div className="flex items-center justify-between gap-3"><div><div className="font-bold">النسخ التلقائي</div><div className="text-xs text-muted-foreground">يتم إنشاء نسخة محلية يوميًا والاحتفاظ بآخر 7 نسخ.</div></div><Badge variant="outline">Windows</Badge></div><div className="mt-4">{backups.isLoading?<div className="text-sm text-muted-foreground">جارٍ تحميل النسخ...</div>:!backups.data?.length?<div className="text-sm text-muted-foreground">لا توجد نسخ تلقائية بعد.</div>:<div className="overflow-x-auto"><table className="kayan-tech-table"><thead><tr><th>الملف</th><th className="kt-hide-sm">التاريخ</th><th>الحجم</th><th>إجراء</th></tr></thead><tbody>{backups.data.slice(0,7).map(entry=><tr key={entry.filename}><td className="font-medium">{entry.filename}</td><td className="kt-hide-sm kt-num text-[11px] text-muted-foreground">{new Date(entry.updatedAt).toLocaleString('ar-EG')}</td><td className="kt-num text-[11px] text-muted-foreground">{(entry.size/1024/1024).toFixed(2)} MB</td><td><Button variant="ghost" size="icon" aria-label="حذف النسخة" onClick={()=>void deleteDesktopBackup(entry.filename).then(()=>backups.refetch()).catch(e=>toast.error(e instanceof Error?e.message:'تعذر حذف النسخة'))}><Trash2 className="size-4"/></Button></td></tr>)}</tbody></table></div>}</div></div>}
        <div className="rounded-2xl bg-muted/40 p-3 text-xs text-muted-foreground">{serverMode ? 'أزرار SQLite المحلية مقفولة في وضع السيرفر لحماية مصدر البيانات الموحّد.' : 'الاستعادة تستبدل قاعدة البيانات الحالية. البرنامج يتحقق من ترويسة SQLite وسلامة القاعدة والجداول الأساسية قبل اعتمادها.'}</div>
      </CardContent>
    </Card>

    <Card className="rounded-3xl">
      <CardHeader><div className="flex items-center gap-2"><FileSpreadsheet className="size-5"/><CardTitle className="text-base">Excel</CardTitle></div><CardDescription>استيراد وتصدير المنتجات في ملف مفهوم للمستخدم، منفصل عن النسخة الاحتياطية.</CardDescription></CardHeader>
      <CardContent><ProductExcelTools /></CardContent>
    </Card>

    <Card className="rounded-3xl">
      <CardHeader><div className="flex items-center justify-between gap-3"><div><CardTitle className="text-base">صحة البيانات وسلامة القيود</CardTitle><CardDescription>فحص تشخيصي للإرصدة، النقدية، المخزون، ترابط السجلات، واتساق إجماليات البيع.</CardDescription></div><Badge variant="outline">تشخيص</Badge></div></CardHeader>
      <CardContent className="space-y-4">
        <div className="overflow-x-auto"><table className="kayan-tech-table"><thead><tr><th>البند</th><th>القيمة</th><th>الحالة</th></tr></thead><tbody>
          {[['العملاء',reconciliation.data?.customers?.mismatches],['الموردون',reconciliation.data?.suppliers?.mismatches],['المخزون',reconciliation.data?.stock?.mismatches],['النقدية',reconciliation.data?.cash?.mismatches],['ترابط السجلات',reconciliation.data?.references?.mismatches]].map(([label,value])=><tr key={String(label)}><td>{label}</td><td className={`kt-num font-black ${Number(value||0)?'text-destructive':'text-[#15803d]'}`}>{value ?? '—'} <span className="text-[11px] font-normal text-muted-foreground">مشكلات مكتشفة</span></td><td><Badge variant={reconciliation.isError?'destructive':Number(value||0)?'destructive':'default'}>{reconciliation.isLoading?'جارٍ الفحص':reconciliation.isError?'تعذر الفحص':Number(value||0)?'يحتاج مراجعة':'سليم'}</Badge></td></tr>)}
          <tr><td className="font-bold">اتساق المبيعات</td><td className="text-muted-foreground">{reconciliation.isError ? 'تعذر الفحص — لا يمكن تأكيد السلامة' : reconciliation.isLoading ? 'جارٍ الفحص…' : reconciliation.data?.invariants?.mismatches ? 'يوجد فرق يحتاج للمراجعة' : 'سليم'}</td><td><Badge variant={reconciliation.isError||reconciliation.data?.invariants?.mismatches?'destructive':'default'}>{reconciliation.isLoading?'جارٍ الفحص':reconciliation.isError?'تعذر الفحص':reconciliation.data?.invariants?.mismatches?'يحتاج مراجعة':'سليم'}</Badge></td></tr>
          <tr><td className="font-bold">ملخص</td><td className="kt-num text-muted-foreground">{reconciliation.data ? `${reconciliation.data.summary?.salesCount ?? 0} فاتورة · مبيعات ${reconciliation.data.summary?.salesTotal ?? 0} ج` : '—'}</td><td>—</td></tr>
        </tbody></table></div>
        <Button variant="outline" className="rounded-xl" onClick={()=>reconciliation.refetch()} disabled={reconciliation.isFetching}><RefreshCw className={reconciliation.isFetching?'me-2 size-4 animate-spin':'me-2 size-4'}/> إعادة الفحص</Button>
      </CardContent>
    </Card>

    <Card className="rounded-3xl border-[#ffd9a0] bg-[#fff1d6]"><CardContent className="flex gap-3 p-4"><Badge variant="outline" className="h-fit">V1</Badge><p className="text-sm leading-6 text-muted-foreground">{serverMode ? 'كل الأجهزة تعمل على نفس بيانات Neon. لا تدخل بيانات جديدة في النسخة الأوفلاين القديمة بعد الاستيراد حتى لا تتفرع الحقيقة.' : 'هذا الجهاز مستقل تمامًا ولا يتصل بأي جهاز أو خدمة خارجية. النسخ الاحتياطي والاستعادة أعلاه هما الطريقة الوحيدة لنقل البيانات بين نسخ البرنامج.'}</p></CardContent></Card>
  </div>
}
