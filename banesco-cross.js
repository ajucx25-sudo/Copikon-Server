import {all} from "./baifa-client-sync.js";
const id=x=>Array.isArray(x)?x[0]:x;
const ctx={allowed_company_ids:[12]};
const pending={status:"Por conciliar"},review={status:"Revisar coincidencias"};
const holder=s=>s.normalize("NFD").replace(/\p{Diacritic}/gu,"").toUpperCase().replace(/[^A-Z0-9]/g,"");
function movement(text,amount,outgoing){
 const dates=[...text.matchAll(/Fecha\s+transacci.n\s*:\s*(\d{2})\/(\d{2})\/(20\d\d)\b/gi)];
 const totals=[...text.matchAll(/Monto:\s*USD\s*([-−]?)\s*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d\d)(?![\d.,])/gi)];
 if(dates.length!==1||totals.length!==1||Boolean(totals[0][1])!==outgoing||Number(totals[0][2].replaceAll(",",""))!==amount)return null;
 const [,day,month,year]=dates[0],date=year+"-"+month+"-"+day;
 if(!Number.isFinite(Date.parse(date))||!new Date(date).toISOString().startsWith(date))return null;
 return date;
}
export function outgoingDate(text,amount){
 return /Transf\s+Banesco\s+Online\s+terceros\s+PARA CUENTA NO[. -]*\d{8,24}\b/i.test(text)?movement(text,amount,true):null;
}
export function received(text,date,amount,ref,name){
 const origin=[...text.matchAll(/Transf\s+Banesco\s+Online\s+DE CUENTA NO[. -]*\s*(\d{8,24})\s+([A-Z0-9]{6,32})\s+([^\n]+)\s+Monto:/gi)];
 return movement(text,amount,false)===date&&origin.length===1&&origin[0][1]===ref&&holder(name).length>=5&&holder(origin[0][3])===holder(name);
}
// Only a live allocation to this invoice qualifies. A sender's image alone
// never proves payment. The incoming document belongs to the posted entry.
export async function crossMatch(odoo,inv,receipt,amount,text,read){
 const date=outgoingDate(text,amount);
 if(!date||inv.state!=="posted"||id(inv.company_id)!==12||id(inv.branch_id)!==41||inv.move_type!=="out_invoice"||inv.currency_id?.[1]!=="USD"||!["zelle","banescoUsd"].includes(receipt.method)||!receipt.reference||!(amount>0))return pending;
 const get=(model,domain,fields)=>all(odoo,model,domain,fields,100,ctx);
 const currency=id(inv.currency_id);
 const parts=await get("account.partial.reconcile",[["company_id","=",12],["debit_move_id.move_id","=",inv.id],["credit_move_id.date","=",date],["credit_move_id.parent_state","=","posted"],["credit_move_id.move_id.branch_id","=",41],["credit_move_id.move_id.move_type","=","entry"],["credit_move_id.journal_id.name","=","Cruce de Cuentas"]],["id","credit_move_id","debit_currency_id","debit_amount_currency"]);
 if(!parts.length)return pending;
 const lineIds=[...new Set(parts.map(p=>id(p.credit_move_id)))];
 const lines=await get("account.move.line",[["id","in",lineIds],["company_id","=",12],["partner_id","=",id(inv.partner_id)],["account_id.internal_type","=","receivable"],["parent_state","=","posted"],["currency_id","=",currency],["date","=",date]],["id","move_id","amount_currency"]);
 const eligible=new Set();
 for(const line of lines){
  const applied=parts.filter(p=>id(p.credit_move_id)===line.id);
  if(!applied.length||line.amount_currency!==-amount||!applied.every(p=>id(p.debit_currency_id)===currency&&Number.isFinite(p.debit_amount_currency)&&p.debit_amount_currency>0))continue;
  if(Math.abs(applied.reduce((s,p)=>s+p.debit_amount_currency,0)-amount)<1e-7)eligible.add(id(line.move_id));
 }
 if(!eligible.size)return pending;
 if(eligible.size!==1)return review;
 const [mid]=eligible;
 const moves=await get("account.move",[["id","=",mid],["company_id","=",12],["branch_id","=",41],["state","=","posted"],["move_type","=","entry"],["date","=",date],["journal_id.name","=","Cruce de Cuentas"],["reversed_entry_id","=",false]],["id","name","ref"]);
 if(moves.length!==1||moves[0].id!==mid||!/^\d{8,24}$/.test(moves[0].ref))return pending;
 const [move]=moves;
 if((await get("account.move",[["reversed_entry_id","=",mid],["company_id","=",12],["state","=","posted"]],["id"])).length)return pending;
 const scope=[["res_model","=","account.move"],["res_id","=",mid],["type","=","binary"],["mimetype","in",["image/png","image/jpeg"]],["file_size","<=",2097152]];
 const docs=await get("ir.attachment",scope,["id"]);
 if(!docs.length)return pending;
 if(docs.length>4)return review;
 let count=0;
 for(const doc of docs){
  const files=await get("ir.attachment",[...scope,["id","=",doc.id]],["id","datas"]);
  if(files.length!==1||files[0].id!==doc.id||typeof files[0].datas!=="string")return review;
  if(received(await read(Buffer.from(files[0].datas,"base64")),date,amount,move.ref,receipt.reference))count++;
 }
 if(count!==1)return count?review:pending;
 return {status:"Pagada · Match",matchBy:"banescoCross",paymentId:"move:"+mid,payment:move.name,bankReference:move.ref.slice(-4),paymentDate:date,applied:amount};
}
