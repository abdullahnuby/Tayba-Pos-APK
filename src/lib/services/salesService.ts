import { query, run, withTransaction } from '../db/client'
import { applyStockDelta } from '../repositories/inventory'
import type { Database } from 'sql.js'
import { v4 as uuid } from 'uuid'
import type { CartLine, PaymentMethod } from '../types'
import { enqueueSync } from '../sync/queue'
import { mapEntity } from '../sync/mapper'
import { addCustomerDebit, addCustomerCredit, addCash } from '../accounting'
import { checkLocalSalePrice } from '../pricing'
import { resolveTargetSession } from './registerSessionResolver'
import { toCents, fromCents, roundMoney, isExactCents } from '../money'

export interface SalePaymentInput { method:'cash'|'card'|'transfer'; amount:number }
export interface CompleteSaleInput { userId:string; registerSessionId:string; customerId?:string|null; cart:Array<CartLine & {lineTotal?:number; lineTotalCents?:number; unit?:string; factor?:number}>; discount:number; paid:number; paymentMethod:PaymentMethod; payments?:SalePaymentInput[]; notes?:string; managerApproved?:boolean; role?:'admin'|'manager'|'cashier'; status?:'completed'|'draft'; date?:string; idempotencyKey?:string; resumeDraftId?:string }
export interface CompletedSale { id:string; invoiceNo:string; total:number; taxAmount?:number; taxRate?:number; change:number; status:'completed'|'draft'; paid:number; paymentMethod:PaymentMethod; payments:SalePaymentInput[] }


function saleAllocations(db:Database,sale:any):SalePaymentInput[]{
  const rows=query<any>(db,'SELECT method,amount FROM sale_payments WHERE sale_id=? ORDER BY amount DESC',[sale.id])
  if(rows.length)return rows.map(r=>({method:r.method,amount:Number(r.amount)}))
  if(sale.payment_method!=='credit'&&Number(sale.paid)>0)return [{method:sale.payment_method,amount:Math.min(Number(sale.paid),Number(sale.total))}]
  return []
}
function cashAllocation(db:Database,sale:any){return saleAllocations(db,sale).find(p=>p.method==='cash')?.amount||0}

