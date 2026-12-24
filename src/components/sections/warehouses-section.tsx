'use client'

import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  Warehouse as WarehouseIcon, Plus, ArrowLeftRight, AlertTriangle, Search,
  ClipboardList, Package, TrendingUp, Pencil, Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { formatEGP } from '@/lib/format'

interface Warehouse {
  id: string; name: string; code?: string | null; branchId: string; branchName?: string | null
  isSellable: boolean; includeInStore: boolean; allowNegative: boolean; active: boolean
  priority: number; variantsCount: number; pieces: number; reserved: number
  costValue?: number; sellValue?: number; todaySales?: number; todayProfit?: number
  lastStocktakeAt?: string | null
}

async function api(path: string, init?: RequestInit) {
  const r = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || 'حصلت مشكلة — حاول تاني')
  return j
}
const money = (n?: number) => `${formatEGP(Number(n || 0))} ج`
const dateLabel = (raw?: string | null) =>
  raw ? new Date(raw).toLocaleDateString('ar-EG') : 'لسه ما اتجردش'

const HEAD = 'sticky top-0 z-10 grid items-center gap-2 border-b bg-[#ede9fe] px-3 py-2.5 text-[11px] font-black text-muted-foreground'
const ROW = 'grid items-center gap-2 px-3 py-2.5 text-sm'

