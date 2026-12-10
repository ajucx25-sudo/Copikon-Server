import express from "express";
import {createHash} from "node:crypto";
import {all,byIds} from "./baifa-client-sync.js";
import {CLIENT_LOCK,collectionContext} from "./client-collection-transactions.js";
const ctx={allowed_company_ids:[12]},key="adminMaintenance:generatorsAR:v1",id=x=>Array.isArray(x)?x[0]:x;
const guard=(b,msg,status=400)=>{if(!b)throw Object.assign(new Error(msg),{status})};
const sum=(b,algo)=>createHash(algo).update(b).digest("hex");
export const receiptSchema="CREATE TABLE IF NOT EXISTS gen_ar_receipt (invoice_id bigint NOT NULL, revision integer NOT NULL, installment integer NOT NULL, reference text NOT NULL, mime text NOT NULL, contents bytea NOT NULL, sha1 text NOT NULL, digest text NOT NULL UNIQUE, uploaded_by bigint NOT NULL, uploaded_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(invoice_id,revision,installment))";
const currencyFields=["id","name","partner_id","currency_id","amount_residual","state","payment_state","move_type","company_id","branch_id"];
async function scoped(odoo,ids){return ids.length?all(odoo,"account.move",[["id","in",ids],["company_id","=",12],["branch_id","=",41],["move_type","=","out_invoice"]],currencyFields,50000,ctx):[]}
export function receiptFile(data){guard(typeof data==="string"&&data.length<=2800000&&/^[A-Za-z0-9+/]+={0,2}$/.test(data),"Adjunta un PDF, JPG o PNG de hasta 2 MB.");const b=Buffer.from(data,"base64");guard(b.length>10&&b.length<=2*1024*1024&&b.toString("base64")===data,"Archivo no válido.");const mime=b.subarray(0,5).toString()==="%PDF-"?"application/pdf":b.subarray(0,8).toString("hex")==="89504e470d0a1a0a"?"image/png":b.subarray(0,3).toString("hex")==="ffd8ff"?"image/jpeg":null;guard(mime,"Formato no admitido.");return {b,mime,digest:sum(b,"sha256"),sha1:sum(b,"sha1")}}
// The reference is transcribed from the submitted proof of payment. Locate candidate payments by attached document, never by that number.
export async function evidence(odoo,inv,receipt,amount){
 if(inv.state!=="posted")return {status:"Revisar factura"};
 const docs=await all(odoo,"ir.attachment",[["checksum","=",receipt.sha1],["file_size","<=",2097152],["res_model","in",["account.payment","account.move"]]],["id","res_model","res_id"],50,ctx);
 const targets=model=>docs.filter(d=>d.res_model===model&&Number.isSafeInteger(d.res_id)&&d.res_id>0).map(d=>d.res_id);
 if(!docs.length)return {status:"Por conciliar"};
 const pays=await all(odoo,"account.payment",[["company_id","=",12],["partner_id","=",id(inv.partner_id)],["currency_id","=",id(inv.currency_id)],["payment_type","=","inbound"],["state","=","posted"],"|",["id","in",targets("account.payment")],["move_id","in",targets("account.move")]],["id","name","move_id","date"],50,ctx);
 const verified=[];let note="Por conciliar";
 for(const p of pays){const pm=id(p.move_id);if(!Number.isSafeInteger(pm)||!pm)continue;
 const related=docs.filter(d=>d.res_model==="account.payment"&&d.res_id===p.id||d.res_model==="account.move"&&d.res_id===pm);if(!related.length)continue;
 const allocated=await all(odoo,"account.partial.reconcile",[["debit_move_id.move_id","=",inv.id],["credit_move_id.move_id","=",pm]],["id","debit_currency_id","debit_amount_currency"],100,ctx);
 if(!allocated.length)continue;
 const files=await byIds(odoo,"ir.attachment",related.map(a=>a.id),["id","datas"],ctx);
 if(!files.some(a=>related.some(d=>d.id===a.id)&&typeof a.datas==="string"&&a.datas.length<=2800000&&sum(Buffer.from(a.datas,"base64"),"sha256")===receipt.digest)){note="Revisar archivo";continue}
 verified.push({p,allocated})}
 if(verified.length!==1)return {status:verified.length?"Revisar coincidencias":note};
 const {p,allocated}=verified[0];
 if(allocated.some(a=>id(a.debit_currency_id)!==id(inv.currency_id)||!Number.isFinite(a.debit_amount_currency)||a.debit_amount_currency<=0))return {status:"Revisar moneda"};
 if(Math.abs(allocated.reduce((s,a)=>s+a.debit_amount_currency,0)-amount)>0.0000001)return {status:"Revisar importe aplicado"};
 return {status:"Pagada · Match",payment:p.name,paymentId:p.id,paymentDate:p.date};
}
export function registerInstallmentReceipts(app,{base,odoo,readCol,pool,wrap}){
 const root=base+"/recibos-cuotas";
 app.get(root,wrap(async(req,res)=>{const plans=await readCol(key),by=new Map(plans.map(p=>[p.id,p]));const invoices=await scoped(odoo,[...by.keys()]);res.json({plans:invoices.map(i=>({id:i.id,number:i.name,client:i.partner_id[1],currency:i.currency_id[1],balance:i.amount_residual,revision:by.get(i.id).revision}))})}));
 app.get(root+"/:invoice",wrap(async(req,res)=>{const n=Number(req.params.invoice),[i]=await scoped(odoo,[n]),plan=(await readCol(key)).find(p=>p.id===n);guard(i&&plan,"Plan no disponible.",404);
 const {rows}=await pool.query("SELECT installment,reference,sha1,digest,uploaded_at FROM gen_ar_receipt WHERE invoice_id=$1 AND revision=$2",[n,plan.revision]);const results=[];let checked=true;
 for(const [ix,r] of plan.rows.entries()){const a=rows.find(v=>v.installment===ix+1);let state={status:i.state!=="posted"?"Revisar factura":i.payment_state==="not_paid"&&i.amount_residual===plan.balance?"Pendiente de pago":"Sin recibo · revisar pago"};
 if(a){try{state=await evidence(odoo,i,a,r.amount)}catch{state={status:"Sin verificar en Odoo"};checked=false}}
 results.push({...r,number:ix+1,reference:a?.reference||null,uploadedAt:a?.uploaded_at||null,...state})}
 // One payment must not settle two identical installments on the same invoice.
 for(const r of results.filter(r=>r.paymentId)){if(results.filter(v=>v.paymentId===r.paymentId).length>1){for(const v of results.filter(v=>v.paymentId===r.paymentId))v.status="Revisar pago compartido"}}
 const unapplied=results.filter(r=>r.status!=="Pagada · Match").reduce((n,r)=>n+r.amount,0);
 if(checked&&i.state==="posted"&&Math.abs(unapplied-i.amount_residual)<0.0000001)for(const r of results)if(!r.reference)r.status="Pendiente de pago";
 res.json({invoice:n,revision:plan.revision,currency:plan.currency,checkedAt:checked?new Date().toISOString():null,rows:results})}));
 app.post(root+"/:invoice/:number",express.json({limit:"2850kb"}),wrap(async(req,res)=>{const n=Number(req.params.invoice),j=Number(req.params.number),rev=req.body?.revision,reference=String(req.body?.reference||"").trim();guard(Number.isSafeInteger(n)&&n>0&&Number.isSafeInteger(j)&&j>0&&Number.isSafeInteger(rev)&&rev>0&&reference.length>=1&&reference.length<=120&&!/[\x00-\x1f]/.test(reference),"Cuota o referencia del soporte de pago no válida.");const file=receiptFile(req.body?.data);const [i]=await scoped(odoo,[n]);guard(i&&i.state==="posted","Factura fuera de alcance.",409);
 const db=await pool.connect();try{await db.query("BEGIN");await db.query("SELECT pg_advisory_xact_lock($1)",[CLIENT_LOCK]);const plan=(await collectionContext.run(db,()=>readCol(key))).find(p=>p.id===n);guard(plan?.revision===rev&&plan.rows[j-1]&&plan.currency===i.currency_id[1],"El plan cambió. Actualiza antes de adjuntar.",409);
 const ins=await db.query("INSERT INTO gen_ar_receipt(invoice_id,revision,installment,reference,mime,contents,sha1,digest,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING installment",[n,rev,j,reference,file.mime,file.b,file.sha1,file.digest,req.verifiedUser.id]);guard(ins.rowCount===1,"El comprobante o la cuota ya tienen un recibo registrado.",409);await db.query("COMMIT");res.status(201).json({ok:true})}catch(e){await db.query("ROLLBACK");throw e}finally{db.release()}}));
 app.get(root+"/:invoice/:number/archivo",wrap(async(req,res)=>{const n=Number(req.params.invoice),j=Number(req.params.number),[i]=await scoped(odoo,[n]);guard(i,"Factura fuera de alcance.",404);const {rows:[r]}=await pool.query("SELECT mime,contents FROM gen_ar_receipt WHERE invoice_id=$1 AND installment=$2",[n,j]);guard(r,"No hay archivo.",404);res.set({"Content-Disposition":"attachment","X-Content-Type-Options":"nosniff"}).type(r.mime).send(r.contents)}));
}
