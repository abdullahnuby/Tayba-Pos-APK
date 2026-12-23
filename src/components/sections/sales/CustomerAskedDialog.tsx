'use client'

import { useState } from 'react'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { toast } from 'sonner'

/** «عميل سأل» — records what was asked for AND who to notify when it
 *  arrives (name + mobile), so the loop can actually be closed. */
export function CustomerAskedDialog({ open, onOpenChange, customerId }: {
  open: boolean
  onOpenChange: (v: boolean) => void
  customerId?: string
}) {
  const [query, setQuery] = useState('')
  const [size, setSize] = useState('')
  const [color, setColor] = useState('')
  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [alt, setAlt] = useState(false)
  const [busy, setBusy] = useState(false)

  async function save() {
    setBusy(true)
    try {
      const r = await fetch('/api/customer-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query, size, color, boughtAlternative: alt,
          customerId: customerId || undefined,
          customerName: customerName.trim() || undefined,
          customerPhone: customerPhone.trim() || undefined,
        }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error)
      toast.success(customerPhone.trim()
        ? 'اتسجل طلب العميل — هنبلّغه لما الصنف ييجي'
        : 'اتسجل طلب العميل')
      setQuery(''); setSize(''); setColor('')
      setCustomerName(''); setCustomerPhone(''); setAlt(false)
      onOpenChange(false)
    } catch (e: any) {
      toast.error(e.message || 'تعذر التسجيل')
    } finally { setBusy(false) }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="rounded-3xl">
        <DialogHeader><DialogTitle>عميل سأل عن إيه؟</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div>
            <Label>الصنف المطلوب *</Label>
            <Input autoFocus value={query} onChange={e => setQuery(e.target.value)}
              placeholder="مثال: دفاية أطفال" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div><Label>المقاس</Label><Input value={size} onChange={e => setSize(e.target.value)} /></div>
            <div><Label>اللون</Label><Input value={color} onChange={e => setColor(e.target.value)} /></div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label>اسم العميل (للتبليغ)</Label>
              <Input value={customerName} onChange={e => setCustomerName(e.target.value)}
                placeholder="اختياري" />
            </div>
            <div>
              <Label>موبايل العميل (واتساب)</Label>
              <Input value={customerPhone} onChange={e => setCustomerPhone(e.target.value)}
                placeholder="01xxxxxxxxx" inputMode="tel" dir="ltr" className="text-end" />
            </div>
          </div>
          <label className="flex items-center gap-2 rounded-xl border p-3 text-sm font-bold">
            <input type="checkbox" checked={alt} onChange={e => setAlt(e.target.checked)} />
            اشترى بديل
          </label>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>إلغاء</Button>
          <Button disabled={!query.trim() || busy} onClick={save}>
            {busy ? 'جارٍ الحفظ...' : 'تسجيل الطلب'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
