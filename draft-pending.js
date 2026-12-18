import {createHash} from "node:crypto";
const digest=a=>createHash("sha256").update(JSON.stringify(a)).digest("hex");
const reviewed="c190e44666f1214d09e7a7775bd6c1632ff4fa478edbd6e3d785feca67481dae";
export async function draftPending(odoo,{orders,po,bills,moves},proof=reviewed){
 const ctx={allowed_company_ids:[12],allowed_branch_ids:[41]};
 for(const o of orders){
  if(o.state!=="purchase"||o.company_id[0]!==12||o.partner_id[0]!==202455||o.currency_id?.[1]!=="USD")continue;
  const lines=po.filter(l=>l.order_id[0]===o.id);
  const sum=k=>lines.reduce((n,l)=>n+l[k],0);
  if(digest([12,202455,o.id,o.name,o.amount_total,lines.length,sum("product_qty"),sum("qty_received")])!==proof)continue;
  if(lines.some(l=>l.company_id[0]!==12||l.product_qty!==l.qty_invoiced||!(l.product_qty>0)||!(l.qty_received>=0&&l.qty_received<=l.product_qty)||!l.product_uom?.[1]))return [];
  const ids=new Set(lines.map(l=>l.id));
  if(bills.some(b=>ids.has(b.purchase_line_id?.[0]))||moves.some(m=>String(m.invoice_origin||"").split(/[,;]/).some(x=>x.trim()===o.name)))return [];
  const read=(model,domain,fields,limit)=>odoo.searchRead(model,[["company_id","=",12],...domain],fields,{context:ctx,limit});
  try{
   const [ordersNow,picks]=await Promise.all([
    read("purchase.order",[["id","=",o.id],["state","=","purchase"],["partner_id","=",202455]],["invoice_ids"],1),
    read("stock.picking",[["purchase_id","=",o.id],["state","=","assigned"],["picking_type_id.code","=","incoming"]],["id"],2)
   ]);
   const invoices=ordersNow[0]?.invoice_ids;
   if(invoices?.length!==1||picks.length!==1)return [];
   const docs=await read("account.move",[["id","=",invoices[0]],["state","=","draft"],["move_type","=","in_invoice"],["partner_id","=",202455],["currency_id","=",o.currency_id[0]]],["amount_total"],1);
   if(docs.length!==1||docs[0].amount_total!==o.amount_total)return [];
   const pending=lines.filter(l=>l.product_qty>l.qty_received);
   const stock=await read("stock.move",[["picking_id","=",picks[0].id],["state","=","assigned"]],["purchase_line_id","product_id","product_uom","product_uom_qty"],pending.length+1);
   if(stock.length!==pending.length||pending.some(l=>!stock.some(m=>m.purchase_line_id?.[0]===l.id&&m.product_id?.[0]===l.product_id[0]&&m.product_uom?.[0]===l.product_uom[0]&&m.product_uom_qty===l.product_qty-l.qty_received)))return [];
   if(!Number.isSafeInteger(invoices[0])||invoices[0]<=0||pending.some(l=>!Number.isFinite(l.price_total)||l.price_total<0))return [];
   return pending.map(l=>({orderId:o.id,order:o.name,invoiceId:invoices[0],id:l.id,productId:l.product_id[0],product:l.product_id[1],unit:l.product_uom[1],ordered:l.product_qty,received:l.qty_received,qty:l.product_qty-l.qty_received,value:l.price_total*(l.product_qty-l.qty_received)/l.product_qty,basis:"draft-transit"}));
  }catch{return []}
 }
 return [];
}
export function addDraftTransit(response,lines,orders){
 if(!lines.length)return;
 const {orderId,order,invoiceId}=lines[0];
 const o=orders.find(x=>x.id===orderId&&x.name===order);
 if(!o||response.rows.some(r=>r.orderId===orderId||r.invoiceId===invoiceId))return;
 response.rows.push({orderId,order,invoiceId,invoice:"Borrador #"+invoiceId,draft:true,currency:o.currency_id[1],invoiceTotal:o.amount_total,value:lines.reduce((n,l)=>n+l.value,0),lines});
}
