import {createHash} from "node:crypto";
const digest=a=>createHash("sha256").update(JSON.stringify(a)).digest("hex");
// Only the reviewed pair of documents and exact amount/quantity may offset transit.
const approval={
 scope:"7de23201d13ebe9fc1d34d8318251685ddc900c76c35de7c5bd23782f7fa6dcb",
 pair:"2262fdfd4e28eebda1b42b38ccbb035a5c32c2dcebddc3239933670150a51b54"
};
const code=l=>/^\s*\[([^\]]+)\]/.exec(l.product_id?.[1]||"")?.[1];
export async function settleReturn(odoo,{orders,po},feed,proof=approval){
 const lines=new Map(po.map(l=>[l.id,l]));
 const hits=[];
 for(const r of feed.rows)for(const item of r.lines){
   const l=lines.get(item.id),sku=l&&code(l);
   if(!sku)continue;
   const scope=[l.company_id?.[0],feed.supplierId,r.orderId,r.order,r.invoiceId,r.invoice];
   if(digest([...scope,sku])===proof.scope)hits.push({r,item,l,sku,scope});
 }
 if(hits.length!==1)return feed;
 const [{r,item,l,sku,scope}]=hits;
 const eligible=o=>o.company_id?.[0]===12&&o.partner_id?.[0]===202455&&["purchase","done"].includes(o.state);
 const src=orders.find(o=>o.id===r.orderId&&o.name===r.order&&eligible(o));
 const dst=orders.find(o=>eligible(o)&&digest([...scope,o.id,o.name,o.partner_ref,sku,item.qty,item.value,r.currency])===proof.pair);
 if(!src||!dst||l.order_id?.[0]!==src.id||!l.product_uom?.[0]||l.qty_received!==0||
    l.product_qty!==item.qty||l.price_total!==item.value||feed.review.includes(r.invoice)||
    feed.rows.flatMap(x=>x.lines).filter(x=>x.id===item.id).length!==1)return feed;
 const matches=po.filter(x=>x.order_id?.[0]===dst.id&&code(x)===sku);
 const [next]=matches;
 if(matches.length!==1||next.company_id?.[0]!==12||next.product_uom?.[0]!==l.product_uom[0]||
    next.product_qty!==item.qty||next.qty_received!==item.qty||next.price_total!==item.value||
    dst.currency_id?.[1]!==r.currency||src.currency_id?.[1]!==r.currency)return feed;
 try{
   const moves=await odoo.searchRead("stock.move",[["company_id","=",12],["picking_id.name","=",dst.partner_ref],
     ["state","=","done"],["location_dest_id.usage","=","supplier"],["product_id","=",l.product_id[0]],
     ["origin_returned_move_id.purchase_line_id","=",l.id]],
     ["id","product_uom_qty","product_uom","state"],{limit:2,context:{allowed_company_ids:[12]}});
   if(moves.length!==1||moves[0].product_uom_qty!==item.qty||moves[0].product_uom?.[0]!==l.product_uom[0]||moves[0].state!=="done")return feed;
 }catch{return feed}
 const remaining=r.lines.filter(x=>x!==item);
 const rows=feed.rows.flatMap(x=>x!==r?[x]:remaining.length?[{...r,lines:remaining,value:Math.round(remaining.reduce((n,y)=>n+y.value,0)*1e6)/1e6}]:[]);
 return {...feed,rows,settledReturn:{id:l.id,orderId:src.id,order:src.name,productId:l.product_id[0],
   replacementId:next.product_id[0],code:sku,qty:item.qty,unit:item.unit,reference:dst.partner_ref,replacement:dst.name}};
}