function nextDocumentNo(db:Database,type:'SALE'){const d=new Date();const key=`${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;const row=query<{current_value:number}>(db,'SELECT current_value FROM document_sequences WHERE document_type=? AND date_key=?',[type,key])[0];const n=(row?.current_value??0)+1;run(db,`INSERT INTO document_sequences(document_type,date_key,current_value) VALUES(?,?,?) ON CONFLICT(document_type,date_key) DO UPDATE SET current_value=excluded.current_value`,[type,key,n]);return `${key}${String(n).padStart(4,'0')}`}

export async function completeSale(input:CompleteSaleInput):Promise<CompletedSale>{
 if(!input.cart.length)throw new Error('الفاتورة فارغة')
 if(!Number.isFinite(input.discount)||input.discount<0)throw new Error('الخصم غير صحيح')
 if(input.paid!=null&&!Number.isFinite(input.paid))throw new Error('المدفوع غير صحيح')
 if(input.paymentMethod==='credit'&&!input.customerId&&input.status!=='draft')throw new Error('البيع الآجل يحتاج عميل')
 return withTransaction(db=>{
  const status=input.status??'completed'
  const session=query<any>(db,"SELECT id,user_id FROM register_sessions WHERE id=? AND status='open'",[input.registerSessionId])[0]
  if(status==='completed'&&!session)throw new Error('لا توجد وردية مفتوحة')
  if(status==='completed'&&input.role==='cashier'&&session.user_id!==input.userId)throw new Error('لا يمكن للكاشير استخدام وردية كاشير آخر')
  if(input.idempotencyKey){const existing=query<{id:string;invoice_no:string;total:number;change:number;paid:number;payment_method:PaymentMethod;status:'completed'|'draft'}>(db,'SELECT id,invoice_no,total,change,paid,payment_method,status FROM sales WHERE idempotency_key=? LIMIT 1',[input.idempotencyKey])[0];if(existing){const payments=query<any>(db,'SELECT method,amount FROM sale_payments WHERE sale_id=? ORDER BY amount DESC',[existing.id]).map(r=>({method:r.method,amount:Number(r.amount)}));return {id:existing.id,invoiceNo:existing.invoice_no,total:existing.total,change:existing.change,status:existing.status,paid:existing.paid??0,paymentMethod:existing.payment_method??'cash',payments}}}
  type NormalizedCartLine = CartLine & {lineTotal?:number; lineTotalCents?:number; unit?:string; factor?:number}
  const merged=new Map<string,NormalizedCartLine>();
  for(const raw of input.cart){
    const line:NormalizedCartLine = raw
    if(!Number.isInteger(line.quantity)||line.quantity<=0)throw new Error('كمية غير صحيحة')
    const lineTotalCents = Number.isFinite(Number(line.lineTotalCents))
      ? Math.max(0, Math.round(Number(line.lineTotalCents)))
      : Math.max(0, toCents(Number(line.lineTotal)||Number(line.price)*line.quantity||0))
    // A half-dozen and a dozen can have the same per-piece price. They are
    // still different sale units and must remain separate lines. Include the
    // unit/factor and the exact line total in the identity to prevent an
    // accidental merge from changing stock or invoice math.
    const priceKey=toCents(line.price)
    const unitKey=String(line.unit||'piece')
    const factorKey=Math.max(1,Number(line.factor)||1)
    const key=`${line.variantId}:${unitKey}:${factorKey}:${priceKey}:${lineTotalCents}`
    const prev=merged.get(key)
    if(prev){
      const previousTotalCents=Number.isFinite(Number(prev.lineTotalCents)) ? Number(prev.lineTotalCents) : toCents(Number(prev.lineTotal)||Number(prev.price)*prev.quantity||0)
      merged.set(key,{...prev,quantity:prev.quantity+line.quantity,lineTotalCents:previousTotalCents+lineTotalCents,lineTotal:roundMoney((previousTotalCents+lineTotalCents)/100)})
    }else{
      merged.set(key,{...line,lineTotalCents,lineTotal:roundMoney(lineTotalCents/100)})
    }
  }
  let subtotalCents=0; const variantCache=new Map<string,{quantity:number;cost_price:number;sell_price:number;name:string;sku:string}>()
  const piecesByVariant=new Map<string,number>()
  for(const line of merged.values()) piecesByVariant.set(line.variantId,(piecesByVariant.get(line.variantId)||0)+line.quantity)
  for(const line of merged.values()){const row=query<any>(db,'SELECT pv.quantity,pv.cost_price,pv.sell_price,p.name,pv.sku FROM product_variants pv JOIN products p ON p.id=pv.product_id WHERE pv.id=?',[line.variantId])[0];if(!row)throw new Error(`الصنف غير موجود: ${line.sku}`);variantCache.set(line.variantId,row); if(status==='completed'&&row.quantity<(piecesByVariant.get(line.variantId)||0))throw new Error(`المخزون غير كافٍ لـ ${row.name} (${row.sku}): المطلوب ${piecesByVariant.get(line.variantId)} قطعة بكل الوحدات والمتاح ${row.quantity}`); if(status==='completed'){const effectiveUnitPrice=(Number.isFinite(Number(line.lineTotalCents))?Number(line.lineTotalCents)/100:(line.lineTotal!=null?Number(line.lineTotal):line.price*line.quantity))/line.quantity;const priceCheck=checkLocalSalePrice(db,line.variantId,effectiveUnitPrice,input.role??'cashier',!!input.managerApproved);if(!priceCheck.ok)throw new Error(priceCheck.error||'السعر غير مسموح')} subtotalCents += Number.isFinite(Number(line.lineTotalCents)) ? Math.max(0, Math.round(Number(line.lineTotalCents))) : (line.lineTotal != null ? toCents(line.lineTotal) : toCents(line.price)*line.quantity)}
  const discountCents=Math.max(0,toCents(input.discount));
  if(status==='completed' && input.role==='cashier' && !input.managerApproved && discountCents>Math.round(subtotalCents*0.05)) throw new Error('خصم الكاشير يتجاوز 5% ويحتاج موافقة المدير')
  if(discountCents>subtotalCents)throw new Error('الخصم أكبر من الإجمالي')
  const netCents=Math.max(0,subtotalCents-discountCents);
  const taxSettingsRows=query<{key:string;value:string}>(db,"SELECT key,value FROM settings WHERE key IN ('vatEnabled','vatRate','vatInclusive')");
  const taxRaw:Record<string,string>={}; for(const r of taxSettingsRows) taxRaw[r.key]=r.value;
  const taxRate=String(taxRaw.vatEnabled)==='true'?Math.max(0,Math.min(100,Number(taxRaw.vatRate)||0)):0;
  const taxInclusive=String(taxRaw.vatInclusive)==='true';
  const taxCents=taxRate>0?(taxInclusive?netCents-toCents((netCents/100)/(1+taxRate/100)):toCents((netCents/100)*(taxRate/100))):0;
  const totalCents=taxInclusive?netCents:netCents+taxCents;
  // Allocations are the truth; paymentMethod/paid are legacy summaries.
  // Legacy callers send one method + tendered amount (cash may overpay).
  const allocationCents=new Map<'cash'|'card'|'transfer',number>()
  let tenderedCents=0
  if(Array.isArray(input.payments)){
    for(const payment of input.payments){
      if(!['cash','card','transfer'].includes(payment.method))throw new Error('طريقة دفع غير صحيحة')
      if(!isExactCents(payment.amount))throw new Error('مبلغ دفع بكسور قرش غير مسموح — الدفع بقرش كامل')
      const amountCents=toCents(payment.amount)
      if(amountCents<0)throw new Error('مبلغ دفع غير صحيح')
      if(amountCents>0)allocationCents.set(payment.method,(allocationCents.get(payment.method)||0)+amountCents)
    }
    tenderedCents=[...allocationCents.values()].reduce((sum,value)=>sum+value,0)
    // Split payment: cash may overpay, excess is the customer's change
    // (recorded in sales.change, not as an allocation). Card/transfer
    // may not exceed the bill.
    const nonCashTenderedCents=(allocationCents.get('card')||0)+(allocationCents.get('transfer')||0)
    if(nonCashTenderedCents>totalCents)throw new Error('البطاقة/التحويل أكبر من إجمالي الفاتورة — الزيادة لا تُسجل باقيًا')
    const cashKeptCents=Math.max(0,Math.min(allocationCents.get('cash')||0,totalCents-nonCashTenderedCents))
    if(cashKeptCents>0)allocationCents.set('cash',cashKeptCents); else allocationCents.delete('cash')
  }else if(input.paymentMethod!=='credit'){
    if(!isExactCents(input.paid))throw new Error('مبلغ دفع بكسور قرش غير مسموح — الدفع بقرش كامل')
    tenderedCents=Math.max(0,toCents(input.paid))
    if(input.paymentMethod!=='cash'&&tenderedCents>totalCents)throw new Error('البطاقة/التحويل أكبر من إجمالي الفاتورة — الزيادة لا تُسجل باقيًا وهميًا')
    const keptCents=Math.min(tenderedCents,totalCents)
    if(keptCents>0)allocationCents.set(input.paymentMethod,keptCents)
  }
  const paidCents=[...allocationCents.values()].reduce((sum,value)=>sum+value,0)
  const nonCashCents=(allocationCents.get('card')||0)+(allocationCents.get('transfer')||0)
  if(nonCashCents>totalCents)throw new Error('البطاقة/التحويل أكبر من إجمالي الفاتورة')
  if(status==='draft'&&paidCents>0)throw new Error('المسودة لا تسجل دفعة')
  if(status==='completed'&&paidCents<totalCents&&!input.customerId)throw new Error('الدفع الجزئي/الآجل يحتاج اختيار عميل عشان المتبقي يتسجل عليه')
  const payments:SalePaymentInput[]=[...allocationCents.entries()].map(([method,cents])=>({method,amount:roundMoney(cents/100)})).sort((a,b)=>b.amount-a.amount)
  const primaryMethod:PaymentMethod=payments[0]?.method??((totalCents===0||status==='draft')?'cash':'credit')
  const subtotal=roundMoney(subtotalCents/100); const discount=roundMoney(discountCents/100); const total=roundMoney(totalCents/100);
  const effectivePaid=roundMoney(paidCents/100);
  const change=roundMoney(Math.max(0,tenderedCents-paidCents)/100)
  const receivable=roundMoney(Math.max(0,totalCents-paidCents)/100)
  const saleId=uuid(), invoiceNo=nextDocumentNo(db,'SALE'), notes=`${input.notes??''}${input.idempotencyKey?` [idem:${input.idempotencyKey}]`:''}`.trim()||null
  run(db,`INSERT INTO sales(id,invoice_no,user_id,customer_id,register_session_id,date,subtotal,discount,tax_rate,tax_amount,tax_inclusive,total,paid,change,payment_method,status,notes,idempotency_key,created_role,manager_approved) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[saleId,invoiceNo,input.userId,input.customerId??null,input.registerSessionId,input.date??new Date().toISOString(),subtotal,discount,taxRate,roundMoney(taxCents/100),taxInclusive&&taxRate>0?1:0,total,effectivePaid,change,primaryMethod,status,notes,input.idempotencyKey??null,input.role??'cashier',input.managerApproved?1:0])
  for(const payment of payments)run(db,'INSERT INTO sale_payments(id,sale_id,method,amount) VALUES(?,?,?,?)',[uuid(),saleId,payment.method,payment.amount])
  for(const line of merged.values()){const v=variantCache.get(line.variantId)!; run(db,`INSERT INTO sale_items(id,sale_id,variant_id,quantity,unit_price,unit_cost,total,unit,unit_factor) VALUES(?,?,?,?,?,?,?,?,?)`,[uuid(),saleId,line.variantId,line.quantity,line.price,v.cost_price,roundMoney((Number.isFinite(Number(line.lineTotalCents)) ? Number(line.lineTotalCents)/100 : (line.lineTotal != null ? Number(line.lineTotal) : line.price*line.quantity))),String(line.unit||'piece'),Math.max(1,Math.trunc(Number(line.factor)||1))]); if(status==='completed') applyStockDelta(db,{variantId:line.variantId,quantityChange:-line.quantity,type:'SALE',referenceType:'sale',referenceId:saleId})}
  if(input.resumeDraftId&&input.resumeDraftId!==saleId){
   const draft=query<any>(db,"SELECT id,user_id FROM sales WHERE id=? AND status='draft'",[input.resumeDraftId])[0]
   if(!draft)throw new Error('المسودة المستأنفة لم تعد متاحة')
   if(input.role==='cashier'&&draft.user_id!==input.userId)throw new Error('المسودة المستأنفة تخص بائعًا آخر')
   run(db,"UPDATE sales SET status='voided',void_reason=? WHERE id=?",[status==='draft'?'تم استئنافها وإعادة تعليقها':'تم استئنافها وإتمامها',input.resumeDraftId])
  }
  if(status==='completed'){
   if(receivable>0&&input.customerId){run(db,"UPDATE customers SET balance=balance+?,updated_at=datetime('now') WHERE id=?",[receivable,input.customerId]);addCustomerDebit(db,input.customerId,receivable,'sale',saleId,'مستحق من الفاتورة')}
   const cashPaid=payments.find(payment=>payment.method==='cash')?.amount||0
   if(cashPaid>0&&session){ addCash(db,{sessionId:session.id,userId:input.userId,type:'SALE',referenceType:'sale',referenceId:saleId,amountIn:cashPaid,note:'تحصيل بيع نقدي'}) }
   run(db,`INSERT INTO audit_logs(id,user_id,action,entity,entity_id,after_json) VALUES(?,?,?,?,?,?)`,[uuid(),input.userId,'CREATE','sale',saleId,JSON.stringify({invoiceNo,total,paid:effectivePaid,paymentMethod:primaryMethod,payments,managerApproved:!!input.managerApproved})])
   enqueueSync(db,{entityType:'sale',entityId:saleId,operation:'create',payload:mapEntity(db,'sale',saleId)})
  } else {run(db,`INSERT INTO audit_logs(id,user_id,action,entity,entity_id,after_json) VALUES(?,?,?,?,?,?)`,[uuid(),input.userId,'CREATE','sale',saleId,JSON.stringify({invoiceNo,status:'draft'})])}
  return {id:saleId,invoiceNo,total,taxAmount:roundMoney(taxCents/100),taxRate,change,status,paid:effectivePaid,paymentMethod:primaryMethod,payments}
 })
}

