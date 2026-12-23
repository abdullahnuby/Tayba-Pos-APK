export type Role = 'admin' | 'manager' | 'cashier'

export interface SessionUser {
  id: string
  username: string
  name: string
  role: Role
  /** Server mode: the branch this user sells in (auth payload). */
  branch_id?: string | null
  branchId?: string | null
  organizationId?: string | null
  organization_id?: string | null
  offlineSession?: boolean
}

export interface Variant {
  id: string
  sku: string
  barcode: string | null
  size: string | null
  color: string | null
  sellPrice: number
  quantity: number
  product: {
    id: string
    name: string
  }
  saleUnit?: string | null
  saleUnitFactor?: number | null
  quarterDozenPrice?: number | null
  halfDozenPrice?: number | null
  dozenPrice?: number | null
}

export interface Product {
  id: string
  name: string
  category?: { id: string; name: string } | null
  variants: Variant[]
}

export interface Customer {
  id: string
  name: string
  phone?: string | null
  balance?: number
  totalPurchases?: number
  lastVisitAt?: string | null
  marketingConsent?: boolean
  duplicate?: boolean
  _count?: { sales: number }
}

export interface CartItem {
  variantId: string
  name: string
  sku: string
  size: string | null
  color: string | null
  price: number
  quantity: number
  max: number
  unit: string
  factor: number
  packLabel?: string
}

export interface SaleItem {
  id: string
  quantity: number
  unitPrice?: number
  total: number
  variant: {
    product: { name: string }
    sku: string
    size: string | null
    color: string | null
  }
}

export interface Sale {
  id: string
  invoiceNo: string
  date: string
  subtotal?: number
  discount?: number
  taxRate?: number
  taxAmount?: number
  taxInclusive?: boolean
  total: number
  paid: number
  change: number
  paymentMethod: string
  payments?: Array<{ method: string; amount: number }>
  status: string
  customer?: { name: string; phone?: string | null } | null
  items: SaleItem[]
}

export interface ApiError extends Error {
  needsManagerApproval?: boolean
}

export type PaymentMethod = 'cash' | 'card' | 'transfer' | 'credit'
