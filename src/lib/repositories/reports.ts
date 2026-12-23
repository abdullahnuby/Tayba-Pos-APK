import { getDb, query } from '../db/client'
import { calculateSaleProfit } from '../profit'
import { roundMoney } from '../money'
import { cairoDateString, cairoDayOf, addDaysISO, isValidDateOnly, monthsInRange } from '../cairo-date'

// Day boundaries are Cairo days, matching the server's
// (created_at AT TIME ZONE 'Africa/Cairo')::date bucketing. Stored local
// timestamps are ISO-Z or naive SQLite UTC, so SQL date() alone put a
// 00:30 Cairo sale in the previous (UTC) day. Queries fetch a ±1 day
// widened window and the exact Cairo day is decided in JS.
const MAX_REPORT_PERIOD_DAYS = 366
function range(from?: string|null, to?: string|null) {
  const end = to || cairoDateString()
  const start = from || addDaysISO(end, -30)
  if (!isValidDateOnly(start) || !isValidDateOnly(end) || start > end) throw new Error('الفترة الزمنية غير صحيحة')
  const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1
  if (days > MAX_REPORT_PERIOD_DAYS) throw new Error(`فترة التقرير أطول من الحد الأقصى (${MAX_REPORT_PERIOD_DAYS} يوم) — قسّمها على فترات أصغر`)
  return {start,end,wideStart:addDaysISO(start,-1),wideEnd:addDaysISO(end,1)}
}
function inCairoPeriod<T extends Record<string,any>>(rows:T[], field:string, start:string, end:string):T[] {
  return rows.filter(r => { const day = cairoDayOf(r[field]); return day >= start && day <= end })
}
function aggregateExpenses(rows:any[]) {
  const map=new Map<string,any>()
  for(const r of rows){const key=`${r.category}\u0000${r.expense_type}`;const x=map.get(key)||{category:r.category,expense_type:r.expense_type,total:0,count:0};x.total+=Number(r.amount||0);x.count+=1;map.set(key,x)}
  return [...map.values()].sort((a,b)=>b.total-a.total)
}

