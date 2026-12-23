import { getDb, query, run, withTransaction } from '../db/client'
import { v4 as uuid } from 'uuid'
import type { RegisterSession } from '../types'
import { enqueueSync } from '../sync/queue'
import { cashExpected } from '../accounting'

export async function getOpenSession(userId:string):Promise<RegisterSession|null>{
  const db=await getDb()
  return query<RegisterSession>(db,"SELECT * FROM register_sessions WHERE user_id=? AND status='open' ORDER BY opened_at DESC LIMIT 1",[userId])[0]??null
}

export async function openSession(userId:string,openingFloat:number){
  if(!Number.isFinite(openingFloat)||openingFloat<0)throw new Error('الرصيد الافتتاحي غير صحيح')
  return withTransaction(db=>{
    if(!query(db,"SELECT id FROM register_sessions WHERE user_id=? AND status='open' LIMIT 1",[userId])[0]){
      const id=uuid()
      run(db,"INSERT INTO register_sessions(id,user_id,opening_float,status) VALUES(?,?,?,'open')",[id,userId,openingFloat])
      run(db,`INSERT INTO audit_logs(id,user_id,action,entity,entity_id,after_json) VALUES(?,?,?,?,?,?)`,[uuid(),userId,'OPEN','register_session',id,JSON.stringify({openingFloat})])
      enqueueSync(db,{entityType:'register_session',entityId:id,operation:'open',payload:{id,openingFloat,userId}})
      return query<RegisterSession>(db,'SELECT * FROM register_sessions WHERE id=?',[id])[0]
    }
    throw new Error('لديك وردية مفتوحة بالفعل')
  })
}

export async function closeSession(id:string,closingFloat:number){
  if(!Number.isFinite(closingFloat)||closingFloat<0)throw new Error('النقد الفعلي غير صحيح')
  return withTransaction(db=>{
    const session=query<any>(db,"SELECT id,user_id,opening_float,opened_at FROM register_sessions WHERE id=? AND status='open'",[id])[0]
    if(!session)throw new Error('الوردية غير موجودة أو مغلقة')

    const sales=query<any>(db,`SELECT
      COALESCE(SUM(total),0) totalSales,
      COUNT(*) invoiceCount,
      COALESCE(SUM(MAX(total-paid,0)),0) creditSales
      FROM sales WHERE register_session_id=? AND status='completed'`,[id])[0]||{}
    // Method totals come from allocations, so split/partial sales count
    // only what was actually taken by each method.
    const methodRows=query<any>(db,`SELECT sp.method,COALESCE(SUM(sp.amount),0) amount
      FROM sale_payments sp JOIN sales s ON s.id=sp.sale_id
      WHERE s.register_session_id=? AND s.status='completed' GROUP BY sp.method`,[id])
    const byMethod=(method:string)=>Number(methodRows.find((r:any)=>r.method===method)?.amount||0)
    const cashSales=byMethod('cash'),cardSales=byMethod('card'),transferSales=byMethod('transfer')
    const customerCash=Number(query<any>(db,"SELECT COALESCE(SUM(amount),0) amount FROM customer_payments WHERE register_session_id=? AND method='cash'",[id])[0]?.amount||0)
    // Cash refunds are what actually left this drawer in this shift,
    // regardless of which shift sold the original invoice.
    const cashRefunds=Number(query<any>(db,"SELECT COALESCE(SUM(amount_out),0) amount FROM cash_ledger WHERE register_session_id=? AND entry_type='SALE_RETURN'",[id])[0]?.amount||0)
    const expenses=Number(query<any>(db,"SELECT COALESCE(SUM(amount),0) amount FROM expenses WHERE register_session_id=?",[id])[0]?.amount||0)
    const cashIn=Number(query<any>(db,"SELECT COALESCE(SUM(amount_in),0) amount FROM cash_ledger WHERE register_session_id=? AND entry_type='CASH_IN'",[id])[0]?.amount||0)
    const cashOut=Number(query<any>(db,"SELECT COALESCE(SUM(amount_out),0) amount FROM cash_ledger WHERE register_session_id=? AND entry_type='CASH_OUT'",[id])[0]?.amount||0)
    const expected=cashExpected(db,id)-expenses
    // Everything else that moved the drawer (voids, purchases, supplier
    // cash...) so the report equation reconciles to expectedCash exactly.
    const openingFloat=Number(session.opening_float||0)
    const otherCashNet=Math.round((expected-(openingFloat+cashSales+customerCash+cashIn-cashRefunds-cashOut-expenses))*100)/100
    const difference=Number((closingFloat-expected).toFixed(2))

    run(db,"UPDATE register_sessions SET closing_float=?,expected_cash=?,difference=?,cash_sales=?,card_sales=?,transfer_sales=?,status='closed',closed_at=datetime('now') WHERE id=?",[
      closingFloat,expected,difference,cashSales,cardSales,transferSales,id
    ])
    run(db,`INSERT INTO audit_logs(id,user_id,action,entity,entity_id,after_json) VALUES(?,?,?,?,?,?)`,[uuid(),session.user_id,'CLOSE','register_session',id,JSON.stringify({closingFloat,expected,difference,cashSales,cardSales,transferSales})])
    enqueueSync(db,{entityType:'register_session',entityId:id,operation:'close',payload:{id,closingFloat,expected,difference,cashSales,cardSales,transferSales}})

    return {
      id, closingFloat, expected, difference,
      report:{
        invoiceCount:Number(sales.invoiceCount||0),
        cashSales,
        cardSales,
        transferSales,
        creditSales:Number(sales.creditSales||0),
        customerCash,
        cashRefunds,
        openingFloat,
        expectedCash:expected,
        closingFloat,
        difference,
        totalSales:Number(sales.totalSales||0),
        cashIn,
        cashOut,
        otherCashNet,
        expenses,
        openedAt:session.opened_at,
        closedAt:new Date().toISOString(),
      }
    }
  })
}
