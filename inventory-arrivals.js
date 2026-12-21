const tag="BAIFA-BL:12:202455:v1";
const date=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v?v:null;
// Keep the BL, order, invoice, and free-text notes on the server.
export async function withArrivals(feed,transit,products,load){
 if(!load||!feed.rows.some(r=>r.transit>0))return feed;
 try{
  const items=await load();
  if(!Array.isArray(items))return feed;
  const today=new Date().toLocaleDateString("sv-SE",{timeZone:"America/Caracas"});
  const links=new Map(),names=new Set(),duplicate=new Set();
  for(const x of items){
   if(x?.modality!==tag)continue;
   const bl=String(x.bl||"").trim().toUpperCase();
   if(!bl||names.has(bl))duplicate.add(bl);
   names.add(bl);
   let info;try{info=JSON.parse(x.notes)}catch{continue}
   if(!Array.isArray(info?.ids))continue;
   const actual=date(info.ata),real=actual&&actual<=today?actual:null;
   const port=typeof x.destination==="string"?x.destination.trim()||null:null;
   for(const key of info.ids){
    if(typeof key!=="string"||!/^\d+:\d+$/.test(key))continue;
    links.set(key,links.has(key)?null:{bl,port,date:real||date(x.eta),actual:!!real});
   }
  }
  const codes=new Map(products.map(p=>[p.id,p.default_code])),groups=new Map();
  for(const doc of transit.rows){
   const match=links.get(doc.orderId+":"+doc.invoiceId);
   const info=match&&!duplicate.has(match.bl)?match:null;
   for(const l of doc.lines){
    const code=codes.get(l.productId);
    if(!code||!Number.isFinite(l.qty)||l.qty<=0)continue;
    if(!groups.has(code))groups.set(code,new Map());
    const byShip=groups.get(code),key=info?.bl??null;
    if(!byShip.has(key))byShip.set(key,{qty:0,port:info?.port??null,date:info?.date??null,actual:!!info?.actual});
    byShip.get(key).qty+=l.qty;
   }
  }
  for(const r of feed.rows){
   if(!(r.transit>0)||!groups.has(r.code))continue;
   const list=[...groups.get(r.code).values()];
   if(Math.abs(list.reduce((s,a)=>s+a.qty,0)-r.transit)<1e-8)
    r.arrivals=list.sort((a,b)=>(a.date||"~").localeCompare(b.date||"~"));
  }
 }catch{/* Shipment lookup unavailable: preserve independent stock quantities. */}
 return feed;
}
