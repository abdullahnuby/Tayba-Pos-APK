import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

type Props = {
  customerDialog: boolean
  setCustomerDialog: (v: boolean) => void
  customerForm: { name: string; phone: string; marketingConsent: boolean }
  setCustomerForm: (v: { name: string; phone: string; marketingConsent: boolean }) => void
  saveCustomerPending: boolean
  onSave: () => void
}

export function QuickCustomerDialog({ customerDialog, setCustomerDialog, customerForm, setCustomerForm, saveCustomerPending, onSave }: Props) {
  return (
      <Dialog open={customerDialog} onOpenChange={v => !saveCustomerPending && setCustomerDialog(v)}>
        <DialogContent className="rounded-3xl">
          <DialogHeader>
            <DialogTitle>إضافة عميل سريع</DialogTitle>
          </DialogHeader>

          <div className="space-y-3">
            <div>
              <Label>الاسم *</Label>
              <Input
                value={customerForm.name}
                onChange={e => setCustomerForm({ ...customerForm, name: e.target.value })}
              />
            </div>

            <div>
              <Label>رقم التليفون</Label>
              <Input
                value={customerForm.phone}
                onChange={e => setCustomerForm({ ...customerForm, phone: e.target.value })}
                dir="ltr" inputMode="tel" placeholder="01xxxxxxxxx"
              />
              <p className="mt-1 text-[11px] text-muted-foreground">اختياري، ولو الرقم مسجل هنختار العميل الموجود من غير تكرار.</p>
            </div>
            <label className="flex items-start gap-2 rounded-xl border p-3 text-sm font-bold"><input type="checkbox" className="mt-1" checked={Boolean(customerForm.marketingConsent)} onChange={e=>setCustomerForm({...customerForm,marketingConsent:e.target.checked})}/><span>العميل موافق نتواصل معاه بالعروض<small className="block font-normal text-muted-foreground">من غير الموافقة دي الرقم للفاتورة والمتابعة بس، مش للعروض.</small></span></label>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setCustomerDialog(false)} disabled={saveCustomerPending}>
              إلغاء
            </Button>
            <Button
              onClick={onSave}
              disabled={saveCustomerPending || !customerForm.name.trim()}
            >
              {saveCustomerPending ? 'جارٍ الحفظ...' : 'حفظ العميل'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
  )
}
