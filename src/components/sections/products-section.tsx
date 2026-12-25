'use client'

import { Fragment, useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AlertDialogTrigger } from '@/components/ui/alert-dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { AlertTriangle, Barcode, ChevronDown, ChevronUp, Layers3, Package, Pencil, Plus, Search, Tag, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { playSound, suppressToastSoundOnce } from '@/lib/sounds'
import { formatEGP } from '@/lib/format'
import { parseSizePresets } from '@/lib/store-templates'
import { UNITS, UNIT_MAP, unitLabel, type UnitCode } from '@/lib/units'
import { ProductExcelTools } from './ProductExcelTools'
import { KayanPageHeader } from '@/components/kayan-brand'
import { EmptyState } from '@/components/empty-state'
import { BarcodeScannerDialog } from './sales/BarcodeScannerDialog'

interface Variant { id?: string; regenerateBarcode?: boolean; sku: string; barcode?: string|null; size?: string|null; color?: string|null; material?: string|null; costPrice:number; sellPrice:number; quantity:number; minQuantity:number; reorderQty:number; baseUnit:string; purchaseUnit:string; purchaseUnitFactor:number; saleUnit:string; saleUnitFactor:number; quarterDozenPrice?: number|null; halfDozenPrice?: number|null; dozenPrice?: number|null; branchQuantity?: number; warehouseStock?: Array<{warehouseId:string;warehouseName:string;quantity:number;reserved:number}> }
interface Product { id:string; name:string; description?:string|null; categoryId:string; category?:{id:string;name:string}; brandId?:string|null; brand?:{id:string;name:string}|null; gender?:string|null; season?:string|null; material?:string|null; image?:string|null; variants:Variant[] }
interface Category { id:string; name:string }
interface Brand { id:string; name:string }

const blankVariant = (): Variant => ({ sku:'', barcode:'', size:'', color:'', material:'', costPrice:0, sellPrice:0, quantity:0, minQuantity:5, reorderQty:10, baseUnit:'piece', purchaseUnit:'piece', purchaseUnitFactor:1, saleUnit:'piece', saleUnitFactor:1, quarterDozenPrice:null, halfDozenPrice:null, dozenPrice:null })
const blankProduct = () => ({ name:'', description:'', categoryId:'', brandId:'', gender:'unisex', season:'all', material:'', image:'', variants:[blankVariant()] })

function UnitSelect({ value, onChange }:{value:string;onChange:(v:string)=>void}) { return <Select value={value || 'piece'} onValueChange={onChange}><SelectTrigger className="h-11 rounded-xl"><SelectValue/></SelectTrigger><SelectContent>{UNITS.map(u=><SelectItem key={u.code} value={u.code}>{u.label}</SelectItem>)}</SelectContent></Select> }
function NumericField({
  label,
  value,
  onChange,
  min = 0,
  decimal = false,
  disabled = false,
  placeholder,
  suffix,
}: {
  label: string
  value: number | string | null | undefined
  onChange: (v: number) => void
  min?: number
  decimal?: boolean
  disabled?: boolean
  placeholder?: string
  suffix?: string
}) {
  const [text, setText] = useState(value == null ? '' : String(value))
  useEffect(() => {
    const parsed = text === '' ? 0 : Number(text)
    if (!Number.isFinite(parsed) || parsed !== Number(value ?? 0)) setText(value == null ? '' : String(value))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  return (
    <div className="w-full">
      <Label>{label}</Label>

      <div className="mt-1.5 flex h-11 items-center rounded-2xl border bg-background px-4">
        <input
          type="number"
          inputMode={decimal ? 'decimal' : 'numeric'}
          min={min}
          step={decimal ? '0.01' : '1'}
          value={text}
          disabled={disabled}
          aria-label={label}
          placeholder={placeholder || '0'}
          onChange={(e) => {
            const raw = e.target.value.replace(',', '.')
            setText(raw)
            if (raw === '' || raw === '.') { onChange(0); return }
            const parsed = Number(raw)
            if (Number.isFinite(parsed)) onChange(parsed)
          }}
          onBlur={() => setText(value == null ? '' : String(value))}
          className="h-full w-full min-w-0 bg-transparent text-right text-lg font-black outline-none"
        />

        {suffix && <span className="ms-3 shrink-0 text-sm font-bold text-muted-foreground">{suffix}</span>}
      </div>
    </div>
  )
}
    
function CategoryRow({
  category,
  queryClient,
}: {
  category: Category
  queryClient: ReturnType<typeof useQueryClient>
}) {
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(category.name)

  const updateMutation = useMutation({
    mutationFn: async () => {
      const cleanName = name.trim()

      if (!cleanName) {
        throw new Error('اسم التصنيف مطلوب')
      }

      const r = await fetch(`/api/categories/${category.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: cleanName,
        }),
      })

      if (!r.ok) {
        const data = await r.json().catch(() => ({}))
        throw new Error(data.error || 'فشل تعديل التصنيف')
      }

      return r.json()
    },

    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['categories'] })
      setEditing(false)
      toast.success('تم تعديل التصنيف')
    },

    onError: (e: Error) => {
      toast.error(e.message)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/categories/${category.id}`, {
        method: 'DELETE',
      })

      if (!r.ok) {
        const data = await r.json().catch(() => ({}))
        throw new Error(data.error || 'فشل حذف التصنيف')
      }

      return true
    },

    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['categories'] })
      toast.success('تم حذف التصنيف')
    },

    onError: (e: Error) => {
      toast.error(e.message)
    },
  })

  if (editing) {
    return (
      <div className="rounded-2xl border bg-background p-3">
        <div className="grid grid-cols-[1fr_auto_auto] gap-2">
          <Input
            autoFocus
            className="h-12 rounded-xl"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setName(category.name)
                setEditing(false)
              }

              if (e.key === 'Enter') {
                e.preventDefault()
                updateMutation.mutate()
              }
            }}
          />

          <Button
            type="button"
            className="h-12 rounded-xl"
            disabled={!name.trim() || updateMutation.isPending}
            onClick={() => updateMutation.mutate()}
          >
            {updateMutation.isPending ? '...' : 'حفظ'}
          </Button>

          <Button
            type="button"
            variant="outline"
            className="h-12 rounded-xl"
            onClick={() => {
              setName(category.name)
              setEditing(false)
            }}
          >
            إلغاء
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl border bg-background p-3">
      <div className="min-w-0">
        <div className="truncate font-bold">{category.name}</div>
      </div>

      <div className="flex shrink-0 gap-2">
        <Button
          type="button"
          variant="outline"
          className="h-11 rounded-xl"
          onClick={() => {
            setName(category.name)
            setEditing(true)
          }}
        >
          <Pencil className="me-1 size-4" />
          تعديل
        </Button>

        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              type="button"
              variant="outline"
              className="h-11 rounded-xl text-destructive"
            >
              <Trash2 className="me-1 size-4" />
              حذف
            </Button>
          </AlertDialogTrigger>

          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                حذف التصنيف؟
              </AlertDialogTitle>

              <AlertDialogDescription>
                سيتم حذف تصنيف "{category.name}".
                إذا كان مرتبطًا بمنتجات، سيمنع النظام الحذف حفاظًا على البيانات.
              </AlertDialogDescription>
            </AlertDialogHeader>

            <AlertDialogFooter>
              <AlertDialogCancel>
                إلغاء
              </AlertDialogCancel>

              <AlertDialogAction
                className="bg-destructive text-destructive-foreground"
                disabled={deleteMutation.isPending}
                onClick={(e) => {
                  e.preventDefault()
                  deleteMutation.mutate()
                }}
              >
                {deleteMutation.isPending ? '...' : 'حذف نهائي'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  )
}