export function WarehousesSection() {
  const qc = useQueryClient()
  const [selectedId, setSelectedId] = useState<string>('')
  const [tab, setTab] = useState<'overview' | 'inventory' | 'movements' | 'sales' | 'stocktake' | 'transfers'>('overview')
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<Warehouse | null>(null)
  const [transferOpen, setTransferOpen] = useState(false)

  const { data, isLoading } = useQuery<{ items: Warehouse[]; totals?: any }>({
    queryKey: ['warehouses'],
    queryFn: () => api('/api/warehouses'),
  })
  const warehouses = data?.items ?? []
  const selected = warehouses.find(w => w.id === selectedId) || warehouses[0]

  const { data: alerts } = useQuery<any>({
    queryKey: ['warehouse-alerts'],
    queryFn: () => api('/api/warehouses/alerts'),
  })

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['warehouses'] })
    qc.invalidateQueries({ queryKey: ['warehouse-alerts'] })
    qc.invalidateQueries({ queryKey: ['warehouse-detail'] })
    qc.invalidateQueries({ queryKey: ['products'] })
    qc.invalidateQueries({ queryKey: ['products-stocktake'] })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-2 text-xl font-black">
          <WarehouseIcon className="size-6 text-primary" /> المخازن
        </h2>
        <p className="w-full text-xs font-bold text-muted-foreground sm:w-auto">
          كل مخزن مستقل ببضاعته ورأس ماله وحساباته وجروده ومبيعاته — وفاتورة الفرع بتجمعهم كلهم.
        </p>
        <div className="ms-auto flex gap-2">
          <Button variant="outline" className="h-11 font-black" onClick={() => setTransferOpen(true)}>
            <ArrowLeftRight className="size-4" /> تحويل بين مخازن
          </Button>
          <Button className="h-11 font-black" onClick={() => { setEditing(null); setFormOpen(true) }}>
            <Plus className="size-4" /> مخزن جديد
          </Button>
        </div>
      </div>

      {data?.totals && (
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {[
            ['إجمالي القطع', String(data.totals.pieces ?? 0)],
            ['رأس المال (بالتكلفة)', money(data.totals.costValue)],
            ['قيمة البضاعة (بالبيع)', money(data.totals.sellValue)],
            ['مبيعات النهارده', money(data.totals.todaySales)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-2xl border bg-card p-3">
              <small className="text-[11px] font-bold text-muted-foreground">{label}</small>
              <b className="block text-lg tabular-nums">{value}</b>
            </div>
          ))}
        </div>
      )}

      <Card className="overflow-hidden">
        <div className={`${HEAD} grid-cols-[minmax(0,1.4fr)_64px_64px_minmax(0,1fr)] lg:grid-cols-[minmax(0,1.6fr)_110px_90px_90px_130px_130px_120px_90px]`}>
          <div>المخزن</div>
          <div className="hidden text-center lg:block">الفرع</div>
          <div className="text-center">أصناف</div>
          <div className="text-center">قطع</div>
          <div className="hidden text-center lg:block">رأس المال</div>
          <div className="hidden text-center lg:block">مبيعات النهارده</div>
          <div className="hidden text-center lg:block">آخر جرد</div>
          <div className="text-center">الحالة</div>
        </div>
        <div className="divide-y divide-border/70">
          {isLoading && <div className="p-8 text-center">جارٍ تحميل المخازن...</div>}
          {!isLoading && warehouses.length === 0 && (
            <div className="p-10 text-center text-muted-foreground">لا توجد مخازن في الفرع الحالي</div>
          )}
          {warehouses.map(w => (
            <button
              key={w.id}
              type="button"
              onClick={() => { setSelectedId(w.id); setTab('overview') }}
              className={`${ROW} w-full grid-cols-[minmax(0,1.4fr)_64px_64px_minmax(0,1fr)] text-right transition hover:bg-primary/5 lg:grid-cols-[minmax(0,1.6fr)_110px_90px_90px_130px_130px_120px_90px] ${selected?.id === w.id ? 'bg-primary/10' : ''} ${!w.active ? 'opacity-50' : ''}`}
            >
              <div className="min-w-0">
                <div className="truncate font-black">{w.name}</div>
                <div className="flex flex-wrap gap-1 text-[10px] font-bold text-muted-foreground">
                  {w.isSellable ? <span>بيبيع مباشرة</span> : <span>تخزين بس</span>}
                  <span>·</span>
                  {w.includeInStore ? <span>في المتجر الإلكتروني</span> : <span>بره المتجر</span>}
                  {w.reserved > 0 && <span>· محجوز {w.reserved}</span>}
                </div>
              </div>
              <div className="hidden truncate text-center lg:block">{w.branchName || '—'}</div>
              <div className="text-center font-black tabular-nums">{w.variantsCount}</div>
              <div className="text-center font-black tabular-nums">{w.pieces}</div>
              <div className="hidden text-center font-black tabular-nums lg:block">{money(w.costValue)}</div>
              <div className="hidden text-center font-black tabular-nums lg:block">{money(w.todaySales)}</div>
              <div className="hidden text-center text-xs font-bold lg:block">{dateLabel(w.lastStocktakeAt)}</div>
              <div className="text-center">
                <Badge variant={w.active ? 'default' : 'outline'}>{w.active ? 'شغال' : 'موقوف'}</Badge>
              </div>
            </button>
          ))}
        </div>
      </Card>

      {alerts && (alerts.lowStock?.length || alerts.pendingTransfers?.length || alerts.staleStocktakes?.length) ? (
        <Card className="border-amber-300 bg-amber-50/60">
          <CardContent className="space-y-2 p-3">
            <h3 className="flex items-center gap-2 font-black text-amber-800">
              <AlertTriangle className="size-5" /> تنبيهات المخازن
            </h3>
            {(alerts.lowStock || []).slice(0, 8).map((a: any, i: number) => (
              <div key={i} className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-2 text-sm">
                <span className="min-w-0 flex-1">
                  <b>{a.productName}</b> ({a.size || 'عام'} · {a.color || 'عام'}) في <b>{a.warehouseName}</b> بقى {a.quantity}
                  {a.elsewhereQty > 0 && <> — وموجود {a.elsewhereQty} في <b>{a.elsewhereName}</b>، حوّل منه قبل ما تشتري</>}
                </span>
                {a.elsewhereQty > 0 && (
                  <Button size="sm" variant="outline" className="font-black" onClick={() => setTransferOpen(true)}>
                    تحويل
                  </Button>
                )}
              </div>
            ))}
            {(alerts.pendingTransfers || []).map((t: any) => (
              <div key={t.id} className="rounded-xl border bg-card p-2 text-sm">
                تحويل معلّق ({t.status === 'draft' ? 'مسودة' : t.status === 'approved' ? 'معتمد' : 'في الطريق'}):
                {' '}<b>{t.fromWarehouseName}</b> ← <b>{t.toWarehouseName}</b> · {t.pieces} قطعة
              </div>
            ))}
            {(alerts.staleStocktakes || []).map((w: any) => (
              <div key={w.warehouseId} className="rounded-xl border bg-card p-2 text-sm">
                مخزن <b>{w.warehouseName}</b> ما اتجردش من أكتر من 30 يوم
                {w.lastStocktakeAt ? ` (آخر جرد ${dateLabel(w.lastStocktakeAt)})` : ' (لسه ما اتجردش خالص)'}
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {selected && (
        <WarehouseDetail
          key={selected.id}
          warehouse={selected}
          tab={tab}
          setTab={setTab}
          onEdit={() => { setEditing(selected); setFormOpen(true) }}
          onChanged={invalidate}
        />
      )}

      <WarehouseFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        editing={editing}
        onSaved={() => { setFormOpen(false); invalidate() }}
      />
      <TransferDialog
        open={transferOpen}
        onOpenChange={setTransferOpen}
        warehouses={warehouses}
        onSaved={() => { setTransferOpen(false); invalidate() }}
      />
    </div>
  )
}

const TABS = [
  ['overview', 'نظرة عامة وحسابات'],
  ['inventory', 'المخزون'],
  ['movements', 'الحركة'],
  ['sales', 'المبيعات اليومية'],
  ['stocktake', 'الجرد'],
  ['transfers', 'التحويلات'],
] as const

function WarehouseDetail({ warehouse, tab, setTab, onEdit, onChanged }: {
  warehouse: Warehouse
  tab: string
  setTab: (t: any) => void
  onEdit: () => void
  onChanged: () => void
}) {
  const [from, setFrom] = useState(() => new Date().toISOString().slice(0, 10))
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10))
  const { data: detail } = useQuery<any>({
    queryKey: ['warehouse-detail', warehouse.id, from, to],
    queryFn: () => api(`/api/warehouses/${warehouse.id}?from=${from}&to=${to}`),
  })
  const accounts = detail?.accounts

  return (
    <Card>
      <CardContent className="space-y-3 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-lg font-black">{warehouse.name}</h3>
          <Badge variant="outline">{warehouse.isSellable ? 'بيبيع مباشرة' : 'تخزين بس'}</Badge>
          <Badge variant="outline">{warehouse.includeInStore ? 'في المتجر' : 'بره المتجر'}</Badge>
          <Badge variant="outline">أولوية البيع {warehouse.priority}</Badge>
          <Button variant="outline" size="sm" className="ms-auto font-black" onClick={onEdit}>
            <Pencil className="size-4" /> تعديل المخزن
          </Button>
        </div>
        <div className="flex gap-1.5 overflow-x-auto pb-1">
          {TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`whitespace-nowrap rounded-xl border px-3 py-2 text-sm font-black ${tab === key ? 'border-primary bg-primary/10 text-primary' : 'bg-card'}`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === 'overview' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end gap-2">
              <div><Label>من</Label><Input type="date" className="mt-1 h-11" value={from} onChange={e => setFrom(e.target.value)} /></div>
              <div><Label>إلى</Label><Input type="date" className="mt-1 h-11" value={to} onChange={e => setTo(e.target.value)} /></div>
            </div>
            {!accounts ? <div className="p-6 text-center">جارٍ تحميل الحسابات...</div> : (
              <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                {[
                  ['رأس المال الحالي', money(accounts.currentCapital)],
                  ['قيمة البضاعة بالبيع', money(accounts.sellValue)],
                  ['المشتريات', money(accounts.purchases)],
                  ['مرتجعات الشراء', money(accounts.purchaseReturns)],
                  ['المبيعات', money(accounts.salesRevenue)],
                  ['تكلفة المبيعات', money(accounts.salesCogs)],
                  ['مجمل الربح', money(accounts.grossProfit)],
                  ['مصروفات المخزن', money(accounts.expenses)],
                  ['صافي الربح', money(accounts.netProfit)],
                  ['تحويلات داخلة', money(accounts.transfersIn)],
                  ['تحويلات خارجة', money(accounts.transfersOut)],
                  ['فروق الجرد', money(accounts.stocktakeDiffValue)],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl border p-2.5">
                    <small className="text-[11px] font-bold text-muted-foreground">{label}</small>
                    <b className="block tabular-nums">{value}</b>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {tab === 'inventory' && <WarehouseInventory warehouseId={warehouse.id} />}
        {tab === 'movements' && <WarehouseMovements warehouseId={warehouse.id} />}
        {tab === 'sales' && <WarehouseSales warehouseId={warehouse.id} />}
        {tab === 'stocktake' && <WarehouseStocktake warehouseId={warehouse.id} onChanged={onChanged} />}
        {tab === 'transfers' && <WarehouseTransfers warehouseId={warehouse.id} onChanged={onChanged} />}
      </CardContent>
    </Card>
  )
}

function WarehouseInventory({ warehouseId }: { warehouseId: string }) {
  const [q, setQ] = useState('')
  const { data, isLoading } = useQuery<any>({
    queryKey: ['warehouse-inventory', warehouseId, q],
    queryFn: () => api(`/api/warehouses/${warehouseId}/inventory?q=${encodeURIComponent(q)}&pageSize=200`),
  })
  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="absolute right-3 top-3 size-5 text-muted-foreground" />
        <Input className="h-12 pr-10" value={q} onChange={e => setQ(e.target.value)} placeholder="ابحث باسم الصنف أو SKU أو الباركود" />
      </div>
      <div className="overflow-hidden rounded-2xl border">
        <div className={`${HEAD} grid-cols-[minmax(0,1.6fr)_60px_60px_minmax(0,1fr)] lg:grid-cols-[minmax(0,2fr)_80px_80px_110px_110px_110px_110px]`}>
          <div>الصنف</div><div className="text-center">الكمية</div>
          <div className="hidden text-center lg:block">محجوز</div>
          <div className="text-center">في مخازن تانية</div>
          <div className="hidden text-center lg:block">التكلفة</div>
          <div className="hidden text-center lg:block">البيع</div>
          <div className="hidden text-center lg:block">القيمة</div>
        </div>
        <div className="max-h-[55dvh] divide-y divide-border/70 overflow-y-auto">
          {isLoading && <div className="p-6 text-center">جارٍ التحميل...</div>}
          {(data?.items ?? []).map((i: any) => (
            <div key={i.variantId} className={`${ROW} grid-cols-[minmax(0,1.6fr)_60px_60px_minmax(0,1fr)] lg:grid-cols-[minmax(0,2fr)_80px_80px_110px_110px_110px_110px]`}>
              <div className="min-w-0">
                <div className="truncate font-black">{i.productName}</div>
                <div className="truncate text-[10px] font-bold text-muted-foreground">
                  <span dir="ltr">{i.sku}</span> · {i.size || 'عام'} · {i.color || 'عام'}
                  {i.quantity <= i.minQuantity ? ' · منخفض' : ''}
                  {i.lastSaleAt ? ` · آخر بيع ${dateLabel(i.lastSaleAt)}` : ' · ما اتباعش من هنا'}
                </div>
              </div>
              <div className="text-center font-black tabular-nums">{i.quantity}</div>
              <div className="hidden text-center tabular-nums lg:block">{i.reserved || 0}</div>
              <div className="text-center tabular-nums">{i.otherWarehousesQty}</div>
              <div className="hidden text-center tabular-nums lg:block">{money(i.costPrice)}</div>
              <div className="hidden text-center tabular-nums lg:block">{money(i.sellPrice)}</div>
              <div className="hidden text-center font-black tabular-nums lg:block">{money(i.costValue)}</div>
            </div>
          ))}
          {!isLoading && !(data?.items?.length) && (
            <div className="p-8 text-center text-muted-foreground"><Package className="mx-auto mb-2 size-8 opacity-50" />المخزن فاضي</div>
          )}
        </div>
      </div>
    </div>
  )
}

const MOVEMENT_LABELS: Record<string, string> = {
  SALE: 'بيع', PURCHASE: 'شراء', SALE_RETURN: 'مرتجع بيع', PURCHASE_RETURN: 'مرتجع شراء',
  TRANSFER_IN: 'تحويل داخل', TRANSFER_OUT: 'تحويل خارج', STOCKTAKE: 'جرد',
  OPENING: 'رصيد افتتاحي', ONLINE_ORDER_RESERVE: 'حجز متجر', ONLINE_ORDER_CANCEL: 'إلغاء حجز متجر',
  SALE_VOID: 'إلغاء فاتورة', PURCHASE_VOID: 'إلغاء شراء', IMPORT: 'استيراد',
}

function WarehouseMovements({ warehouseId }: { warehouseId: string }) {
  const { data, isLoading } = useQuery<any>({
    queryKey: ['warehouse-movements', warehouseId],
    queryFn: () => api(`/api/warehouses/${warehouseId}/movements?pageSize=200`),
  })
  return (
    <div className="overflow-hidden rounded-2xl border">
      <div className={`${HEAD} grid-cols-[minmax(0,1.6fr)_90px_70px_minmax(0,1fr)]`}>
        <div>الصنف</div><div className="text-center">الحركة</div>
        <div className="text-center">الكمية</div><div className="text-center">التاريخ / المستخدم</div>
      </div>
      <div className="max-h-[55dvh] divide-y divide-border/70 overflow-y-auto">
        {isLoading && <div className="p-6 text-center">جارٍ التحميل...</div>}
        {(data?.items ?? []).map((m: any) => (
          <div key={m.id} className={`${ROW} grid-cols-[minmax(0,1.6fr)_90px_70px_minmax(0,1fr)]`}>
            <div className="min-w-0">
              <div className="truncate font-black">{m.productName}</div>
              <div className="truncate text-[10px] font-bold text-muted-foreground">
                <span dir="ltr">{m.sku}</span> · {m.size || 'عام'} · {m.color || 'عام'}
                {m.unitCost != null ? ` · تكلفة ${money(m.unitCost)}` : ''}
              </div>
            </div>
            <div className="text-center text-xs font-black">{MOVEMENT_LABELS[m.type] || m.type}</div>
            <div className={`text-center font-black tabular-nums ${m.quantity < 0 ? 'text-destructive' : 'text-[#15803d]'}`}>
              {m.quantity > 0 ? '+' : ''}{m.quantity}
            </div>
            <div className="text-center text-xs font-bold text-muted-foreground">
              {m.createdAt ? new Date(m.createdAt).toLocaleString('ar-EG') : ''}
              {m.userName ? ` · ${m.userName}` : ''}
            </div>
          </div>
        ))}
        {!isLoading && !(data?.items?.length) && <div className="p-8 text-center text-muted-foreground">لا توجد حركة لسه</div>}
      </div>
    </div>
  )
}

function WarehouseSales({ warehouseId }: { warehouseId: string }) {
  const [from, setFrom] = useState(() => new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10))
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10))
  const { data, isLoading } = useQuery<any>({
    queryKey: ['warehouse-sales', warehouseId, from, to],
    queryFn: () => api(`/api/warehouses/${warehouseId}/sales?from=${from}&to=${to}`),
  })
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <div><Label>من</Label><Input type="date" className="mt-1 h-11" value={from} onChange={e => setFrom(e.target.value)} /></div>
        <div><Label>إلى</Label><Input type="date" className="mt-1 h-11" value={to} onChange={e => setTo(e.target.value)} /></div>
        {data?.totals && (
          <div className="ms-auto flex items-center gap-2 text-sm font-black">
            <TrendingUp className="size-5 text-primary" />
            صافي {money(data.totals.netSales)} · ربح {money(data.totals.profit)} · {data.totals.pieces} قطعة
          </div>
        )}
      </div>
      <div className="overflow-hidden rounded-2xl border">
        <div className={`${HEAD} grid-cols-[110px_minmax(0,1fr)_70px_70px] lg:grid-cols-[130px_130px_110px_130px_110px_80px_90px]`}>
          <div>اليوم</div><div className="text-center">صافي المبيعات</div>
          <div className="hidden text-center lg:block">المرتجعات</div>
          <div className="hidden text-center lg:block">الربح</div>
          <div className="hidden text-center lg:block">التكلفة</div>
          <div className="text-center">قطع</div><div className="text-center">فواتير</div>
        </div>
        <div className="divide-y divide-border/70">
          {isLoading && <div className="p-6 text-center">جارٍ التحميل...</div>}
          {(data?.items ?? []).map((d: any) => (
            <div key={d.date} className={`${ROW} grid-cols-[110px_minmax(0,1fr)_70px_70px] lg:grid-cols-[130px_130px_110px_130px_110px_80px_90px]`}>
              <div className="font-black tabular-nums">{dateLabel(d.date)}</div>
              <div className="text-center font-black tabular-nums">{money(d.netSales)}</div>
              <div className="hidden text-center tabular-nums lg:block">{money(d.returns)}</div>
              <div className="hidden text-center tabular-nums lg:block">{money(d.profit)}</div>
              <div className="hidden text-center tabular-nums lg:block">{money(d.cogs)}</div>
              <div className="text-center tabular-nums">{d.pieces}</div>
              <div className="text-center tabular-nums">{d.invoices}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function WarehouseStocktake({ warehouseId, onChanged }: { warehouseId: string; onChanged: () => void }) {
  const qc = useQueryClient()
  const [openSession, setOpenSession] = useState<string>('')
  const [counted, setCounted] = useState<Record<string, string>>({})
  const { data } = useQuery<any>({
    queryKey: ['warehouse-stocktakes', warehouseId],
    queryFn: () => api(`/api/warehouses/${warehouseId}/stocktakes`),
  })
  const { data: session } = useQuery<any>({
    queryKey: ['warehouse-stocktake', openSession],
    queryFn: () => api(`/api/warehouse-stocktakes/${openSession}`),
    enabled: !!openSession,
  })
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['warehouse-stocktakes', warehouseId] })
    qc.invalidateQueries({ queryKey: ['warehouse-stocktake', openSession] })
    onChanged()
  }
  const start = useMutation({
    mutationFn: () => api(`/api/warehouses/${warehouseId}/stocktakes`, { method: 'POST', body: '{}' }),
    onSuccess: (j) => { setOpenSession(j.id); setCounted({}); refresh(); toast.success('بدأ جرد جديد للمخزن') },
    onError: (e: Error) => toast.error(e.message),
  })
  const saveCounts = async () => {
    const items = Object.entries(counted)
      .filter(([, v]) => v !== '')
      .map(([variantId, v]) => ({ variantId, countedQuantity: Math.max(0, Math.floor(Number(v) || 0)) }))
    if (!items.length) return
    await api(`/api/warehouse-stocktakes/${openSession}/items`, {
      method: 'PATCH', body: JSON.stringify({ items }),
    })
  }
  const complete = useMutation({
    mutationFn: async () => {
      await saveCounts()
      return api(`/api/warehouse-stocktakes/${openSession}/complete`, { method: 'POST', body: '{}' })
    },
    onSuccess: () => { setOpenSession(''); setCounted({}); refresh(); toast.success('اتعتمد الجرد — اللي ما اتعدّش زي ما هو') },
    onError: (e: Error) => toast.error(e.message),
  })
  const cancel = useMutation({
    mutationFn: () => api(`/api/warehouse-stocktakes/${openSession}/cancel`, { method: 'POST', body: '{}' }),
    onSuccess: () => { setOpenSession(''); setCounted({}); refresh() },
    onError: (e: Error) => toast.error(e.message),
  })

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-bold text-muted-foreground">
          الجرد مستقل للمخزن ده بس، والصنف اللي ما تعدّوش مش هيتصفّر ولا هيتلمس.
        </p>
        <Button className="ms-auto h-11 font-black" disabled={start.isPending} onClick={() => start.mutate()}>
          <ClipboardList className="size-4" /> بدء جرد
        </Button>
      </div>
      {(data?.items ?? []).map((s: any) => (
        <button
          key={s.id}
          type="button"
          onClick={() => { setOpenSession(s.id); setCounted({}) }}
          className="flex w-full flex-wrap items-center gap-2 rounded-2xl border p-3 text-right hover:bg-primary/5"
        >
          <b>{s.status === 'draft' ? 'جرد مفتوح' : s.status === 'completed' ? 'جرد معتمد' : 'جرد ملغي'}</b>
          <span className="text-xs font-bold text-muted-foreground">
            {s.createdAt ? new Date(s.createdAt).toLocaleString('ar-EG') : ''}
            {' '}· اتعدّ {s.countedCount} من {s.itemsCount} · الفرق {s.difference > 0 ? '+' : ''}{s.difference}
          </span>
          <Badge className="ms-auto" variant={s.status === 'draft' ? 'default' : 'outline'}>
            {s.status === 'draft' ? 'كمّل العدّ' : 'عرض'}
          </Badge>
        </button>
      ))}
      {openSession && session && (
        <div className="space-y-2 rounded-2xl border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <b>أصناف الجرد</b>
            <span className="text-xs font-bold text-muted-foreground">اكتب الفعلي للي عدّيته بس</span>
            {session.status === 'draft' && (
              <div className="ms-auto flex gap-2">
                <Button variant="outline" className="font-black" disabled={cancel.isPending} onClick={() => cancel.mutate()}>إلغاء الجرد</Button>
                <Button className="font-black" disabled={complete.isPending} onClick={() => complete.mutate()}>
                  {complete.isPending ? 'جارٍ الاعتماد...' : 'اعتماد الجرد'}
                </Button>
              </div>
            )}
          </div>
          <div className="max-h-[50dvh] divide-y divide-border/70 overflow-y-auto rounded-xl border">
            {(session.items ?? []).map((i: any) => (
              <div key={i.variantId} className={`${ROW} grid-cols-[minmax(0,1.6fr)_70px_110px]`}>
                <div className="min-w-0">
                  <div className="truncate font-black">{i.productName}</div>
                  <div className="truncate text-[10px] font-bold text-muted-foreground">
                    <span dir="ltr">{i.sku}</span> · {i.size || 'عام'} · {i.color || 'عام'}
                  </div>
                </div>
                <div className="text-center font-black tabular-nums">{i.expectedQuantity}</div>
                <Input
                  className="h-11 text-center font-black"
                  inputMode="numeric"
                  disabled={session.status !== 'draft'}
                  placeholder="الفعلي"
                  value={counted[i.variantId] ?? (i.countedQuantity == null ? '' : String(i.countedQuantity))}
                  onChange={e => setCounted(x => ({ ...x, [i.variantId]: e.target.value.replace(/\D/g, '') }))}
                />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function WarehouseTransfers({ warehouseId, onChanged }: { warehouseId: string; onChanged: () => void }) {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery<any>({
    queryKey: ['stock-transfers'],
    queryFn: () => api('/api/stock-transfers'),
  })
  const action = useMutation({
    mutationFn: ({ id, act }: { id: string; act: string }) =>
      api(`/api/stock-transfers/${id}`, { method: 'PATCH', body: JSON.stringify({ action: act }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['stock-transfers'] })
      onChanged()
      toast.success('تم')
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const rows = (data?.items ?? []).filter((t: any) =>
    t.fromWarehouseId === warehouseId || t.toWarehouseId === warehouseId)
  const statusLabel: Record<string, string> = {
    draft: 'مسودة', approved: 'معتمد', shipped: 'في الطريق', completed: 'اكتمل', cancelled: 'ملغي',
  }
  return (
    <div className="space-y-2">
      {isLoading && <div className="p-6 text-center">جارٍ التحميل...</div>}
      {!isLoading && rows.length === 0 && <div className="p-8 text-center text-muted-foreground">لا توجد تحويلات للمخزن ده لسه</div>}
      {rows.map((t: any) => (
        <div key={t.id} className="flex flex-wrap items-center gap-2 rounded-2xl border p-3">
          <div className="min-w-0 flex-1">
            <b>{t.fromWarehouseName || t.fromName}</b> ← <b>{t.toWarehouseName || t.toName}</b>
            <div className="text-xs font-bold text-muted-foreground">
              {t.totalQuantity} قطعة · {t.itemsCount} صنف
              {t.createdAt ? ` · ${new Date(t.createdAt).toLocaleString('ar-EG')}` : ''}
            </div>
          </div>
          <Badge variant={t.status === 'completed' ? 'default' : 'outline'}>{statusLabel[t.status] || t.status}</Badge>
          {t.status === 'draft' && (
            <Button size="sm" variant="outline" className="font-black" onClick={() => action.mutate({ id: t.id, act: 'approve' })}>اعتماد</Button>
          )}
          {(t.status === 'draft' || t.status === 'approved') && (
            <Button size="sm" variant="outline" className="font-black" onClick={() => action.mutate({ id: t.id, act: 'ship' })}>شحن</Button>
          )}
          {['draft', 'approved', 'shipped'].includes(t.status) && (
            <>
              <Button size="sm" className="font-black" onClick={() => action.mutate({ id: t.id, act: 'receive' })}>استلام كامل</Button>
              <Button size="sm" variant="ghost" className="font-black text-destructive" onClick={() => action.mutate({ id: t.id, act: 'cancel' })}>إلغاء</Button>
            </>
          )}
        </div>
      ))}
    </div>
  )
}

function WarehouseFormDialog({ open, onOpenChange, editing, onSaved }: {
  open: boolean; onOpenChange: (v: boolean) => void; editing: Warehouse | null; onSaved: () => void
}) {
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [priority, setPriority] = useState('10')
  const [isSellable, setIsSellable] = useState(true)
  const [includeInStore, setIncludeInStore] = useState(true)
  const [allowNegative, setAllowNegative] = useState(false)
  const [active, setActive] = useState(true)
  const [loadedFor, setLoadedFor] = useState<string>('')
  const key = editing?.id || 'new'
  if (open && loadedFor !== key) {
    setLoadedFor(key)
    setName(editing?.name || '')
    setCode(editing?.code || '')
    setPriority(String(editing?.priority ?? 10))
    setIsSellable(editing?.isSellable ?? true)
    setIncludeInStore(editing?.includeInStore ?? true)
    setAllowNegative(editing?.allowNegative ?? false)
    setActive(editing?.active ?? true)
  }
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(), code: code.trim() || undefined,
        priority: Math.max(0, Math.floor(Number(priority) || 0)),
        isSellable, includeInStore, allowNegative,
        ...(editing ? { active } : {}),
      }
      return editing
        ? api(`/api/warehouses/${editing.id}`, { method: 'PATCH', body: JSON.stringify(body) })
        : api('/api/warehouses', { method: 'POST', body: JSON.stringify(body) })
    },
    onSuccess: () => { toast.success(editing ? 'اتحفظ المخزن' : 'اتعمل المخزن'); onSaved() },
    onError: (e: Error) => toast.error(e.message),
  })
  const remove = useMutation({
    mutationFn: () => api(`/api/warehouses/${editing!.id}`, { method: 'DELETE' }),
    onSuccess: () => { toast.success('اتحذف المخزن'); onSaved() },
    onError: (e: Error) => toast.error(e.message),
  })
  const toggle = (label: string, value: boolean, set: (v: boolean) => void, hint: string) => (
    <button
      type="button"
      onClick={() => set(!value)}
      className={`flex w-full items-center justify-between gap-2 rounded-2xl border p-3 text-right ${value ? 'border-primary bg-primary/10' : 'bg-card'}`}
    >
      <span>
        <b className="block">{label}</b>
        <small className="font-bold text-muted-foreground">{hint}</small>
      </span>
      <Badge variant={value ? 'default' : 'outline'}>{value ? 'أيوه' : 'لأ'}</Badge>
    </button>
  )
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1rem)] max-w-xl rounded-3xl p-4">
        <DialogHeader>
          <DialogTitle>{editing ? 'تعديل المخزن' : 'مخزن جديد'}</DialogTitle>
          <DialogDescription>
            مثال: مخزن رجالي ومخزن أطفال في نفس المحل — كل واحد ببضاعته وحساباته وجروده لوحده.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label>اسم المخزن</Label>
            <Input className="mt-1 h-12" value={name} onChange={e => setName(e.target.value)} placeholder="رجالي / أطفال / تخزين" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label>كود (اختياري)</Label>
              <Input className="mt-1 h-12" value={code} onChange={e => setCode(e.target.value)} placeholder="MEN" />
            </div>
            <div>
              <Label>أولوية البيع</Label>
              <Input className="mt-1 h-12" inputMode="numeric" value={priority} onChange={e => setPriority(e.target.value.replace(/\D/g, ''))} />
              <small className="font-bold text-muted-foreground">الأصغر يتباع منه الأول لما الصنف في أكتر من مخزن</small>
            </div>
          </div>
          {toggle('بيبيع مباشرة', isSellable, setIsSellable, 'لو لأ: تخزين بس، والبيع منه ممنوع لحد ما يتحول لمخزن بيع')}
          {toggle('يظهر في المتجر الإلكتروني', includeInStore, setIncludeInStore, 'طلبات المتجر تتحجز من المخازن دي بس')}
          {toggle('يسمح بالرصيد السالب', allowNegative, setAllowNegative, 'استثناء صريح بس — الأصل إن البيع ما يعدّيش المتاح')}
          {editing && toggle('المخزن شغال', active, setActive, 'الإيقاف ممنوع لو فيه بضاعة أو حجز')}
        </div>
        <DialogFooter className="flex-wrap gap-2">
          {editing && (
            <Button variant="ghost" className="font-black text-destructive" disabled={remove.isPending} onClick={() => remove.mutate()}>
              <Trash2 className="size-4" /> حذف
            </Button>
          )}
          <Button variant="outline" className="h-11 flex-1 rounded-2xl" onClick={() => onOpenChange(false)}>إلغاء</Button>
          <Button className="h-11 flex-1 rounded-2xl font-black" disabled={!name.trim() || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? 'جارٍ الحفظ...' : 'حفظ'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface TransferLine { variantId: string; label: string; quantity: number }

function TransferDialog({ open, onOpenChange, warehouses, onSaved }: {
  open: boolean; onOpenChange: (v: boolean) => void; warehouses: Warehouse[]; onSaved: () => void
}) {
  const active = warehouses.filter(w => w.active)
  const [fromId, setFromId] = useState('')
  const [toId, setToId] = useState('')
  const [draft, setDraft] = useState(false)
  const [q, setQ] = useState('')
  const [lines, setLines] = useState<TransferLine[]>([])
  const from = fromId || active[0]?.id || ''
  const to = toId || active.find(w => w.id !== from)?.id || ''

  const { data: found } = useQuery<any>({
    queryKey: ['transfer-search', q, from],
    queryFn: () => api(`/api/products?q=${encodeURIComponent(q)}&warehouseId=${from}&pageSize=20`),
    enabled: open && q.trim().length >= 2 && !!from,
  })
  const candidates = useMemo(() => (found?.items ?? []).flatMap((p: any) =>
    (p.variants ?? []).map((v: any) => ({
      variantId: v.id,
      label: `${p.name} · ${v.size || 'عام'} · ${v.color || 'عام'}`,
      sku: v.sku, quantity: v.quantity,
    }))), [found])

  const save = useMutation({
    mutationFn: () => api('/api/stock-transfers', {
      method: 'POST',
      body: JSON.stringify({
        fromWarehouseId: from, toWarehouseId: to,
        status: draft ? 'draft' : undefined,
        items: lines.map(l => ({ variantId: l.variantId, quantity: l.quantity })),
      }),
    }),
    onSuccess: () => {
      toast.success(draft ? 'اتحفظ التحويل كمسودة' : 'تم التحويل — رأس المال اتعدل من غير ربح')
      setLines([]); setQ('')
      onSaved()
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const picker = (label: string, value: string, set: (v: string) => void) => (
    <div className="min-w-0 flex-1">
      <Label>{label}</Label>
      <Select value={value} onValueChange={set}>
        <SelectTrigger className="mt-1 h-12"><SelectValue placeholder="اختر مخزن" /></SelectTrigger>
        <SelectContent>
          {active.map(w => <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100vw-1rem)] max-w-2xl rounded-3xl p-4">
        <DialogHeader>
          <DialogTitle>تحويل بين مخازن</DialogTitle>
          <DialogDescription>البضاعة بتتحرك بالتكلفة — رأس مال المخزنين بيتعدل من غير أي ربح.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="flex items-end gap-2">
            {picker('من مخزن', from, setFromId)}
            <ArrowLeftRight className="mb-3 size-5 shrink-0 text-muted-foreground" />
            {picker('إلى مخزن', to, setToId)}
          </div>
          <div className="relative">
            <Search className="absolute right-3 top-3 size-5 text-muted-foreground" />
            <Input className="h-12 pr-10" value={q} onChange={e => setQ(e.target.value)} placeholder="ابحث عن صنف في مخزن المصدر" />
          </div>
          {candidates.length > 0 && (
            <div className="max-h-44 divide-y divide-border/70 overflow-y-auto rounded-2xl border">
              {candidates.map((c: any) => (
                <button
                  key={c.variantId}
                  type="button"
                  className="flex w-full items-center gap-2 p-2.5 text-right hover:bg-primary/5"
                  onClick={() => {
                    setLines(x => x.some(l => l.variantId === c.variantId)
                      ? x.map(l => l.variantId === c.variantId ? { ...l, quantity: l.quantity + 1 } : l)
                      : [...x, { variantId: c.variantId, label: c.label, quantity: 1 }])
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <b className="block truncate">{c.label}</b>
                    <small className="font-bold text-muted-foreground"><span dir="ltr">{c.sku}</span> · المتاح في المصدر {c.quantity}</small>
                  </span>
                  <Plus className="size-5 text-primary" />
                </button>
              ))}
            </div>
          )}
          {lines.length > 0 && (
            <div className="space-y-1.5">
              {lines.map(l => (
                <div key={l.variantId} className="flex items-center gap-2 rounded-xl border p-2">
                  <span className="min-w-0 flex-1 truncate font-black">{l.label}</span>
                  <Input
                    className="h-10 w-20 text-center font-black"
                    inputMode="numeric"
                    value={String(l.quantity)}
                    onChange={e => setLines(x => x.map(y => y.variantId === l.variantId
                      ? { ...y, quantity: Math.max(0, Math.floor(Number(e.target.value.replace(/\D/g, '')) || 0)) } : y))}
                  />
                  <Button variant="ghost" size="icon" aria-label="شيل البند"
                    onClick={() => setLines(x => x.filter(y => y.variantId !== l.variantId))}>
                    <Trash2 className="size-4 text-destructive" />
                  </Button>
                </div>
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={() => setDraft(v => !v)}
            className={`flex w-full items-center justify-between rounded-2xl border p-3 text-right ${draft ? 'border-primary bg-primary/10' : 'bg-card'}`}
          >
            <span>
              <b className="block">مسودة (اعتماد وشحن واستلام بعدين)</b>
              <small className="font-bold text-muted-foreground">لو لأ: التحويل بيتم فورًا</small>
            </span>
            <Badge variant={draft ? 'default' : 'outline'}>{draft ? 'أيوه' : 'لأ'}</Badge>
          </button>
        </div>
        <DialogFooter>
          <Button variant="outline" className="h-11 flex-1 rounded-2xl" onClick={() => onOpenChange(false)}>إلغاء</Button>
          <Button
            className="h-11 flex-1 rounded-2xl font-black"
            disabled={!from || !to || from === to || !lines.length || lines.some(l => l.quantity <= 0) || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? 'جارٍ التحويل...' : draft ? 'حفظ المسودة' : 'تنفيذ التحويل'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
