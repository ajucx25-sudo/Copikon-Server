// Inventory projection: do not expose supplier document numbers or amounts.
export function inventoryDocumentQuantities(production,transit,products){
 const rows=new Map(),byId=new Map(),ratings=new Map(production.productIndex.map(x=>[x.id,x.ratings]));
 for(const p of products){const code=p.default_code,unit=p.uom_id?.[1];if(!code||!unit)continue;const r=rows.get(code)||{code,name:p.name,unit,ratings:new Set(),lines:new Map(),production:0,transit:0,conflict:false};if(r.unit!==unit)r.conflict=true;for(const x of ratings.get(p.id)||[])r.ratings.add(x);rows.set(code,r);byId.set(p.id,r)}
 const missing={production:false,transit:false};for(const [stage,feed] of [["production",production],["transit",transit]]){
   for(const d of feed.rows)for(const l of d.lines){const r=byId.get(l.productId);if(!r){missing[stage]=true;continue}if(l.unit!==r.unit||!Number.isFinite(l.qty)||l.qty<=0){r.conflict=true;continue}
    const line=r.lines.get(l.id)||{id:l.id,order:d.order,unit:l.unit,bills:[],transit:0,production:0};if(line.order!==d.order){r.conflict=true;continue}line[stage]+=l.qty;r[stage]+=l.qty;if(stage==="transit"&&!line.bills.includes(d.commercialRef||d.invoice))line.bills.push(d.commercialRef||d.invoice);r.lines.set(l.id,line)
   }
 }
 const partial=!!(production.review.length||transit.review.length||missing.transit||missing.production);
 return {ok:true,companyId:12,supplierId:202455,policy:"inventory-document-quantities-v1",partial:partial||[...rows.values()].some(r=>r.conflict),rows:[...rows.values()].map(({conflict,ratings,lines,...r})=>({...r,ratings:[...ratings],production:conflict||(!r.production&&(production.review.length||missing.production))?null:r.production,transit:conflict||(!r.transit&&(transit.review.length||missing.transit))?null:r.transit,partial:partial||conflict}))};
}
