// Products, variants, categories, brands, and stock adjustments.
import { v4 as uuid } from 'uuid'
import { getDb, query, run, withTransaction } from '../../db/client'
import { generateSku, generateAutoBarcode } from '../../identifiers'
import { adjustStock } from '../../repositories/inventory'
import { jsonResponse, body, rowToVariant, mapProduct, listProductsResponse, type RouteCtx } from '../shared'
import { parseArabicNumber } from '../../arabic-number'
import { PRODUCT_UNITS } from '../../product-excel-import'


function sizeOrNull(v:any){const s=String(v??'').trim();return s||null}
// Strict import numbers (mirror of the cloud strictPrice/strictInt):
// Arabic text numbers parse at face value; negative/fractional/invalid
// values reject the file with a clear error — never silently clamp to 0,
// floor a quantity, or invent a price for a missing column.
function strictNum(v:any,label:string,opts:{int?:boolean,min?:number,fallback?:number,required?:boolean}={}):number{
  if(v===null||v===undefined||String(v).trim()===''){
    if(opts.fallback!==undefined)return opts.fallback
    throw new Error(`${label} مطلوب في كل صف`)
  }
  const n=parseArabicNumber(v)
  if(n===null||!Number.isFinite(n))throw new Error(`${label} قيمة رقمية غير صالحة: ${String(v).slice(0,30)}`)
  if(opts.int&&!Number.isInteger(n))throw new Error(`${label} لازم يكون عددًا صحيحًا`)
  if(n<(opts.min??0))throw new Error(`${label} لا يمكن أن يكون أقل من ${opts.min??0}`)
  return n
}
function nullableNumber(v:any,label:string){if(v===null||v===undefined||String(v).trim()==='')return null;return strictNum(v,label)}
function strictUnit(v:any,label:string){const u=String(v||'piece').trim()||'piece';if(!PRODUCT_UNITS.includes(u))throw new Error(`${label} وحدة غير معروفة: ${u}`);return u}