export async function fullReports(from?:string|null,to?:string|null){
  const db=await getDb(); const {start,end,wideStart,wideEnd}=range(from,to)
  const sales=inCairoPeriod(query<any>(db,`SELECT * FROM sales WHERE status='completed' AND date(date) BETWEEN date(?) AND date(?) ORDER BY date`,[wideStart,wideEnd]),'date',start,end)
  const purchases=inCairoPeriod(query<any>(db,`SELECT * FROM purchases WHERE status='completed' AND date(date) BETWEEN date(?) AND date(?) ORDER BY date`,[wideStart,wideEnd]),'date',start,end)
  const saleReturns=inCairoPeriod(query<any>(db,`SELECT * FROM sale_returns WHERE status='completed' AND date(date) BETWEEN date(?) AND date(?) ORDER BY date`,[wideStart,wideEnd]),'date',start,end)
  const saleItems=query<any>(db,`SELECT si.*,s.date sale_date,p.name product_name,v.sku,v.size,v.color,c.name category_name FROM sale_items si JOIN sales s ON s.id=si.sale_id JOIN product_variants v ON v.id=si.variant_id JOIN products p ON p.id=v.product_id JOIN categories c ON c.id=p.category_id WHERE s.status='completed' AND date(s.date) BETWEEN date(?) AND date(?)`,[wideStart,wideEnd]).filter((r:any)=>{const day=cairoDayOf(r.sale_date);return day>=start&&day<=end})
  const totalSales=sales.reduce((a,r)=>a+Number(r.total||0),0)
  const totalPurchases=purchases.reduce((a,r)=>a+Number(r.total||0),0)
  const totalReturns=saleReturns.reduce((a,r)=>a+Number(r.total||0),0)
  const returnItems=inCairoPeriod(query<any>(db,`SELECT sri.*,sr.date return_date,sr.refund_method,si.unit_cost sale_unit_cost,si.unit_price sale_unit_price,p.name product_name,v.sku,c.name category_name,os.tax_amount sale_tax_amount,os.tax_inclusive sale_tax_inclusive,os.subtotal sale_subtotal,os.discount sale_discount FROM sale_return_items sri JOIN sale_returns sr ON sr.id=sri.sale_return_id JOIN sale_items si ON si.id=sri.sale_item_id JOIN sales os ON os.id=sr.sale_id JOIN product_variants v ON v.id=sri.variant_id JOIN products p ON p.id=v.product_id LEFT JOIN categories c ON c.id=p.category_id WHERE sr.status='completed' AND date(sr.date) BETWEEN date(?) AND date(?)`,[wideStart,wideEnd]),'return_date',start,end)
  const returnCogs=returnItems.reduce((a,r)=>a+Number(r.sale_unit_cost||0)*Number(r.quantity||0),0)
  const saleProfitMap=new Map<string,{revenue:number;cogs:number;profit:number}>()
  for(const sale of sales){ const items=saleItems.filter(i=>i.sale_id===sale.id).map(i=>({quantity:Number(i.quantity||0),unitPrice:Number(i.unit_price||0),unitCost:Number(i.unit_cost||0),total:Number(i.total||0)})); const calc=calculateSaleProfit({subtotal:Number(sale.subtotal||0),discount:Number(sale.discount||0),taxAmount:Number(sale.tax_amount||0),taxInclusive:Boolean(sale.tax_inclusive),items}); saleProfitMap.set(sale.id,{revenue:calc.revenue,cogs:calc.cogs,profit:calc.profit}) }
  const cogs=[...saleProfitMap.values()].reduce((a,r)=>a+r.cogs,0)
  const taxTotal=sales.reduce((a,r)=>a+Number(r.tax_amount||0),0)
  const returnsExTax=returnItems.reduce((a,r)=>a+Number(r.total||0)*(r.sale_tax_inclusive&&(Number(r.sale_subtotal)-Number(r.sale_discount))>0?1-Number(r.sale_tax_amount||0)/(Number(r.sale_subtotal)-Number(r.sale_discount)):1),0)
  const netSales=totalSales-taxTotal-returnsExTax
  const netCogs=cogs-returnCogs
  const grossProfit=netSales-netCogs
  const bestMap=new Map<string,any>(); const catMap=new Map<string,number>(); const methodMap=new Map<string,number>()
  for(const sale of sales){const items=saleItems.filter(i=>i.sale_id===sale.id);const discounts=calculateSaleProfit({subtotal:Number(sale.subtotal||0),discount:Number(sale.discount||0),taxAmount:Number(sale.tax_amount||0),taxInclusive:Boolean(sale.tax_inclusive),items:items.map(i=>({quantity:Number(i.quantity||0),unitPrice:Number(i.unit_price||0),unitCost:Number(i.unit_cost||0),total:Number(i.total||0)}))}).allocatedDiscounts;items.forEach((r,idx)=>{const lineRevenue=Math.max(0,Number(r.total||0)-Number(discounts[idx]||0));const x=bestMap.get(r.variant_id)||{id:r.variant_id,name:r.product_name,sku:r.sku,qty:0,revenue:0,profit:0};x.qty+=Number(r.quantity);x.revenue+=lineRevenue;x.profit+=lineRevenue-Number(r.unit_cost)*Number(r.quantity);bestMap.set(r.variant_id,x);catMap.set(r.category_name,(catMap.get(r.category_name)||0)+lineRevenue)})}
  for(const r of sales) methodMap.set(r.payment_method,(methodMap.get(r.payment_method)||0)+Number(r.total||0))
  for(const r of returnItems){
    const exTax=Number(r.total||0)*(r.sale_tax_inclusive&&(Number(r.sale_subtotal)-Number(r.sale_discount))>0?1-Number(r.sale_tax_amount||0)/(Number(r.sale_subtotal)-Number(r.sale_discount)):1)
    const x=bestMap.get(r.variant_id)||{id:r.variant_id,name:r.product_name,sku:r.sku,qty:0,revenue:0,profit:0}
    x.qty-=Number(r.quantity||0);x.revenue-=exTax;x.profit-=exTax-Number(r.sale_unit_cost||0)*Number(r.quantity||0);bestMap.set(r.variant_id,x)
    const cat=r.category_name||'بدون تصنيف';catMap.set(cat,(catMap.get(cat)||0)-exTax)
  }
  for(const r of saleReturns) methodMap.set(r.refund_method,(methodMap.get(r.refund_method)||0)-Number(r.total||0))
  const daily:any[]=[]; for(let d=start; d<=end; d=addDaysISO(d,1)) daily.push({date:d,sales:0,profit:0,purchases:0,returns:0})
  const byDay=new Map(daily.map(x=>[x.date,x])); for(const r of sales){const x=byDay.get(cairoDayOf(r.date));if(x){x.sales+=Number(r.total||0);const items=saleItems.filter(i=>i.sale_id===r.id);x.profit+=Number(saleProfitMap.get(r.id)?.profit||0)}}
  for(const r of purchases){const x=byDay.get(cairoDayOf(r.date));if(x)x.purchases+=Number(r.total||0)}
  for(const r of saleReturns){const x=byDay.get(cairoDayOf(r.date));if(x){x.returns+=Number(r.total||0);x.sales-=Number(r.total||0)}}
  for(const r of returnItems){const x=byDay.get(cairoDayOf(r.return_date)); if(x) x.profit += -(Number(r.total||0)*(r.sale_tax_inclusive&&(Number(r.sale_subtotal)-Number(r.sale_discount))>0?1-Number(r.sale_tax_amount||0)/(Number(r.sale_subtotal)-Number(r.sale_discount)):1) - Number(r.sale_unit_cost||0)*Number(r.quantity||0))}
  const inventory=query<any>(db,`SELECT COALESCE(SUM(quantity*cost_price),0) cost_value,COALESCE(SUM(quantity*sell_price),0) retail_value,COUNT(*) variants,COALESCE(SUM(CASE WHEN quantity>0 AND quantity<=min_quantity THEN 1 ELSE 0 END),0) low_stock,COALESCE(SUM(CASE WHEN quantity<=0 THEN 1 ELSE 0 END),0) out_of_stock FROM product_variants`)[0]
  const customerBalance=query<any>(db,'SELECT COALESCE(SUM(balance),0) value FROM customers WHERE balance>0')[0]?.value||0
  const supplierBalance=query<any>(db,'SELECT COALESCE(SUM(balance),0) value FROM suppliers WHERE balance>0')[0]?.value||0
  const expenseRows=aggregateExpenses(inCairoPeriod(query<any>(db,`SELECT category,expense_type,amount,date FROM expenses WHERE date(date) BETWEEN date(?) AND date(?)`,[wideStart,wideEnd]),'date',start,end))
  const totalExpenses=expenseRows.reduce((a,r)=>a+Number(r.total||0),0)
  const operatingNetProfit=grossProfit-totalExpenses
  const totalUnits=saleItems.reduce((a,r)=>a+Number(r.quantity||0),0)
  return {
    from:start,to:end,
    salesCount:sales.length,purchasesCount:purchases.length,returnsCount:saleReturns.length,totalUnits,
    totalSales:roundMoney(totalSales),netSales:roundMoney(netSales),totalReturns:roundMoney(totalReturns),taxTotal:roundMoney(taxTotal),deliveryFees:roundMoney(sales.reduce((a,r)=>a+Number(r.delivery_fee||0),0)),totalPurchases:roundMoney(totalPurchases),
    cogs:roundMoney(cogs-returnCogs),grossProfit:roundMoney(grossProfit),totalExpenses:roundMoney(totalExpenses),netProfit:roundMoney(operatingNetProfit),
    totalProfit:roundMoney(operatingNetProfit),profitMargin:netSales>0?roundMoney(operatingNetProfit/netSales*100):0,grossMargin:netSales>0?roundMoney(grossProfit/netSales*100):0,
    expensesByCategory:expenseRows.map(r=>({category:r.category,type:r.expense_type,total:roundMoney(Number(r.total||0)),count:r.count})),
    bestSelling:[...bestMap.values()].sort((a,b)=>b.qty-a.qty).slice(0,10),
    salesByCategory:[...catMap].map(([name,value])=>({name,value:roundMoney(Number(value))})).sort((a,b)=>b.value-a.value),
    salesByMethod:[...methodMap].map(([name,value])=>({name,value:roundMoney(Number(value))})),
    dailyTrend:daily,
    inventory:{...inventory,cost_value:Number(inventory.cost_value||0),retail_value:Number(inventory.retail_value||0),potential_profit:Number(inventory.retail_value||0)-Number(inventory.cost_value||0)},
    customerBalance:Number(customerBalance),supplierBalance:Number(supplierBalance)
  }
}

