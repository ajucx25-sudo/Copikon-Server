import {all,byIds} from "./baifa-client-sync.js";
import {allowed} from "./generators-receivables.js";
export const payablesPath="/api/generators/administracion/cuentas-por-pagar";
const ctx={allowed_company_ids:[12]},domain=[["company_id","=",12],["branch_id","=",41],["move_type","=","in_invoice"],["state","=","posted"],["payment_state","in",["not_paid","partial"]],["amount_residual",">",0]];
const fields=["id","name","ref","partner_id","invoice_date","invoice_date_due","amount_total","amount_residual","currency_id","company_id","branch_id","state","payment_state","move_type"];
export async function payables(odoo,{supplier,id}={}){
 const scoped=[...domain,...(supplier?[["partner_id.name","ilike",supplier]]:[]),...(id?[["id","=",id]]:[])];
 const bills=supplier||id?await odoo.searchRead("account.move",scoped,fields,{limit:id?1:50,order:"invoice_date desc, id desc",context:ctx}):await all(odoo,"account.move",scoped,fields,50000,ctx);
 const currencies=await byIds(odoo,"res.currency",bills.map(b=>b.currency_id?.[0]),["id","name","decimal_places"],ctx);
 const map=new Map(currencies.map(c=>[c.id,c])),seen=new Set();
 return bills.map(b=>{const c=map.get(b.currency_id?.[0]);if(!Number.isSafeInteger(b.id)||seen.has(b.id)||b.company_id?.[0]!==12||b.branch_id?.[0]!==41||b.move_type!=="in_invoice"||b.state!=="posted"||!["not_paid","partial"].includes(b.payment_state)||!Number.isFinite(b.amount_residual)||b.amount_residual<=0||!Number.isFinite(b.amount_total)||!c?.name||!Number.isInteger(c.decimal_places)||c.decimal_places<0||c.decimal_places>6)throw Error("Datos de facturación no verificables");seen.add(b.id);
 return {id:b.id,number:b.name,reference:b.ref||"",supplierId:b.partner_id?.[0]||null,supplier:b.partner_id?.[1]||"Sin proveedor identificado",issued:b.invoice_date||null,due:b.invoice_date_due||null,partial:b.payment_state==="partial",balance:b.amount_residual,total:b.amount_total,currency:c.name,digits:c.decimal_places};});
}
export const payPrioritySchema="CREATE TABLE IF NOT EXISTS gen_ap_supplier_priority (supplier_id bigint PRIMARY KEY, priority text NOT NULL CHECK(priority IN ('red','yellow','green')), updated_by bigint NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())";
export function registerPayables(app,{odoo,sessions,wrap,pool}){
 if(pool)app.put(payablesPath+"/prioridad/:supplierId",wrap(async(req,res)=>{
 res.setHeader("Cache-Control","no-store");const u=await sessions.authenticate(req);if(!u)return res.sendStatus(401);if(!allowed(u))return res.sendStatus(403);
 const id=Number(req.params.supplierId),p=req.body?.priority;if(!Number.isSafeInteger(id)||id<1||!["red","yellow","green","none"].includes(p))return res.sendStatus(400);
 const match=await odoo.searchRead("account.move",[...domain,["partner_id","=",id]],["id"],{limit:1,context:ctx});if(!match.length)return res.sendStatus(404);
 if(p==="none")await pool.query("DELETE FROM gen_ap_supplier_priority WHERE supplier_id=$1",[id]);else await pool.query("INSERT INTO gen_ap_supplier_priority (supplier_id,priority,updated_by) VALUES($1,$2,$3) ON CONFLICT(supplier_id) DO UPDATE SET priority=excluded.priority,updated_by=excluded.updated_by,updated_at=now()",[id,p,u.id]);
 return res.json({supplierId:id,priority:p});
 }));
 app.get(payablesPath,wrap(async(req,res)=>{res.setHeader("Cache-Control","no-store");const user=await sessions.authenticate(req);if(!user)return res.status(401).json({message:"Inicia sesión."});if(!allowed(user))return res.status(403).json({message:"Se requiere acceso a Administración de Generators."});
 const items=await payables(odoo),day=new Intl.DateTimeFormat("en-CA",{timeZone:"America/Caracas",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());const prefs=new Map((await pool.query("SELECT supplier_id,priority FROM gen_ap_supplier_priority WHERE supplier_id=ANY($1::bigint[])",[[...new Set(items.map(x=>x.supplierId).filter(Boolean))]])).rows.map(r=>[Number(r.supplier_id),r.priority]));res.json({day,items:items.map(x=>({...x,priority:prefs.get(x.supplierId)||"none"}))});}));
}