export async function handleCatalogRoutes(ctx: RouteCtx): Promise<Response | null> {
  const { req, u, p, method, user } = ctx
  if(p==='/variants' && method==='GET'){ const q=(u.searchParams.get('search')||'').trim(); const limit=Math.max(1,Math.min(Number(u.searchParams.get('limit')||20),100)); if(!q)return jsonResponse({items:[]}); const db=await getDb(); const rows=query<any>(db,`SELECT v.*,p.name product_name,p.category_id,c.name category_name FROM product_variants v JOIN products p ON p.id=v.product_id JOIN categories c ON c.id=p.category_id WHERE v.sku LIKE ? OR COALESCE(v.barcode,'') LIKE ? ORDER BY v.sku LIMIT ${limit}`,[`%${q}%`,`%${q}%`]); return jsonResponse({items:rows.map((r:any)=>rowToVariant(r,['admin','manager'].includes(user!.role)))}) }
  if(p==='/stock-ledger' && method==='GET'){ const db=await getDb(); const vid=u.searchParams.get('variantId'); const type=u.searchParams.get('type'); const from=u.searchParams.get('from'); const to=u.searchParams.get('to'); const limit=Math.max(1,Math.min(Number(u.searchParams.get('limit')||200),1000)); const where=['1=1']; const params:any[]=[]; if(vid){where.push('sm.variant_id=?');params.push(vid)} if(type){where.push('sm.type=?');params.push(type)} if(from){where.push('date(sm.created_at)>=date(?)');params.push(from)} if(to){where.push('date(sm.created_at)<=date(?)');params.push(to)} const rows=query<any>(db,`SELECT sm.*,v.sku,v.size,v.color,p.name product_name FROM stock_movements sm JOIN product_variants v ON v.id=sm.variant_id JOIN products p ON p.id=v.product_id WHERE ${where.join(' AND ')} ORDER BY sm.created_at DESC LIMIT ${limit}`,params); return jsonResponse({items:rows}) }
  if(p==='/products' && method==='GET'){ return jsonResponse(await listProductsResponse(u,['admin','manager'].includes(user!.role))) }
  if(p==='/products/export' && method==='GET'){
    if(!['admin','manager'].includes(user!.role)) return jsonResponse({error:'صلاحية غير كافية'},403)
    const db=await getDb()
    const rows=query<any>(db,`SELECT p.name productName,c.name categoryName,COALESCE(b.name,'') brandName,v.sku,v.barcode,v.size,v.color,v.material,v.cost_price costPrice,v.sell_price sellPrice,v.quantity,v.min_quantity minQuantity,v.reorder_qty reorderQty,v.base_unit baseUnit,v.purchase_unit purchaseUnit,v.purchase_unit_factor purchaseUnitFactor,v.sale_unit saleUnit,v.sale_unit_factor saleUnitFactor,v.quarter_dozen_price quarterDozenPrice,v.half_dozen_price halfDozenPrice,v.dozen_price dozenPrice FROM products p JOIN categories c ON c.id=p.category_id LEFT JOIN brands b ON b.id=p.brand_id JOIN product_variants v ON v.product_id=p.id ORDER BY p.name,v.sku`)
    return jsonResponse({items:rows.map((r:any)=>({...r,costPrice:Number(r.costPrice||0),sellPrice:Number(r.sellPrice||0),quantity:Number(r.quantity||0),minQuantity:Number(r.minQuantity||0),reorderQty:Number(r.reorderQty||0),purchaseUnitFactor:Number(r.purchaseUnitFactor||1),saleUnitFactor:Number(r.saleUnitFactor||1),quarterDozenPrice:r.quarterDozenPrice==null?'':Number(r.quarterDozenPrice),halfDozenPrice:r.halfDozenPrice==null?'':Number(r.halfDozenPrice),dozenPrice:r.dozenPrice==null?'':Number(r.dozenPrice)}))})
  }
  if(p==='/products/import' && method==='POST'){
    if(!['admin','manager'].includes(user!.role)) return jsonResponse({error:'صلاحية غير كافية'},403)
    const b=await body(req); const rows=Array.isArray(b.rows)?b.rows:[]; const mode=b.mode==='skip'?'skip':'update'; const updateQuantities=b.updateQuantities===true
    if(!rows.length) return jsonResponse({error:'لا توجد صفوف للاستيراد'},400)
    if(rows.length>2000) return jsonResponse({error:'الحد الأقصى 2000 صف في المرة الواحدة — قسّم الملف'},400)
    // Validate the whole file first: one bad row rejects the import with
    // the row number, instead of clamping prices/quantities silently or
    // letting a duplicate SKU overwrite the row before it.
    const seenSkus=new Set<string>()
    try{
      rows.forEach((raw:any,i:number)=>{
        const at=`صف ${i+1}: `
        try{
          if(!String(raw?.productName||'').trim()||!String(raw?.categoryName||'').trim())throw new Error('اسم المنتج والتصنيف مطلوبان')
          strictNum(raw.costPrice,'سعر التكلفة'); strictNum(raw.sellPrice,'سعر البيع')
          strictNum(raw.quantity,'الكمية',{int:true})
          strictNum(raw.minQuantity,'حد التنبيه',{int:true,fallback:5})
          strictNum(raw.reorderQty,'كمية إعادة الطلب',{int:true,fallback:10})
          strictNum(raw.purchaseUnitFactor,'معامل الشراء',{int:true,min:1,fallback:1})
          strictNum(raw.saleUnitFactor,'معامل البيع',{int:true,min:1,fallback:1})
          nullableNumber(raw.quarterDozenPrice,'سعر ربع الدستة')
          nullableNumber(raw.halfDozenPrice,'سعر نصف الدستة')
          nullableNumber(raw.dozenPrice,'سعر الدستة')
          strictUnit(raw.baseUnit,'الوحدة الأساسية'); strictUnit(raw.purchaseUnit,'وحدة الشراء'); strictUnit(raw.saleUnit,'وحدة البيع')
          const sku=String(raw.sku||'').trim().toLowerCase()
          if(sku&&seenSkus.has(sku))throw new Error(`SKU مكرر داخل الملف: ${raw.sku}`)
          if(sku)seenSkus.add(sku)
        }catch(e){throw new Error(at+(e instanceof Error?e.message:'قيم غير صالحة'))}
      })
    }catch(e){return jsonResponse({error:e instanceof Error?e.message:'قيم غير صالحة في ملف الاستيراد'},400)}
    const db=await getDb(); let created=0,updated=0,skipped=0
    await withTransaction(db=>{
      for(const raw of rows){
        const productName=String(raw.productName||'').trim(); const categoryName=String(raw.categoryName||'').trim();
        if(!productName||!categoryName) throw new Error('اسم المنتج والتصنيف مطلوبان في كل صف')
        let category=query<any>(db,'SELECT id FROM categories WHERE lower(name)=lower(?)',[categoryName])[0]
        if(!category){ category={id:uuid()}; run(db,'INSERT INTO categories(id,name) VALUES(?,?)',[category.id,categoryName]) }
        let brandId:string|null=null; const brandName=String(raw.brandName||'').trim();
        if(brandName){ const brand=query<any>(db,'SELECT id FROM brands WHERE lower(name)=lower(?)',[brandName])[0]; if(brand) brandId=brand.id; else {brandId=uuid();run(db,'INSERT INTO brands(id,name) VALUES(?,?)',[brandId,brandName])} }
        let product=query<any>(db,'SELECT id FROM products WHERE lower(name)=lower(?) AND category_id=? LIMIT 1',[productName,category.id])[0]
        if(!product){ product={id:uuid()}; run(db,'INSERT INTO products(id,name,category_id,brand_id,gender,season,material) VALUES(?,?,?,?,?,?,?)',[product.id,productName,category.id,brandId,String(raw.gender||'unisex'),String(raw.season||'all'),String(raw.material||'')||null]) }
        else if(brandId) run(db,"UPDATE products SET brand_id=?,updated_at=datetime('now') WHERE id=?",[brandId,product.id])

        const sku=String(raw.sku||'').trim(); const barcode=String(raw.barcode||'').trim()||null
        const bySku=sku?query<any>(db,'SELECT * FROM product_variants WHERE sku=? LIMIT 1',[sku])[0]:null
        const byBarcode=barcode?query<any>(db,'SELECT * FROM product_variants WHERE barcode=? LIMIT 1',[barcode])[0]:null
        if(bySku&&byBarcode&&bySku.id!==byBarcode.id) throw new Error(`تعارض استيراد: SKU ${sku} لصنف والباركود ${barcode} لصنف آخر — راجع الصف قبل إعادة الاستيراد`)
        const existing=bySku||byBarcode
        if(existing){
          if(mode==='skip'){skipped++;continue}
          const quantity=updateQuantities?strictNum(raw.quantity,'الكمية',{int:true}):Number(existing.quantity||0); const delta=quantity-Number(existing.quantity||0)
          run(db,`UPDATE product_variants SET product_id=?,sku=?,barcode=?,size=?,color=?,material=?,cost_price=?,sell_price=?,quantity=?,min_quantity=?,reorder_qty=?,base_unit=?,purchase_unit=?,purchase_unit_factor=?,sale_unit=?,sale_unit_factor=?,quarter_dozen_price=?,half_dozen_price=?,dozen_price=?,updated_at=datetime('now') WHERE id=?`,[product.id,sku||existing.sku,barcode||existing.barcode,sizeOrNull(raw.size),sizeOrNull(raw.color),sizeOrNull(raw.material),strictNum(raw.costPrice,'سعر التكلفة'),strictNum(raw.sellPrice,'سعر البيع'),quantity,strictNum(raw.minQuantity,'حد التنبيه',{int:true,fallback:5}),strictNum(raw.reorderQty,'كمية إعادة الطلب',{int:true,fallback:10}),strictUnit(raw.baseUnit,'الوحدة الأساسية'),strictUnit(raw.purchaseUnit,'وحدة الشراء'),strictNum(raw.purchaseUnitFactor,'معامل الشراء',{int:true,min:1,fallback:1}),strictUnit(raw.saleUnit,'وحدة البيع'),strictNum(raw.saleUnitFactor,'معامل البيع',{int:true,min:1,fallback:1}),nullableNumber(raw.quarterDozenPrice,'سعر ربع الدستة'),nullableNumber(raw.halfDozenPrice,'سعر نصف الدستة'),nullableNumber(raw.dozenPrice,'سعر الدستة'),existing.id])
          if(delta) run(db,`INSERT INTO stock_movements(id,variant_id,type,quantity,reference_type,reference_id) VALUES(?,?,'ADJUSTMENT',?,'excel_import',?)`,[uuid(),existing.id,delta,existing.id])
          updated++
        } else {
          const id=uuid(); const finalSku=sku||generateSku(db,id); const finalBarcode=barcode||generateAutoBarcode(db).barcode
          if(query<any>(db,'SELECT 1 FROM product_variants WHERE sku=? OR barcode=?',[finalSku,finalBarcode]).length) throw new Error(`SKU/باركود مكرر: ${finalSku}`)
          const quantity=strictNum(raw.quantity,'الكمية',{int:true})
          run(db,`INSERT INTO product_variants(id,product_id,sku,barcode,size,color,material,cost_price,sell_price,quantity,min_quantity,reorder_qty,base_unit,purchase_unit,purchase_unit_factor,sale_unit,sale_unit_factor,quarter_dozen_price,half_dozen_price,dozen_price) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[id,product.id,finalSku,finalBarcode,sizeOrNull(raw.size),sizeOrNull(raw.color),sizeOrNull(raw.material),strictNum(raw.costPrice,'سعر التكلفة'),strictNum(raw.sellPrice,'سعر البيع'),quantity,strictNum(raw.minQuantity,'حد التنبيه',{int:true,fallback:5}),strictNum(raw.reorderQty,'كمية إعادة الطلب',{int:true,fallback:10}),strictUnit(raw.baseUnit,'الوحدة الأساسية'),strictUnit(raw.purchaseUnit,'وحدة الشراء'),strictNum(raw.purchaseUnitFactor,'معامل الشراء',{int:true,min:1,fallback:1}),strictUnit(raw.saleUnit,'وحدة البيع'),strictNum(raw.saleUnitFactor,'معامل البيع',{int:true,min:1,fallback:1}),nullableNumber(raw.quarterDozenPrice,'سعر ربع الدستة'),nullableNumber(raw.halfDozenPrice,'سعر نصف الدستة'),nullableNumber(raw.dozenPrice,'سعر الدستة')])
          if(quantity) run(db,`INSERT INTO stock_movements(id,variant_id,type,quantity,reference_type,reference_id) VALUES(?,?,'OPENING_STOCK',?,'excel_import',?)`,[uuid(),id,quantity,id])
          created++
        }
      }
    })
    return jsonResponse({ok:true,created,updated,skipped,total:rows.length,errors:[]})
  }

  const pm2=p.match(/^\/products\/([^/]+)$/); if(pm2){ const id=pm2[1]; const db=await getDb(); if(method==='GET'){ const row=mapProduct(db,id,['admin','manager'].includes(user!.role)); return row?jsonResponse(row):jsonResponse({error:'غير موجود'},404)} if(method==='DELETE'){
    if(!['admin','manager'].includes(user!.role))
      return jsonResponse({error:'صلاحية غير كافية'},403)
    const activity=query<any>(
      db,
      'SELECT 1 FROM product_variants v WHERE v.product_id=? AND (EXISTS(SELECT 1 FROM sale_items s WHERE s.variant_id=v.id) OR EXISTS(SELECT 1 FROM purchase_items p WHERE p.variant_id=v.id) OR EXISTS(SELECT 1 FROM stock_movements sm WHERE sm.variant_id=v.id)) LIMIT 1',
      [id]
    )
    if(activity.length)
      return jsonResponse({error:'لا يمكن حذف المنتج لأنه مرتبط بحركة تاريخية'},400)
    await withTransaction(db=>{
      run(db,'DELETE FROM products WHERE id=?',[id])
    })
    return jsonResponse({ok:true})
  } if(method==='PATCH'){ if(!['admin','manager'].includes(user!.role))return jsonResponse({error:'صلاحية غير كافية'},403); const b=await body(req); const existing=mapProduct(db,id); if(!existing)return jsonResponse({error:'غير موجود'},404); if(Array.isArray(b.variants)){const incoming=b.variants;const skus=incoming.map((v:any)=>String(v.sku||'').trim()).filter(Boolean); if(new Set(skus).size!==skus.length)return jsonResponse({error:'SKUs مكررة'},400); const conflicts=skus.length?query<any>(db,`SELECT sku FROM product_variants WHERE sku IN (${skus.map(()=>'?').join(',')}) AND product_id<>?`,[...skus,id]):[]; if(conflicts.length)return jsonResponse({error:`SKU مكرر لمنتج آخر: ${conflicts.map((x:any)=>x.sku).join(', ')}`},400)} await withTransaction(db=>{ const keys=['name','description','categoryId','brandId','gender','season','material','image']; const set:any[]=[]; const vals:any[]=[]; for(const k of keys)if(b[k]!==undefined){set.push(`${k.replace(/[A-Z]/g,m=>'_'+m.toLowerCase())}=?`);vals.push(b[k])} if(set.length){ vals.push(id); run(db,`UPDATE products SET ${set.join(',')},updated_at=datetime('now') WHERE id=?`,vals)} if(Array.isArray(b.variants)){ const old=query<any>(db,'SELECT id FROM product_variants WHERE product_id=?',[id]); const ids=new Set(b.variants.filter((v:any)=>v.id).map((v:any)=>v.id)); for(const o of old)if(!ids.has(o.id)){const used=query<any>(db,`SELECT 1 WHERE EXISTS(SELECT 1 FROM sale_items WHERE variant_id=?) OR EXISTS(SELECT 1 FROM purchase_items WHERE variant_id=?) OR EXISTS(SELECT 1 FROM stock_movements WHERE variant_id=?)`,[o.id,o.id,o.id]); if(used.length)throw new Error('لا يمكن حذف Variant مرتبط بحركة تاريخية'); run(db,'DELETE FROM product_variants WHERE id=?',[o.id]);} for(const v of b.variants){ const isExisting=v.id&&query<any>(db,'SELECT id FROM product_variants WHERE id=? AND product_id=?',[v.id,id]).length; const data=[String(v.sku||'').trim()||generateSku(db,uuid()),String(v.barcode||'').trim()||(isExisting?query<any>(db,'SELECT barcode FROM product_variants WHERE id=?',[v.id])[0]?.barcode:generateAutoBarcode(db).barcode),v.size||null,v.color||null,v.material||null,Number(v.costPrice||0),Number(v.sellPrice||0),Number(v.minQuantity||0),Number(v.reorderQty||0),v.baseUnit||'piece',v.purchaseUnit||'piece',Number(v.purchaseUnitFactor||1),v.saleUnit||'piece',Number(v.saleUnitFactor||1),v.quarterDozenPrice??null,v.halfDozenPrice??null,v.dozenPrice??null]; if(isExisting){ run(db,`UPDATE product_variants SET sku=?,barcode=?,size=?,color=?,material=?,cost_price=?,sell_price=?,min_quantity=?,reorder_qty=?,base_unit=?,purchase_unit=?,purchase_unit_factor=?,sale_unit=?,sale_unit_factor=?,quarter_dozen_price=?,half_dozen_price=?,dozen_price=?,updated_at=datetime('now') WHERE id=?`,[...data,v.id]) } else { const newId=uuid(); const openingQty=Math.max(0,Math.floor(Number(v.quantity||0))); run(db,`INSERT INTO product_variants(id,product_id,sku,barcode,size,color,material,cost_price,sell_price,quantity,min_quantity,reorder_qty,base_unit,purchase_unit,purchase_unit_factor,sale_unit,sale_unit_factor,quarter_dozen_price,half_dozen_price,dozen_price) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[newId,id,...data.slice(0,7),openingQty,...data.slice(7)]); if(openingQty>0)run(db,`INSERT INTO stock_movements(id,variant_id,type,quantity,reference_type,reference_id) VALUES(?,?,'OPENING_STOCK',?,'product_edit',?)`,[uuid(),newId,openingQty,id]) } } } }); return jsonResponse(mapProduct(db,id)) } if(method==='DELETE'){ const activity=query<any>(db,'SELECT 1 FROM product_variants v WHERE v.product_id=? AND (EXISTS(SELECT 1 FROM sale_items s WHERE s.variant_id=v.id) OR EXISTS(SELECT 1 FROM purchase_items p WHERE p.variant_id=v.id)) LIMIT 1',[id]); if(activity.length)return jsonResponse({error:'لا يمكن حذف المنتج لأنه مرتبط بحركة تاريخية'},400); run(db,'DELETE FROM products WHERE id=?',[id]); await (await import('../../db/client')).persist(); return jsonResponse({success:true}) } }
  const cm2=p.match(/^\/categories\/([^/]+)$/); if(cm2){ const id=cm2[1]; const db=await getDb(); if(!['admin','manager'].includes(user!.role))return jsonResponse({error:'صلاحية غير كافية'},403); if(method==='PATCH'){ const b=await body(req); const name=String(b.name||'').trim(); if(!name)return jsonResponse({error:'اسم التصنيف مطلوب'},400); if(query<any>(db,'SELECT id FROM categories WHERE lower(name)=lower(?) AND id<>?',[name,id]).length)return jsonResponse({error:'يوجد تصنيف بنفس الاسم'},400); run(db,'UPDATE categories SET name=? WHERE id=?',[name,id]); await (await import('../../db/client')).persist(); return jsonResponse({id,name}) } if(method==='DELETE'){ if(query(db,'SELECT 1 FROM products WHERE category_id=? LIMIT 1',[id]).length)return jsonResponse({error:'لا يمكن حذف التصنيف لأنه يحتوي على منتجات'},400); run(db,'DELETE FROM categories WHERE id=?',[id]); await (await import('../../db/client')).persist(); return jsonResponse({success:true}) } }
  if(p==='/categories' && method==='GET'){const db=await getDb();return jsonResponse(query<any>(db,"SELECT c.id,c.name,c.created_at createdAt,COUNT(p.id) productCount FROM categories c LEFT JOIN products p ON p.category_id=c.id GROUP BY c.id,c.name,c.created_at ORDER BY c.created_at ASC"))}
  if(p==='/categories' && method==='POST'){if(!['admin','manager'].includes(user!.role))return jsonResponse({error:'صلاحية غير كافية'},403);const b=await body(req); const name=String(b.name||'').trim(); if(!name)return jsonResponse({error:'اسم التصنيف مطلوب'},400); const db=await getDb(); const existingCat=query<any>(db,'SELECT id,name FROM categories WHERE lower(name)=lower(?)',[name])[0]; if(existingCat)return jsonResponse(existingCat); const id=uuid(); run(db,'INSERT INTO categories(id,name) VALUES(?,?)',[id,name]); await (await import('../../db/client')).persist(); return jsonResponse({id,name:String(b.name).trim()},201)}
  if(p==='/brands' && method==='GET'){const db=await getDb();return jsonResponse(query<any>(db,'SELECT id,name FROM brands ORDER BY name'))}
  if(p==='/brands' && method==='POST'){if(!['admin','manager'].includes(user!.role))return jsonResponse({error:'صلاحية غير كافية'},403);const b=await body(req); const name=String(b.name||'').trim(); if(!name)return jsonResponse({error:'اسم البراند مطلوب'},400); const db=await getDb(); const existingBrand=query<any>(db,'SELECT id,name FROM brands WHERE lower(name)=lower(?)',[name])[0]; if(existingBrand)return jsonResponse(existingBrand); const id=uuid(); run(db,'INSERT INTO brands(id,name) VALUES(?,?)',[id,name]); await (await import('../../db/client')).persist(); return jsonResponse({id,name:String(b.name).trim()},201)}
  const bm2=p.match(/^\/brands\/([^/]+)$/); if(bm2){ const id=bm2[1]; const db=await getDb(); if(!['admin','manager'].includes(user!.role)) return jsonResponse({error:'صلاحية غير كافية'},403); if(method==='PATCH'){ const b=await body(req); const name=String(b.name||'').trim(); if(!name)return jsonResponse({error:'اسم البراند مطلوب'},400); run(db,'UPDATE brands SET name=? WHERE id=?',[name,id]); await (await import('../../db/client')).persist(); return jsonResponse({id,name}) } if(method==='DELETE'){ if(query(db,'SELECT 1 FROM products WHERE brand_id=? LIMIT 1',[id]).length)return jsonResponse({error:'لا يمكن حذف البراند المرتبط بمنتجات'},400); run(db,'DELETE FROM brands WHERE id=?',[id]); await (await import('../../db/client')).persist(); return jsonResponse({success:true}) } }
  if(p==='/products' && method==='POST'){if(!['admin','manager'].includes(user!.role))return jsonResponse({error:'صلاحية غير كافية'},403); const b=await body(req);if(!String(b.name||'').trim())return jsonResponse({error:'اسم المنتج مطلوب'},400); if(!b.categoryId)return jsonResponse({error:'التصنيف مطلوب'},400); if(!Array.isArray(b.variants)||!b.variants.length)return jsonResponse({error:'يجب إضافة Variant واحد على الأقل'},400); const db=await getDb(); if(b.categoryId && !query<any>(db,'SELECT 1 FROM categories WHERE id=?',[b.categoryId]).length) return jsonResponse({error:'التصنيف غير موجود'},400); if(b.brandId && !query<any>(db,'SELECT 1 FROM brands WHERE id=?',[b.brandId]).length) return jsonResponse({error:'الماركة غير موجودة'},400); if((b.variants||[]).some((v:any)=>Number(v.costPrice||0)<0||Number(v.sellPrice||0)<0)) return jsonResponse({error:'السعر لا يمكن أن يكون سالبًا'},400); const id=uuid(); await withTransaction(db=>{let cid=b.categoryId; if(!cid){cid=uuid(); run(db,'INSERT INTO categories(id,name) VALUES(?,?)',[cid,String(b.categoryName||'عام')])} run(db,'INSERT INTO products(id,name,description,category_id,brand_id,gender,season,material,image) VALUES(?,?,?,?,?,?,?,?,?)',[id,b.name,b.description||null,cid,b.brandId||null,b.gender||null,b.season||null,b.material||null,b.image||null]); for(const v of (b.variants||[])){const variantId=v.id||uuid();const sku=String(v.sku||'').trim()||generateSku(db,variantId);const autoBarcode = String(v.barcode||'').trim() ? { barcode: String(v.barcode).trim(), type: 'manual' as const } : generateAutoBarcode(db); const barcode=autoBarcode.barcode;const skuConflict=query<any>(db,'SELECT id FROM product_variants WHERE sku=?',[sku])[0]; if(skuConflict) throw new Error(`SKU مكرر: ${sku}`); const barcodeConflict=query<any>(db,'SELECT id FROM product_variants WHERE barcode=?',[barcode])[0]; if(barcodeConflict) throw new Error(`باركود مكرر: ${barcode}`); run(db,`INSERT INTO product_variants(id,product_id,sku,barcode,size,color,material,cost_price,sell_price,quantity,min_quantity,reorder_qty,base_unit,purchase_unit,purchase_unit_factor,sale_unit,sale_unit_factor,quarter_dozen_price,half_dozen_price,dozen_price) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[variantId,id,sku,barcode,v.size||null,v.color||null,v.material||null,Number(v.costPrice||0),Number(v.sellPrice||0),Number(v.quantity||0),Number(v.minQuantity??5),Number(v.reorderQty??10),v.baseUnit||'piece',v.purchaseUnit||'piece',Number(v.purchaseUnitFactor||1),v.saleUnit||'piece',Number(v.saleUnitFactor||1),v.quarterDozenPrice??null,v.halfDozenPrice??null,v.dozenPrice??null]); const openingQty=Math.max(0,Number(v.quantity||0)); if(openingQty>0){run(db,`INSERT INTO stock_movements(id,variant_id,type,quantity,reference_type,reference_id) VALUES(?,?,'OPENING_STOCK',?,'product_create',?)`,[uuid(),variantId,openingQty,id])}}}); return jsonResponse({...mapProduct(db,id),generatedIdentifiers:true},201)}
  if(p==='/stock-adjustments'&&method==='POST'){if(!['admin','manager'].includes(user!.role))return jsonResponse({error:'لا تملك صلاحية تعديل المخزون'},403);const b=await body(req);const items=Array.isArray(b.items)?b.items:[];if(!items.length)return jsonResponse({error:'لا توجد بنود جرد'},400);const seenVariants=new Set<string>();for(const x of items){if(seenVariants.has(x.variantId))return jsonResponse({error:'صنف مكرر في بنود الجرد — راجع العدّ قبل الاعتماد'},409);seenVariants.add(x.variantId);for(const f of['actualQuantity','expectedQuantity','quantityChange'])if(x[f]!=null&&!Number.isFinite(Number(x[f])))return jsonResponse({error:'كمية غير صالحة في بنود الجرد'},400)}const db=await getDb();try{await withTransaction(db=>{for(const x of items){const cur=query<any>(db,'SELECT quantity FROM product_variants WHERE id=?',[x.variantId])[0];if(!cur)throw new Error('صنف غير موجود');const before=Number(cur.quantity||0);if(x.expectedQuantity!=null&&Number(x.expectedQuantity)!==before)throw new Error('تغيّر المخزون أثناء الجرد. حدّث الصفحة وراجع الأصناف قبل الاعتماد.');const actual=x.actualQuantity!=null?Math.max(0,Math.floor(Number(x.actualQuantity))):Math.max(0,before+Math.trunc(Number(x.quantityChange||0)));const delta=actual-before;run(db,"UPDATE product_variants SET quantity=?,updated_at=datetime('now') WHERE id=?",[actual,x.variantId]);if(delta!==0)run(db,`INSERT INTO stock_movements(id,variant_id,type,quantity,reference_type,reference_id) VALUES(?,?,'ADJUSTMENT',?,'stocktake',?)`,[uuid(),x.variantId,delta,x.variantId])}})}catch(e){return jsonResponse({error:e instanceof Error?e.message:'فشل اعتماد الجرد'},409)}return jsonResponse({ok:true,applied:items.length,count:items.length})}
  if(p==='/stock-adjustments'&&method==='GET'){if(!['admin','manager'].includes(user!.role))return jsonResponse({error:'لا تملك صلاحية الجرد والتسويات'},403);const db=await getDb();return jsonResponse({items:query<any>(db,"SELECT sa.*,v.sku,p.name product_name FROM stock_movements sa JOIN product_variants v ON v.id=sa.variant_id JOIN products p ON p.id=v.product_id WHERE sa.type IN ('ADJUSTMENT','OPENING_STOCK') ORDER BY sa.created_at DESC LIMIT 200")})}

  return null
}