export async function voidSale(input:{userId:string;saleId:string;reason:string}) {
 return withTransaction(db=>{
  const sale=query<any>(db,'SELECT * FROM sales WHERE id=?',[input.saleId])[0]
  if(!sale) throw new Error('الفاتورة غير موجودة')
  if(sale.source==='online') throw new Error('دي فاتورة طلب متجر إلكتروني — الإلغاء والتعديل والمرتجع يتم من طلب المتجر نفسه عشان المخزون والفلوس ما يتضاعفوش')
  if(sale.status!=='completed') throw new Error('يمكن إلغاء الفواتير المكتملة فقط')
  if(query(db,'SELECT 1 FROM sale_returns WHERE sale_id=? AND status=\'completed\' LIMIT 1',[input.saleId]).length) throw new Error('لا يمكن إلغاء فاتورة لها مرتجعات مسجلة')
  const items=query<any>(db,'SELECT * FROM sale_items WHERE sale_id=?',[input.saleId])
  for(const item of items) applyStockDelta(db,{variantId:item.variant_id,quantityChange:item.quantity,type:'SALE_RETURN',referenceType:'sale_void',referenceId:input.saleId})
  if(sale.customer_id){ const receivable=fromCents(Math.max(0,toCents(sale.total)-toCents(sale.paid))); if(receivable){run(db,"UPDATE customers SET balance=MAX(0,balance-?),updated_at=datetime('now') WHERE id=?",[receivable,sale.customer_id]); addCustomerCredit(db,sale.customer_id,receivable,'sale_void',input.saleId,'عكس مديونية فاتورة ملغاة')} }
  const voidCash=cashAllocation(db,sale)
  if(voidCash>0){ const session=resolveTargetSession(db,sale.register_session_id); if(!session) throw new Error('لا توجد وردية مفتوحة لتسجيل عكس النقد لهذه الفاتورة'); addCash(db,{sessionId:session.id,userId:input.userId,type:'SALE_VOID',referenceType:'sale',referenceId:input.saleId,amountOut:voidCash,note:'عكس تحصيل بيع ملغى'}) }
  run(db,"UPDATE sales SET status='voided',void_reason=? WHERE id=?",[input.reason||'إلغاء',input.saleId])
  run(db,'INSERT INTO audit_logs(id,user_id,action,entity,entity_id,before_json,after_json) VALUES(?,?,?,?,?,?,?)',[uuid(),input.userId,'VOID','sale',input.saleId,JSON.stringify({status:'completed'}),JSON.stringify({status:'voided',reason:input.reason})])
  enqueueSync(db,{entityType:'sale',entityId:input.saleId,operation:'void',payload:mapEntity(db,'sale',input.saleId)})
  return {ok:true,id:input.saleId,status:'voided'}
 })
}

