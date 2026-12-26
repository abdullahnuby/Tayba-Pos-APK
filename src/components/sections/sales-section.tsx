'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getDeviceConfig } from '@/lib/device-config'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { NUMERIC_PAD_CLOSED_EVENT, openNumericPad } from '@/components/numeric-pad'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Banknote,
  Barcode,
  LockKeyhole,
  Square,
  CheckCircle2,
  History,
  Pause,
  Play,
  Plus,
  ReceiptText,
  LogOut,
  Search,
  Trash2,
  UserPlus,
  Mic,
  MessageCircleQuestion,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  formatDateTime,
  formatEGP,
  saleStatusBadgeVariant,
  saleStatusLabel,
} from '@/lib/format'
import { useAppStore } from '@/lib/store'
import { SalesDialogs } from './sales/SalesDialogs'
import { ShiftDialogs } from './sales/ShiftDialogs'
import { UnitPickerDialog } from './sales/UnitPickerDialog'
import { VariantPickerDialog } from './sales/VariantPickerDialog'
import { CheckoutDialog, type CheckoutPayment } from './sales/CheckoutDialog'
import { QuickCustomerDialog } from './sales/QuickCustomerDialog'
import { ManagerApprovalDialog } from './sales/ManagerApprovalDialog'
import { ProductsPane } from './sales/ProductsPane'
import { CartPanel } from './sales/CartPanel'
import { BarcodeScannerDialog } from './sales/BarcodeScannerDialog'
import { VoiceSearchDialog } from './sales/VoiceSearchDialog'
import { CustomerAskedDialog } from './sales/CustomerAskedDialog'
import type { ApiError, CartItem, Customer, PaymentMethod, Product, Sale, SessionUser, Variant } from './sales/sales-types'
import { attemptCheckout } from '@/lib/offline/checkout-offline'
import { findAllByBarcodeCode, normalizeBarcodeCode } from '@/lib/barcode-scan'
import { playSound, suppressToastSoundOnce } from '@/lib/sounds'
import { getSelectedBranchId } from '@/components/sellable/use-branches'
import { stableIdempotencyKey } from '@/lib/idempotency'
import { catalogCache, enqueueOfflineSale } from '@/components/sellable/offline-runtime'
import { loadOfflineShift, saveOfflineShift } from '@/lib/offline/session'
import { cartDraftKey, loadCartDraft, saveCartDraft } from '@/lib/offline/cart-draft'

function normalizePaymentMethod(value: string | null | undefined, fallback: PaymentMethod): PaymentMethod {
  return value === 'cash' || value === 'card' || value === 'transfer' || value === 'credit' ? value : fallback
}

function money(v: number) {
  return `${formatEGP(v)} ج.م`
}

