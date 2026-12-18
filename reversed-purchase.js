import {createHash} from "node:crypto";
const hash=a=>createHash("sha256").update(JSON.stringify(a)).digest("hex");
const reviewed=["dc7271517e9c0dcdb4f562d22955b0a00a7f61902defebd357ce68b4f5ee487d","58b29f585e443c78ba52dd61c47c0904b352dee5481f715054f54062ee1981e8"];
export async function reversedPurchase(odoo,{orders,po,moves,bills},proof=reviewed){
 const o=orders.find(x=>hash([x.company_id?.[0],x.partner_id?.[0],x.id,x.name,x.amount_total,x.currency_id?.[1]])===proof[0]);
 if(!o||o.state!=="purchase")return null;
 const lines=po.filter(l=>l.order_id?.[0]===o.id);
 if(!lines.length||lines.some(l=>l.qty_received!==0||l.qty_invoiced!==0||l.product_qty<=0))return null;
 const ids=new Set(lines.map(l=>l.id)),docs=new Set(bills.filter(b=>ids.has(b.purchase_line_id?.[0])).map(b=>b.move_id[0]));
 const related=moves.filter(m=>docs.has(m.id)||m.invoice_origin?.split?.(/[,;]/).some(s=>s.trim()===o.name));
 const inv=related.filter(m=>m.move_type==="in_invoice");
 if(inv.length!==1)return null;
 const original=inv[0],credits=moves.filter(m=>m.reversed_entry_id?.[0]===original.id);
 if(credits.length!==1||credits[0].move_type!=="in_refund"||related.some(m=>m!==original&&m!==credits[0]))return null;
 const credit=credits[0];
 if([original,credit].some(m=>m.state!=="posted"||m.company_id?.[0]!==12||m.partner_id?.[0]!==202455||m.amount_total!==o.amount_total||m.currency_id?.[0]!==o.currency_id[0]))return null;
 try{
  const picks=await odoo.searchRead("stock.picking",[["company_id","=",12],"|",["purchase_id","=",o.id],["origin","=",o.name]],["id","name","state"],{limit:2,context:{allowed_company_ids:[12],allowed_branch_ids:[41]}});
  if(picks.length!==1||picks[0].state!=="cancel"||hash([original.name,credit.name,picks[0].id,picks[0].name,lines.length,lines.reduce((n,l)=>n+l.product_qty,0)])!==proof[1])return null;
  return {id:o.id,name:o.name};
 }catch{return null}
}
