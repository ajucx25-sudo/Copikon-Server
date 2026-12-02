import {all,byIds} from "./baifa-client-sync.js";
import {localScope} from "./inventory-comparison.js";
const m2o=v=>Array.isArray(v)?v[0]:v,ok=v=>{if(!v)throw Error("RFQ no verificable")},positive=v=>Number.isSafeInteger(v)&&v>0;
export async function readPurchaseQuotes({odoo,readCol,readInventory}){
 const [inv,catalog]=await Promise.all([readInventory(),readCol("erpProducts")]);const company=inv?.operatingCompanyId;
 ok(inv?.complete===true&&positive(company)&&Array.isArray(inv.rows)&&Array.isArray(catalog));
 const codes=new Set([...inv.rows.map(r=>r.code),...catalog.filter(localScope).map(p=>p.code||p.sku)].filter(Boolean));
 const context={allowed_company_ids:[company]},states=["draft","sent"];
 const lines=await all(odoo,"purchase.order.line",[["company_id","=",company],["order_id.state","in",states],["product_id","!=",false]],["id","order_id","product_id","product_qty","product_uom","company_id"],50000,context);
 const products=await byIds(odoo,"product.product",lines.map(l=>m2o(l.product_id)),["id","name","default_code","type"],context),pmap=new Map(products.map(p=>[p.id,p]));
 const seen=new Set(),filtered=lines.filter(l=>{const p=pmap.get(m2o(l.product_id));ok(p&&positive(l.id)&&!seen.has(l.id)&&m2o(l.company_id)===company&&positive(m2o(l.order_id)));seen.add(l.id);return ["product","consu"].includes(p.type)&&p.default_code&&!/^pecron/i.test(p.default_code)&&!/\bpecron\b/i.test(p.name)&&(codes.has(p.default_code)||/^(TRPE|VTM)/i.test(p.default_code)||/\bBAIFA\b/i.test(p.name))});
 const orders=await byIds(odoo,"purchase.order",filtered.map(l=>m2o(l.order_id)),["id","name","state","company_id"],context),omap=new Map(orders.map(o=>[o.id,o]));
 const items=filtered.map(l=>{const o=omap.get(m2o(l.order_id)),p=pmap.get(m2o(l.product_id));ok(o&&o.name&&states.includes(o.state)&&m2o(o.company_id)===company&&p.name&&Array.isArray(l.product_uom)&&l.product_uom[1]&&Number.isFinite(l.product_qty)&&l.product_qty>=0);return {id:l.id,document:o.name,state:o.state,code:p.default_code,name:p.name,quantity:l.product_qty,unit:l.product_uom[1]}});
 return {ok:true,items:items.sort((a,b)=>b.document.localeCompare(a.document,"es",{numeric:true})||a.id-b.id)};
}
export function registerPurchaseQuotes(app,deps){
 app.get("/api/generators/inventory/purchase-quotes",deps.wrap(async(req,res)=>{res.setHeader("Cache-Control","no-store");if(!req.verifiedUser)return res.status(401).json({message:"Se requiere sesión."});if(Object.keys(req.query).length)return res.status(400).json({message:"Consulta no válida."});try{return res.json(await readPurchaseQuotes(deps))}catch{return res.status(502).json({message:"Cotizaciones de compra sin verificar."})}}));
}