export function SalesSection({ user, onLogout }: { user: SessionUser; onLogout: () => void }) {
  const qc = useQueryClient()
  const setSection = useAppStore(s => s.setSection)

  const barcodeRef = useRef<HTMLInputElement>(null)

  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [scannerOpen, setScannerOpen] = useState(false)
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [askedOpen, setAskedOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!searchOpen) return
    const id = window.setTimeout(() => searchInputRef.current?.focus(), 0)
    return () => window.clearTimeout(id)
  }, [searchOpen])
  const [category, setCategory] = useState('all')
  const [cart, setCart] = useState<CartItem[]>([])

  const [unitPickerFor, setUnitPickerFor] = useState<{ v: Variant; productName: string } | null>(null)
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null)

  const [customerId, setCustomerId] = useState('')
  // Cashier customer lookup is search-only on the server (no bulk list),
  // so remember the picked customer for the cart/checkout labels.
  const [pickedCustomer, setPickedCustomer] = useState<Customer | null>(null)
  const [customerPickerOpen, setCustomerPickerOpen] = useState(false)
  const [customerSearch, setCustomerSearch] = useState('')
  const [customerDialog, setCustomerDialog] = useState(false)
  const [customerForm, setCustomerForm] = useState({ name: '', phone: '', marketingConsent: false })

  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash')
  const [paid, setPaid] = useState(0)
  const [discount, setDiscount] = useState(0)

  const [checkout, setCheckout] = useState(false)
  const [historical, setHistorical] = useState(false)
  const [saleDate, setSaleDate] = useState(new Date().toISOString().slice(0, 10))

  const [historyOpen, setHistoryOpen] = useState(false)
  const [viewing, setViewing] = useState<Sale | null>(null)
  const [printing, setPrinting] = useState<Sale | null>(null)

  const [managerDialog, setManagerDialog] = useState(false)
  const [managerUsername, setManagerUsername] = useState('')
  const [managerPin, setManagerPin] = useState('')

  /**
   * IMPORTANT:
   * This stores the complete sale payload that was rejected
   * because manager approval is required.
   * It must NOT be used by customer creation.
   */
  const [pendingSalePayload, setPendingSalePayload] = useState<Record<string, unknown> | null>(null)
  const [resumedDraftId, setResumedDraftId] = useState<string | null>(null)
  const [cartIdemKey, setCartIdemKey] = useState<string>(() => crypto.randomUUID())

  // Cart draft survives navigation/refresh, scoped to org+user+branch so
  // a shared device never hands one cashier's cart to the next.
  const [selectedBranchId, setSelectedBranchIdState] = useState(() => getSelectedBranchId())
  useEffect(() => {
    const onBranch = (event: Event) => setSelectedBranchIdState((event as CustomEvent<string>).detail || '')
    window.addEventListener('kayan-selected-branch-changed', onBranch)
    return () => window.removeEventListener('kayan-selected-branch-changed', onBranch)
  }, [])
  const draftScope = {
    organizationId: user.organizationId ?? user.organization_id ?? null,
    userId: user.id,
    branchId: (user.role !== 'cashier' && selectedBranchId)
      || user.branchId || user.branch_id || null,
  }
  const draftScopeKey = cartDraftKey(draftScope)
  const skipNextCartSaveRef = useRef(true)
  useEffect(() => {
    const draft = loadCartDraft(draftScope)
    skipNextCartSaveRef.current = true
    setCart(draft?.cart ?? [])
    setDiscount(draft?.discount ?? 0)
    setCustomerId(draft?.customerId ?? '')
    setPickedCustomer(draft?.pickedCustomer
      ? { id: draft.pickedCustomer.id, name: draft.pickedCustomer.name, phone: draft.pickedCustomer.phone ?? null }
      : null)
    setResumedDraftId(draft?.resumedDraftId ?? null)
    setCartIdemKey(draft?.cartIdemKey || crypto.randomUUID())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftScopeKey])
  useEffect(() => {
    if (skipNextCartSaveRef.current) { skipNextCartSaveRef.current = false; return }
    saveCartDraft(draftScope, {
      cart, discount, customerId,
      pickedCustomer: pickedCustomer
        ? { id: pickedCustomer.id, name: pickedCustomer.name, phone: pickedCustomer.phone ?? null }
        : null,
      cartIdemKey, resumedDraftId,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftScopeKey, cart, discount, customerId, pickedCustomer, cartIdemKey, resumedDraftId])


  interface OpenShift {
  id: string
  userId: string
  status: string
  openingFloat: number
  cashSales: number
  cardSales: number
  transferSales: number
  creditSales: number
  invoiceCount: number
  cashRefunds: number
  customerCash: number
  expectedCash: number
  totalSales: number
  openedAt?: string
  closedAt?: string | null
}

const { data: shiftData, isLoading: shiftLoading } = useQuery<{
  items: OpenShift[]; lastKeepFloat?: number | null
}>({
    queryKey: ['register-sessions'],
    queryFn: async () => {
      // Shift snapshot is scoped to the branch being sold in (the
      // manager's selected branch), not the home branch: the register
      // query above is branch-scoped by the fetch wrapper.
      const scope = {
        organizationId: user.organizationId ?? user.organization_id ?? null,
        userId: user.id,
        branchId: draftScope.branchId,
      }
      try {
        const r = await fetch('/api/register-sessions')
        if (!r.ok) throw new Error('register')
        const data = await r.json()
        const mine = (data.items ?? []).find((x: OpenShift) => x.status === 'open' && x.userId === user.id)
        saveOfflineShift(mine ?? null, scope)
        return data
      } catch {
        // Offline reopen: the last known open shift keeps selling possible;
        // queued sales carry its id and the server verifies on sync.
        const cached = loadOfflineShift(scope)
        if (cached) return { items: [cached as unknown as OpenShift] }
        throw new Error('register')
      }
    },
    refetchInterval: 30000,
  })

  const openShift = shiftData?.items?.find(x => x.status === 'open' && x.userId === user.id)

  type ShiftReport = { invoiceCount:number; cashSales:number; cardSales:number; transferSales:number; creditSales:number; customerCash:number; cashRefunds:number; openingFloat:number; expectedCash:number; closingFloat:number; difference:number; totalSales:number; cashIn?:number; cashOut?:number; otherCashNet?:number; expenses?:number; openedAt?:string; closedAt:string }
  const [shiftOpenDialog,setShiftOpenDialog]=useState(false)
  const [shiftCloseDialog,setShiftCloseDialog]=useState(false)
  const [shiftReport,setShiftReport]=useState<ShiftReport|null>(null)
  const [shiftPin,setShiftPin]=useState('')
  const [openingFloat,setOpeningFloat]=useState(0)
  const [closingFloat,setClosingFloat]=useState(0)
  const [keepFloat,setKeepFloat]=useState(0)
  const [shiftNotes,setShiftNotes]=useState('')
  const openShiftMutation=useMutation({mutationFn:async()=>{const r=await fetch('/api/register-sessions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({openingFloat,pin:shiftPin,notes:shiftNotes})});const j=await r.json();if(!r.ok)throw new Error(j.error||'فشل فتح الوردية');return j},onSuccess:()=>{qc.invalidateQueries({queryKey:['register-sessions']});setShiftOpenDialog(false);setShiftPin('');setShiftNotes('');toast.success('تم فتح الوردية — يمكنك بدء البيع')},onError:(e:Error)=>toast.error(e.message)})
  const closeShiftMutation=useMutation({mutationFn:async()=>{if(!openShift)throw new Error('لا توجد وردية مفتوحة');const r=await fetch('/api/register-sessions',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId:openShift.id,closingFloat,keepFloat,pin:shiftPin,notes:shiftNotes})});const j=await r.json();if(!r.ok)throw new Error(j.error||'فشل إغلاق الوردية');return j},onSuccess:(j)=>{qc.invalidateQueries({queryKey:['register-sessions']});setShiftPin('');setShiftNotes('');setShiftCloseDialog(false);setShiftReport(j.report||null);toast.success('تم إغلاق الوردية بنجاح')},onError:(e:Error)=>toast.error(e.message)})

  const productsQuery = useQuery<{ items: Product[]; total: number }>({
    queryKey: ['pos-products'],
    queryFn: async () => {
      try {
        const { fetchAllPages } = await import('@/lib/pagination')
        return await fetchAllPages<Product>('/api/products?fields=light', { pageSize: 500 })
      } catch (error) {
        // Offline: sell from the scoped catalog cache (prices/stock as of
        // last prime). Another shop's cache is never returned here.
        const snap = catalogCache.load({ allowStale: true })
        if (!snap) throw error
        const items: Product[] = snap.products.map(p => ({
          id: p.id,
          name: p.name,
          category: p.categoryId ? { id: p.categoryId, name: p.categoryName || '' } : null,
          variants: p.variants.map(v => ({
            id: v.id, sku: v.sku, barcode: v.barcode, size: v.size, color: v.color,
            // Cache stores per-piece price; POS prices by sale unit.
            sellPrice: v.sellPrice * (v.saleUnitFactor || 1),
            saleUnit: v.saleUnit ?? null,
            saleUnitFactor: v.saleUnitFactor || 1,
            quarterDozenPrice: v.quarterDozenPrice ?? null,
            halfDozenPrice: v.halfDozenPrice ?? null,
            dozenPrice: v.dozenPrice ?? null,
            quantity: v.quantity,
            product: { id: p.id, name: p.name },
          })),
        }))
        return { items, total: items.length }
      }
    },
    staleTime: 30000,
  })

  // POS never bulk-loads the customer base (it was the cold-load killer:
  // every customer with spend aggregates on till open). All roles search
  // the server by name/phone; the picked customer is remembered locally.
  const customerQueryText = customerSearch.trim()
  const customersQuery = useQuery<{ items: Customer[]; total: number }>({
    queryKey: ['customers', 'pos-search', customerQueryText],
    queryFn: async () => {
      const r = await fetch(`/api/customers?q=${encodeURIComponent(customerQueryText)}&pageSize=20`)
      if (!r.ok) throw new Error('customers')
      const j = await r.json()
      const items = Array.isArray(j) ? j : (j.items ?? [])
      return { items, total: items.length }
    },
    enabled: customerQueryText.length >= 2,
    staleTime: 30000,
  })

  const deviceSettings = useQuery<Record<string, string>>({
    queryKey: ['device-settings'],
    queryFn: async () => {
      try {
        const r = await fetch('/api/store-settings')
        if (!r.ok) throw new Error('settings')
        return await r.json()
      } catch {
        // Offline: VAT terms primed with the catalog cache, so the total
        // shown/charged offline matches what sync applies later.
        const tax = catalogCache.load({ allowStale: true })?.tax
        if (tax) {
          return {
            vatEnabled: tax.rate > 0 ? 'true' : 'false',
            vatRate: String(tax.rate),
            vatInclusive: String(tax.inclusive),
          }
        }
        return {}
      }
    },
    staleTime: 60000,
  })

  async function openConfiguredCashDrawer(payment: PaymentMethod) {
    if (payment !== 'cash') return
    const api = typeof window !== 'undefined' ? window.taybaDevices : undefined
    if (!api) return
    let printer = ''
    printer = getDeviceConfig(deviceSettings.data?.deviceConfig).drawerPrinter
    if (!printer) return
    try { await api.openDrawer(printer) } catch (error) { toast.error(error instanceof Error ? `تعذر فتح درج النقدية: ${error.message}` : 'تعذر فتح درج النقدية') }
  }

  const salesQuery = useQuery<{ items: Sale[] }>({
    queryKey: ['sales'],
    queryFn: async () => {
      const r = await fetch('/api/sales?pageSize=100')
      if (!r.ok) throw new Error('sales')
      return r.json()
    },
  })

  const products = (Array.isArray(productsQuery.data?.items) ? productsQuery.data.items : []).map(p => ({
    ...p,
    variants: Array.isArray(p.variants) ? p.variants : [],
  }))

  const customers: Customer[] = Array.isArray(customersQuery.data?.items)
    ? customersQuery.data.items
    : []

  const sales = (Array.isArray(salesQuery.data?.items) ? salesQuery.data.items : []).map(s => ({
    ...s,
    items: Array.isArray(s.items) ? s.items : [],
  }))

  const categoryCounts = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number }>()
    for (const p of products) {
      const id = p.category?.id || 'none'
      const name = p.category?.name || 'بدون تصنيف'
      const cur = map.get(id)
      if (cur) cur.count += 1
      else map.set(id, { id, name, count: 1 })
    }
    return Array.from(map.values())
  }, [products])

  const categories = useMemo(
    () => [{ id: 'all', name: 'الكل', count: products.length }, ...categoryCounts],
    [products, categoryCounts]
  )

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    return products
      .filter(
        p =>
          (category === 'all' || (p.category?.id || 'none') === category) &&
          (!q ||
            p.name.toLowerCase().includes(q) ||
            p.variants.some(v => v.sku.toLowerCase().includes(q) || (v.barcode || '').includes(q)))
      )
      .slice(0, 200)
  }, [products, search, category])


  const selectedCustomer = customers.find(c => c.id === customerId)
    || (pickedCustomer && pickedCustomer.id === customerId ? pickedCustomer : undefined)
  const pickCustomer = (id: string) => {
    setCustomerId(id)
    setPickedCustomer(customers.find(c => c.id === id) || null)
  }
  const visibleCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase()
    if (!q) return customers
    return customers.filter(c => c.name.toLowerCase().includes(q) || String(c.phone || '').includes(q))
  }, [customers, customerSearch])

  // Money is calculated in integer cents, exactly like the local API.
  // This prevents a displayed 1,050.00 from being rejected as 1,049.99/1,050.01
  // because of floating-point arithmetic or pack-price division.
  const subtotalCents = cart.reduce((sum, item) => sum + Math.round((Number(item.price) || 0) * 100) * item.quantity, 0)
  const discountCents = Math.max(0, Math.round((Number(discount) || 0) * 100))
  const netCents = Math.max(0, subtotalCents - discountCents)
  // Mirror the server tax rule exactly: inclusive prices already contain
  // VAT (extract for display), exclusive prices get it added on top.
  const vatEnabled = String(deviceSettings.data?.vatEnabled) === 'true'
  const vatRate = vatEnabled ? Math.max(0, Number(deviceSettings.data?.vatRate) || 0) : 0
  const vatInclusive = String(deviceSettings.data?.vatInclusive) === 'true'
  const taxCents = vatRate > 0
    ? (vatInclusive
        ? netCents - Math.round(netCents / (1 + vatRate / 100))
        : Math.round(netCents * vatRate / 100))
    : 0
  const totalCents = vatInclusive ? netCents : netCents + taxCents
  const subtotal = subtotalCents / 100
  const total = totalCents / 100

  /**
   * Customer creation.
   * Manager approval must NEVER be triggered here.
   * Manager approval belongs to sales only.
   */
  const saveCustomer = useMutation<Customer, Error, { name: string; phone: string; marketingConsent?: boolean }>({
    mutationFn: async data => {
      const r = await fetch('/api/customers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'تعذر إضافة العميل')
      return j
    },
    onSuccess: c => {
      qc.invalidateQueries({ queryKey: ['customers'] })
      setCustomerId(c.id)
      setPickedCustomer(c)
      setCustomerDialog(false)
      setCustomerForm({ name: '', phone: '', marketingConsent: false })
      toast.success(c.duplicate ? 'الرقم مسجل قبل كده — اخترنا العميل الموجود' : 'تمت إضافة العميل')
    },
    onError: e => {
      toast.error(e.message)
    },
  })

  /**
   * Sale mutation.
   * This is where manager approval is handled.
   */
  type SaveSaleResult = { kind: 'online'; sale: Sale } | { kind: 'queued'; deduped: boolean }
  const saveSale = useMutation<SaveSaleResult, ApiError, Record<string, unknown>>({
    mutationFn: async payload => {
      // Completed checkout falls back to the offline queue (same
      // idempotency key) ONLY on network/5xx failure in server mode.
      // Definitive server answers (validation, manager approval, stock,
      // auth, subscription) surface here exactly as before, and drafts /
      // local mode never queue. See lib/offline/checkout-offline.ts.
      const outcome = await attemptCheckout<Sale>(
        payload,
        {
          serverMode: import.meta.env.VITE_API_MODE === 'server',
          role: user.role,
          online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
        },
        { enqueue: enqueueOfflineSale },
      )
      if (outcome.kind === 'error') {
        const error = new Error(outcome.message) as ApiError
        error.needsManagerApproval = Boolean(outcome.needsManagerApproval)
        throw error
      }
      return outcome.kind === 'queued'
        ? { kind: 'queued', deduped: outcome.deduped }
        : { kind: 'online', sale: outcome.sale }
    },
    onSuccess: (result, variables) => {
      qc.invalidateQueries({ queryKey: ['sales'] })
      qc.invalidateQueries({ queryKey: ['pos-products'] })
      qc.invalidateQueries({ queryKey: ['register-sessions'] })

      setCheckout(false)
      setPendingSalePayload(null)

      if (result.kind === 'queued') {
        // Explicit offline confirmation: saved on this device, will sync
        // by itself, must not be rung up again. No invoice number or
        // printout yet — the server has not confirmed this sale.
        void openConfiguredCashDrawer(
          Array.isArray(variables.payments) && (variables.payments as CheckoutPayment[]).some(p => p.method === 'cash' && p.amount > 0)
            ? 'cash'
            : normalizePaymentMethod(String(variables.paymentMethod || ''), 'credit'),
        )
        resetSale()
        toast.warning(
          result.deduped
            ? 'الفاتورة دي محفوظة أصلًا في طابور الأوفلاين بنفس المفتاح — ما اتكررتش، وهتتزامن أول ما النت يرجع'
            : 'النت قطع — اتحفظت الفاتورة أوفلاين على الجهاز وهتتزامن تلقائيًا أول ما الاتصال يرجع. ما تعيدش بيعها تاني',
          { duration: 10000 },
        )
        return
      }

      const sale = result.sale
      if (sale.status === 'draft') {
        resetSale()
        toast.success(`تم تعليق الفاتورة ${sale.invoiceNo}`)
      } else {
        setPrinting(sale)
        void openConfiguredCashDrawer(normalizePaymentMethod(sale.paymentMethod, paymentMethod))
        resetSale()
        playSound('cash'); suppressToastSoundOnce()
        toast.success(`تمت الفاتورة ${sale.invoiceNo}`)
      }
    },
    onError: e => {
      if (
        e.needsManagerApproval ||
        e.message.includes('يحتاج موافقة المدير') ||
        e.message.includes('خارج حدود الكاشير') ||
        e.message.includes('موافقة المدير')
      ) {
        /**
         * IMPORTANT:
         * The rejected payload must already be stored by submit().
         * This mutation only opens the dialog.
         */
        setManagerDialog(true)
        return
      }
      toast.error(e.message)
    },
  })

  const anyDialogOpen = scannerOpen || checkout || managerDialog || Boolean(unitPickerFor)
    || Boolean(selectedProduct) || historyOpen || Boolean(viewing) || Boolean(printing)
    || customerPickerOpen || customerDialog || voiceOpen || askedOpen
    || shiftOpenDialog || shiftCloseDialog || Boolean(shiftReport) || searchOpen
  const anyDialogOpenRef = useRef(false)
  anyDialogOpenRef.current = anyDialogOpen
  useEffect(() => {
    if (anyDialogOpen) return
    const timer = window.setTimeout(() => barcodeRef.current?.focus(), 80)
    return () => window.clearTimeout(timer)
  }, [anyDialogOpen])
  useEffect(() => {
    const reclaim = () => {
      if (!anyDialogOpenRef.current) window.setTimeout(() => barcodeRef.current?.focus(), 30)
    }
    window.addEventListener(NUMERIC_PAD_CLOSED_EVENT, reclaim)
    return () => window.removeEventListener(NUMERIC_PAD_CLOSED_EVENT, reclaim)
  }, [])

  function resetSale() {
    setCart([])
    setResumedDraftId(null)
    setCartIdemKey(crypto.randomUUID())
    setCustomerId('')
    setCustomerPickerOpen(false)
    setCustomerSearch('')
    setPaymentMethod('cash')
    setPaid(0)
    setDiscount(0)
    setHistorical(false)
    setSaleDate(new Date().toISOString().slice(0, 10))
    setSearch('')
    setTimeout(() => {
      barcodeRef.current?.focus()
    }, 100)
  }

  function hasPackPricing(v: Variant) {
    return (v.quarterDozenPrice ?? 0) > 0 || (v.halfDozenPrice ?? 0) > 0 || (v.dozenPrice ?? 0) > 0
  }

  function openQuantityPad(
    v: Variant,
    productName: string,
    pack?: { factor: number; price: number; unit: string; label: string },
  ) {
    const factor = pack?.factor ?? (Number(v.saleUnitFactor) || 1)
    const unitLabel = pack?.label || (v.saleUnit && v.saleUnit !== 'piece' ? v.saleUnit : 'قطعة')
    const inCartPieces = cart.filter(i => i.variantId === v.id).reduce((sum, i) => sum + i.quantity * i.factor, 0)
    const maxQty = Math.floor((v.quantity - inCartPieces) / factor)

    if (maxQty < 1) return toast.error('لا يوجد مخزون كافٍ لهذه الوحدة')

    setUnitPickerFor(null)
    openNumericPad({
      value: '1',
      title: `كمية ${productName}${pack?.label ? ` — ${pack.label}` : ''}`,
      min: 1,
      max: maxQty,
      decimal: false,
      maxLength: String(maxQty).length,
      onCommit: value => {
        const quantity = Math.floor(Number(value) || 0)
        if (quantity < 1) return
        addVariant(v, productName, pack, quantity)
      },
    })
  }

  function chooseProduct(p: Product) {
    const available = p.variants.filter(v => v.quantity > 0)
    if (!available.length) return toast.error('الصنف غير متوفر')

    // Single in-stock option: no real choice to make, skip straight to quantity/unit.
    if (available.length === 1) {
      const v = available[0]
      // Pack-priced variants open the unit picker first (old behavior);
      // plain piece variants add one immediately.
      if (hasPackPricing(v)) { setUnitPickerFor({ v, productName: p.name }); return }
      addVariant(v, p.name)
      return
    }

    // More than one size/color in stock: the cashier must pick which one —
    // never silently substitute a different size/color than what's being sold.
    setSelectedProduct(p)
  }

  function handlePickVariant(v: Variant, productName: string) {
    if (v.quantity <= 0) return toast.error('الصنف غير متوفر')
    setSelectedProduct(null)
    if (hasPackPricing(v)) { setUnitPickerFor({ v, productName }); return }
    addVariant(v, productName)
  }

  function addVariant(
    v: Variant,
    productName = v.product.name,
    pack?: { factor: number; price: number; unit: string; label: string },
    requestedQuantity = 1,
  ): boolean {
    if (v.quantity <= 0) { toast.error('الصنف غير متوفر'); return false }

    const factor = pack?.factor ?? (Number(v.saleUnitFactor) || 1)
    const unit = pack?.unit ?? (v.saleUnit || 'piece')
    const price = pack?.price ?? v.sellPrice
    const quantity = Math.max(1, Math.floor(Number(requestedQuantity) || 1))

    // Stock is shared across units: piece + half-dozen + dozen lines of the
    // same variant must not add up past what is on the shelf.
    const inCartPieces = cart.filter(i => i.variantId === v.id).reduce((sum, i) => sum + i.quantity * i.factor, 0)
    if (inCartPieces + quantity * factor > v.quantity) {
      toast.error(`المخزون ${v.quantity} قطعة والسلة فيها ${inCartPieces} — لا يوجد مخزون كافٍ`)
      return false
    }

    setCart(prev => {
      const found = prev.find(i => i.variantId === v.id && i.unit === unit)
      if (found) {
        return prev.map(i => (i === found ? { ...i, quantity: i.quantity + quantity } : i))
      }

      return [
        ...prev,
        {
          variantId: v.id,
          name: productName,
          sku: v.sku,
          size: v.size,
          color: v.color,
          price,
          quantity,
          max: v.quantity,
          unit,
          factor,
          packLabel: pack?.label,
        },
      ]
    })

    playSound('add')
    setUnitPickerFor(null)
    setSearch('')
    if (!scannerOpen) {
      setTimeout(() => barcodeRef.current?.focus(), 50)
    }
    return true
  }

  // Cart rows are targeted by their own stable identity (variantId+unit),
  // never by array position. A tap's pointerup/click can land a few dozen
  // milliseconds apart on Android WebView; if the list has already
  // reflowed in between (because an earlier tap removed a row above it),
  // an index-based lookup silently hits whatever row slid into that old
  // position — which is exactly what caused deleting one item to also
  // wipe out the ones after it. Keying by identity makes every action
  // hit the row it was actually meant for, no matter what shifted.
  function lineKey(x: { variantId: string; unit: string }) { return `${x.variantId}::${x.unit}` }

  function changeQty(key: string, delta: number) {
    setCart(c =>
      c.map(x => {
        if (lineKey(x) !== key) return x
        const otherPieces = c
          .filter(other => other.variantId === x.variantId && lineKey(other) !== key)
          .reduce((sum, other) => sum + other.quantity * other.factor, 0)
        const maxQty = Math.max(1, Math.floor((x.max - otherPieces) / x.factor))
        return { ...x, quantity: Math.max(1, Math.min(maxQty, x.quantity + delta)) }
      })
    )
  }

  function removeItem(key: string) {
    playSound('remove')
    setCart(c => c.filter(x => lineKey(x) !== key))
  }

  function pickVoice(v: Variant, name: string, qty: number, unit: string) {
    if (unit !== 'piece') {
      const pack = unit === 'dozen' ? {factor:12,price:v.dozenPrice||v.sellPrice*12,unit:'dozen',label:'دستة'}
        : unit === 'half' ? {factor:6,price:v.halfDozenPrice||v.sellPrice*6,unit:'half_dozen',label:'نصف دستة'}
        : {factor:3,price:v.quarterDozenPrice||v.sellPrice*3,unit:'quarter_dozen',label:'ربع دستة'}
      addVariant(v, name, pack, qty); return
    }
    if (hasPackPricing(v) && qty === 1) { setUnitPickerFor({v,productName:name}); return }
    addVariant(v, name, undefined, qty)
  }
  function scanBarcode(code: string): boolean {
    const normalized = normalizeBarcodeCode(code)
    if (!normalized) return false

    const flat = products.flatMap(p => p.variants.map(v => ({ v, name: p.name })))
    const matches = findAllByBarcodeCode(flat, normalized, x => x.v.barcode, x => x.v.sku)
    const found = matches[0]

    if (!found) {
      playSound('scanError'); suppressToastSoundOnce()
      toast.error(`اتقرأ الباركود ${normalized} بس مش موجود في المنتجات`)
      return false
    }
    if (matches.length > 1) {
      playSound('barcode')
      // Shared factory barcode: the cashier picks the size in hand.
      setSelectedProduct({
        id: 'shared-barcode', name: `${found.name} — اختر المقاس`,
        variants: matches.map(m => ({ ...m.v, product: { id: 'shared-barcode', name: m.name } })),
      } as Product)
      return true
    }
    // A scan is a piece in hand: add the default unit immediately instead
    // of opening the unit picker after every label. Dozens are still one
    // tap away on the product card.
    playSound('barcode')
    return addVariant(found.v, found.name)
  }

  function roundMoney(value: number) {
    return Math.round((Number(value) || 0) * 100 + Number.EPSILON) / 100
  }

  function moneyCents(value: number) {
    return Math.round((Number(value) || 0) * 100)
  }

  function buildSalePayload(status: 'completed' | 'draft', payments: CheckoutPayment[] = []): Record<string, unknown> {
    const allocations = status === 'draft'
      ? []
      : payments.filter(payment => payment.amount > 0).map(payment => ({ method: payment.method, amount: roundMoney(payment.amount) }))
    const safePaid = roundMoney(allocations.reduce((sum, payment) => sum + payment.amount, 0))
    const primary = [...allocations].sort((a, b) => b.amount - a.amount)[0]?.method

    const branchId = (user.role !== 'cashier' && getSelectedBranchId())
      || user.branchId || user.branch_id || undefined
    const payload: Record<string, unknown> = {
      registerSessionId: openShift?.id || undefined,
      branchId: branchId && /^[0-9a-f-]{36}$/i.test(branchId) ? branchId : undefined,
      customerId: customerId || undefined,
      date: status === 'completed' && historical && user.role !== 'cashier' ? saleDate : undefined,
      discount: roundMoney(discount),
      // Explicit even when 0: queued offline, "absent" meant sync fell
      // back to shop VAT and added it over the paid total.
      taxRate: vatRate,
      taxInclusive: vatInclusive,
      paid: safePaid,
      payments: allocations,
      paymentMethod: status === 'draft' ? 'cash' : (primary || 'credit'),
      status,
      items: cart.map(i => ({
        variantId: i.variantId,
        quantity: i.quantity * i.factor,
        unitPrice: roundMoney(i.price / i.factor),
        unit: i.unit,
        factor: i.factor,
        // Send the exact line amount as integer cents. This is critical when
        // the same variant is sold once as a half-dozen and once as a dozen:
        // both can have the same rounded per-piece price, but their line
        // totals must remain independent.
        lineTotalCents: Math.max(0, Math.round(i.price * i.quantity * 100)),
        lineTotal: roundMoney(i.price * i.quantity),
      })),
      resumeDraftId: resumedDraftId || undefined,
    }
    // Same cart + same payload retries with the same key (no duplicate
    // invoice after a network failure); editing the cart changes the key.
    payload.idempotencyKey = stableIdempotencyKey(`${user.id}-${status}`, cartIdemKey, payload)
    return payload
  }

  function holdSale() {
    if (!cart.length) return toast.error('أضف صنفًا أولًا')
    const payload = buildSalePayload('draft')
    setPendingSalePayload(null)
    saveSale.mutate(payload)
  }

  async function resumeDraft(s: Sale) {
    try {
      const r = await fetch(`/api/sales/${s.id}`)
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'تعذر تحميل الفاتورة')

      const next: CartItem[] = (j.items || []).map((item: any) => {
        const variantId = item.variant_id || item.variantId
        const v = products.flatMap(p => p.variants).find(x => x.id === variantId)
        // A held dozen resumes as a dozen: quantity in packs and the exact
        // pack price from the stored line total — never 12 pieces repriced
        // at the piece price.
        let factor = Math.max(1, Math.trunc(Number(item.factor ?? item.unit_factor) || 1))
        const pieces = Number(item.quantity || 0)
        // Drafts held before unit/factor were stored: infer the pack from
        // an exact pack-price line total so they resume at the pack price.
        if (factor === 1 && v && pieces > 1) {
          const pack = ([[12, v.dozenPrice], [6, v.halfDozenPrice], [3, v.quarterDozenPrice]] as const)
            .find(([f, price]) => price && pieces % f === 0
              && Math.abs(Number(item.total) - Number(price) * (pieces / f)) < 0.01
              && Math.abs(Number(price) - Number(v.sellPrice) * f) > 0.01)
          if (pack) factor = pack[0]
        }
        const packs = factor > 1 && pieces % factor === 0 ? pieces / factor : pieces
        const lineTotal = Number(item.total)
        const packPrice = Number.isFinite(lineTotal) && packs > 0
          ? Math.round((lineTotal / packs) * 100) / 100
          : Number(item.unit_price ?? item.unitPrice ?? v?.sellPrice ?? 0) * factor
        const unit = item.unit && item.unit !== 'piece' ? item.unit
          : factor === 12 ? 'dozen' : factor === 6 ? 'half_dozen'
            : factor === 3 ? 'quarter_dozen' : (item.unit || 'piece')
        return {
          variantId,
          name: item.product_name || item.variant?.product?.name || v?.product?.name || 'صنف',
          sku: item.sku || v?.sku || '',
          size: item.size ?? v?.size ?? null,
          color: item.color ?? v?.color ?? null,
          price: packPrice,
          quantity: packs,
          max: Number(v?.quantity ?? 0),
          unit,
          factor,
          packLabel: factor === 12 ? 'دستة' : factor === 6 ? 'نصف دستة' : factor === 3 ? 'ربع دستة' : undefined,
        }
      })

      setCart(next)
      setResumedDraftId(s.id)
      setCartIdemKey(crypto.randomUUID())
      setCustomerId(j.customerId || j.customer_id || '')
      setDiscount(Number(j.discount || 0))
      setPaymentMethod('cash')
      setPaid(0)
      setViewing(null)
      setHistoryOpen(false)

      toast.success(`تم استئناف الفاتورة ${s.invoiceNo}`)
    } catch (e: any) {
      toast.error(e?.message || 'تعذر الاستئناف')
    }
  }

  /**
   * Re-submit the EXACT rejected sale payload after manager approval.
   */
  function approveAndRetry() {
    if (!pendingSalePayload) {
      toast.error('لا توجد فاتورة معلقة للموافقة')
      return
    }

    if (!managerUsername.trim() || !/^\d{4}$|^\d{6}$/.test(managerPin)) {
      toast.error('أدخل اسم المدير وPIN المدير (6 أرقام سحابي / 4 محلي)')
      return
    }

    const approvedPayload = {
      ...pendingSalePayload,
      managerApproved: true,
      managerUsername: managerUsername.trim(),
      managerPin,
    }

    setManagerDialog(false)
    setManagerUsername('')
    setManagerPin('')

    saveSale.mutate(approvedPayload)
  }

  function submit(payments: CheckoutPayment[]) {
    if (!openShift?.id) return toast.error('لا يمكن إنشاء فاتورة قبل فتح وردية. افتح الوردية ثم أعد المحاولة.')
    if (!cart.length) return toast.error('أضف صنفًا أولًا')
    if (discount > subtotal) return toast.error('الخصم أكبر من الإجمالي')

    const paidCents = payments.reduce((sum, payment) => sum + moneyCents(payment.amount), 0)
    const nonCashCents = payments.filter(payment => payment.method !== 'cash')
      .reduce((sum, payment) => sum + moneyCents(payment.amount), 0)
    if (nonCashCents > totalCents) return toast.error('البطاقة/التحويل أكبر من إجمالي الفاتورة')
    const keptCents = Math.min(paidCents, totalCents)
    if (keptCents < totalCents && !customerId) {
      return toast.error('الدفع الجزئي/الآجل يحتاج اختيار عميل عشان المتبقي يتسجل عليه')
    }

    const payload = buildSalePayload('completed', payments)

    /**
     * CRITICAL:
     * Save the payload BEFORE calling the API.
     * If the API returns needsManagerApproval, the exact same
     * payload will be retried after manager authorization.
     */
    setPendingSalePayload(payload)
    saveSale.mutate(payload)
  }

  function receiptText(s: Sale) {
    const lines = [deviceSettings.data?.storeName || 'طيبه ستور', `فاتورة رقم: ${s.invoiceNo}`, `التاريخ: ${formatDateTime(s.date)}`]

    for (const item of s.items || []) {
      lines.push(`${item.variant?.product?.name || 'صنف'} × ${item.quantity} = ${money(item.total)}`)
    }

    lines.push(`الإجمالي: ${money(s.total)}`, `المدفوع: ${money(s.paid)}`, `الباقي: ${money(s.change)}`)

    if (s.customer?.name) lines.push(`العميل: ${s.customer.name}`)

    lines.push('شكرًا لزيارتكم')
    return lines.join('\n')
  }

  function shareReceipt(s: Sale) {
    const text = receiptText(s)

    if (navigator.share) {
      void navigator.share({ title: `فاتورة ${s.invoiceNo}`, text }).catch(() => {})
    } else {
      void navigator.clipboard?.writeText(text)
      toast.success('تم نسخ ملخص الفاتورة')
    }
  }

  function normalizeWhatsAppPhone(raw: string) {
    let phone = raw.replace(/\D/g, '')
    if (phone.startsWith('00')) phone = phone.slice(2)
    if (phone.startsWith('01') && phone.length === 11) phone = `20${phone.slice(1)}`
    return phone
  }

  function sendReceiptWhatsApp(s: Sale) {
    const phone = normalizeWhatsAppPhone(String(s.customer?.phone || ''))
    if (!phone) return toast.error('أضف رقم واتساب للعميل أولًا')

    const message = encodeURIComponent(receiptText(s))
    window.open(`https://wa.me/${phone}?text=${message}`, '_blank', 'noopener,noreferrer')
  }

  if (shiftLoading) {
    return (
      <div className="mx-auto mt-8 max-w-2xl px-3" aria-busy="true">
        <div className="kayan-surface overflow-hidden">
          <div className="grid gap-0 md:grid-cols-[1.1fr_.9fr]">
            <div className="bg-primary p-7 text-primary-foreground sm:p-9">
              <div className="flex size-12 items-center justify-center rounded-2xl bg-white/10"><ReceiptText className="size-6" /></div>
              <p className="mt-6 text-[10px] font-black uppercase tracking-normal opacity-70">كيان</p>
              <h2 className="mt-2 text-3xl font-black tracking-tight">نقطة البيع</h2>
              <p className="mt-3 text-sm leading-7 text-primary-foreground/75">جارٍ تحميل حالة الوردية…</p>
            </div>
            <div className="flex flex-col justify-center gap-3 p-7 sm:p-9">
              <Skeleton className="h-11 w-full rounded-xl" />
              <Skeleton className="h-11 w-full rounded-xl" />
              <Skeleton className="h-12 w-full rounded-2xl" />
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (!openShift) {
    return (
      <>
        <div className="mx-auto mt-8 max-w-2xl px-3">
          <div className="kayan-surface overflow-hidden">
            <div className="grid gap-0 md:grid-cols-[1.1fr_.9fr]">
              <div className="bg-primary p-7 text-primary-foreground sm:p-9">
                <div className="flex size-12 items-center justify-center rounded-2xl bg-white/10">
                  <ReceiptText className="size-6" />
                </div>
                <p className="mt-6 text-[10px] font-black uppercase tracking-normal opacity-70">كيان</p>
                <h2 className="mt-2 text-3xl font-black tracking-tight">ابدأ وردية العمل</h2>
                <p className="mt-3 max-w-md text-sm leading-7 text-primary-foreground/75">افتح الوردية أولًا، وبعدها تتحول الشاشة مباشرة إلى نقطة بيع سريعة وواضحة.</p>
              </div>
              <div className="flex flex-col justify-center p-7 sm:p-9">
                <div className="space-y-3 text-sm">
                  <div className="flex items-center justify-between rounded-xl bg-secondary px-3 py-2.5"><span className="text-muted-foreground">التشغيل</span><b>متاح</b></div>
                  <div className="flex items-center justify-between rounded-xl bg-secondary px-3 py-2.5"><span className="text-muted-foreground">الحساب</span><b>يبدأ مع الوردية</b></div>
                </div>
                <Button type="button" className="mt-5 h-12 rounded-2xl text-sm font-black" onClick={() => { setOpeningFloat(shiftData?.lastKeepFloat||0); setShiftOpenDialog(true) }}><Play className="size-4" /> فتح الوردية</Button>
              </div>
            </div>
          </div>
        </div>
        <ShiftDialogs keepFloat={keepFloat} setKeepFloat={setKeepFloat} lastKeepFloat={shiftData?.lastKeepFloat} openShift={openShift} open={shiftOpenDialog} close={shiftCloseDialog} report={shiftReport} pin={shiftPin} openingFloat={openingFloat} closingFloat={closingFloat} notes={shiftNotes} openMutation={openShiftMutation} closeMutation={closeShiftMutation} setOpen={setShiftOpenDialog} setClose={setShiftCloseDialog} setReport={setShiftReport} setPin={setShiftPin} setOpeningFloat={setOpeningFloat} setClosingFloat={setClosingFloat} setNotes={setShiftNotes} />
      </>
    )
  }

  return (
    <div className="cashier-pos kayan-sales-shell flex h-[100dvh] flex-col overflow-hidden lg:h-auto lg:min-h-[calc(100vh-4rem)] lg:rounded-[28px] lg:border lg:border-border/80">
      <div className="pos-topbar shrink-0 border-b border-border/80 bg-card/95 px-3 py-3 backdrop-blur sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="hidden size-10 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground sm:flex"><ReceiptText className="size-5" /></div>
            <div className="min-w-0">
              <div className="text-[10px] font-black tracking-normal text-muted-foreground">كيان</div>
              <div className="mt-0.5 truncate text-base font-black">نقطة البيع</div>
            </div>
            {openShift && <Badge className="kayan-shift-open rounded-full hover:bg-[#e8f7ee]">وردية مفتوحة</Badge>}
          </div>

          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" className="h-10 rounded-xl px-3 font-black" onClick={onLogout} aria-label="تبديل المستخدم أو تسجيل الخروج"><LogOut className="size-4" /> <span className="hidden sm:inline">تبديل المستخدم</span></Button>
            <Button type="button" variant="outline" size="icon" className="size-10 rounded-xl" onClick={() => setHistoryOpen(true)} aria-label="سجل الفواتير"><History className="size-4" /></Button>
            <Button type="button" variant="outline" size="icon" className="size-10 rounded-xl" disabled={!cart.length || saveSale.isPending} onClick={holdSale} aria-label="تعليق الفاتورة"><Pause className="size-4" /></Button>
            {user.role !== 'cashier' && <Button type="button" variant="outline" size="sm" className="hidden h-10 rounded-xl font-bold md:inline-flex" onClick={() => setHistorical(v => !v)}>{historical ? 'بيع عادي' : 'مبيعات سابقة'}</Button>}
            <Button type="button" variant="outline" size="sm" className="inline-flex h-10 rounded-xl font-bold" onClick={() => { setClosingFloat(0); setKeepFloat(shiftData?.lastKeepFloat||0); setShiftPin(''); setShiftNotes(''); setShiftCloseDialog(true) }} aria-label="إغلاق الوردية" title="إغلاق الوردية"><Square className="size-3.5" /> <span className="sm:hidden">إغلاق</span><span className="hidden sm:inline">إغلاق الوردية</span></Button>
          </div>
        </div>

        {historical && (
          <div className="mt-3 grid gap-2 rounded-2xl border bg-background p-3 sm:grid-cols-[220px_1fr] sm:items-end">
            <div><Label className="text-xs font-bold">تاريخ الفاتورة الورقية</Label><Input type="date" value={saleDate} max={new Date().toISOString().slice(0, 10)} onChange={e => setSaleDate(e.target.value)} className="mt-1 h-11 rounded-xl" /></div>
            <p className="text-xs leading-5 text-muted-foreground">استخدمه عند إدخال مبيعات سابقة حتى يحتفظ التقرير بتاريخ الفاتورة الحقيقي.</p>
          </div>
        )}
      </div>

      <div className="pos-searchbar shrink-0 border-b border-border/80 bg-background/75 px-3 py-2 sm:px-4">
        <div className="flex items-center gap-2">
          {searchOpen ? (
            <div className="kayan-search-shell flex min-w-0 flex-1 items-center gap-1.5 p-1">
              <Search className="ms-2 size-5 shrink-0 text-muted-foreground" />
              <input ref={searchInputRef} value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); const code = e.currentTarget.value.trim(); if (!code) return; if (scanBarcode(code)) { setSearch(''); setSearchOpen(false) } } }} className="h-10 min-w-0 flex-1 rounded-xl bg-transparent px-2 text-sm font-bold outline-none placeholder:text-muted-foreground/80 focus:bg-secondary/40" aria-label="ابحث باسم الصنف أو SKU أو الباركود" placeholder="ابحث باسم الصنف أو SKU أو الباركود" />
              <Button type="button" variant="ghost" size="icon" className="size-10 shrink-0 rounded-xl" onClick={() => { setSearch(''); setSearchOpen(false) }} aria-label="إغلاق البحث"><X className="size-4" /></Button>
            </div>
          ) : (
            <Button type="button" variant="outline" className="h-11 min-w-0 flex-1 shrink justify-start gap-2 rounded-xl px-3 font-black" onClick={() => setSearchOpen(true)} aria-label="فتح البحث">
              <Search className="size-4" /> <span>بحث عن صنف</span>
            </Button>
          )}
          <input ref={barcodeRef} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); scanBarcode((e.target as HTMLInputElement).value); ;(e.target as HTMLInputElement).value = '' } }} inputMode="none" autoComplete="off" className="absolute size-px opacity-0" tabIndex={-1} aria-hidden />
          <Button type="button" variant="outline" size="icon" className="size-11 shrink-0 rounded-xl" onClick={() => { searchInputRef.current?.blur(); setSearchOpen(false); setScannerOpen(true) }} aria-label="مسح باركود بالكاميرا"><Barcode className="size-5" /></Button>
          <Button type="button" variant="outline" size="icon" className="size-11 shrink-0 rounded-xl" onClick={() => setVoiceOpen(true)} aria-label="بحث بالصوت"><Mic className="size-5" /></Button>
          <Button type="button" variant="outline" className="h-11 shrink-0 rounded-xl px-2 text-xs font-black" onClick={() => setAskedOpen(true)}><MessageCircleQuestion className="size-4" /> عميل سأل</Button>
        </div>
        <div className="pos-categories mt-2 flex gap-2 overflow-x-auto pb-0.5">
          {categories.map(c => (
            <button key={c.id} type="button" onClick={() => setCategory(c.id)} className={`flex h-9 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-[11px] font-black transition ${category === c.id ? 'border-primary bg-primary text-primary-foreground shadow-sm' : 'bg-card text-muted-foreground hover:text-foreground'}`}>
              <span>{c.name}</span><span className="tabular-nums">{c.count}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="pos-body flex min-h-0 flex-1 flex-col overflow-hidden lg:grid lg:grid-cols-[minmax(0,1fr)_400px]">
        <div className="flex min-h-0 min-w-0 flex-col border-b border-border/80 lg:border-b-0 lg:border-e">
          <div className="hidden items-center justify-between px-4 pt-3 sm:px-5 md:flex">
            <div><div className="text-sm font-black">الأصناف</div><div className="text-[10px] font-bold text-muted-foreground">{visible.length} نتيجة</div></div>
            <div className="rounded-full bg-secondary px-2.5 py-1 text-[10px] font-black text-muted-foreground">اضغط للإضافة</div>
          </div>
          <ProductsPane loading={productsQuery.isLoading} visible={visible} chooseProduct={chooseProduct} money={money} />
        </div>
        <CartPanel cart={cart} setCart={setCart} selectedCustomer={selectedCustomer} customerPickerOpen={customerPickerOpen} setCustomerPickerOpen={setCustomerPickerOpen} setCustomerDialog={setCustomerDialog} customerSearch={customerSearch} setCustomerSearch={setCustomerSearch} customerId={customerId} setCustomerId={pickCustomer} visibleCustomers={visibleCustomers} lineKey={lineKey} removeItem={removeItem} changeQty={changeQty} money={money} discount={discount} setDiscount={setDiscount} subtotal={subtotal} total={total} user={user} saveSalePending={saveSale.isPending} setPaid={setPaid} setCheckout={setCheckout} />
      </div>

      <VoiceSearchDialog open={voiceOpen} onOpenChange={setVoiceOpen} products={products} total={total} onPick={pickVoice} />
      <CustomerAskedDialog open={askedOpen} onOpenChange={setAskedOpen} customerId={customerId} />
      <BarcodeScannerDialog open={scannerOpen} onOpenChange={setScannerOpen} onScan={scanBarcode} successLabel="اتضافت للسلة" hint="وجّه الكاميرا للباركود — أول ما يتقرأ الصنف هيتضاف والماسح هيقفل" />
      <VariantPickerDialog selectedProduct={selectedProduct} money={money} onOpenChange={open => { if (!open) { setSelectedProduct(null); setTimeout(() => barcodeRef.current?.focus(), 50) } }} onPickVariant={handlePickVariant} />
      <UnitPickerDialog unitPickerFor={unitPickerFor} setUnitPickerFor={setUnitPickerFor} onAddUnit={(v, name, pack) => addVariant(v, name, pack, 1)} money={money} />
      <CheckoutDialog checkout={checkout} saveSalePending={saveSale.isPending} setCheckout={setCheckout} subtotal={subtotal} discount={discount} taxAmount={taxCents / 100} taxRate={vatRate} taxInclusive={vatInclusive} total={total} selectedCustomer={selectedCustomer} submit={submit} money={money} />
      <QuickCustomerDialog customerDialog={customerDialog} setCustomerDialog={setCustomerDialog} customerForm={customerForm} setCustomerForm={setCustomerForm} saveCustomerPending={saveCustomer.isPending} onSave={() => saveCustomer.mutate(customerForm)} />
      <ManagerApprovalDialog managerDialog={managerDialog} saveSalePending={saveSale.isPending} setManagerDialog={setManagerDialog} managerUsername={managerUsername} setManagerUsername={setManagerUsername} managerPin={managerPin} setManagerPin={setManagerPin} pendingSalePayload={pendingSalePayload} setPendingSalePayload={setPendingSalePayload} approveAndRetry={approveAndRetry} />
      <SalesDialogs printing={printing} viewing={viewing} historyOpen={historyOpen} sales={sales} salesLoading={salesQuery.isLoading} onPrintingChange={open => !open && setPrinting(null)} onViewingChange={setViewing} onHistoryChange={setHistoryOpen} onResumeDraft={resumeDraft} onShareReceipt={shareReceipt} onWhatsApp={sendReceiptWhatsApp} />
      <ShiftDialogs keepFloat={keepFloat} setKeepFloat={setKeepFloat} lastKeepFloat={shiftData?.lastKeepFloat} openShift={openShift} open={shiftOpenDialog} close={shiftCloseDialog} report={shiftReport} pin={shiftPin} openingFloat={openingFloat} closingFloat={closingFloat} notes={shiftNotes} openMutation={openShiftMutation} closeMutation={closeShiftMutation} setOpen={setShiftOpenDialog} setClose={setShiftCloseDialog} setReport={setShiftReport} setPin={setShiftPin} setOpeningFloat={setOpeningFloat} setClosingFloat={setClosingFloat} setNotes={setShiftNotes} />
    </div>
  )
}
