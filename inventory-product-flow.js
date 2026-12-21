import {omittedOrder} from "./baifa-order-scope.js";
import {all,byIds} from "./baifa-client-sync.js";
import {localScope} from "./inventory-comparison.js";
import {readBillTransit} from "./baifa-bill-transit.js";
import {isAdministrator,permissionList} from "./secure-access.js";
export const mayReadPurchaseTotals=u=>!!u&&!u.isPartner&&!u.isExternal&&!u.isExternalProvider&&u.providerId==null&&!["partner_externo","tecnico_externo"].includes(u.level)&&(isAdministrator(u)||permissionList(u.moduleAccess).includes("generators-compras"));
import {allocateInventoryPurchase} from "./inventory-purchase-allocation.js";
const SUPPLIER=202455,COMPANY=12;
const id=v=>Array.isArray(v)?v[0]:v,positive=n=>Number.isSafeInteger(n)&&n>0,ok=v=>{if(!v)throw Error("Datos de compras sin verificar")};
export async function readProductFlow({odoo,readCol,readInventory,includeBillTotals=false}){
 const [base,catalog]=await Promise.all([readInventory(),readCol("erpProducts")]);const co=base?.operatingCompanyId;
 ok(co===COMPANY&&base.complete&&Array.isArray(base.rows)&&Array.isArray(catalog));
 const ctx={allowed_company_ids:[co]},codes=[...new Set([...base.rows.map(r=>r.code),...catalog.filter(localScope).map(p=>p.code||p.sku)].filter(Boolean))];
 const vendor=await byIds(odoo,"res.partner",[SUPPLIER],["id"],ctx);ok(vendor.length===1&&vendor[0].id===SUPPLIER);
 const rows=new Map(),products=new Map(),purchases=new Map(),seen=new Set(),alerts=new Set(),conflictingLinks=new Set();
 const amounts=new Map();
 for(let offset=0;offset<codes.length;offset+=250){
 const chunk=codes.slice(offset,offset+250),ps=await all(odoo,"product.product",[["default_code","in",chunk],["type","in",["product","consu"]]],["id","default_code","name","uom_id"],50000,ctx);
 for(const p of ps){ok(positive(p.id)&&!products.has(p.id)&&chunk.includes(p.default_code)&&id(p.uom_id)&&p.uom_id[1]);products.set(p.id,p);const code=p.default_code;if(!rows.has(code))rows.set(code,{code,name:p.name,unit:p.uom_id[1],uom:id(p.uom_id),lines:[],transit:0,production:0});if(rows.get(code).uom!==id(p.uom_id))alerts.add(code)}
 const ids=ps.map(p=>p.id);if(!ids.length)continue;
 const po=await all(odoo,"purchase.order.line",[["company_id","=",co],["product_id","in",ids],["order_id.partner_id","=",SUPPLIER],["order_id.state","in",["purchase","done"]]],["id","company_id","product_id","order_id","product_uom","product_qty","qty_received"],50000,ctx);
 const orders=await byIds(odoo,"purchase.order",po.map(p=>id(p.order_id)),["id","name","company_id","state","partner_id"],ctx),om=new Map(orders.map(o=>[o.id,o]));
 const ignoredLines=new Set();
 for(const l of po){const p=products.get(id(l.product_id)),o=om.get(id(l.order_id));ok(p&&ids.includes(p.id)&&o&&o.name&&id(o.partner_id)===SUPPLIER&&id(o.company_id)===co&&id(l.company_id)===co&&["purchase","done"].includes(o.state)&&positive(l.id)&&!purchases.has(l.id));if(omittedOrder(o.name)){ignoredLines.add(l.id);continue}if(id(l.product_uom)!==id(p.uom_id))alerts.add(p.default_code);purchases.set(l.id,{p,l,o,net:0,docs:new Set()})}
 const bills=await all(odoo,"account.move.line",[["company_id","=",co],["product_id","in",ids],["move_id.partner_id","=",SUPPLIER],["move_id.state","=","posted"],["move_id.move_type","in",["in_invoice","in_refund"]],"|",["display_type","=","product"],["display_type","=",false]],["id","company_id","product_id","move_id","purchase_line_id","product_uom_id","quantity"],50000,ctx);
 const moves=await byIds(odoo,"account.move",bills.map(b=>id(b.move_id)),["id","name","state","move_type","company_id","partner_id",...(includeBillTotals?["amount_total","currency_id"]:[])],ctx),mm=new Map(moves.map(m=>[m.id,m]));
 for(const b of bills){const p=products.get(id(b.product_id)),m=mm.get(id(b.move_id)),line=purchases.get(id(b.purchase_line_id));ok(positive(b.id)&&!seen.has(b.id)&&p&&ids.includes(p.id)&&m&&m.name&&id(m.partner_id)===SUPPLIER&&m.state==="posted"&&["in_invoice","in_refund"].includes(m.move_type)&&id(m.company_id)===co&&id(b.company_id)===co);seen.add(b.id);if(ignoredLines.has(id(b.purchase_line_id)))continue;
 if(!line||line.p.id!==p.id||id(b.product_uom_id)!==id(p.uom_id)||!Number.isFinite(b.quantity)||b.quantity<0){alerts.add(p.default_code);if(positive(id(b.purchase_line_id)))conflictingLinks.add(id(b.purchase_line_id));continue}
 if(includeBillTotals&&m.move_type==="in_invoice"&&Number.isFinite(m.amount_total)&&m.amount_total>=0&&typeof m.currency_id?.[1]==="string"&&/^[A-Z]{3}$/.test(m.currency_id[1])){if(!amounts.has(line.l.id))amounts.set(line.l.id,new Map());amounts.get(line.l.id).set(m.id,{id:m.id,number:m.name,total:m.amount_total,currency:m.currency_id[1]})}
 line.net+=b.quantity*(m.move_type==="in_refund"?-1:1);line.docs.add(m.name)}
 }
 for(const {p,l,o,net,docs} of purchases.values()){const r=rows.get(p.default_code);if(conflictingLinks.has(l.id))alerts.add(r.code);const v=allocateInventoryPurchase({state:o.state,ordered:l.product_qty,received:l.qty_received,billedNet:net});for(const k of ["transit","production"]){r[k]=v[k]===null||r[k]===null?null:r[k]+v[k]}if(!v.transit&&!v.production)continue;r.lines.push({id:l.id,order:o.name,bills:[...docs],...(includeBillTotals?{invoiceTotals:[...(amounts.get(l.id)?.values()||[])]}:{}),unit:r.unit,transit:v.transit??0,production:v.production??0})}
 // Keep receipt evidence separate from open balances. A fully received
 // PO vanishes from the stage rows, not from the purchasing history.
 const receipts=[];
 if(includeBillTotals)for(const {p,l,o} of purchases.values()){
   if(id(l.product_uom)!==id(p.uom_id)||!positive(o.id)||!positive(p.id)||
      !Number.isFinite(l.product_qty)||l.product_qty<=0||!Number.isFinite(l.qty_received)||
      l.qty_received<0||l.qty_received>l.product_qty)continue;
   receipts.push({id:l.id,orderId:o.id,order:o.name,productId:p.id,unit:p.uom_id[1],ordered:l.product_qty,received:l.qty_received});
 }
 return {ok:true,companyId:COMPANY,supplierId:SUPPLIER,policy:"supplier-po-bills-v1",...(includeBillTotals?{receipts}:{}),rows:[...rows.values()].map(({uom,...r})=>alerts.has(r.code)?{...r,transit:null,production:null,lines:[]}:r)};
}
export function registerProductFlow(app,deps){app.get("/api/generators/inventory/product-flow",deps.wrap(async(req,res)=>{res.setHeader("Cache-Control","no-store");if(!req.verifiedUser)return res.status(401).json({message:"Se requiere sesión."});if(Object.keys(req.query).length===1&&req.query.view==="inventory-quantities"){const u=req.verifiedUser;if(u.isExternal||u.isPartner||u.isExternalProvider||u.providerId!=null||["partner_externo","tecnico_externo"].includes(u.level)||!(isAdministrator(u)||permissionList(u.moduleAccess).includes("generators-inventario")))return res.sendStatus(403);try{return res.json(await readBillTransit(deps.odoo,true,true,false,deps.readShipmentArrivals))}catch{return res.status(502).json({message:"No se pudieron comprobar las cantidades."})}}if(Object.keys(req.query).length===1&&["bill-transit","purchase-transit","open-po"].includes(req.query.view)){if(!mayReadPurchaseTotals(req.verifiedUser))return res.sendStatus(403);try{return res.json(await readBillTransit(deps.odoo,req.query.view==="open-po",false,req.query.view==="purchase-transit"))}catch{return res.status(502).json({message:"No se pudo verificar el saldo documental."})}}if(Object.keys(req.query).length)return res.status(400).json({message:"Consulta no válida."});try{return res.json(await readProductFlow({...deps,includeBillTotals:mayReadPurchaseTotals(req.verifiedUser)}))}catch{return res.status(502).json({message:"No se pudieron conciliar pedidos, facturas y recepciones."})}}))}
