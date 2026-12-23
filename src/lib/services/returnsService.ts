import { v4 as uuid } from 'uuid'
import { query, run, withTransaction } from '../db/client'
import { applyStockDelta } from '../repositories/inventory'
import { enqueueSync } from '../sync/queue'
import type { Database } from 'sql.js'
import type { PaymentMethod } from '../types'
import { mapEntity } from '../sync/mapper'
import { addCustomerCredit, addSupplierDebit, addCash, reverseAverageCost } from '../accounting'
import { resolveTargetSession } from './registerSessionResolver'
import { priceSaleReturn, type RefundMethod, type RefundPortion } from '../return-pricing'

export interface SaleReturnLine { saleItemId:string; variantId:string; quantity:number }

/**
 * Later settlements allocated to this invoice. The local DB records
 * customer payments without an allocation table, so allocate exactly
 * like the server does at payment time: a payment naming a sale settles
 * it first, the rest fills open invoices oldest-first (only invoices
 * that already existed when the payment landed). A credit invoice the
 * customer has since settled therefore refunds in cash instead of
 * swallowing another invoice's remaining debt.
 */
export function localLaterPayments(db:Database,sale:any):Array<{method:'cash'|'card'|'transfer';amount:number}>{
  if(!sale?.customer_id)return []
  const round=(v:number)=>Math.round(v*100)/100
  const sales=query<any>(db,`SELECT s.id,s.total,s.paid,s.created_at,
      COALESCE((SELECT SUM(sr.total) FROM sale_returns sr WHERE sr.sale_id=s.id AND sr.status='completed'),0) returned
    FROM sales s WHERE s.customer_id=? AND s.status='completed'
    ORDER BY s.created_at,s.rowid`,[sale.customer_id])
  const room=new Map<string,number>(sales.map((r:any)=>[r.id,Math.max(0,round(Number(r.total)-Number(r.paid||0)-Number(r.returned||0)))]))
  const allocated=new Map<string,Map<string,number>>()
  const take=(saleId:string,method:string,amount:number)=>{
    const use=Math.min(amount,room.get(saleId)||0)
    if(use<=0)return 0
    room.set(saleId,round((room.get(saleId)||0)-use))
    const byMethod=allocated.get(saleId)||new Map<string,number>()
    byMethod.set(method,round((byMethod.get(method)||0)+use))
    allocated.set(saleId,byMethod)
    return use
  }
  const payments=query<any>(db,`SELECT amount,method,sale_id,COALESCE(created_at,date) at
    FROM customer_payments WHERE customer_id=? ORDER BY COALESCE(created_at,date),rowid`,[sale.customer_id])
  for(const payment of payments){
    let remaining=round(Number(payment.amount)||0)
    const method=['cash','card','transfer'].includes(payment.method)?payment.method:'cash'
    if(payment.sale_id&&room.has(payment.sale_id))remaining=round(remaining-take(payment.sale_id,method,remaining))
    for(const inv of sales){
      if(remaining<=0)break
      if(String(inv.created_at)>String(payment.at))continue
      remaining=round(remaining-take(inv.id,method,remaining))
    }
  }
  return [...(allocated.get(sale.id)||new Map<string,number>()).entries()]
    .map(([method,amount])=>({method:method as 'cash'|'card'|'transfer',amount}))
    .filter(p=>p.amount>0)
}