export interface EditSaleInput {
  userId:string
  saleId:string
  date?:string
  discount?:number
  paymentMethod?:PaymentMethod
  customerId?:string|null
  items?:Array<{variantId:string;quantity:number;price:number}>
  reason?:string
}

// Full edit of a completed invoice: reverses the original stock/cash/customer
// effects (same as void), then re-applies the corrected values against the
// same sale row and invoice number (audit trail preserved via audit_logs).
export async function editSale(input:EditSaleInput) {
  return withTransaction(db => {
    const sale = query<any>(db, 'SELECT * FROM sales WHERE id=?', [input.saleId])[0]
    if (!sale) throw new Error('الفاتورة غير موجودة')
    if (sale.source === 'online') throw new Error('دي فاتورة طلب متجر إلكتروني — الإلغاء والتعديل والمرتجع يتم من طلب المتجر نفسه عشان المخزون والفلوس ما يتضاعفوش')
    if (sale.status !== 'completed') throw new Error('يمكن تعديل الفواتير المكتملة فقط')
    if (query(db,'SELECT 1 FROM sale_returns WHERE sale_id=? AND status=\'completed\' LIMIT 1',[input.saleId]).length) throw new Error('لا يمكن تعديل فاتورة لها مرتجعات مسجلة')

    const before = { date: sale.date, discount: sale.discount, total: sale.total, paymentMethod: sale.payment_method }
    const oldItems = query<any>(db, 'SELECT * FROM sale_items WHERE sale_id=?', [input.saleId])

    // 1) Reverse original stock movement for every old line.
    for (const item of oldItems) applyStockDelta(db, { variantId: item.variant_id, quantityChange: item.quantity, type: 'SALE_RETURN', referenceType: 'sale_edit', referenceId: input.saleId })

    // 2) Reverse original customer receivable, if any.
    if (sale.customer_id) {
      const receivable = fromCents(Math.max(0, toCents(sale.total) - toCents(sale.paid)))
      if (receivable) { run(db, "UPDATE customers SET balance=MAX(0,balance-?),updated_at=datetime('now') WHERE id=?", [receivable, sale.customer_id]); addCustomerCredit(db, sale.customer_id, receivable, 'sale_edit', input.saleId, 'عكس مديونية فاتورة قبل التعديل') }
    }

    // 3) Reverse original cash effect (cash portion only on split sales).
    const oldAllocations = saleAllocations(db, sale)
    const oldCash = oldAllocations.find(p => p.method === 'cash')?.amount || 0
    if (oldCash > 0) {
      const session = resolveTargetSession(db, sale.register_session_id)
      if (session) addCash(db, { sessionId: session.id, userId: input.userId, type: 'SALE_VOID', referenceType: 'sale', referenceId: input.saleId, amountOut: oldCash, note: 'عكس تحصيل قبل تعديل الفاتورة' })
    }

    // 4) Build the corrected line items (defaults to existing items if not provided).
    const rawItems = Array.isArray(input.items) && input.items.length
      ? input.items
      : oldItems.map((i:any) => ({ variantId: i.variant_id, quantity: Number(i.quantity), price: Number(i.unit_price) }))
    if (!rawItems.length) throw new Error('الفاتورة يجب أن تحتوي على صنف واحد على الأقل')

    let subtotalCents = 0
    const lineRows: Array<{variantId:string; quantity:number; price:number; costPrice:number; lineTotalCents:number; unit:string; factor:number}> = []
    // An unchanged line (same variant, quantity and per-piece price the
    // edit dialog round-tripped) keeps its stored exact line total and
    // unit: a dozen at 100 stores unit_price 8.33, and recomputing
    // 8.33 x 12 silently turned a no-change edit into 99.96 and dropped
    // the dozen unit. Changed lines price from the entered price.
    const unmatchedOld = [...oldItems]
    for (const raw of rawItems) {
      if (!Number.isInteger(Number(raw.quantity))) throw new Error('كمية غير صحيحة')
      const quantity = Math.trunc(Number(raw.quantity) || 0)
      if (quantity <= 0) throw new Error('كمية غير صحيحة')
      const price = Number(raw.price)
      if (!Number.isFinite(price) || price < 0) throw new Error('سعر بند التعديل غير صحيح')
      const row = query<any>(db, 'SELECT pv.quantity,pv.cost_price,p.name,pv.sku FROM product_variants pv JOIN products p ON p.id=pv.product_id WHERE pv.id=?', [raw.variantId])[0]
      if (!row) throw new Error('صنف غير موجود')
      if (Number(row.quantity) < quantity) throw new Error(`المخزون غير كافٍ لـ ${row.name} (${row.sku})`)
      const matchIdx = unmatchedOld.findIndex((i:any) =>
        i.variant_id === raw.variantId && Number(i.quantity) === quantity &&
        toCents(i.unit_price) === toCents(price))
      const matched = matchIdx >= 0 ? unmatchedOld.splice(matchIdx, 1)[0] : null
      const lineTotalCents = matched ? toCents(matched.total) : toCents(price * quantity)
      subtotalCents += lineTotalCents
      lineRows.push({
        variantId: raw.variantId, quantity, price,
        costPrice: matched ? Number(matched.unit_cost) || 0 : Number(row.cost_price) || 0,
        lineTotalCents,
        unit: matched ? String(matched.unit || 'piece') : 'piece',
        factor: matched ? Math.max(1, Math.trunc(Number(matched.unit_factor) || 1)) : 1,
      })
    }

    if (input.discount != null && (!Number.isFinite(input.discount) || input.discount < 0))
      throw new Error('الخصم غير صحيح')
    const discountCents = Math.max(0, toCents(input.discount ?? sale.discount))
    if (discountCents > subtotalCents) throw new Error('الخصم أكبر من الإجمالي')
    // Keep the invoice's own VAT terms (server edit already did): dropping
    // tax from the total while tax_amount stayed stale broke every
    // total = subtotal - discount + tax reconciliation downstream.
    const netCents = Math.max(0, subtotalCents - discountCents)
    const taxRate = Math.max(0, Math.min(100, Number(sale.tax_rate) || 0))
    const taxInclusive = Boolean(sale.tax_inclusive)
    const taxCents = taxRate > 0
      ? (taxInclusive ? netCents - toCents((netCents / 100) / (1 + taxRate / 100))
                      : toCents((netCents / 100) * (taxRate / 100)))
      : 0
    const totalCents = taxInclusive ? netCents : netCents + taxCents
    const customerId = input.customerId !== undefined ? input.customerId : sale.customer_id
    const subtotal = roundMoney(subtotalCents / 100), discount = roundMoney(discountCents / 100), total = roundMoney(totalCents / 100)
    // Keep the money already collected, preserving split allocations,
    // unless the edit explicitly switches the whole payment method.
    const oldPaidCents = toCents(sale.paid)
    let allocations: SalePaymentInput[] = []
    if (input.paymentMethod && input.paymentMethod !== sale.payment_method) {
      if (input.paymentMethod !== 'credit' && oldPaidCents > 0) {
        allocations = [{ method: input.paymentMethod, amount: roundMoney(Math.min(oldPaidCents, totalCents) / 100) }]
      }
    } else {
      let remainingCents = totalCents
      // Trim non-cash first so the drawer reversal stays exact.
      for (const allocation of [...oldAllocations].sort((a, b) => (a.method === 'cash' ? 1 : -1) - (b.method === 'cash' ? 1 : -1))) {
        const keptCents = Math.min(toCents(allocation.amount), remainingCents)
        if (keptCents > 0) allocations.push({ method: allocation.method, amount: roundMoney(keptCents / 100) })
        remainingCents -= keptCents
      }
    }
    allocations.sort((a, b) => b.amount - a.amount)
    const paidCents = allocations.reduce((sum, p) => sum + toCents(p.amount), 0)
    const paymentMethod: PaymentMethod = allocations[0]?.method ?? 'credit'
    if (paidCents < totalCents && !customerId) throw new Error('المتبقي بعد التعديل يحتاج عميلًا يتسجل عليه')
    const paid = roundMoney(paidCents / 100)
    const change = roundMoney(Math.max(0, oldPaidCents - totalCents) / 100)
    const receivable = roundMoney(Math.max(0, totalCents - paidCents) / 100)
    const date = input.date ?? sale.date

    run(db, 'DELETE FROM sale_items WHERE sale_id=?', [input.saleId])
    for (const line of lineRows) {
      run(db, 'INSERT INTO sale_items(id,sale_id,variant_id,quantity,unit_price,unit_cost,total,unit,unit_factor) VALUES(?,?,?,?,?,?,?,?,?)', [uuid(), input.saleId, line.variantId, line.quantity, line.price, line.costPrice, fromCents(line.lineTotalCents), line.unit, line.factor])
      applyStockDelta(db, { variantId: line.variantId, quantityChange: -line.quantity, type: 'SALE', referenceType: 'sale_edit', referenceId: input.saleId })
    }

    run(db, "UPDATE sales SET date=?,customer_id=?,subtotal=?,discount=?,tax_amount=?,total=?,paid=?,change=?,payment_method=? WHERE id=?", [date, customerId, subtotal, discount, fromCents(taxCents), total, paid, change, paymentMethod, input.saleId])
    run(db, 'DELETE FROM sale_payments WHERE sale_id=?', [input.saleId])
    for (const allocation of allocations) run(db, 'INSERT INTO sale_payments(id,sale_id,method,amount) VALUES(?,?,?,?)', [uuid(), input.saleId, allocation.method, allocation.amount])

    if (receivable > 0 && customerId) { run(db, "UPDATE customers SET balance=balance+?,updated_at=datetime('now') WHERE id=?", [receivable, customerId]); addCustomerDebit(db, customerId, receivable, 'sale_edit', input.saleId, 'مستحق بعد تعديل الفاتورة') }
    const newCash = allocations.find(p => p.method === 'cash')?.amount || 0
    if (newCash > 0) { const session = resolveTargetSession(db, sale.register_session_id); if (session) addCash(db, { sessionId: session.id, userId: input.userId, type: 'SALE', referenceType: 'sale', referenceId: input.saleId, amountIn: newCash, note: 'تحصيل بعد تعديل الفاتورة' }) }

    run(db, 'INSERT INTO audit_logs(id,user_id,action,entity,entity_id,before_json,after_json) VALUES(?,?,?,?,?,?,?)', [uuid(), input.userId, 'UPDATE', 'sale', input.saleId, JSON.stringify(before), JSON.stringify({ date, discount, total, paymentMethod, reason: input.reason || null })])
    enqueueSync(db, { entityType: 'sale', entityId: input.saleId, operation: 'update', payload: mapEntity(db, 'sale', input.saleId) })
    return query<any>(db, 'SELECT * FROM sales WHERE id=?', [input.saleId])[0]
  })
}