export async function registerReport(from?:string|null,to?:string|null){
 const db=await getDb();const {start,end,wideStart,wideEnd}=range(from,to);return inCairoPeriod(query<any>(db,`SELECT rs.*,u.name user_name FROM register_sessions rs JOIN users u ON u.id=rs.user_id WHERE date(rs.opened_at) BETWEEN date(?) AND date(?) ORDER BY rs.opened_at DESC`,[wideStart,wideEnd]),'opened_at',start,end)
}

/**
 * Real income statement (P&L): net sales - COGS = gross profit, then subtract every
 * actual operating expense (rent, salaries, utilities, one-off costs...) posted in the
 * period to get real net profit — not just inventory/stock numbers.
 */
export async function profitLossStatement(from?:string|null,to?:string|null){
  const db=await getDb(); const {start,end,wideStart,wideEnd}=range(from,to)
  const sales=inCairoPeriod(query<any>(db,`SELECT * FROM sales WHERE status='completed' AND date(date) BETWEEN date(?) AND date(?)`,[wideStart,wideEnd]),'date',start,end)
  const saleItems=query<any>(db,`SELECT si.*,s.date sale_date FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.status='completed' AND date(s.date) BETWEEN date(?) AND date(?)`,[wideStart,wideEnd]).filter((r:any)=>{const day=cairoDayOf(r.sale_date);return day>=start&&day<=end})
  const saleReturns=inCairoPeriod(query<any>(db,`SELECT * FROM sale_returns WHERE status='completed' AND date(date) BETWEEN date(?) AND date(?)`,[wideStart,wideEnd]),'date',start,end)
  const returnItems=inCairoPeriod(query<any>(db,`SELECT sri.*,sr.date return_date, si.unit_cost sale_unit_cost, os.tax_amount sale_tax_amount, os.tax_inclusive sale_tax_inclusive, os.subtotal sale_subtotal, os.discount sale_discount FROM sale_return_items sri JOIN sale_returns sr ON sr.id=sri.sale_return_id JOIN sale_items si ON si.id=sri.sale_item_id JOIN sales os ON os.id=sr.sale_id WHERE sr.status='completed' AND date(sr.date) BETWEEN date(?) AND date(?)`,[wideStart,wideEnd]),'return_date',start,end)
  let revenue=0, cogs=0
  for(const sale of sales){
    const items=saleItems.filter(i=>i.sale_id===sale.id).map(i=>({quantity:Number(i.quantity||0),unitPrice:Number(i.unit_price||0),unitCost:Number(i.unit_cost||0),total:Number(i.total||0)}))
    const calc=calculateSaleProfit({subtotal:Number(sale.subtotal||0),discount:Number(sale.discount||0),taxAmount:Number(sale.tax_amount||0),taxInclusive:Boolean(sale.tax_inclusive),items})
    revenue+=calc.revenue; cogs+=calc.cogs
  }
  const totalReturns=returnItems.reduce((a,r)=>a+Number(r.total||0)*(r.sale_tax_inclusive&&(Number(r.sale_subtotal)-Number(r.sale_discount))>0?1-Number(r.sale_tax_amount||0)/(Number(r.sale_subtotal)-Number(r.sale_discount)):1),0)
  const returnCogs=returnItems.reduce((a,r)=>a+Number(r.sale_unit_cost||0)*Number(r.quantity||0),0)
  const netSales=revenue-totalReturns
  const netCogs=cogs-returnCogs
  const grossProfit=netSales-netCogs

  const expenseRows=aggregateExpenses(inCairoPeriod(query<any>(db,`SELECT category,expense_type,amount,date FROM expenses WHERE date(date) BETWEEN date(?) AND date(?)`,[wideStart,wideEnd]),'date',start,end))
  const totalExpenses=expenseRows.reduce((a,r)=>a+Number(r.total||0),0)
  const fixedExpenses=expenseRows.filter(r=>r.expense_type==='fixed').reduce((a,r)=>a+Number(r.total||0),0)
  const operatingExpenses=totalExpenses-fixedExpenses
  const netProfit=grossProfit-totalExpenses

  // Budget vs actual, by the calendar month(s) covered by the period
  const monthList=monthsInRange(start,end)
  const budgetRows = monthList.length ? query<any>(db,`SELECT category,SUM(planned_amount) planned FROM budgets WHERE period_month IN (${monthList.map(()=>'?').join(',')}) GROUP BY category`,monthList) : []
  const actualByCategory=new Map<string,number>()
  for(const r of expenseRows) actualByCategory.set(r.category,(actualByCategory.get(r.category)||0)+Number(r.total||0))
  const budgetVsActual=budgetRows.map(b=>({category:b.category,planned:Number(b.planned||0),actual:Number(actualByCategory.get(b.category)||0),variance:Number(b.planned||0)-Number(actualByCategory.get(b.category)||0)}))

  return {
    from:start, to:end,
    revenue:roundMoney(netSales), returns:roundMoney(totalReturns), taxCollected:roundMoney(sales.reduce((a,r)=>a+Number(r.tax_amount||0),0)), deliveryFees:roundMoney(sales.reduce((a,r)=>a+Number(r.delivery_fee||0),0)), cogs:roundMoney(netCogs), grossProfit:roundMoney(grossProfit),
    grossMargin: netSales>0? roundMoney(grossProfit/netSales*100):0,
    operatingExpenses:roundMoney(operatingExpenses), fixedExpenses:roundMoney(fixedExpenses), totalExpenses:roundMoney(totalExpenses),
    expensesByCategory: expenseRows.map(r=>({category:r.category,type:r.expense_type,total:roundMoney(Number(r.total||0)),count:r.count})),
    netProfit:roundMoney(netProfit),
    netMargin: netSales>0? roundMoney(netProfit/netSales*100):0,
    budgetVsActual,
  }
}
