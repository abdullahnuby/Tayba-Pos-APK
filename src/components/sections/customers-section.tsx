'use client'
import { apiUrl } from '../../lib/api-base'

import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { AlertTriangle, Download, History, Pencil, Plus, Search, Trash2, User, Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP } from '@/lib/format'
import { LoadMore } from '@/components/load-more'

interface Customer { id:string; name:string; phone?:string|null; address?:string|null; notes?:string|null; balance:number; loyaltyPoints:number; marketingConsent?:boolean; consentAt?:string|null; lastVisitAt?:string|null; _count?:{sales:number}; totalPurchases?:number; totalPaid?:number }

export function CustomersSection(){
  const qc=useQueryClient()
  const [search,setSearch]=useState('');const [page,setPage]=useState(1)
  const [open,setOpen]=useState(false)
  const [editing,setEditing]=useState<Customer|null>(null)
  const [form,setForm]=useState({name:'',phone:'',address:'',notes:'',marketingConsent:false})
  const [consent,setConsent]=useState('');const [inactive,setInactive]=useState('');const [minSpend,setMinSpend]=useState('');const [sort,setSort]=useState('name');const [history,setHistory]=useState<any>(null)
  const [paying,setPaying]=useState<Customer|null>(null)
  const [payAmount,setPayAmount]=useState('')
  const [payMethod,setPayMethod]=useState('cash')
  const payKeyRef=useRef<{fp:string;key:string}>({fp:'',key:''})
  const payKey=()=>{const fp=`${paying?.id}|${payAmount}|${payMethod}`;if(payKeyRef.current.fp!==fp)payKeyRef.current={fp,key:crypto.randomUUID()};return payKeyRef.current.key}
  const {data:customersData,isLoading,isFetching}=useQuery<{items:Customer[];total:number;hasMore:boolean}>({queryKey:['customers',search,consent,inactive,minSpend,sort,page],queryFn:async()=>{const qs=new URLSearchParams({q:search,consent,inactiveDays:inactive,minSpend,sort});const {fetchPagesUpTo}=await import('@/lib/pagination');return fetchPagesUpTo<Customer>('/api/customers?'+qs,page,60)}})
  const save=useMutation({mutationFn:async()=>{const url=editing?`/api/customers/${editing.id}`:'/api/customers';const r=await fetch(url,{method:editing?'PATCH':'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(form)});const j=await r.json();if(!r.ok)throw new Error(j.error||'فشل الحفظ');return j},onSuccess:()=>{qc.invalidateQueries({queryKey:['customers']});setOpen(false);toast.success('تم الحفظ')},onError:(e:Error)=>toast.error(e.message)})
  const pay=useMutation({mutationFn:async()=>{const r=await fetch('/api/customer-payments',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({customerId:paying!.id,amount:Number(payAmount),method:payMethod,idempotencyKey:payKey()})});const j=await r.json();if(!r.ok)throw new Error(j.error||'فشل تسجيل الدفعة');return j},onSuccess:()=>{payKeyRef.current={fp:'',key:''};qc.invalidateQueries({queryKey:['customers']});qc.invalidateQueries({queryKey:['dashboard-stats']});setPaying(null);setPayAmount('');toast.success('تم تسجيل دفعة العميل وتحديث رصيده')},onError:(e:Error)=>toast.error(e.message)})
  const del=useMutation({mutationFn:async(id:string)=>{const r=await fetch(`/api/customers/${id}`,{method:'DELETE'});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'فشل الحذف')},onSuccess:()=>{qc.invalidateQueries({queryKey:['customers']});toast.success('تم حذف العميل')},onError:(e:Error)=>toast.error(e.message)})
  const data: Customer[] = Array.isArray(customersData?.items) ? customersData.items : []
  const filtered=data
  const owingCount=filtered.filter(c=>c.balance>0).length
  const owingTotal=filtered.reduce((sum,c)=>sum+Math.max(0,c.balance||0),0)
  const invoicesTotal=filtered.reduce((sum,c)=>sum+(c._count?.sales||0),0)
  const purchasesTotal=filtered.reduce((sum,c)=>sum+(c.totalPurchases||0),0)
  function start(c?:Customer){setEditing(c||null);setForm(c?{name:c.name,phone:c.phone||'',address:c.address||'',notes:c.notes||'',marketingConsent:Boolean(c.marketingConsent)}:{name:'',phone:'',address:'',notes:'',marketingConsent:false});setOpen(true)}
  return <div className="space-y-3"><div className="flex flex-wrap items-center gap-3"><Button className="ms-auto h-12" onClick={()=>start()}><Plus/> عميل جديد</Button></div><div className="relative"><Search className="absolute right-3 top-3 size-5 text-muted-foreground"/><Input aria-label="بحث العملاء بالاسم أو الهاتف" className="h-12 pr-10" value={search} onChange={(e: React.ChangeEvent<HTMLInputElement>) => {setSearch(e.target.value);setPage(1)}} placeholder="بحث بالاسم أو الهاتف"/></div><div className="flex flex-wrap gap-2"><select aria-label="موافقة العروض" value={consent} onChange={e=>{setConsent(e.target.value);setPage(1)}} className="h-10 rounded-xl border bg-card px-2 text-sm"><option value="">كل العملاء</option><option value="yes">موافق على العروض</option><option value="no">مش موافق</option></select><select aria-label="آخر زيارة" value={inactive} onChange={e=>{setInactive(e.target.value);setPage(1)}} className="h-10 rounded-xl border bg-card px-2 text-sm"><option value="">أي آخر زيارة</option><option value="30">غايب 30 يوم+</option><option value="60">غايب 60 يوم+</option><option value="90">غايب 90 يوم+</option></select><Input aria-label="حد أدنى للإنفاق" type="number" min="0" value={minSpend} onChange={e=>{setMinSpend(e.target.value);setPage(1)}} placeholder="إنفاق من…" className="h-10 w-32"/><select aria-label="الترتيب" value={sort} onChange={e=>{setSort(e.target.value);setPage(1)}} className="h-10 rounded-xl border bg-card px-2 text-sm"><option value="name">بالاسم</option><option value="lastVisit">آخر زيارة</option><option value="totalSpend">الأعلى إنفاقًا</option></select><Button variant="outline" className="h-10" onClick={()=>{window.location.href=apiUrl('/api/customers/export.csv?'+new URLSearchParams({consent,inactiveDays:inactive,minSpend}))}}><Download/> تصدير للمتابعة</Button></div>{isLoading?<Card><CardContent className="p-8">جارٍ التحميل...</CardContent></Card>:<>
  <div className="flex flex-wrap gap-2 text-xs">
    <div className="rounded-xl border bg-card px-3 py-2">العملاء الظاهرين <b className="kt-num">{filtered.length}</b></div>
    <div className="rounded-xl border bg-card px-3 py-2">عليهم آجل <b className="kt-num">{owingCount}</b></div>
    <div className="rounded-xl border bg-card px-3 py-2">إجمالي الآجل <b className="kt-num text-destructive">{formatEGP(owingTotal)} ج.م</b></div>
  </div>
  <div className="overflow-hidden rounded-2xl border bg-card">
    <Table className="kayan-tech-table">
      <TableHeader><TableRow>
        <TableHead>العميل</TableHead>
        <TableHead className="kt-hide-sm">الموبايل</TableHead>
        <TableHead className="kt-hide-md">الفواتير</TableHead>
        <TableHead>المشتريات</TableHead>
        <TableHead>الآجل/الرصيد</TableHead>
        <TableHead className="kt-hide-md">آخر زيارة</TableHead>
        <TableHead className="kt-hide-sm">الحالة</TableHead>
        <TableHead>إجراءات</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {filtered.map((c: Customer)=><TableRow key={c.id}>
          <TableCell><span className="flex items-center gap-2"><span className="rounded-lg bg-primary/10 p-1.5"><User className="size-4 text-primary"/></span><b className="whitespace-normal">{c.name}</b></span></TableCell>
          <TableCell className="kt-hide-sm kt-num text-right" dir="ltr">{c.phone||'بدون رقم'}</TableCell>
          <TableCell className="kt-hide-md kt-num">{c._count?.sales||0}</TableCell>
          <TableCell className="kt-num"><b>{formatEGP(c.totalPurchases||0)}</b> ج.م</TableCell>
          <TableCell className="kt-num">{c.balance>0?<><Badge variant="destructive">{formatEGP(c.balance)} ج.م</Badge><span className="mt-1 flex items-center gap-1 whitespace-normal text-[10px] text-[#d97706]"><AlertTriangle className="size-3 shrink-0"/> لا يمكن حذف عميل عليه رصيد</span></>:<span className="text-muted-foreground">{formatEGP(c.balance||0)} ج.م</span>}</TableCell>
          <TableCell className="kt-hide-md kt-num">{c.lastVisitAt?new Date(c.lastVisitAt).toLocaleDateString('ar-EG'):'—'}</TableCell>
          <TableCell className="kt-hide-sm">{c.marketingConsent?<Badge>موافق عروض</Badge>:'—'}</TableCell>
          <TableCell><div className="flex items-center gap-1">
            {c.balance>0&&<Button size="sm" className="h-9 px-2" onClick={()=>{setPaying(c);setPayAmount(String(c.balance))}}><Wallet className="size-4"/> سداد</Button>}
            <Button variant="outline" size="sm" className="h-9 px-2" aria-label={`سجل العميل ${c.name}`} onClick={async()=>{const r=await fetch(`/api/customers/${c.id}/history`);const j=await r.json();if(!r.ok)toast.error(j.error||'تعذر فتح السجل');else setHistory(j)}}><History className="size-4"/><span className="hidden sm:inline">سجل</span></Button>
            <Button variant="outline" size="sm" className="h-9 px-2" aria-label={`تعديل العميل ${c.name}`} onClick={()=>start(c)}><Pencil className="size-4"/><span className="hidden sm:inline">تعديل</span></Button>
            <Button variant="ghost" size="sm" className="h-9 px-2 text-destructive" aria-label={`حذف العميل ${c.name}`} disabled={del.isPending||c.balance>0} onClick={()=>{if(confirm(`حذف ${c.name}؟`))del.mutate(c.id)}}><Trash2 className="size-4"/></Button>
          </div></TableCell>
        </TableRow>)}
        {filtered.length===0&&<TableRow><TableCell colSpan={8} className="py-8 text-center text-muted-foreground">لا يوجد عملاء</TableCell></TableRow>}
      </TableBody>
      {filtered.length>0&&<TableFooter><TableRow>
        <TableCell>الإجمالي ({filtered.length})</TableCell>
        <TableCell className="kt-hide-sm"/>
        <TableCell className="kt-hide-md kt-num">{invoicesTotal}</TableCell>
        <TableCell className="kt-num">{formatEGP(purchasesTotal)} ج.م</TableCell>
        <TableCell className="kt-num">{formatEGP(owingTotal)} ج.م</TableCell>
        <TableCell className="kt-hide-md"/>
        <TableCell className="kt-hide-sm"/>
        <TableCell/>
      </TableRow></TableFooter>}
    </Table>
  </div>
  </>}
  <LoadMore loaded={data.length} total={customersData?.total ?? data.length} hasMore={Boolean(customersData?.hasMore)} loading={isFetching} onLoadMore={()=>setPage(p=>p+1)} />
  <Dialog open={open} onOpenChange={v=>!save.isPending&&setOpen(v)}><DialogContent><DialogHeader><DialogTitle>{editing?'تعديل العميل':'إضافة عميل'}</DialogTitle></DialogHeader><div className="space-y-3"><div><Label>الاسم *</Label><Input value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></div><div><Label>الهاتف</Label><Input value={form.phone} onChange={e=>setForm({...form,phone:e.target.value})} dir="ltr"/></div><div><Label>العنوان</Label><Input value={form.address} onChange={e=>setForm({...form,address:e.target.value})}/></div><div><Label>ملاحظات</Label><Input value={form.notes} onChange={e=>setForm({...form,notes:e.target.value})}/></div><label className="flex items-start gap-2 rounded-xl border p-3 text-sm font-bold"><input type="checkbox" className="mt-1" checked={form.marketingConsent} onChange={e=>setForm({...form,marketingConsent:e.target.checked})}/><span>العميل موافق نتواصل معاه بالعروض<small className="block font-normal text-muted-foreground">إلغاء الموافقة يوقف استخدامه في قوائم العروض.</small></span></label></div><DialogFooter><Button variant="outline" onClick={()=>setOpen(false)} disabled={save.isPending}>إلغاء</Button><Button onClick={()=>save.mutate()} disabled={save.isPending||!form.name.trim()}>{save.isPending?'جارٍ الحفظ...':'حفظ'}</Button></DialogFooter></DialogContent></Dialog>
  <Dialog open={!!paying} onOpenChange={v=>!pay.isPending&&!v&&setPaying(null)}><DialogContent><DialogHeader><DialogTitle>سداد رصيد {paying?.name}</DialogTitle></DialogHeader><div className="space-y-3"><div className="rounded-xl bg-muted p-3 text-sm">المستحق: <b>{formatEGP(paying?.balance||0)} ج.م</b></div><div><Label>المبلغ</Label><Input type="number" min="0" max={paying?.balance} value={payAmount} onChange={e=>setPayAmount(e.target.value)}/></div><div><Label>طريقة الدفع</Label><div className="mt-1 grid grid-cols-3 gap-2">{[['cash','نقدي'],['card','بطاقة'],['transfer','تحويل']].map(([id,label])=><Button key={id} type="button" variant={payMethod===id?'default':'outline'} className="h-11" onClick={()=>setPayMethod(id)}>{label}</Button>)}</div>{payMethod==='cash'&&<p className="mt-2 text-xs text-muted-foreground">الدفع النقدي يحتاج وردية مفتوحة وسيُسجل في الدرج.</p>}</div></div><DialogFooter><Button variant="outline" onClick={()=>setPaying(null)} disabled={pay.isPending}>إلغاء</Button><Button onClick={()=>pay.mutate()} disabled={pay.isPending||!(Number(payAmount)>0)||Number(payAmount)>(paying?.balance||0)}>{pay.isPending?'جارٍ التسجيل...':'تسجيل السداد'}</Button></DialogFooter></DialogContent></Dialog>
  <Dialog open={!!history} onOpenChange={v=>!v&&setHistory(null)}><DialogContent className="max-h-[85vh] overflow-y-auto rounded-3xl"><DialogHeader><DialogTitle>سجل {history?.customer?.name}</DialogTitle></DialogHeader>{history&&<div className="space-y-3"><div className="grid grid-cols-3 gap-2 text-center text-xs"><div className="rounded-xl bg-muted p-2">فواتير<b className="block text-base">{history.summary.salesCount}</b></div><div className="rounded-xl bg-muted p-2">إنفاق<b className="block text-base">{formatEGP(history.summary.totalPurchases)} ج.م</b></div><div className="rounded-xl bg-muted p-2">آخر زيارة<b className="block text-sm">{history.summary.lastVisitAt?new Date(history.summary.lastVisitAt).toLocaleDateString('ar-EG'):'—'}</b></div></div><div className="overflow-hidden rounded-2xl border">
    <Table className="kayan-tech-table">
      <TableHeader><TableRow>
        <TableHead>الفاتورة</TableHead>
        <TableHead>التاريخ</TableHead>
        <TableHead className="kt-hide-sm">الأصناف</TableHead>
        <TableHead>الإجمالي</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {history.sales.map((sale:any)=><TableRow key={sale.id}>
          <TableCell className="kt-num"><b>{sale.invoiceNo||sale.invoice_no}</b></TableCell>
          <TableCell className="kt-num">{new Date(sale.createdAt||sale.created_at).toLocaleString('ar-EG')}</TableCell>
          <TableCell className="kt-hide-sm whitespace-normal text-xs">{(sale.items||[]).map((i:any)=>`${i.name} ×${i.quantity}`).join(' · ')||'—'}</TableCell>
          <TableCell className="kt-num"><b>{formatEGP(sale.total)} ج.م</b></TableCell>
        </TableRow>)}
        {history.sales.length===0&&<TableRow><TableCell colSpan={4} className="py-6 text-center text-muted-foreground">لا توجد فواتير</TableCell></TableRow>}
      </TableBody>
    </Table>
  </div></div>}</DialogContent></Dialog>
  </div>
}