export function localPriorRefunds(db:Database,saleId:string){
  return query<any>(db,`SELECT rr.method,COALESCE(SUM(rr.amount),0) amount
    FROM sale_return_refunds rr JOIN sale_returns sr ON sr.id=rr.sale_return_id
    WHERE sr.sale_id=? AND sr.status='completed' GROUP BY rr.method`,[saleId])
    .map(r=>({method:r.method,amount:Number(r.amount)}))
}
export interface PurchaseReturnLine { variantId:string; quantity:number; purchaseItemId?:string }
function nextNo(db:Database,type:'SALE_RETURN'|'PURCHASE_RETURN'){const d=new Date();const key=`${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;const row=query<{current_value:number}>(db,'SELECT current_value FROM document_sequences WHERE document_type=? AND date_key=?',[type,key])[0];const n=(row?.current_value??0)+1;run(db,`INSERT INTO document_sequences(document_type,date_key,current_value) VALUES(?,?,?) ON CONFLICT(document_type,date_key) DO UPDATE SET current_value=excluded.current_value`,[type,key,n]);return `${key}${String(n).padStart(4,'0')}`}

/**
 * Sale return priced from the stored invoice: line totals (not rounded
 * unit prices), invoice discount shared across lines, and the refund split
 * exactly the way the customer originally paid — cash portion from the
 * drawer, card/transfer back to source, unpaid remainder off the customer
 * balance. The client cannot choose a different refund method.
 */
export async function returnSale(input:{
  userId:string;
  role:'admin'|'manager'|'cashier';
  managerApproved?:boolean;
  saleId:string;
  customerId?:string|null;
  lines:SaleReturnLine[];
  refundMethod?:RefundMethod;
  reason?:string;
  notes?:string;
  idempotencyKey?:string;
}){
 return withTransaction(db=>{
  if(!input.lines.length)throw new Error('لم يتم اختيار أصناف للمرتجع')
  if(input.idempotencyKey){
    const prior=query<any>(db,'SELECT id,return_no,total,refund_method FROM sale_returns WHERE idempotency_key=? LIMIT 1',[input.idempotencyKey])[0]
    if(prior){
      const portions=query<any>(db,'SELECT method,amount FROM sale_return_refunds WHERE sale_return_id=? ORDER BY amount DESC',[prior.id])
        .map(r=>({method:r.method,amount:Number(r.amount)}))
      return {id:prior.id,returnNo:prior.return_no,total:Number(prior.total),refundMethod:prior.refund_method,portions}
    }
  }
  const sale=query<any>(db,'SELECT * FROM sales WHERE id=?',[input.saleId])[0]
  if(sale?.source==='online')throw new Error('دي فاتورة طلب متجر إلكتروني — الإلغاء والتعديل والمرتجع يتم من طلب المتجر نفسه عشان المخزون والفلوس ما يتضاعفوش')
  if(!sale||sale.status!=='completed')throw new Error('الفاتورة غير صالحة للمرتجع')
  if(input.role==='cashier'&&sale.user_id!==input.userId)throw new Error('الكاشير يرجّع فواتيره فقط — مرتجع فاتورة بائع آخر يحتاج مديرًا')
  const customerId=input.customerId??sale.customer_id??null
  if(sale.customer_id&&customerId&&customerId!==sale.customer_id)throw new Error('عميل المرتجع لا يطابق عميل الفاتورة')

  const requested=new Map<string,SaleReturnLine>()
  for(const l of input.lines){
    if(!Number.isInteger(l.quantity)||l.quantity<=0)throw new Error('كمية مرتجع غير صحيحة')
    const old=requested.get(l.saleItemId)
    requested.set(l.saleItemId,old?{...old,quantity:old.quantity+l.quantity}:{...l})
  }

  const saleItems=query<any>(db,'SELECT id,variant_id,quantity,unit_price,total FROM sale_items WHERE sale_id=?',[input.saleId])
  const priorItems=query<any>(db,`SELECT sri.sale_item_id,sri.quantity,sri.total
    FROM sale_return_items sri JOIN sale_returns sr ON sr.id=sri.sale_return_id
    WHERE sr.sale_id=? AND sr.status='completed'`,[input.saleId])
  const priorQty=new Map<string,number>()
  for(const row of priorItems)priorQty.set(row.sale_item_id,(priorQty.get(row.sale_item_id)||0)+Number(row.quantity))
  for(const line of requested.values()){
    const item=saleItems.find((row:any)=>row.id===line.saleItemId)
    if(!item)throw new Error('بند الفاتورة غير موجود')
    if(item.variant_id!==line.variantId)throw new Error('الصنف لا يطابق بند الفاتورة')
    if((priorQty.get(line.saleItemId)||0)+line.quantity>Number(item.quantity))throw new Error('كمية المرتجع تتجاوز الكمية المباعة')
  }

  const payments=query<any>(db,'SELECT method,amount FROM sale_payments WHERE sale_id=?',[input.saleId])
    .map(r=>({method:r.method,amount:Number(r.amount)}))
  const priced=priceSaleReturn({
    subtotal:Number(sale.subtotal),discount:Number(sale.discount),total:Number(sale.total),
    paid:Number(sale.paid),paymentMethod:sale.payment_method,payments,
    laterPayments:localLaterPayments(db,sale),priorRefunds:localPriorRefunds(db,input.saleId),
    lines:saleItems.map((row:any)=>({id:row.id,quantity:Number(row.quantity),total:Number(row.total),alreadyReturned:priorQty.get(row.id)||0})),
    requested:Object.fromEntries([...requested.values()].map(l=>[l.saleItemId,l.quantity])),
  })
  if(priced.totalCents<=0)throw new Error('قيمة المرتجع صفر')

  // The credit portion is capped at what this invoice still owes (later
  // settlements refund by their own method); this balance cap is only a
  // guard against inconsistent legacy balances.
  let portions:Array<{method:RefundPortion['method'];amount:number}>=priced.portions.map(p=>({method:p.method,amount:p.amount}))
  const creditPortion=portions.find(p=>p.method==='credit')?.amount||0
  let creditApplied=0
  if(creditPortion>0){
    if(!customerId)throw new Error('جزء المرتجع الآجل يحتاج عميل الفاتورة')
    const balance=Number(query<any>(db,'SELECT balance FROM customers WHERE id=?',[customerId])[0]?.balance||0)
    creditApplied=Math.min(creditPortion,Math.max(0,balance))
    const excess=Math.round((creditPortion-creditApplied)*100)/100
    if(excess>0){
      portions=portions.filter(p=>p.method!=='credit')
      if(creditApplied>0)portions.push({method:'credit',amount:creditApplied})
      const cash=portions.find(p=>p.method==='cash')
      if(cash)cash.amount=Math.round((cash.amount+excess)*100)/100
      else portions.push({method:'cash',amount:excess})
    }
  }
  portions=portions.filter(p=>p.amount>0).sort((a,b)=>b.amount-a.amount)
  const refundMethod:RefundMethod=portions.length===1?portions[0].method:'mixed'
  if(input.refundMethod&&input.refundMethod!==refundMethod){
    throw new Error(`طريقة الرد تتحدد من طريقة دفع الفاتورة الأصلية (${refundMethod}) ولا يمكن تغييرها`)
  }
  const cashPortion=portions.find(p=>p.method==='cash')?.amount||0
  // Security: the 200 manager threshold applies to the whole refund,
  // every method — a large card/transfer refund is the same exposure.
  if(priced.total>200&&input.role==='cashier'&&!input.managerApproved){
    throw new Error('مرتجع أكبر من 200 يحتاج موافقة المدير')
  }
  const session=cashPortion>0?resolveTargetSession(db,sale.register_session_id):null
  if(cashPortion>0&&!session)throw new Error('يلزم وجود وردية مفتوحة لتسجيل رد النقد')

  const id=uuid(),no=nextNo(db,'SALE_RETURN')
  const noteText=`${input.notes??''}${input.idempotencyKey?` [idem:${input.idempotencyKey}]`:''}`.trim()||null
  run(db,`INSERT INTO sale_returns(id,return_no,sale_id,customer_id,subtotal,total,reason,notes,status,refund_method,idempotency_key,manager_approved) VALUES(?,?,?,?,?,?,?,?, 'completed',?,?,?)`,
    [id,no,input.saleId,customerId,priced.total,priced.total,input.reason??null,noteText,refundMethod,input.idempotencyKey??null,input.managerApproved?1:0])
  for(const line of priced.lines){
    const variantId=saleItems.find((row:any)=>row.id===line.id).variant_id
    run(db,`INSERT INTO sale_return_items(id,sale_return_id,sale_item_id,variant_id,quantity,unit_price,total) VALUES(?,?,?,?,?,?,?)`,
      [uuid(),id,line.id,variantId,line.quantity,line.unitPrice,line.total])
    applyStockDelta(db,{variantId,quantityChange:line.quantity,type:'SALE_RETURN',referenceType:'sale_return',referenceId:id})
  }
  for(const portion of portions){
    run(db,'INSERT INTO sale_return_refunds(id,sale_return_id,method,amount) VALUES(?,?,?,?)',[uuid(),id,portion.method,portion.amount])
  }
  if(creditApplied>0&&customerId){
    run(db,"UPDATE customers SET balance=MAX(0,balance-?),updated_at=datetime('now') WHERE id=?",[creditApplied,customerId])
    addCustomerCredit(db,customerId,creditApplied,'sale_return',id,'خصم مرتجع من مديونية العميل')
  }
  if(cashPortion>0&&session){
    addCash(db,{sessionId:session.id,userId:input.userId,type:'SALE_RETURN',referenceType:'sale_return',referenceId:id,amountOut:cashPortion,note:'رد مرتجع نقدي'})
  }
  // Card/transfer portions never touch the drawer; they are traced in
  // sale_return_refunds and the audit log.
  run(db,`INSERT INTO audit_logs(id,user_id,action,entity,entity_id,after_json) VALUES(?,?,?,?,?,?)`,
    [uuid(),input.userId,'CREATE','sale_return',id,JSON.stringify({returnNo:no,saleId:input.saleId,total:priced.total,refundMethod,portions})])
  enqueueSync(db,{entityType:'sale_return',entityId:id,operation:'create',payload:mapEntity(db,'sale_return',id)})
  return {id,returnNo:no,total:priced.total,refundMethod,portions}
 })
}

export async function returnPurchase(input:{userId:string;purchaseId:string;supplierId:string;lines:PurchaseReturnLine[];refundMethod?:PaymentMethod;reason?:string;notes?:string;idempotencyKey?:string}){
 return withTransaction(db=>{
  if(!input.lines.length)throw new Error('لم يتم اختيار أصناف للمرتجع')
  if(input.idempotencyKey){ const prior=query<{id:string;return_no:string;total:number}>(db,'SELECT id,return_no,total FROM purchase_returns WHERE idempotency_key=? LIMIT 1',[input.idempotencyKey])[0]; if(prior) return {id:prior.id,returnNo:prior.return_no,total:Number(prior.total),refundMethod:input.refundMethod??'credit'} }
  const purchase=query<any>(db,'SELECT * FROM purchases WHERE id=?',[input.purchaseId])[0];if(!purchase||purchase.status!=='completed'||purchase.supplier_id!==input.supplierId)throw new Error('فاتورة الشراء غير صالحة')
  const payableFactor=Number(purchase.subtotal)>0?Number(purchase.total)/Number(purchase.subtotal):1
  const taxFactor=Number(purchase.subtotal)>0?Number(purchase.tax_amount||0)/Number(purchase.subtotal):0
  let total=0,taxTotal=0;const rows:{itemId:string;variantId:string;qty:number;cost:number;lineTotal:number}[]=[]
  // Allocate against the invoice's own lines (bought − already returned −
  // allocated here): the same line addressed by purchaseItemId AND by
  // variantId used to pass the per-line cap twice, and a variant return
  // stopped at the first of several duplicate lines. Mirrors the server.
  const purchaseItems=query<any>(db,'SELECT * FROM purchase_items WHERE purchase_id=? ORDER BY rowid',[input.purchaseId])
  const leftByItem=new Map<string,number>(purchaseItems.map((item:any)=>{
    const already=query<{q:number}>(db,"SELECT COALESCE(SUM(quantity),0) q FROM purchase_return_items pri JOIN purchase_returns pr ON pr.id=pri.purchase_return_id WHERE pr.purchase_id=? AND pri.purchase_item_id=? AND pr.status='completed'",[input.purchaseId,item.id])[0]?.q??0
    return [item.id,Number(item.quantity)-Number(already)] as [string,number]
  }))
  for(const l of input.lines){
    if(!Number.isInteger(l.quantity)||l.quantity<=0)throw new Error('كمية مرتجع غير صحيحة')
    const candidates=l.purchaseItemId
      ? purchaseItems.filter((item:any)=>item.id===l.purchaseItemId&&(!l.variantId||item.variant_id===l.variantId))
      : purchaseItems.filter((item:any)=>item.variant_id===l.variantId)
    if(!candidates.length)throw new Error('الصنف غير موجود في فاتورة الشراء')
    let remaining=l.quantity
    for(const row of candidates){
      if(remaining<=0)break
      const left=leftByItem.get(row.id)||0
      const take=Math.min(left,remaining)
      if(take<=0)continue
      leftByItem.set(row.id,left-take);remaining-=take
      const grossShare=Number(row.gross_unit_cost??row.unit_cost)*take
      const lineTotal=Math.round(grossShare*payableFactor*100)/100
      total+=lineTotal;taxTotal+=grossShare*taxFactor
      rows.push({itemId:row.id,variantId:row.variant_id,qty:take,cost:Number(row.unit_cost),lineTotal})
    }
    if(remaining>0)throw new Error('كمية المرتجع تتجاوز الكمية المشتراة')
  }
  total=Math.round(total*100)/100;taxTotal=Math.round(taxTotal*100)/100
  const decByVariant=new Map<string,number>();for(const r of rows)decByVariant.set(r.variantId,(decByVariant.get(r.variantId)||0)+r.qty)
  for(const [variantId,qty] of decByVariant){ const stock=query<any>(db,'SELECT quantity FROM product_variants WHERE id=?',[variantId])[0]; if(!stock || Number(stock.quantity)<qty) throw new Error('المخزون الحالي لا يسمح بتنفيذ مرتجع الشراء بهذه الكمية') }
  const id=uuid(),no=nextNo(db,'PURCHASE_RETURN'),refund=input.refundMethod??'credit',noteText=`${input.notes??''}${input.idempotencyKey?` [idem:${input.idempotencyKey}]`:''}`.trim()||null
  if(!['credit','cash','card','transfer'].includes(refund)) throw new Error('طريقة رد غير صحيحة')
  const stillOwed=Math.max(0,Number(purchase.total)-Number(purchase.returned_amount||0)-Number(purchase.paid||0))
  const offset=Math.min(total,stillOwed)
  const excess=Math.round((total-offset)*100)/100
  const refundAmount=refund==='credit'?0:excess
  run(db,`INSERT INTO purchase_returns(id,return_no,purchase_id,supplier_id,total,tax_amount,refund_method,refund_amount,reason,notes,status,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,'completed',?)`,[id,no,input.purchaseId,input.supplierId,total,taxTotal,refund,refundAmount,input.reason??null,noteText,input.idempotencyKey??null])
  for(const r of rows){
    run(db,`INSERT INTO purchase_return_items(id,purchase_return_id,purchase_item_id,variant_id,quantity,unit_cost,total) VALUES(?,?,?,?,?,?,?)`,[uuid(),id,r.itemId,r.variantId,r.qty,r.cost,r.lineTotal])
    applyStockDelta(db,{variantId:r.variantId,quantityChange:-r.qty,type:'PURCHASE_RETURN',referenceType:'purchase_return',referenceId:id})
    reverseAverageCost(db,r.variantId,r.qty,r.cost)
  }
  run(db,'UPDATE purchases SET returned_amount=COALESCE(returned_amount,0)+? WHERE id=?',[total,input.purchaseId])
  const balanceDelta=offset+(refund==='credit'?excess:0)
  if(balanceDelta>0){run(db,"UPDATE suppliers SET balance=balance-?,updated_at=datetime('now') WHERE id=?",[balanceDelta,input.supplierId]);addSupplierDebit(db,input.supplierId,balanceDelta,'purchase_return',id,'خصم مرتجع مشتريات')}
  if(refundAmount>0&&refund==='cash'){
    const session=resolveTargetSession(db,purchase.register_session_id)
    addCash(db,{sessionId:session?.id??null,userId:input.userId,type:'PURCHASE_RETURN',referenceType:'purchase_return',referenceId:id,amountIn:refundAmount,note:'رد نقدي من المورد'})
  }
  run(db,`INSERT INTO audit_logs(id,user_id,action,entity,entity_id,after_json) VALUES(?,?,?,?,?,?)`,[uuid(),input.userId,'CREATE','purchase_return',id,JSON.stringify({returnNo:no,purchaseId:input.purchaseId,total})])
  enqueueSync(db,{entityType:'purchase_return',entityId:id,operation:'create',payload:mapEntity(db,'purchase_return',id)})
  return {id,returnNo:no,total,taxAmount:taxTotal,refundMethod:refund,refundAmount}
 })
}
