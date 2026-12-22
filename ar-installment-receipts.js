import express from "express";
import {zelleMatch} from "./zelle-validation.js";
import {createHash} from "node:crypto";
import {all,byIds} from "./baifa-client-sync.js";
import {CLIENT_LOCK,collectionContext} from "./client-collection-transactions.js";
const ctx={allowed_company_ids:[12]},key="adminMaintenance:generatorsAR:v1",id=x=>Array.isArray(x)?x[0]:x;
const guard=(b,msg,status=400)=>{if(!b)throw Object.assign(new Error(msg),{status})};
const sum=(b,algo)=>createHash(algo).update(b).digest("hex");
export const receiptSchema=`CREATE TABLE IF NOT EXISTS gen_ar_receipt (invoice_id bigint NOT NULL, revision integer NOT NULL, installment integer NOT NULL, reference text NOT NULL, mime text NOT NULL, contents bytea NOT NULL, sha1 text NOT NULL, digest text NOT NULL UNIQUE, uploaded_by bigint NOT NULL, uploaded_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(invoice_id,revision,installment));
ALTER TABLE gen_ar_receipt ADD COLUMN IF NOT EXISTS method text, ADD COLUMN IF NOT EXISTS bank text, ADD COLUMN IF NOT EXISTS amount numeric, ADD COLUMN IF NOT EXISTS transfer_number text;
DO $$ BEGIN
 IF EXISTS (SELECT FROM pg_constraint WHERE conrelid='gen_ar_receipt'::regclass AND contype='p' AND cardinality(conkey)=3) THEN
 ALTER TABLE gen_ar_receipt DROP CONSTRAINT gen_ar_receipt_pkey, ADD PRIMARY KEY(invoice_id,revision,installment,digest);
 END IF;
END $$;`;
const currencyFields=["id","name","partner_id","currency_id","amount_residual","state","payment_state","move_type","company_id","branch_id"];
async function scoped(odoo,ids){return ids.length?all(odoo,"account.move",[["id","in",ids],["company_id","=",12],["branch_id","=",41],["move_type","=","out_invoice"]],currencyFields,50000,ctx):[]}
export function receiptFile(data){guard(typeof data==="string"&&data.length<=2800000&&/^[A-Za-z0-9+/]+={0,2}$/.test(data),"Adjunta un PDF, JPG o PNG de hasta 2 MB.");const b=Buffer.from(data,"base64");guard(b.length>10&&b.length<=2*1024*1024&&b.toString("base64")===data,"Archivo no válido.");const mime=b.subarray(0,5).toString()==="%PDF-"?"application/pdf":b.subarray(0,8).toString("hex")==="89504e470d0a1a0a"?"image/png":b.subarray(0,3).toString("hex")==="ffd8ff"?"image/jpeg":null;guard(mime,"Formato no admitido.");return {b,mime,digest:sum(b,"sha256"),sha1:sum(b,"sha1")}}
// Distinguish exact documents from ledger matches by unique USDT order.
export async function evidence(odoo,inv,receipt,amount,load){
 if(inv.state!=="posted")return {status:"Revisar factura"};
 const docs=await all(odoo,"ir.attachment",[["checksum","=",receipt.sha1],["file_size","<=",2097152],["res_model","in",["account.payment","account.move"]]],["id","res_model","res_id"],50,ctx);
 const targets=model=>docs.filter(d=>d.res_model===model&&Number.isSafeInteger(d.res_id)&&d.res_id>0).map(d=>d.res_id);
 const onInvoice=docs.filter(d=>d.res_model==="account.move"&&d.res_id===inv.id);
 const ref=receipt.reference?.trim();
 const scopedReceipt=id(inv.branch_id)===41&&id(inv.company_id)===12&&inv.move_type==="out_invoice"&&Number.isFinite(amount)&&amount>0&&!!ref&&!!receipt.method;
 const invoiceProof=onInvoice.length>0&&scopedReceipt;
 const orderOnly=!docs.length&&scopedReceipt&&receipt.method==="usdt"&&/^\d{15,32}$/.test(ref);
 const bankTransfer=["zelle","banescoUsd","banescoUsa"].includes(receipt.method);
 if(!docs.length&&!orderOnly)return bankTransfer?zelleMatch(odoo,inv,receipt,amount,load):{status:"Por conciliar"};
 const domain=[["company_id","=",12],["partner_id","=",id(inv.partner_id)],["payment_type","=","inbound"],["state","=","posted"]];
 if(orderOnly)domain.push(["ref","=",ref],["is_internal_transfer","=",false],["partner_type","=","customer"]);
 else{
  if(invoiceProof)domain.push("|",["ref","=",ref]);
  domain.push("|",["id","in",targets("account.payment")],["move_id","in",targets("account.move").filter(v=>v!==inv.id)]);
 }
 const pays=await all(odoo,"account.payment",domain,["id","name","move_id","date",...(invoiceProof||orderOnly?["ref"]:[]),...(orderOnly?["journal_id","currency_id","amount"]:[])],50,ctx);
 if(orderOnly&&pays.length>1)return {status:"Revisar coincidencias"};
 const verified=[];let note="Por conciliar";
 for(const p of pays){const pm=id(p.move_id);if(!Number.isSafeInteger(pm)||!pm)continue;
 const related=docs.filter(d=>d.res_model==="account.payment"&&d.res_id===p.id||d.res_model==="account.move"&&d.res_id===pm);
 if(invoiceProof&&p.ref===ref)related.push(...onInvoice);
 if(orderOnly){
  if(p.ref!==ref||id(p.currency_id)!==id(inv.currency_id)||p.amount!==amount||!Array.isArray(p.journal_id)||!/\bUSDT\b/i.test(p.journal_id[1]))continue;
 }else if(!related.length)continue;
 const allocated=await all(odoo,"account.partial.reconcile",[["debit_move_id.move_id","=",inv.id],["credit_move_id.move_id","=",pm]],["id","debit_currency_id","debit_amount_currency"],100,ctx);
 if(!allocated.length)continue;
 if(orderOnly){
  // Never claim the files are identical. Verify the order on the posted
  // payment and the existence of invoice evidence for the payment date.
  if(!/^\d{4}-\d{2}-\d{2}$/.test(p.date))continue;
  const start=Date.parse(p.date+"T04:00:00Z"),utc=t=>new Date(t).toISOString().slice(0,19).replace("T"," ");
  const attachments=await all(odoo,"ir.attachment",[["res_model","=","account.move"],["res_id","=",inv.id],["type","=","binary"],["mimetype","in",["image/png","image/jpeg","application/pdf"]],["create_date",">=",utc(start)],["create_date","<",utc(start+86400000)]],["id","res_id","res_model"],50,ctx);
  if(attachments.length!==1||attachments[0].res_id!==inv.id||attachments[0].res_model!=="account.move"){note="Revisar soporte de la factura";continue}
  verified.push({p,allocated});continue;
 }
 const files=await byIds(odoo,"ir.attachment",related.map(a=>a.id),["id","datas"],ctx);
 if(!files.some(a=>related.some(d=>d.id===a.id)&&typeof a.datas==="string"&&a.datas.length<=2800000&&sum(Buffer.from(a.datas,"base64"),"sha256")===receipt.digest)){note="Revisar archivo";continue}
 verified.push({p,allocated})}
 if(!verified.length&&bankTransfer&&note==="Por conciliar")return zelleMatch(odoo,inv,receipt,amount,load);
 if(verified.length!==1)return {status:verified.length?"Revisar coincidencias":note};
 const {p,allocated}=verified[0];
 if(allocated.some(a=>id(a.debit_currency_id)!==id(inv.currency_id)||!Number.isFinite(a.debit_amount_currency)||a.debit_amount_currency<=0))return {status:"Revisar moneda"};
 const applied=allocated.reduce((s,a)=>s+a.debit_amount_currency,0);
 if(amount!=null&&Math.abs(applied-amount)>0.0000001)return {status:"Revisar importe aplicado"};
 return {status:"Pagada · Match",applied,payment:p.name,paymentId:p.id,paymentDate:p.date,matchBy:orderOnly?"usdtOrder":"file"};
}
const fields={zelle:"transferHolder",banescoUsd:"transferHolder",banescoUsa:"transferHolder",usdt:"orderId",bolivares:"reference",efectivo:"cashReceipt"};
function label(v){
 guard(typeof v==="string"&&v.trim()&&v.trim().length<=120&&!/[\x00-\x1f]/.test(v),"Completa los datos de la forma de pago.");
 return v.trim()
}
export function paymentDetails(body,digits=2){
 const method=body.method;
 guard(typeof method==="string"&&Object.hasOwn(fields,method),"Selecciona una forma de pago.");
 const reference=label(body[fields[method]]),bank=method==="bolivares"?label(body.bank):null;
 const amount=body.amount,scale=10**digits;
 guard(typeof amount==="number"&&amount>0&&Number.isSafeInteger(Math.round(amount*scale))&&Math.round(amount*scale)/scale===amount,"Monto no válido en la moneda de la cuota.");
 const transferNumber=fields[method]==="transferHolder"?label(body.transferNumber):null;
 return {method,reference,bank,amount,transferNumber}
}
export function summarize(results,checked=true,digits=2){
 const scale=10**digits,minor=n=>Math.round(n*scale),all=results.flatMap(r=>r.receipts);
 const seen=new Map();for(const a of all)if(a.paymentId)seen.set(a.paymentId,(seen.get(a.paymentId)||0)+1);
 for(const r of results){
  let confirmed=0,registered=0,unknown=false;
  for(const a of r.receipts){
   if(a.paymentId&&seen.get(a.paymentId)>1)a.status="Revisar pago compartido";
   if(a.status==="Pagada · Match")confirmed+=minor(a.applied);
   if(a.amount==null&&a.applied==null)unknown=true;else registered+=minor(a.amount??a.applied);
  }
  const due=minor(r.amount),ok=checked&&confirmed<=due;
  r.registered=unknown?null:registered/scale;
  r.confirmed=ok?confirmed/scale:null;
  r.pending=ok?(due-confirmed)/scale:null;
  if(!checked)r.status="Sin verificar en Odoo";
  else if(confirmed>due||registered>due)r.status="Revisar importes";
  else if(confirmed===due&&!unknown&&r.receipts.every(a=>a.status==="Pagada · Match"))r.status="Pagada · Match";
  else if(confirmed>0)r.status="Pago parcial";
  else if(r.receipts.length)r.status=r.receipts.length===1?r.receipts[0].status:"Por conciliar";
 }
 return results
}
export function registerInstallmentReceipts(app,{base,odoo,readCol,pool,wrap}){
 const root=base+"/recibos-cuotas";
 const loadProof=(invoice,revision,digest)=>async()=>{
  const {rows}=await pool.query("SELECT contents FROM gen_ar_receipt WHERE invoice_id=$1 AND revision=$2 AND digest=$3",[invoice,revision,digest]);
  guard(rows.length===1&&sum(rows[0].contents,"sha256")===digest,"Actualiza los recibos.",409);
  return rows[0].contents;
 };
 app.get(root,wrap(async(req,res)=>{const plans=await readCol(key),by=new Map(plans.map(p=>[p.id,p]));const invoices=await scoped(odoo,[...by.keys()]);res.json({plans:invoices.map(i=>({id:i.id,number:i.name,client:i.partner_id[1],currency:i.currency_id[1],balance:i.amount_residual,revision:by.get(i.id).revision}))})}));
 app.get(root+"/:invoice",wrap(async(req,res)=>{const n=Number(req.params.invoice),[i]=await scoped(odoo,[n]),plan=(await readCol(key)).find(p=>p.id===n);guard(i&&plan,"Plan no disponible.",404);
 const {rows}=await pool.query("SELECT installment,reference,method,bank,amount,sha1,digest,uploaded_at,transfer_number FROM gen_ar_receipt WHERE invoice_id=$1 AND revision=$2 ORDER BY uploaded_at,digest",[n,plan.revision]);
 const results=[];let checked=true;
 for(const [ix,r] of plan.rows.entries()){
   const receipts=[];
   for(const a of rows.filter(v=>v.installment===ix+1)){
    const amount=a.amount==null?null:Number(a.amount);
    let state;
    try{state=await evidence(odoo,i,a,amount,loadProof(n,plan.revision,a.digest))}catch{state={status:"Sin verificar en Odoo"};checked=false}
    receipts.push({id:a.digest,method:a.method||null,reference:a.reference,transferNumber:a.transfer_number||null,bank:a.bank||null,amount,uploadedAt:a.uploaded_at,...state});
   }
   results.push({...r,number:ix+1,receipts,reference:receipts[0]?.reference||null,status:i.state!=="posted"?"Revisar factura":"Pendiente de pago"});
 }
 const digits=plan.digits??2;
 summarize(results,checked,digits);
 const reconciled=checked&&results.every(r=>r.pending!=null)&&Math.abs(results.reduce((s,r)=>s+r.pending,0)-i.amount_residual)<0.0000001;
 if(!reconciled)for(const r of results)if(!r.receipts.length&&checked)r.status="Revisar saldo en Odoo";
 res.json({invoice:n,invoiceNumber:i.name,revision:plan.revision,currency:plan.currency,digits,canDelete:req.verifiedUser.level==="ceo"&&checked&&i.state==="posted",checkedAt:checked?new Date().toISOString():null,reconciled,rows:results})}));
 app.delete(root+"/:invoice/:number/archivo",express.json({limit:"4kb"}),wrap(async(req,res)=>{
  guard(req.verifiedUser?.level==="ceo","Solo el CEO puede eliminar recibos.",403);
  const n=Number(req.params.invoice),j=Number(req.params.number);
  const {revision,digest,uploadedAt,reference,invoiceNumber,confirm}=req.body||{};
  guard([n,j,revision].every(v=>Number.isSafeInteger(v)&&v>0)&&confirm===true&&typeof digest==="string"&&/^[a-f0-9]{64}$/.test(digest)&&typeof uploadedAt==="string"&&Number.isFinite(Date.parse(uploadedAt))&&typeof reference==="string"&&typeof invoiceNumber==="string","Confirma el recibo exacto.");
  const args=[n,revision,j,digest];
  const where="invoice_id=$1 AND revision=$2 AND installment=$3 AND digest=$4";
  const {rows:[a]}=await pool.query("SELECT reference,digest,sha1,amount,uploaded_at,method,transfer_number FROM gen_ar_receipt WHERE "+where,args);
  guard(a&&a.reference===reference&&new Date(a.uploaded_at).toISOString()===uploadedAt,"El recibo cambió o ya fue eliminado.",409);
  const [i]=await scoped(odoo,[n]);
  guard(i?.id===n&&i.name===invoiceNumber&&i.state==="posted"&&id(i.company_id)===12&&id(i.branch_id)===41&&i.move_type==="out_invoice","Factura no disponible.",409);
  const state=await evidence(odoo,i,a,a.amount==null?null:Number(a.amount),loadProof(n,revision,digest));
  guard(state.status==="Por conciliar"&&!state.paymentId,"Solo se permite eliminar soportes por conciliar.",409);
  const db=await pool.connect();
  try{
   await db.query("BEGIN");await db.query("SELECT pg_advisory_xact_lock($1)",[CLIENT_LOCK]);
   const plan=(await collectionContext.run(db,()=>readCol(key))).find(p=>p.id===n);
   guard(plan?.revision===revision&&plan.rows[j-1]&&plan.currency===i.currency_id[1],"El plan cambió. Actualiza antes de eliminar.",409);
   const del=await db.query("DELETE FROM gen_ar_receipt WHERE "+where+" AND reference=$5 AND date_trunc('milliseconds',uploaded_at)=$6::timestamptz RETURNING installment",[...args,reference,uploadedAt]);
   guard(del.rowCount===1,"El recibo ya no coincide.",409);
   await db.query("COMMIT");
   console.info("gen_ar_receipt_removed",{invoice:n,revision,installment:j,by:req.verifiedUser.id});
   res.json({ok:true,deleted:1});
  }catch(e){await db.query("ROLLBACK");throw e}finally{db.release()}
 }));
 app.post(root+"/:invoice/:number",express.json({limit:"2850kb"}),wrap(async(req,res)=>{
 const n=Number(req.params.invoice),j=Number(req.params.number),rev=req.body?.revision;
 guard([n,j,rev].every(v=>Number.isSafeInteger(v)&&v>0),"Cuota no válida.");
 const file=receiptFile(req.body?.data),[i]=await scoped(odoo,[n]);guard(i&&i.state==="posted","Factura fuera de alcance.",409);
 const db=await pool.connect();try{
 await db.query("BEGIN");await db.query("SELECT pg_advisory_xact_lock($1)",[CLIENT_LOCK]);
 const plan=(await collectionContext.run(db,()=>readCol(key))).find(p=>p.id===n);
 guard(plan?.revision===rev&&plan.rows[j-1]&&plan.currency===i.currency_id[1],"El plan cambió. Actualiza antes de adjuntar.",409);
 const digits=plan.digits??2,{reference,method,bank,amount,transferNumber}=paymentDetails(req.body,digits);
 guard(!["banescoUsd","banescoUsa"].includes(method)||plan.currency==="USD","La transferencia Banesco requiere una cuota en dólares.");
 const {rows:prior}=await db.query("SELECT amount FROM gen_ar_receipt WHERE invoice_id=$1 AND revision=$2 AND installment=$3",[n,rev,j]);
 const minor=v=>Math.round(Number(v)*10**digits);
 guard(prior.reduce((s,a)=>s+minor(a.amount),minor(amount))<=minor(plan.rows[j-1].amount),"Los montos registrados exceden la cuota.",409);
 const ins=await db.query("INSERT INTO gen_ar_receipt(invoice_id,revision,installment,reference,mime,contents,sha1,digest,uploaded_by,method,bank,amount,transfer_number) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING installment",[n,rev,j,reference,file.mime,file.b,file.sha1,file.digest,req.verifiedUser.id,method,bank,amount,transferNumber]);
 guard(ins.rowCount===1,"El archivo ya está registrado.",409);await db.query("COMMIT");res.status(201).json({ok:true})
 }catch(e){await db.query("ROLLBACK");throw e}finally{db.release()}}));
 app.get(root+"/:invoice/:number/archivo",wrap(async(req,res)=>{
 const n=Number(req.params.invoice),j=Number(req.params.number),[i]=await scoped(odoo,[n]);guard(i,"Factura fuera de alcance.",404);
 const plan=(await readCol(key)).find(p=>p.id===n),token=req.query.recibo;
 guard(plan?.rows[j-1]&&(!token||typeof token==="string"&&/^[a-f0-9]{64}$/.test(token)),"Cuota no disponible.",404);
 const {rows}=await pool.query("SELECT mime,contents FROM gen_ar_receipt WHERE invoice_id=$1 AND installment=$2 AND revision=$3 AND ($4::text IS NULL OR digest=$4) LIMIT 2",[n,j,plan.revision,token||null]);
 guard(rows.length===1,"Selecciona un recibo válido.",404);
 res.set({"Content-Disposition":"attachment","X-Content-Type-Options":"nosniff"}).type(rows[0].mime).send(Buffer.from(rows[0].contents))}));
}
