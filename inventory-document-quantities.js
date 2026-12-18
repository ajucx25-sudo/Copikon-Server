// Inventory projection: do not expose supplier document numbers or amounts.
export function inventoryDocumentQuantities(production,transit,products,po=[]){
 const rows=new Map(),byId=new Map(),ratings=new Map(production.productIndex.map(x=>[x.id,x.ratings]));
 for(const p of products){const code=p.default_code,unit=p.uom_id?.[1];if(!code||!unit)continue;const r=rows.get(code)||{code,name:p.name,unit,ratings:new Set(),lines:new Map(),production:0,transit:0,conflict:false};if(r.unit!==unit)r.conflict=true;for(const x of ratings.get(p.id)||[])r.ratings.add(x);rows.set(code,r);byId.set(p.id,r)}
 const missing={production:false,transit:false};for(const [stage,feed] of [["production",production],["transit",transit]]){
   for(const d of feed.rows)for(const l of d.lines){const r=byId.get(l.productId);if(!r){missing[stage]=true;continue}if(l.unit!==r.unit||!Number.isFinite(l.qty)||l.qty<=0){r.conflict=true;continue}
    const line=r.lines.get(l.id)||{id:l.id,order:d.order,unit:l.unit,bills:[],transit:0,production:0};if(line.order!==d.order){r.conflict=true;continue}line[stage]+=l.qty;r[stage]+=l.qty;if(stage==="transit"&&!line.bills.includes(d.commercialRef||d.invoice))line.bills.push(d.commercialRef||d.invoice);r.lines.set(l.id,line)
   }
 }
 // A review on another SKU must not invalidate a proven zero. Require
 // complete physical receipts for every PO line across variants of this SKU.
 const uom=new Map(products.map(p=>[p.id,p.uom_id?.[0]]));
 const received=new Set(),unresolved=new Set(),seen=new Set();
 let covered=byId.size===products.length;
 for(const l of po){
   const pid=l.product_id?.[0],r=byId.get(pid);
   if(!r||!Number.isSafeInteger(l.id)||l.id<=0||seen.has(l.id)){covered=false;continue}
   seen.add(l.id);
   if(l.company_id?.[0]!==12||!uom.get(pid)||l.product_uom?.[0]!==uom.get(pid)||
      !Number.isFinite(l.product_qty)||l.product_qty<=0||(l.qty_received!==l.product_qty&&
      !(transit.settledReturn?.id===l.id&&transit.settledReturn.productId===pid&&transit.settledReturn.code===r.code&&
        transit.settledReturn.qty===l.product_qty&&transit.settledReturn.unit===r.unit)))unresolved.add(r.code);
   else received.add(pid);
 }
 for(const [pid,r] of byId)if(!received.has(pid))unresolved.add(r.code);
 const partial=!!(production.review.length||transit.review.length||missing.transit||missing.production);
 return {ok:true,companyId:12,supplierId:202455,policy:"inventory-document-quantities-v1",partial:partial||[...rows.values()].some(r=>r.conflict),rows:[...rows.values()].map(({conflict,ratings,lines,...r})=>{
   const fullyReceived=covered&&!unresolved.has(r.code)&&!lines.size;
   const quantity=stage=>{
     if(conflict)return null;
     if(r[stage]>0||fullyReceived)return r[stage];
     const feed=stage==="production"?production:transit;
     return feed.review.length||missing[stage]?null:0;
   };
   return {...r,ratings:[...ratings],production:quantity("production"),transit:quantity("transit"),partial:partial||conflict};
 })};
}
