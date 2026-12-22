import {execFile} from "node:child_process";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import {all} from "./baifa-client-sync.js";
import {crossMatch} from "./banesco-cross.js";
const id=v=>Array.isArray(v)?v[0]:v;
const ctx={allowed_company_ids:[12]};
const cache=new Map();
let queue=Promise.resolve(),queued=0;
export function localText(bytes){
 if(!Buffer.isBuffer(bytes)||bytes.length>2097152||!["89504e47","ffd8ff"].some(h=>bytes.subarray(0,4).toString("hex").startsWith(h)))return "";
 const key=createHash("sha256").update(bytes).digest("hex");
 if(cache.has(key))return cache.get(key);
 if(queued>=4)throw Error("OCR ocupado");
 queued++;
 const work=queue.then(()=>new Promise((resolve,reject)=>{
  const child=execFile(process.execPath,["--max-old-space-size=96",fileURLToPath(new URL("./zelle-ocr.js",import.meta.url))],
   {env:{},timeout:12000,killSignal:"SIGKILL",maxBuffer:32768},(err,out)=>{
    if(err)return reject(Error("No se pudo leer la imagen"));
    try{resolve(JSON.parse(out))}catch{reject(Error("Imagen no legible"))}
   });
  child.stdin.on("error",()=>{});child.stdin.end(bytes);
 }));
 queue=work.catch(()=>cache.delete(key)).finally(()=>{queued--});
 cache.set(key,work);
 const timer=setTimeout(()=>cache.delete(key),300000);timer.unref();
 if(cache.size>80)cache.delete(cache.keys().next().value);
 return work;
}
const normal=s=>s.normalize("NFD").replace(/\p{Diacritic}/gu,"").toUpperCase().replace(/[^A-Z0-9]+/g," ").trim().replace(/ (LLC|L L C|INC|C A|CA)$/,"");
const value=s=>Number(s.replaceAll(",",""));
const once=(s,re)=>{const hits=[...s.matchAll(re)];return hits.length===1?hits[0]:null};
export function senderDate(text,amount){
 const total=once(text,/^Cantidad\s*\$\s*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s*$/gim);
 const d=once(text,/^Fecha[ :]+([a-z]{3})\.?\s+(\d{1,2}),?\s*(20\d\d)\s*$/gim);
 if(!d||!total||value(total[1])!==amount||!/Su pago fue enviado/i.test(text)||!/\bCOPIKON\b/i.test(text)||!/confirmaci[oó]n/i.test(text))return null;
 const month="ene feb mar abr may jun jul ago sep oct nov dic".split(" ").indexOf(d[1].toLowerCase())+1;
 const date=[d[3],String(month).padStart(2,"0"),d[2].padStart(2,"0")].join("-");
 return month&&Number.isFinite(Date.parse(date))&&new Date(date).toISOString().startsWith(date)?date:null;
}
export function bankProof(text,holder,amount,date,ref){
 const total=once(text,/\bVERIFICADO\b[^\n]*?\bZelle\s*\$\s*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\s*$/gim);
 const name=once(text,/^Enviado por:\s*([^\n]+)/gim);
 const bank=once(text,/\bZelle:\s*(\d{6,24})\b/gi);
 const day=once(text,/^Fecha:\s*(\d\d\/\d\d\/20\d\d)\b/gim);
 return !!(total&&name&&bank&&day&&value(total[1])===amount&&normal(holder).length>=4&&normal(name[1])===normal(holder)&&bank[1]===ref&&day[1]===date.split("-").reverse().join("/")&&/Pago confirmado en el banco/i.test(text)&&/\bCOPIKON\b/i.test(text));
}
export async function zelleMatch(odoo,inv,receipt,amount,load,read=localText){
 const pending={status:"Por conciliar"},review={status:"Revisar coincidencias"};
 if(!load||inv.state!=="posted"||id(inv.company_id)!==12||id(inv.branch_id)!==41||inv.move_type!=="out_invoice"||inv.currency_id?.[1]!=="USD"||!["zelle","banescoUsd","banescoUsa"].includes(receipt.method)||!receipt.reference||!Number.isFinite(amount)||amount<=0)return pending;
 const text=await read(await load());
 const usa=receipt.method==="banescoUsa";
 let date;
 if(usa){
  const h=once(text,/TRANSFERENCIA BANCARIA NACIONAL\s+\(?COPIKON VENEZUELA\s+\$\s*([\d,]+\.\d{2})\s+ID de seguimiento:\s*(\d{6,24})\s+Fecha de creac[il][oó]n:\s*(\d\d)\/(\d\d)\/(20\d\d)/gi);
  if(!h||value(h[1])!==amount)return {status:"Por conciliar · revisar encabezado del comprobante"};
  date=h[5]+"-"+h[3]+"-"+h[4];
  if(!Number.isFinite(Date.parse(date))||!new Date(date).toISOString().startsWith(date))return pending;
  if(receipt.transfer_number&&receipt.transfer_number!==h[2]&&!/^\d{8}R\d{6,12}$/.test(receipt.transfer_number))return review;
 }else date=senderDate(text,amount);
 if(!date||receipt.method==="banescoUsd")return crossMatch(odoo,inv,receipt,amount,text,read);
 const domain=[["company_id","=",12],["branch_id","=",41],["partner_id","=",id(inv.partner_id)],["state","=","posted"],["payment_type","=","inbound"],["partner_type","=","customer"],["is_internal_transfer","=",false],["currency_id","=",id(inv.currency_id)],["amount","=",amount],["date","=",date],["journal_id.name","ilike","zelle"]];
 if(usa)domain.push(["journal_id","=",1768],["move_id.reversal_move_id","=",false],["move_id.reversed_entry_id","=",false],["move_id.state","=","posted"]);
 const payments=await all(odoo,"account.payment",domain,["id","ref","name","date","amount","journal_id","move_id","currency_id"],50,ctx);
 const candidates=[];
 for(const p of payments){
  if(!Number.isSafeInteger(id(p.move_id))||p.date!==date||p.amount!==amount||id(p.currency_id)!==id(inv.currency_id)||!/\bZelle\b/i.test(p.journal_id?.[1]))continue;
  const lines=await all(odoo,"account.partial.reconcile",[["debit_move_id.move_id","=",inv.id],["credit_move_id.move_id","=",id(p.move_id)]],["id","debit_amount_currency","debit_currency_id"],100,ctx);
  if(lines.length&&lines.every(l=>id(l.debit_currency_id)===id(inv.currency_id)&&Number.isFinite(l.debit_amount_currency)&&l.debit_amount_currency>0)&&Math.abs(lines.reduce((s,l)=>s+l.debit_amount_currency,0)-amount)<1e-7)candidates.push(p);
 }
 if(candidates.length!==1)return candidates.length?review:usa?{status:payments.length?"Por conciliar · revisar aplicación a factura":"Por conciliar · sin pago coincidente en Banesco USA"}:pending;
 const [p]=candidates;
 if(usa){
  if(!/^\d{8}R\d{6,12}$/.test(p.ref)||(/^\d{8}R/.test(receipt.transfer_number)&&receipt.transfer_number!==p.ref))return review;
 }else if(!/^\d{6,24}$/.test(p.ref))return pending;
 const docs=await all(odoo,"ir.attachment",[["res_model","=","account.move"],["res_id","=",inv.id],["type","=","binary"],["mimetype","in",["image/jpeg","image/png"]],["file_size","<=",2097152],["create_date",">=",date+" 04:00:00"],["create_date","<",new Date(Date.parse(date)+(usa?2:1)*86400000).toISOString().slice(0,10)+" 04:00:00"]],["id","res_model","res_id"],50,ctx);
 if(!docs.length)return usa?{status:"Por conciliar · falta soporte bancario en factura"}:pending;
 if(docs.length>4)return review;
 let matches=0;
 for(const doc of docs){
  if(doc.res_id!==inv.id||doc.res_model!=="account.move")return review;
  const files=await all(odoo,"ir.attachment",[["id","=",doc.id],["res_model","=","account.move"],["res_id","=",inv.id],["file_size","<=",2097152]],["id","datas"],1,ctx);
  if(files.length!==1||files[0].id!==doc.id||typeof files[0].datas!=="string")return review;
  const bank=await read(Buffer.from(files[0].datas,"base64"));
  if(usa){
   // A screenshot alone never proves payment. Require the posted application above.
   const row=bank.trim().match(/^(?:pending\s+)?\d+ ONLINE BANKING INTERNAL TRNSF\s*(\d{8}R\d{6,12})\s+([^\n$]+?)\s+\$\s*([\d,]+\.\d{2})$/i);
   if(row&&row[1]===p.ref&&normal(row[2]).length>=5&&normal(row[2])===normal(receipt.reference)&&value(row[3])===amount)matches++;
  }else if(bankProof(bank,receipt.reference,amount,date,p.ref))matches++;
 }
 if(matches!==1)return matches?review:usa?{status:"Por conciliar · revisar soporte bancario y titular"}:pending;
 return {status:"Pagada · Match",matchBy:usa?"banescoUsaBank":"zelleBank",bankReference:p.ref,paymentDate:date,payment:p.name,paymentId:p.id,applied:amount};
}