function BrandRow({
  brand,
  queryClient,
}: {
  brand: Brand
  queryClient: ReturnType<typeof useQueryClient>
}) {
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(brand.name)

  const updateMutation = useMutation({
    mutationFn: async () => {
      const cleanName = name.trim()

      if (!cleanName) {
        throw new Error('اسم الماركة مطلوب')
      }

      const r = await fetch(`/api/brands/${brand.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: cleanName,
        }),
      })

      if (!r.ok) {
        const data = await r.json().catch(() => ({}))
        throw new Error(data.error || 'فشل تعديل الماركة')
      }

      return r.json()
    },

    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['brands'] })
      setEditing(false)
      toast.success('تم تعديل الماركة')
    },

    onError: (e: Error) => {
      toast.error(e.message)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: async () => {
      const r = await fetch(`/api/brands/${brand.id}`, {
        method: 'DELETE',
      })

      if (!r.ok) {
        const data = await r.json().catch(() => ({}))
        throw new Error(data.error || 'فشل حذف الماركة')
      }

      return true
    },

    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['brands'] })
      toast.success('تم حذف الماركة')
    },

    onError: (e: Error) => {
      toast.error(e.message)
    },
  })

  if (editing) {
    return (
      <div className="rounded-2xl border bg-background p-3">
        <div className="grid grid-cols-[1fr_auto_auto] gap-2">
          <Input
            autoFocus
            className="h-12 rounded-xl"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setName(brand.name)
                setEditing(false)
              }

              if (e.key === 'Enter') {
                e.preventDefault()
                updateMutation.mutate()
              }
            }}
          />

          <Button
            type="button"
            className="h-12 rounded-xl"
            disabled={!name.trim() || updateMutation.isPending}
            onClick={() => updateMutation.mutate()}
          >
            {updateMutation.isPending ? '...' : 'حفظ'}
          </Button>

          <Button
            type="button"
            variant="outline"
            className="h-12 rounded-xl"
            onClick={() => {
              setName(brand.name)
              setEditing(false)
            }}
          >
            إلغاء
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl border bg-background p-3">
      <div className="min-w-0">
        <div className="truncate font-bold">{brand.name}</div>
      </div>

      <div className="flex shrink-0 gap-2">
        <Button
          type="button"
          variant="outline"
          className="h-11 rounded-xl"
          onClick={() => {
            setName(brand.name)
            setEditing(true)
          }}
        >
          <Pencil className="me-1 size-4" />
          تعديل
        </Button>

        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              type="button"
              variant="outline"
              className="h-11 rounded-xl text-destructive"
            >
              <Trash2 className="me-1 size-4" />
              حذف
            </Button>
          </AlertDialogTrigger>

          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                حذف الماركة؟
              </AlertDialogTitle>

              <AlertDialogDescription>
                سيتم حذف ماركة "{brand.name}".
              </AlertDialogDescription>
            </AlertDialogHeader>

            <AlertDialogFooter>
              <AlertDialogCancel>
                إلغاء
              </AlertDialogCancel>

              <AlertDialogAction
                className="bg-destructive text-destructive-foreground"
                disabled={deleteMutation.isPending}
                onClick={(e) => {
                  e.preventDefault()
                  deleteMutation.mutate()
                }}
              >
                {deleteMutation.isPending ? '...' : 'حذف نهائي'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  )
}
export function ProductsSection() {
  const qc=useQueryClient(); const [search,setSearch]=useState(''); const [categoryFilter,setCategoryFilter]=useState('all'); const [lowStockOnly,setLowStockOnly]=useState(false); const [open,setOpen]=useState(false); const [editing,setEditing]=useState<Product|null>(null); const [form,setForm]=useState<any>(blankProduct()); const [expanded,setExpanded]=useState<string|null>(null); const [variantOpen,setVariantOpen]=useState(0); const [settingsOpen,setSettingsOpen]=useState(false); const [newCategory,setNewCategory]=useState(''); const [newBrand,setNewBrand]=useState(''); const [showExtraInfo,setShowExtraInfo]=useState(false); const [showCodes,setShowCodes]=useState(false); const [showWholesale,setShowWholesale]=useState(false); const [showUnits,setShowUnits]=useState(false); const [warehouseFilter,setWarehouseFilter]=useState('all'); const [scanVariant,setScanVariant]=useState<number|null>(null); const [quickCategoryOpen,setQuickCategoryOpen]=useState(false); const [quickCategoryName,setQuickCategoryName]=useState('')
  const {data:warehousesData}=useQuery<{items:Array<{id:string;name:string;active:boolean}>}>({queryKey:['warehouses'],queryFn:async()=>{const r=await fetch('/api/warehouses');return r.ok?r.json():{items:[]}}}); const warehouseOptions=(warehousesData?.items??[]).filter(w=>w.active); const {data:productsData,isLoading}=useQuery<{items:Product[];total:number}>({queryKey:['products',warehouseFilter],queryFn:async()=>{const {fetchAllPages}=await import('@/lib/pagination');return fetchAllPages<Product>(warehouseFilter==='all'?'/api/products':`/api/products?warehouseId=${warehouseFilter}`,{pageSize:500})}}); const products=(Array.isArray(productsData?.items)?productsData.items:[]).map(p=>({...p,variants:Array.isArray(p.variants)?p.variants:[]}))
  useEffect(()=>{const h=()=>{for(const key of ['products','dashboard-stats','products-for-purchases','products-stocktake','print-products'])qc.invalidateQueries({queryKey:[key]})};window.addEventListener('tayba-products-imported',h);return()=>window.removeEventListener('tayba-products-imported',h)},[qc])
  const {data:categories=[]}=useQuery<Category[]>({queryKey:['categories'],queryFn:async()=>{const j=await (await fetch('/api/categories')).json().catch(()=>[]);return Array.isArray(j)?j:(Array.isArray(j?.items)?j.items:[])}}); const {data:brands=[]}=useQuery<Brand[]>({queryKey:['brands'],queryFn:async()=>{const j=await (await fetch('/api/brands')).json().catch(()=>[]);return Array.isArray(j)?j:(Array.isArray(j?.items)?j.items:[])}}); const {data:storeSettings}=useQuery<Record<string,string>>({queryKey:['store-settings'],queryFn:async()=>{const r=await fetch('/api/store-settings');return r.ok?r.json():{}},retry:false}); const sizePresets=parseSizePresets(storeSettings?.sizePresets)
  const safeProducts = useMemo(() => products.map(p => ({ ...p, variants: Array.isArray(p.variants) ? p.variants : [] })), [products])
  const filtered=useMemo(()=>safeProducts.filter(p=>{const q=search.trim().toLowerCase(); const matchesQuery=(categoryFilter==='all'||p.categoryId===categoryFilter)&&(!q||p.name.toLowerCase().includes(q)||String(p.brand?.name||'').toLowerCase().includes(q)||String(p.category?.name||'').toLowerCase().includes(q)||p.variants.some(v=>String(v.sku||'').toLowerCase().includes(q)||(v.barcode||'').includes(q)||String(v.size||'').toLowerCase().includes(q)||String(v.color||'').toLowerCase().includes(q))); if(!matchesQuery)return false; if(lowStockOnly)return p.variants.some(v=>v.quantity<=v.minQuantity); return true}),[safeProducts,search,categoryFilter,lowStockOnly])
  const createMutation=useMutation({mutationFn:async(data:any)=>{const r=await fetch('/api/products',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});if(!r.ok)throw new Error((await r.json()).error||'فشل حفظ المنتج');return r.json()},onSuccess:()=>{for(const key of ['products','dashboard-stats','products-for-purchases','products-stocktake','print-products'])qc.invalidateQueries({queryKey:[key]});toast.success('تمت إضافة المنتج');setOpen(false)},onError:(e:Error)=>toast.error(e.message)})
  const updateMutation=useMutation({mutationFn:async({id,data}:{id:string;data:any})=>{const r=await fetch(`/api/products/${id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});if(!r.ok)throw new Error((await r.json()).error||'فشل حفظ التعديلات');return r.json()},onSuccess:()=>{for(const key of ['products','products-for-purchases','products-stocktake','print-products'])qc.invalidateQueries({queryKey:[key]});toast.success('تم تحديث المنتج');setOpen(false)},onError:(e:Error)=>toast.error(e.message)})
  const deleteMutation=useMutation({mutationFn:async(id:string)=>{const r=await fetch(`/api/products/${id}`,{method:'DELETE'});if(!r.ok)throw new Error((await r.json()).error||'فشل حذف المنتج')},onSuccess:()=>{for(const key of ['products','products-for-purchases','products-stocktake','print-products'])qc.invalidateQueries({queryKey:[key]});toast.success('تم حذف المنتج')},onError:(e:Error)=>toast.error(e.message)})
  const addCategory=useMutation({mutationFn:async(name:string)=>{const r=await fetch('/api/categories',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});if(!r.ok)throw new Error((await r.json()).error||'فشل')},onSuccess:()=>{qc.invalidateQueries({queryKey:['categories']});setNewCategory('');toast.success('تمت إضافة التصنيف')}})
  const quickAddCategory=useMutation({mutationFn:async(name:string)=>{const r=await fetch('/api/categories',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});const data=await r.json();if(!r.ok)throw new Error(data.error||'فشل');return data as {id:string;name:string}},onSuccess:(created)=>{qc.invalidateQueries({queryKey:['categories']});setField('categoryId',created.id);setQuickCategoryName('');setQuickCategoryOpen(false);toast.success('تمت إضافة التصنيف واختياره')}})
  const addBrand=useMutation({mutationFn:async(name:string)=>{const r=await fetch('/api/brands',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});if(!r.ok)throw new Error((await r.json()).error||'فشل')},onSuccess:()=>{qc.invalidateQueries({queryKey:['brands']});setNewBrand('');toast.success('تمت إضافة الماركة')}})
  function setField(k:string,v:any){setForm((f:any)=>({...f,[k]:v}))}
  function setVariant(i:number,k:keyof Variant,v:any){setForm((f:any)=>({...f,variants:(Array.isArray(f.variants)?f.variants:[]).map((x:Variant,n:number)=>{if(n!==i)return x;const next={...x,[k]:v};if(k==='purchaseUnit')next.purchaseUnitFactor=UNIT_MAP[v as UnitCode]?.defaultFactor||1;if(k==='saleUnit')next.saleUnitFactor=UNIT_MAP[v as UnitCode]?.defaultFactor||1;return next})}))}
  function openCreate(){setEditing(null);setForm({...blankProduct(),categoryId:categories[0]?.id||'',variants:[blankVariant()]});setVariantOpen(0);setShowExtraInfo(false);setShowCodes(false);setShowWholesale(false);setShowUnits(false);setQuickCategoryOpen(false);setQuickCategoryName('');setOpen(true)}
  function openEdit(p:Product){setEditing(p);setForm({name:p.name,description:p.description||'',categoryId:p.categoryId,brandId:p.brandId||'',gender:p.gender||'unisex',season:p.season||'all',material:p.material||'',image:p.image||'',variants:(Array.isArray(p.variants)?p.variants:[]).map((v:Variant)=>({...blankVariant(),...v,barcode:v.barcode||'',size:v.size||'',color:v.color||'',material:v.material||''}))});setVariantOpen(0);setShowExtraInfo(p.gender!=='unisex'||p.season!=='all');setShowCodes(false);setShowWholesale((Array.isArray(p.variants)?p.variants:[]).some((v:any)=>v.quarterDozenPrice||v.halfDozenPrice||v.dozenPrice));setShowUnits((Array.isArray(p.variants)?p.variants:[]).some((v:any)=>v.purchaseUnit!==v.baseUnit||v.saleUnit!==v.baseUnit||Number(v.purchaseUnitFactor)>1||Number(v.saleUnitFactor)>1));setOpen(true)}
  function addVariant(){setForm((f:any)=>({...f,variants:[...(Array.isArray(f.variants)?f.variants:[]),{...blankVariant()}] }));setVariantOpen((Array.isArray(form.variants)?form.variants:[]).length)}
  function removeVariant(i:number){const currentVariants=Array.isArray(form.variants)?form.variants:[];if(currentVariants.length===1)return toast.error('يجب وجود صنف/Variant واحد على الأقل');setForm((f:any)=>({...f,variants:(Array.isArray(f.variants)?f.variants:[]).filter((_:Variant,n:number)=>n!==i)}));setVariantOpen(Math.max(0,i-1))}
  function save(){if(!form.name.trim()||!form.categoryId)return toast.error('اسم المنتج والتصنيف مطلوبان');const formVariants=Array.isArray(form.variants)?form.variants:[];const skus=formVariants.map((v:Variant)=>v.sku.trim()).filter(Boolean);if(new Set(skus).size!==skus.length)return toast.error('يوجد SKU مكرر');/* Shared factory barcode across sizes of this product is allowed. */if(formVariants.some((v:Variant)=>Number(v.costPrice)<0||Number(v.sellPrice)<0))return toast.error('السعر لا يمكن أن يكون سالبًا');if(formVariants.some((v:Variant)=>Number(v.sellPrice)>0&&Number(v.sellPrice)<Number(v.costPrice))&&!confirm('سعر البيع أقل من التكلفة في صنف أو أكثر. أكمل الحفظ؟'))return;const variants=formVariants.map((v:Variant)=>({...v,sku:v.sku.trim(),barcode:v.barcode||null,size:v.size||null,color:v.color||null,material:v.material||null,costPrice:Number(v.costPrice)||0,sellPrice:Number(v.sellPrice)||0,quantity:Math.max(0,Math.floor(Number(v.quantity)||0)),minQuantity:Math.max(0,Math.floor(Number(v.minQuantity)||0)),reorderQty:Math.max(0,Math.floor(Number(v.reorderQty)||0)),purchaseUnitFactor:Math.max(1,Math.floor(Number(v.purchaseUnitFactor)||1)),saleUnitFactor:Math.max(1,Math.floor(Number(v.saleUnitFactor)||1)),halfDozenPrice:v.halfDozenPrice?Number(v.halfDozenPrice):null,dozenPrice:v.dozenPrice?Number(v.dozenPrice):null,quarterDozenPrice:v.quarterDozenPrice?Number(v.quarterDozenPrice):null}));const data={name:form.name.trim(),description:form.description||null,categoryId:form.categoryId,brandId:form.brandId||null,gender:form.gender||null,season:form.season||null,material:form.material||null,image:form.image||null,variants};editing?updateMutation.mutate({id:editing.id,data}):createMutation.mutate(data)}

  return <div className="space-y-3 pb-28 lg:space-y-5">
    <KayanPageHeader
      eyebrow="CATALOG / STOCK"
      title="المنتجات والمخزون"
      description="إدارة سريعة للمنتجات، المقاسات، الأسعار، والرصيد مع رؤية أوضح للحالات الحرجة."
      actions={
        <>
          <ProductExcelTools />
          <Button variant="outline" className="h-10 rounded-xl px-3 text-xs font-bold sm:text-sm" onClick={() => setSettingsOpen(true)}><Tag className="me-2 size-4" /> التصنيفات</Button>
          <Button className="h-10 rounded-xl bg-[#f59e0b] px-3 text-xs font-black text-white hover:bg-[#d97706] sm:text-sm" onClick={openCreate}><Plus className="me-2 size-4" /> منتج جديد</Button>
        </>
      }
    />

    {(() => { const lowCount=safeProducts.filter(p=>p.variants.some(v=>v.quantity>0&&v.quantity<=v.minQuantity)).length; const outCount=safeProducts.filter(p=>p.variants.reduce((a,v)=>a+v.quantity,0)<=0).length; return <div className="grid grid-cols-3 gap-2">
      <div className="rounded-2xl border bg-card p-3"><div className="text-2xl font-black tabular-nums">{safeProducts.length}</div><div className="text-[11px] font-bold text-muted-foreground">إجمالي المنتجات</div></div>
      <button type="button" onClick={()=>setLowStockOnly(true)} className="rounded-2xl border bg-card p-3 text-right"><div className="text-2xl font-black tabular-nums text-[#d97706]">{lowCount}</div><div className="text-[11px] font-bold text-muted-foreground">منخفض المخزون</div></button>
      <div className="rounded-2xl border bg-card p-3"><div className="text-2xl font-black tabular-nums text-destructive">{outCount}</div><div className="text-[11px] font-bold text-muted-foreground">نفد من المخزون</div></div>
    </div> })()}

    <Card className="kayan-search-shell">
      <CardContent className="p-3">
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-[minmax(0,1fr)_200px_200px_auto]">
          <div className="relative col-span-2 lg:col-auto">
            <Search className="absolute right-3 top-1/2 size-5 -translate-y-1/2 text-muted-foreground" />
            <Input className="h-11 rounded-xl border border-[#cbd8ea] bg-white ps-10 placeholder:text-[#52657d] placeholder:font-semibold text-sm font-bold shadow-none focus-visible:ring-2" placeholder="ابحث باسم المنتج أو SKU أو الباركود" value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          <Select value={categoryFilter} onValueChange={setCategoryFilter}>
            <SelectTrigger className="h-10 rounded-xl border-[#cbd8ea] bg-white text-xs font-bold"><SelectValue placeholder="كل التصنيفات" /></SelectTrigger>
            <SelectContent><SelectItem value="all">كل التصنيفات</SelectItem>{categories.map(c => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}</SelectContent>
          </Select>
          <Select value={warehouseFilter} onValueChange={setWarehouseFilter}>
            <SelectTrigger className="h-10 rounded-xl border-[#cbd8ea] bg-white text-xs font-bold"><SelectValue placeholder="كل المخازن" /></SelectTrigger>
            <SelectContent><SelectItem value="all">كل المخازن (إجمالي الفرع)</SelectItem>{warehouseOptions.map(w => <SelectItem key={w.id} value={w.id}>مخزن {w.name}</SelectItem>)}</SelectContent>
          </Select>
          <button type="button" onClick={() => setLowStockOnly(v => !v)} className={`flex h-10 items-center justify-center gap-1.5 rounded-xl border px-2 text-[11px] font-black transition ${lowStockOnly ? 'border-destructive bg-destructive/10 text-destructive' : 'bg-card text-muted-foreground hover:text-foreground'}`}>
            <AlertTriangle className="size-4" /> منخفض المخزون فقط
          </button>
        </div>
        <div className="mt-2 flex items-center justify-between gap-3 px-1 text-[10px] font-bold text-muted-foreground">
          <span>{filtered.length} منتج ظاهر من أصل {safeProducts.length}</span>
          {lowStockOnly && <span className="rounded-full bg-destructive/10 px-2 py-1 text-destructive">فلتر نشط</span>}
        </div>
      </CardContent>
    </Card>

    {isLoading ? (
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => <div key={i} className="h-28 animate-pulse rounded-2xl bg-muted" />)}
      </div>
    ) : filtered.length === 0 ? (
      <Card className="kayan-surface p-3"><EmptyState title="لا توجد منتجات مطابقة" description="غيّر البحث أو الفلاتر للعثور على المنتج المطلوب." icon={Package} /></Card>
    ) : (
      <Card className="kayan-surface kayan-product-table overflow-hidden">
        <div className="kayan-product-table__head sticky top-0 z-10 border-b border-border/80 bg-[#ede9fe] px-3 py-2.5">
          <div className="grid grid-cols-[minmax(0,2fr)_1fr_110px_110px_110px_86px] items-center gap-3 text-[10px] font-black text-muted-foreground">
            <span>المنتج</span><span>التصنيف</span><span>الخيارات</span><span>المخزون</span><span>السعر</span><span>الحالة</span>
          </div>
        </div>
        <div className="divide-y divide-border/70">
          {filtered.map(p => {
            const variants = Array.isArray(p.variants) ? p.variants : []
            const qty = variants.reduce((sum, v) => sum + v.quantity, 0)
            const low = variants.some(v => v.quantity <= v.minQuantity)
            const out = qty <= 0
            const isOpen = expanded === p.id
            const minPrice = variants.length ? Math.min(...variants.map(v => v.sellPrice)) : 0
            const maxPrice = variants.length ? Math.max(...variants.map(v => v.sellPrice)) : 0
            return (
              <Fragment key={p.id}>
                <div className="kayan-product-row group grid grid-cols-[minmax(0,2fr)_1fr_110px_110px_110px_86px] items-center gap-3 px-3 py-2.5 transition hover:bg-secondary/25" onClick={() => setExpanded(isOpen ? null : p.id)}>
                  <div className="flex min-w-0 items-center gap-3">
                    <button type="button" className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-secondary text-primary transition group-hover:bg-primary group-hover:text-primary-foreground" aria-label={isOpen ? 'إخفاء التفاصيل' : 'عرض التفاصيل'}>{isOpen ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}</button>
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-sm font-black text-primary">{p.name.trim().charAt(0) || '•'}</div>
                    <div className="min-w-0">
                      <div className="line-clamp-2 break-words text-sm font-black leading-5" title={p.name}>{p.name}</div>
                      <div className="truncate text-[10px] font-bold text-muted-foreground" dir="ltr">{variants[0]?.sku || p.brand?.name || ''}{variants.length>1 ? ` · +${variants.length-1}` : ''}</div>
                    </div>
                  </div>
                  <div className="truncate text-xs font-bold text-muted-foreground">{p.category?.name || 'بدون تصنيف'}</div>
                  <div className="text-sm font-black tabular-nums">{variants.length}</div>
                  <div><span className={`inline-flex min-w-9 justify-center rounded-lg px-2 py-1 text-sm font-black tabular-nums ${out?'bg-red-100 text-red-700':low?'bg-red-50 text-red-600':'bg-green-50 text-green-700'}`}>{qty}</span></div>
                  <div className="text-xs font-black">{minPrice === maxPrice ? `${formatEGP(minPrice)} ج` : `${formatEGP(minPrice)}–${formatEGP(maxPrice)} ج`}</div>
                  <div>{out ? <Badge className="bg-red-600 text-white">● نفد</Badge> : low ? <Badge className="bg-red-50 text-red-600 hover:bg-red-50">● منخفض</Badge> : <Badge className="bg-green-50 text-green-700 hover:bg-green-50">● متوفر</Badge>}</div>
                </div>
                {isOpen && (
                  <div className="bg-secondary/20 px-4 py-4">
                    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                      {variants.map(v => (
                        <div key={v.id} className="rounded-2xl border bg-card p-3 shadow-sm">
                          <div className="flex items-center justify-between gap-2"><div className="font-black">{v.size || 'مقاس عام'}{v.color ? ` · ${v.color}` : ''}</div><Badge className="bg-primary text-primary-foreground">{v.quantity} {unitLabel(v.baseUnit)}</Badge></div>
                          <div className="mt-3 grid grid-cols-2 gap-2 text-[11px]"><div className="rounded-lg bg-secondary p-2">التكلفة <b className="block mt-0.5">{formatEGP(v.costPrice)} ج</b></div><div className="rounded-lg bg-secondary p-2">البيع <b className="block mt-0.5">{formatEGP(v.sellPrice)} ج</b></div></div>
                          {(v.warehouseStock?.length ?? 0) > 0 && <div className="mt-2 flex flex-wrap gap-1">{v.warehouseStock!.map(w => <span key={w.warehouseId} className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-black text-primary">{w.warehouseName}: {w.quantity}</span>)}</div>}
                          <div className="mt-2 truncate font-mono text-[9px] text-muted-foreground">SKU: {v.sku}{v.barcode ? ` · ${v.barcode}` : ''}</div>
                        </div>
                      ))}
                    </div>
                    <div className="mt-3 flex justify-end gap-2" onClick={e => e.stopPropagation()}>
                      <Button variant="outline" className="h-10 rounded-xl font-bold" onClick={() => openEdit(p)}><Pencil className="me-1 size-4" /> تعديل</Button>
                      <AlertDialog><AlertDialogTrigger asChild><Button variant="outline" className="h-10 rounded-xl font-bold text-destructive"><Trash2 className="me-1 size-4" /> حذف</Button></AlertDialogTrigger><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>حذف المنتج؟</AlertDialogTitle><AlertDialogDescription>سيتم حذف المنتج وكل المقاسات والألوان التابعة له.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>إلغاء</AlertDialogCancel><AlertDialogAction onClick={() => deleteMutation.mutate(p.id)}>حذف نهائي</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
                    </div>
                  </div>
                )}
              </Fragment>
            )
          })}
        </div>
      </Card>
    )}
    <Dialog open={open} onOpenChange={setOpen}><DialogContent showCloseButton={false} className="h-[100dvh] w-screen max-w-none rounded-none p-0 sm:h-[96dvh] sm:w-[calc(100vw-2rem)] sm:max-w-4xl sm:rounded-3xl overflow-hidden"><div className="flex h-full min-h-0 flex-col"><DialogHeader className="shrink-0 border-b px-4 py-3 sm:px-6"><div className="flex items-center justify-between"><div><DialogTitle className="text-xl font-black">{editing?'تعديل المنتج':'إضافة منتج جديد'}</DialogTitle><DialogDescription>السعر والوحدة والمخزون أمامك بوضوح — ويمكن إضافة عدة مقاسات وألوان.</DialogDescription></div><Button variant="outline" size="icon" className="size-11 rounded-2xl" aria-label="إغلاق" onClick={()=>setOpen(false)}><X/></Button></div></DialogHeader><div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-6"><div className="space-y-3">
      <section className="rounded-2xl border p-3"><div className="mb-3 flex items-center gap-2"><Package className="size-6 text-primary"/><div><h3 className="font-black">1 · بيانات المنتج</h3><p className="text-xs text-muted-foreground">الاسم والتصنيف هما المطلوبان فقط، الباقي اختياري</p></div></div><div className="grid grid-cols-2 gap-2 sm:gap-3"><div className="col-span-2"><Label>اسم المنتج *</Label><Input autoFocus className="mt-1.5 h-11 rounded-2xl text-lg" value={form.name} onChange={e=>setField('name',e.target.value)} placeholder="مثال: قميص رجالي إنكليزي"/></div><div><Label>التصنيف *</Label><Select value={form.categoryId} onValueChange={v=>setField('categoryId',v)}><SelectTrigger className="mt-1.5 h-11 rounded-2xl"><SelectValue placeholder="اختر التصنيف"/></SelectTrigger><SelectContent>{categories.map(c=><SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}</SelectContent></Select>{quickCategoryOpen?<div className="mt-2 flex gap-2"><Input autoFocus className="h-11 rounded-xl" placeholder="اسم التصنيف الجديد" value={quickCategoryName} onChange={e=>setQuickCategoryName(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&quickCategoryName.trim())quickAddCategory.mutate(quickCategoryName.trim())}}/><Button type="button" className="h-11 rounded-xl px-4" disabled={!quickCategoryName.trim()||quickAddCategory.isPending} onClick={()=>quickAddCategory.mutate(quickCategoryName.trim())}>إضافة</Button><Button type="button" variant="ghost" className="h-11 rounded-xl" onClick={()=>{setQuickCategoryOpen(false);setQuickCategoryName('')}}>إلغاء</Button></div>:<button type="button" onClick={()=>setQuickCategoryOpen(true)} className="mt-2 text-sm font-bold text-primary">+ التصنيف مش موجود؟ ضيفه هنا</button>}</div><div><Label>الماركة</Label><Select value={form.brandId||'none'} onValueChange={v=>setField('brandId',v==='none'?'':v)}><SelectTrigger className="mt-1.5 h-11 rounded-2xl"><SelectValue placeholder="بدون"/></SelectTrigger><SelectContent><SelectItem value="none">بدون ماركة</SelectItem>{brands.map(b=><SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>)}</SelectContent></Select></div></div>{showExtraInfo?<div className="mt-3 grid grid-cols-2 gap-2 sm:gap-3"><div><Label>الفئة</Label><Select value={form.gender} onValueChange={v=>setField('gender',v)}><SelectTrigger className="mt-1.5 h-11 rounded-2xl"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="male">رجالي</SelectItem><SelectItem value="female">حريمي</SelectItem><SelectItem value="kids">أطفال</SelectItem><SelectItem value="unisex">للجنسين</SelectItem></SelectContent></Select></div><div><Label>الموسم</Label><Select value={form.season} onValueChange={v=>setField('season',v)}><SelectTrigger className="mt-1.5 h-11 rounded-2xl"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="summer">صيفي</SelectItem><SelectItem value="winter">شتوي</SelectItem><SelectItem value="spring">ربيعي</SelectItem><SelectItem value="autumn">خريفي</SelectItem><SelectItem value="all">كل المواسم</SelectItem></SelectContent></Select></div></div>:<button type="button" onClick={()=>setShowExtraInfo(true)} className="mt-3 text-sm font-bold text-primary">+ إضافة الفئة والموسم (اختياري)</button>}</section>
      <section className="rounded-2xl border-2 border-primary/20 bg-primary/[.02] p-3"><div className="mb-3 flex items-center justify-between gap-2"><div><h3 className="text-lg font-black">2 · السعر والوحدات والمخزون</h3><p className="text-xs text-muted-foreground">هنا تحديدًا تضع سعر الشراء وسعر البيع لكل مقاس/لون.</p></div><Button variant="outline" className="h-10 shrink-0 whitespace-nowrap rounded-xl px-3 text-sm" onClick={addVariant}><Plus className="me-1"/> إضافة مقاس/لون</Button></div><div className="space-y-3">{(Array.isArray(form.variants)?form.variants:[]).map((v:Variant,i:number)=><div key={i} className="rounded-2xl border bg-background overflow-hidden"><button type="button" className="flex w-full items-center justify-between p-3 text-right" onClick={()=>setVariantOpen(variantOpen===i?-1:i)}><div className="flex items-center gap-3"><div className="rounded-xl bg-primary/10 p-2"><Layers3 className="size-5 text-primary"/></div><div><div className="font-black">{v.size||'مقاس عام'}{v.color?` · ${v.color}`:''}</div><div className="mt-1 text-xs text-muted-foreground">{v.sku||'SKU جديد'} · بيع <b>{formatEGP(v.sellPrice)} ج.م</b> · مخزون {v.quantity} {unitLabel(v.baseUnit)}</div></div></div>{variantOpen===i?<ChevronUp/>:<ChevronDown/>}</button>{variantOpen===i&&<div className="space-y-3 border-t p-3"><div className="grid grid-cols-2 gap-2 sm:gap-3"><div><Label>المقاس</Label><Input className="mt-1.5 h-11 rounded-2xl" list="kayan-size-presets" value={v.size||''} onChange={e=>setVariant(i,'size',e.target.value)} placeholder="S / M / L / XL / 42"/><datalist id="kayan-size-presets">{sizePresets.map(s=><option key={s} value={s}/>)}</datalist></div><div><Label>اللون</Label><Input className="mt-1.5 h-11 rounded-2xl" value={v.color||''} onChange={e=>setVariant(i,'color',e.target.value)} placeholder="أسود"/></div></div>{showCodes?<div className="grid gap-3 sm:grid-cols-2"><div><Label>SKU</Label><div className="mt-1.5 flex h-12 items-center justify-between rounded-2xl border bg-muted/30 px-4"><span dir="ltr" className="font-mono font-black text-sm">{v.sku || 'سيُولد تلقائيًا عند الحفظ'}</span><Badge variant="outline">تلقائي</Badge></div></div><div><Label>الباركود (فارغ = توليد تلقائي · كود المصنع ممكن يتكرر على مقاسات نفس المنتج)</Label><div className="mt-1.5 flex gap-2"><Input dir="ltr" className="h-12 flex-1 rounded-2xl font-mono font-black" value={v.regenerateBarcode?'هيتولد جديد عند الحفظ':(v.barcode||'')} disabled={!!v.regenerateBarcode} onChange={e=>setVariant(i,'barcode',e.target.value.trim())} placeholder="باركود المصنع أو فارغ"/><Button type="button" variant="outline" className="h-12 shrink-0 rounded-2xl font-black" onClick={()=>setScanVariant(i)} aria-label="مسح الباركود بالكاميرا"><Barcode className="me-1 size-5"/>مسح بالكاميرا</Button><Button type="button" variant="outline" className="h-12 shrink-0 rounded-2xl" onClick={()=>setVariant(i,'regenerateBarcode',!v.regenerateBarcode)}>{v.regenerateBarcode?'إلغاء التوليد':'توليد جديد'}</Button></div><p className="mt-1 text-[11px] text-muted-foreground">مسح الباركود في التعديل بيحتفظ بالكود المطبوع؛ التوليد الجديد بزر صريح بس.</p></div></div>:<div className="flex flex-wrap items-center gap-3"><button type="button" onClick={()=>setShowCodes(true)} className="text-sm font-bold text-primary">+ عرض SKU والباركود (يُولَّدان تلقائيًا)</button><Button type="button" variant="outline" className="h-10 rounded-xl font-black" onClick={()=>{setShowCodes(true);setScanVariant(i)}}><Barcode className="me-1 size-4"/>تعديل الباركود بالكاميرا</Button></div>}<div className="grid grid-cols-2 gap-2 sm:gap-3"><div className="rounded-2xl border-2 border-[#ffd9a0] bg-[#fff1d6] p-2.5"><div className="flex items-center gap-2"><NumericField label="سعر التكلفة / الوحدة الأساسية" value={v.costPrice} decimal suffix="ج.م" onChange={x=>setVariant(i,'costPrice',x)} /></div></div><div className="rounded-2xl border-2 border-[#bbe6c9] bg-[#e8f7ee] p-2.5"><div className="flex items-center gap-2"><NumericField label="سعر البيع / وحدة البيع" value={v.sellPrice} decimal suffix="ج.م" onChange={x=>setVariant(i,'sellPrice',x)} /></div></div></div><div className="rounded-2xl border p-3"><div className="mb-2 font-black">الوحدات</div><div className="grid gap-3 sm:grid-cols-3"><div><Label>الوحدة الأساسية</Label><div className="mt-1.5"><UnitSelect value={v.baseUnit} onChange={x=>setVariant(i,'baseUnit',x)}/></div></div></div>{showUnits?<div className="mt-3 grid gap-3 sm:grid-cols-3"><div><Label>وحدة الشراء</Label><div className="mt-1.5"><UnitSelect value={v.purchaseUnit} onChange={x=>setVariant(i,'purchaseUnit',x)}/></div></div><div><NumericField label="التحويل للشراء" value={v.purchaseUnitFactor} min={1} onChange={x=>setVariant(i,'purchaseUnitFactor',Math.max(1,Math.floor(x)||1))} /></div><div><Label>وحدة البيع</Label><div className="mt-1.5"><UnitSelect value={v.saleUnit} onChange={x=>setVariant(i,'saleUnit',x)}/></div></div><div><NumericField label="التحويل للبيع" value={v.saleUnitFactor} min={1} onChange={x=>setVariant(i,'saleUnitFactor',Math.max(1,Math.floor(x)||1))} /></div>{showWholesale?<><div><NumericField label="سعر ربع الدستة (اختياري)" value={v.quarterDozenPrice} decimal suffix="ج.م" placeholder="بدون سعر" onChange={x=>setVariant(i,'quarterDozenPrice',x)} /></div><div><NumericField label="سعر نصف الدستة (اختياري)" value={v.halfDozenPrice} decimal suffix="ج.م" placeholder="بدون سعر" onChange={x=>setVariant(i,'halfDozenPrice',x)} /></div><div><NumericField label="سعر الدستة (اختياري)" value={v.dozenPrice} decimal suffix="ج.م" placeholder="بدون سعر" onChange={x=>setVariant(i,'dozenPrice',x)} /></div><div className="rounded-2xl bg-muted/50 p-3 text-xs sm:col-span-3"><b>مثال:</b> وحدة أساسية قطعة، شراء دستة × 12، بيع قطعة × 1. إذا حددت سعر نصف الدستة أو الدستة الكاملة، سيظهر اختيار الوحدة في شاشة البيع تلقائيًا بهذا السعر (شاملًا أي خصم كمية).</div></>:<button type="button" onClick={()=>setShowWholesale(true)} className="text-sm font-bold text-primary sm:col-span-3">+ إضافة سعر جملة (نصف/ربع/دستة)</button>}</div>:<button type="button" onClick={()=>setShowUnits(true)} className="mt-3 text-sm font-bold text-primary">+ وحدة الشراء مختلفة عن وحدة البيع (اختياري — مثال: الشراء بالدستة والبيع بالقطعة)</button>}</div>{showCodes&&<p className="text-[11px] text-muted-foreground">باركود داخلي EAN-13 متوافق؛ الباركود العالمي GS1 يحتاج Company Prefix رسمي.</p>}<div className="grid grid-cols-3 gap-2 sm:gap-3"><div><NumericField label={`${editing?'الرصيد الحالي':'الرصيد الافتتاحي'} (${unitLabel(v.baseUnit)})`} value={v.quantity} min={0} disabled={!!editing} onChange={x=>setVariant(i,'quantity',Math.max(0,Math.floor(x)||0))} /></div><div><NumericField label="حد التنبيه" value={v.minQuantity} min={0} onChange={x=>setVariant(i,'minQuantity',Math.max(0,Math.floor(x)||0))} /></div><div><NumericField label="إعادة الطلب" value={v.reorderQty} min={0} onChange={x=>setVariant(i,'reorderQty',Math.max(0,Math.floor(x)||0))} /></div></div><div className="flex justify-end"><Button type="button" variant="ghost" className="text-destructive" onClick={()=>removeVariant(i)} disabled={(Array.isArray(form.variants)?form.variants:[]).length===1}><Trash2 className="me-1"/> حذف هذا المقاس/اللون</Button></div></div>}</div>)}</div></section></div></div><DialogFooter className="shrink-0 border-t p-3 sm:px-6"><Button variant="outline" className="h-11 flex-1 rounded-2xl" onClick={()=>setOpen(false)}>إلغاء</Button><Button className="h-11 flex-1 rounded-2xl text-base font-black" onClick={save} disabled={createMutation.isPending||updateMutation.isPending}>{editing?'حفظ التعديلات':'حفظ المنتج'}</Button></DialogFooter></div></DialogContent></Dialog>

<BarcodeScannerDialog open={scanVariant!==null} onOpenChange={o=>{if(!o)setScanVariant(null)}} title="مسح باركود الصنف بالكاميرا" hint="وجّه الكاميرا لباركود المصنع — هيتكتب مكانه على طول، وبعدين دوس حفظ التعديلات" successLabel="اتكتب الباركود" onScan={code=>{if(scanVariant===null)return false; playSound('barcode'); suppressToastSoundOnce(); setVariant(scanVariant,'barcode',code); setVariant(scanVariant,'regenerateBarcode',false); toast.success(`اتكتب الباركود ${code} — دوس حفظ التعديلات`); return true}} />
<Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
  <DialogContent className="w-[calc(100vw-1rem)] max-w-xl rounded-3xl p-4 sm:p-6 max-h-[calc(100dvh-1rem)] overflow-y-auto">
    <DialogHeader>
      <DialogTitle className="font-black text-xl">
        التصنيفات والماركات
      </DialogTitle>
      <DialogDescription>
        إدارة التصنيفات والماركات: إضافة، تعديل، وحذف.
      </DialogDescription>
    </DialogHeader>

    <div className="space-y-5">

      {/* ================= التصنيفات ================= */}
      <div className="rounded-2xl border bg-muted/20 p-3 sm:p-4">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h3 className="font-black">التصنيفات</h3>
            <p className="text-xs text-muted-foreground">
              يمكنك إضافة أو تعديل أو حذف أي تصنيف.
            </p>
          </div>
        </div>

        <form
          className="grid grid-cols-[1fr_auto] gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            const name = newCategory.trim()

            if (!name || addCategory.isPending) return

            addCategory.mutate(name)
          }}
        >
          <div className="relative min-w-0">
            <Input
              className="h-11 rounded-2xl pe-11 text-base"
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
              placeholder="مثال: تيشيرتات"
              autoComplete="off"
            />

            {newCategory && (
              <button
                type="button"
                aria-label="مسح اسم التصنيف"
                onClick={() => setNewCategory('')}
                className="absolute start-2 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-xl text-muted-foreground active:scale-95"
              >
                <X className="size-5" />
              </button>
            )}
          </div>

          <Button
            type="submit"
            className="h-11 min-w-14 rounded-2xl px-4 font-black"
            disabled={!newCategory.trim() || addCategory.isPending}
            aria-label="إضافة تصنيف"
          >
            {addCategory.isPending ? '...' : <Plus className="size-5" />}
          </Button>
        </form>

        <div className="mt-4 space-y-2">
          {categories.length === 0 ? (
            <div className="rounded-2xl border border-dashed p-4 text-center text-sm text-muted-foreground">
              لا توجد تصنيفات
            </div>
          ) : (
            categories.map((c) => (
              <CategoryRow
                key={c.id}
                category={c}
                queryClient={qc}
              />
            ))
          )}
        </div>
      </div>

      {/* ================= الماركات ================= */}
      <div className="rounded-2xl border bg-muted/20 p-3 sm:p-4">
        <div className="mb-3">
          <h3 className="font-black">الماركات</h3>
          <p className="text-xs text-muted-foreground">
            يمكنك إضافة أو تعديل أو حذف أي ماركة.
          </p>
        </div>

        <form
          className="grid grid-cols-[1fr_auto] gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            const name = newBrand.trim()

            if (!name || addBrand.isPending) return

            addBrand.mutate(name)
          }}
        >
          <div className="relative min-w-0">
            <Input
              className="h-11 rounded-2xl pe-11 text-base"
              value={newBrand}
              onChange={(e) => setNewBrand(e.target.value)}
              placeholder="مثال: Nike"
              autoComplete="off"
            />

            {newBrand && (
              <button
                type="button"
                aria-label="مسح اسم الماركة"
                onClick={() => setNewBrand('')}
                className="absolute start-2 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-xl text-muted-foreground active:scale-95"
              >
                <X className="size-5" />
              </button>
            )}
          </div>

          <Button
            type="submit"
            className="h-11 min-w-14 rounded-2xl px-4 font-black"
            disabled={!newBrand.trim() || addBrand.isPending}
            aria-label="إضافة ماركة"
          >
            {addBrand.isPending ? '...' : <Plus className="size-5" />}
          </Button>
        </form>

        <div className="mt-4 space-y-2">
          {brands.length === 0 ? (
            <div className="rounded-2xl border border-dashed p-4 text-center text-sm text-muted-foreground">
              لا توجد ماركات
            </div>
          ) : (
            brands.map((b) => (
              <BrandRow
                key={b.id}
                brand={b}
                queryClient={qc}
              />
            ))
          )}
        </div>
      </div>

    </div>
  </DialogContent>
</Dialog>
  </div>
}
