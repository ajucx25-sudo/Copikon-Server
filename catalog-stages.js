// Seller-safe quantities only. Never expose suppliers, orders or purchase prices.
export function catalogStages(snapshot){
 const id=snapshot.operatingCompanyId;
 if(!Number.isSafeInteger(id)||id<=0||snapshot.stageReadable!==true)return null;
 const map=new Map(),seen=new Set();
 for(const r of snapshot.rows){
  if(!Array.isArray(r.orders)||map.has(r.code))return null;
  const sums={transit:0,production:0};
  for(const o of r.orders){
   if(o.state!=="purchase"||o.qtyPending===0)continue;
   if(!Number.isSafeInteger(o.companyId)||!Number.isFinite(o.qtyPending)||o.qtyPending<0||!Number.isSafeInteger(o.lineId)||seen.has(o.lineId))return null;
   seen.add(o.lineId);if(o.companyId!==id)continue;
   if(o.purchaseStage!=null&&!["transit","production"].includes(o.purchaseStage)){sums.transit=null;sums.production=null;break}
   sums[o.purchaseStage==="production"?"production":"transit"]+=o.qtyPending;
  }
  map.set(r.code,sums);
 }
 return map;
}
