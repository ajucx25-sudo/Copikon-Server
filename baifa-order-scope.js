// Exclusión operativa temporal, solo en las lecturas de Generators.
import {createHash} from "node:crypto";
const excluded="59e1971bfd1ed113cb4d0b511e603d2e79a3d6b133b4b435c10689e5d094f3c2";
export const omittedOrder=name=>createHash("sha256").update(String(name??"").trim().toUpperCase()).digest("hex")===excluded;
export function operationalPurchases(data){
 const excluded=new Set(data.orders.filter(o=>o.company_id?.[0]===12&&o.partner_id?.[0]===202455&&omittedOrder(o.name)).map(o=>o.id));
 if(!excluded.size)return data;
 const hidden=new Set(data.po.filter(l=>excluded.has(l.order_id[0])).map(l=>l.id));
 const origins=new Set(data.moves.filter(m=>{
   const names=String(m.invoice_origin||"").split(/[,;]/).map(x=>x.trim()).filter(Boolean);
   return names.length&&names.every(omittedOrder);
 }).map(m=>m.id));
 return {...data,orders:data.orders.filter(o=>!excluded.has(o.id)),
   po:data.po.filter(l=>!hidden.has(l.id)),
   bills:data.bills.filter(b=>b.purchase_line_id?.[0]?!hidden.has(b.purchase_line_id[0]):!origins.has(b.move_id[0]))};
}
