import {operationalPurchases} from "./baifa-order-scope.js";
import {reversedPurchase} from "./reversed-purchase.js";
import {supplierInvoice} from "./supplier-invoice.js";
import {settleReturn} from "./returned-receipts.js";
import {applyCommercialEvidence,reviewed} from "./baifa-commercial-evidence.js";
import {all,byIds} from "./baifa-client-sync.js";
import {inventoryDocumentQuantities} from "./inventory-document-quantities.js";
const co=12,vendor=202455,ctx={allowed_company_ids:[co]},id=x=>x?.[0],verified=x=>{if(!x)throw Error("Datos de tránsito incompletos")};
import {withArrivals} from "./inventory-arrivals.js";
export async function readBillTransit(odoo,production=false,inventory=false,purchaseView=false,readShipmentArrivals){
 const scope=[["company_id","=",co]],vendorScope=[...scope,["partner_id","=",vendor]];
 const moves=await all(odoo,"account.move",[...vendorScope,["state","=","posted"],["move_type","in",["in_invoice","in_refund"]]],["id","name","invoice_origin","company_id","partner_id","move_type","state","currency_id","amount_total","reversed_entry_id","ref"],50000,ctx);
 const orders=await all(odoo,"purchase.order",[...vendorScope,["state","in",["purchase","done"]]],["id","name","state","company_id","partner_id","amount_total","currency_id","partner_ref"],50000,ctx);
 const fetchLines=async(model,key,docs,domain,fields)=>{const a=[];for(let i=0;i<docs.length;i+=200)a.push(...await all(odoo,model,[[key,"in",docs.slice(i,i+200).map(d=>d.id)],...scope,...domain],fields,50000,ctx));return a};
 const goods=[["product_id.type","in",["product","consu"]]];
 const po=await fetchLines("purchase.order.line","order_id",orders,goods,["id","order_id","product_id","product_qty","qty_received","product_uom","company_id","price_total","qty_invoiced",...(production?["name"]:[])]);
 const bills=await fetchLines("account.move.line","move_id",moves,[...goods,"|",["display_type","=","product"],["display_type","=",false]],["id","move_id","company_id","purchase_line_id","product_id","product_uom_id","quantity","price_total"]);
 return projectPurchases(odoo,operationalPurchases({moves,orders,po,bills}),production,inventory,purchaseView,readShipmentArrivals);
}
async function projectPurchases(odoo,data,production,inventory,purchaseView,readShipmentArrivals){
 const {moves,orders,po,bills}=data;
 const result=reconcileBillTransit(data,production);
 let files=[];if(orders.some(o=>/BFCI/i.test(o.partner_ref||"")))try{files=await all(odoo,"ir.attachment",[["checksum","in",reviewed.map(p=>p.file)],["mimetype","=","application/pdf"]],["id","checksum","mimetype","res_model","res_id"],500,ctx);if(files.length){try{const links=await all(odoo,"mail.message",[["model","=","purchase.order"],["attachment_ids","in",files.map(f=>f.id)]],["id","res_id","attachment_ids"],500,ctx);files=files.map(f=>({...f,orderLinks:links.filter(x=>x.attachment_ids.includes(f.id)).map(x=>x.res_id)}))}catch{/* only direct document links are available */}}}catch{/* missing evidence must remain under review */}
 const response=applyCommercialEvidence(data,result,files,production);
 if(!inventory&&(production||purchaseView)){
  const closed=await reversedPurchase(odoo,data);
  if(closed&&(production||!response.rows.some(r=>r.orderId===closed.id))){
   response.reversedPurchase=closed;
   if(production)response.rows=response.rows.filter(r=>r.orderId!==closed.id);
  }
 }
 const productByLine=new Map(po.map(l=>[l.id,id(l.product_id)]));for(const row of response.rows)for(const l of row.lines)l.productId=productByLine.get(l.id);
 if(production){const products=new Map();for(const l of po){const pid=id(l.product_id),label=l.product_id?.[1];if(!Number.isSafeInteger(pid)||!label)continue;const p=products.get(pid)||{id:pid,label,ratings:new Set()};for(const source of [label,l.name])for(const hit of String(source||"").matchAll(/(?:^|[^\d.,])(\d{1,3}(?:[.,\s]\d{3})+|\d+(?:[.,]\d+)?)\s*k\s*v\s*[.·]?\s*a\b/gi))p.ratings.add(hit[1].trim()+" kVA");products.set(pid,p)}response.productIndex=[...products.values()].map(p=>({...p,ratings:[...p.ratings]}))}
 if(inventory){const transit=applyCommercialEvidence(data,reconcileBillTransit(data,false),files,false);for(const r of transit.rows)for(const l of r.lines)l.productId=productByLine.get(l.id);
 const products=await byIds(odoo,"product.product",[...new Set(po.map(l=>id(l.product_id)))],["id","name","default_code","uom_id"],ctx);
 const settled=await settleReturn(odoo,data,transit);
 return withArrivals(inventoryDocumentQuantities(response,settled,products,po),settled,products,readShipmentArrivals)}
 if(purchaseView&&!production){
  const numbers=new Map(moves.map(m=>[m.id,supplierInvoice(m)]));
  for(const row of response.rows)row.supplierInvoice=numbers.get(row.invoiceId)||null;
  const lineOrder=new Map(po.map(l=>[l.id,id(l.order_id)])),docs=new Map(moves.map(m=>[m.id,m])),linked=new Map();
  for(const l of bills){
   const orderId=lineOrder.get(id(l.purchase_line_id)),m=docs.get(id(l.move_id));
   if(!orderId||!m||!numbers.get(m.id))continue;
   linked.set(orderId+":"+m.id,{orderId,invoiceId:m.id,invoice:m.name,supplierInvoice:numbers.get(m.id)});
  }
  for(const r of response.rows)if(r.supplierInvoice||r.commercialRef)linked.set(r.orderId+":"+r.invoiceId,{orderId:r.orderId,invoiceId:r.invoiceId,invoice:r.invoice,supplierInvoice:r.supplierInvoice||r.commercialRef});
  response.supplierDocuments=[...linked.values()];
  return settleReturn(odoo,data,response);
 }
 return response;
}
export function reconcileBillTransit({moves,orders,po,bills},production=false){
 const index=a=>{const m=new Map();for(const x of a){verified(Number.isSafeInteger(x.id)&&x.id>0&&!m.has(x.id)&&id(x.company_id)===co);m.set(x.id,x)}return m};
 const mm=index(moves),om=index(orders),pm=index(po);index(bills);
 for(const m of moves)verified(id(m.partner_id)===vendor&&m.state==="posted"&&["in_invoice","in_refund"].includes(m.move_type)&&m.name);
 for(const o of orders)verified(id(o.partner_id)===vendor&&["purchase","done"].includes(o.state)&&o.name);
 const pool=new Map(),review=new Set(),taint=new Set(),matches=new Map(),out=new Map();
 const key=(name,p,u)=>JSON.stringify([name,p,u]);
 for(const l of po){const o=om.get(id(l.order_id));verified(o&&id(l.product_id)&&id(l.product_uom));const k=key(o.name,id(l.product_id),id(l.product_uom));matches.set(k,[...(matches.get(k)||[]),l])}
 const invoiceLinks=new Map();const byOriginal=(mid,p,u)=>JSON.stringify([mid,p,u]);
 for(const b of [...bills].sort((a,b)=>Number(mm.get(id(a.move_id))?.move_type==="in_refund")-Number(mm.get(id(b.move_id))?.move_type==="in_refund"))){const m=mm.get(id(b.move_id));verified(m&&id(b.product_id)&&id(b.product_uom_id));const origin=String(m.invoice_origin||"").trim(),choices=matches.get(key(origin,id(b.product_id),id(b.product_uom_id)))||[];const linked=id(b.purchase_line_id);let l=linked?pm.get(linked):choices.length===1?choices[0]:null;
 if(m.move_type==="in_refund"&&id(m.reversed_entry_id)){
   const mid=id(m.reversed_entry_id),orig=mm.get(mid),targets=invoiceLinks.get(byOriginal(mid,id(b.product_id),id(b.product_uom_id)))||new Set();
   if(!linked&&!l&&!choices.length&&targets.size===1)l=pm.get([...targets][0]);
   if(!l||!targets.has(l.id)){review.add(m.name);if(orig)review.add(orig.name);const affected=[...invoiceLinks].map(([k,ids])=>[JSON.parse(k),ids]).filter(([k])=>k[0]===mid);const sameProduct=affected.filter(([k])=>k[1]===id(b.product_id));for(const [,ids] of (sameProduct.length?sameProduct:affected))for(const x of ids)taint.add(x);if(l)taint.add(l.id);for(const x of choices)taint.add(x.id);continue}
 }
 if(!l||id(l.product_id)!==id(b.product_id)||id(l.product_uom)!==id(b.product_uom_id)||!Number.isFinite(b.quantity)||b.quantity<0||!Number.isFinite(b.price_total)||b.price_total<0||!/^[A-Z]{3}$/.test(m.currency_id?.[1]||"")){review.add(m.name);for(const candidate of choices)taint.add(candidate.id);if(l)taint.add(l.id);if(production&&!choices.length&&!l){const names=origin.split(/[,;]/).map(s=>s.trim()),known=orders.some(o=>names.includes(o.name));for(const p of po)if(id(p.product_id)===id(b.product_id)&&(!known||names.includes(om.get(id(p.order_id)).name)))taint.add(p.id)}continue}
 if(b.quantity===0){if(b.price_total!==0){review.add(m.name);taint.add(l.id)}continue}
 if(m.move_type==="in_invoice"){const k=byOriginal(m.id,id(b.product_id),id(b.product_uom_id));if(!invoiceLinks.has(k))invoiceLinks.set(k,new Set());invoiceLinks.get(k).add(l.id)}
 if(!pool.has(l.id))pool.set(l.id,[]);pool.get(l.id).push({b,m})
 }
 const billed=new Map();
 for(const [lid,entries] of pool){const l=pm.get(lid),o=om.get(id(l.order_id));const reject=()=>{if(production)taint.add(lid);entries.forEach(e=>review.add(e.m.name))};if(taint.has(lid)||![l.product_qty,l.qty_received].every(n=>Number.isFinite(n)&&n>=0)||l.qty_received>l.product_qty){reject();continue}
 const per=new Map();for(const {b,m} of entries.filter(e=>e.m.move_type==="in_invoice")){const d=per.get(m.id)||{m,qty:0,value:0};d.qty+=b.quantity;d.value+=b.price_total;per.set(m.id,d)}
 let valid=true;for(const {b,m} of entries.filter(e=>e.m.move_type==="in_refund")){const d=per.get(id(m.reversed_entry_id));if(!d||id(m.currency_id)!==id(d.m.currency_id)){valid=false;break}d.qty-=b.quantity;d.value-=b.price_total}
 const ds=[...per.values()],q=ds.reduce((s,d)=>s+d.qty,0);
 if(!valid||q>l.product_qty+1e-8||ds.some(d=>d.qty<0||d.value<0||(!d.qty&&d.value))){reject();continue}
 billed.set(lid,q);if(production||q<=l.qty_received)continue;
 if(l.qty_received>0&&ds.filter(d=>d.qty>0).length>1){reject();continue}
 for(const d of ds){if(!d.qty)continue;const pending=d.qty-l.qty_received;if(pending<=0)continue;const k=o.id+":"+d.m.id;const r=out.get(k)||{order:o.name,orderId:o.id,invoice:d.m.name,invoiceId:d.m.id,currency:d.m.currency_id[1],invoiceTotal:d.m.amount_total,lines:[],value:0};const value=d.value*pending/d.qty;r.lines.push({id:l.id,product:l.product_id[1],unit:l.product_uom[1],qty:pending,value});r.value+=value;out.set(k,r)}
 }
 if(production){
   const balances=new Map(),pendingReview=new Set();
   for(const l of po){const o=om.get(id(l.order_id));if(o.state!=="purchase")continue;
     const ordered=l.product_qty,received=l.qty_received,net=billed.get(l.id)??0,currency=o.currency_id?.[1];
     if(ordered===received&&Number.isFinite(ordered)&&ordered>=0)continue;
     if(taint.has(l.id)||![ordered,received,l.qty_invoiced,net].every(n=>Number.isFinite(n)&&n>=0)||received>ordered||net>ordered+1e-8||l.qty_invoiced>net+1e-8){pendingReview.add(o.name+" · "+l.product_id[1]);continue}
     const qty=ordered-Math.max(net,received);if(qty<1e-8)continue;
     if(!/^[A-Z]{3}$/.test(currency)||!Number.isFinite(l.price_total)||l.price_total<0||!Number.isFinite(o.amount_total)||!l.product_uom[1]){pendingReview.add(o.name+" · "+l.product_id[1]);continue}
     const r=balances.get(o.id)||{order:o.name,orderId:o.id,currency,total:o.amount_total,value:0,lines:[]},value=l.price_total*qty/ordered;
     r.lines.push({id:l.id,product:l.product_id[1],unit:l.product_uom[1],ordered,billed:net,received,qty,value});r.value+=value;balances.set(o.id,r)
   }
   return {policy:"baifa-open-po-v1",companyId:co,supplierId:vendor,rows:[...balances.values()].sort((a,b)=>b.orderId-a.orderId),review:[...pendingReview].sort()};
 }
 const rows=[...out.values()].map(r=>({...r,value:Math.round((r.value+Number.EPSILON)*1e6)/1e6})).sort((a,b)=>b.invoiceId-a.invoiceId);
 return {policy:"baifa-bill-transit-v1",companyId:co,supplierId:vendor,rows,review:[...review].sort()}
}