export async function resumeSale(input:{userId:string;saleId:string;managerApproved?:boolean}) {
 return withTransaction(db=>{
  const sale=query<any>(db,'SELECT * FROM sales WHERE id=?',[input.saleId])[0]
  if(!sale||sale.status!=='draft') throw new Error('يمكن استئناف الفواتير المسودة فقط')
  const session=query<{id:string}>(db,"SELECT id FROM register_sessions WHERE id=? AND status='open'",[sale.register_session_id])[0]
  if(!session) throw new Error('لا توجد وردية مفتوحة لاستئناف الفاتورة')
  const items=query<any>(db,'SELECT * FROM sale_items WHERE sale_id=?',[input.saleId])
  if(!items.length) throw new Error('لا يمكن استئناف مسودة بدون بنود')
  const role=(sale.created_role||'cashier') as 'admin'|'manager'|'cashier'
  const managerApproved=Number(sale.manager_approved||0)===1 || !!input.managerApproved
  if(input.managerApproved && Number(sale.manager_approved||0)!==1) run(db,"UPDATE sales SET manager_approved=1 WHERE id=?",[input.saleId])
  if(role==='cashier' && !managerApproved && Number(sale.discount||0)>Number(sale.subtotal||0)*0.05) throw new Error('لا يمكن استئناف الفاتورة: خصم الكاشير يتجاوز 5% ويحتاج موافقة المدير')
  for(const item of items){
   const priceCheck=checkLocalSalePrice(db,item.variant_id,Number(item.unit_price),role,managerApproved)
   if(!priceCheck.ok) throw new Error(`لا يمكن استئناف الفاتورة: ${priceCheck.error||'السعر غير مسموح'}`)
   const stock=query<{quantity:number}>(db,'SELECT quantity FROM product_variants WHERE id=?',[item.variant_id])[0]
   if(!stock||Number(stock.quantity)<Number(item.quantity))throw new Error('المخزون الحالي غير كافٍ لاستئناف الفاتورة')
  }
  for(const item of items) applyStockDelta(db,{variantId:item.variant_id,quantityChange:-item.quantity,type:'SALE',referenceType:'sale',referenceId:input.saleId})
  const receivable=fromCents(Math.max(0,toCents(sale.total)-toCents(sale.paid)))
  if(receivable>0&&sale.customer_id){run(db,"UPDATE customers SET balance=balance+?,updated_at=datetime('now') WHERE id=?",[receivable,sale.customer_id]);addCustomerDebit(db,sale.customer_id,receivable,'sale',input.saleId,'استحقاق فاتورة مستأنفة')}
  const resumeCash=cashAllocation(db,sale)
  if(resumeCash>0)addCash(db,{sessionId:session.id,userId:input.userId,type:'SALE',referenceType:'sale',referenceId:input.saleId,amountIn:resumeCash,note:'تحصيل فاتورة مستأنفة'})
  run(db,"UPDATE sales SET status='completed' WHERE id=?",[input.saleId])
  run(db,'INSERT INTO audit_logs(id,user_id,action,entity,entity_id,before_json,after_json) VALUES(?,?,?,?,?,?,?)',[uuid(),input.userId,'UPDATE','sale',input.saleId,JSON.stringify({status:'draft'}),JSON.stringify({status:'completed'})])
  enqueueSync(db,{entityType:'sale',entityId:input.saleId,operation:'resume',payload:mapEntity(db,'sale',input.saleId)})
  return query<any>(db,'SELECT * FROM sales WHERE id=?',[input.saleId])[0]
 })
}
