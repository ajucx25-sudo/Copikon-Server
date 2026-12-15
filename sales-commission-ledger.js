import {all,byIds} from "./baifa-client-sync.js";
const ctx={allowed_company_ids:[12],allowed_branch_ids:[41]},scope=[["company_id","=",12],["branch_id","=",41],["state","=","posted"]],start="2026-10-01";
const id=x=>x?.[0],assert=(x)=>{if(!x)throw Error("Lectura incompleta")},good=n=>Number.isSafeInteger(n)&&n>0;
export async function commissionLedger(odoo,day=new Intl.DateTimeFormat("en-CA",{year:"numeric",month:"2-digit",day:"2-digit",timeZone:"America/Caracas"}).format(new Date())){
 assert(/^20\d\d-\d\d-\d\d$/.test(day)&&day>=start);
 const read=(model,domain,fields)=>all(odoo,model,domain,fields,50000,ctx);
 const ids=(model,key,fields)=>byIds(odoo,model,key,fields,ctx);
 const multi=async(model,key,values,domain,fields)=>{const a=[],v=[...new Set(values)];for(let n=0;n<v.length;n+=250)a.push(...await read(model,[[key,"in",v.slice(n,n+250)],...domain],fields));return a};
 const currencies=new Map((await read("res.currency",[],["id","name","decimal_places"])).map(c=>[c.id,c]));
 const money=(value,c)=>{assert(c&&/^[A-Z]{3}$/.test(c.name)&&Number.isInteger(c.decimal_places)&&c.decimal_places>=0&&c.decimal_places<=6&&Number.isFinite(value));let v=value*10**c.decimal_places,n=Math.round(v);assert(Number.isSafeInteger(n)&&Math.abs(n-v)<0.00001);return n};
 const months=[];for(let d=new Date(start+"T12:00Z");d.toISOString().slice(0,7)<=day.slice(0,7);d.setUTCMonth(d.getUTCMonth()+1))months.push(d.toISOString().slice(0,7));
 const byMonth=new Map(months.map(m=>[m,new Map()])),portfolio=new Map(),reviews=new Map();
 const add=(map,cc,key,v)=>{const c=currencies.get(cc),x=map.get(cc)||{currency:c?.name,digits:c?.decimal_places};x[key]=(x[key]??0)+money(v,c);assert(Number.isSafeInteger(x[key]));map.set(cc,x)};
 const warns=(month,reason)=>{const r=reviews.get(month)||{};r[reason]=(r[reason]||0)+1;reviews.set(month,r)};
 const docs=["id","company_id","branch_id","currency_id","move_type","state","invoice_date","amount_total","amount_untaxed","amount_residual","reversed_entry_id"];
 const basis=i=>{
  const c=currencies.get(id(i.currency_id));
  try{
   const total=money(i.amount_total,c),net=money(i.amount_untaxed,c);
   return total>=0&&net>=0&&net<=total?{total,net}:null;
  }catch{return null}
 };
 const applied=new Map();
 const docOk=i=>assert(good(i?.id)&&id(i.company_id)===12&&id(i.branch_id)===41&&i.state==="posted"&&["out_invoice","out_refund"].includes(i.move_type)&&typeof i.invoice_date==="string");
 let salesOk=false,cashOk=false,arOk=false;
 try{const sales=await read("account.move",[...scope,["move_type","in",["out_invoice","out_refund"]],["invoice_date",">=",start],["invoice_date","<=",day]],docs);
 for(const i of sales){
  docOk(i);
  const b=byMonth.get(i.invoice_date.slice(0,7)),cc=id(i.currency_id),sign=i.move_type==="out_invoice"?1:-1;
  add(b,cc,"sales",i.amount_total*sign);
  if(basis(i))add(b,cc,"salesNet",i.amount_untaxed*sign);
  else b.get(cc).missingSalesNet=true;
 }salesOk=true}catch{}
 try{const ar=await read("account.move",[...scope,["move_type","=","out_invoice"],["invoice_date","<=",day],["amount_residual",">",0]],docs);
 for(const i of ar){docOk(i);assert(i.amount_residual>0);add(portfolio,id(i.currency_id),"balance",i.amount_residual);if(i.invoice_date>=start)add(portfolio,id(i.currency_id),"cycle",i.amount_residual)}arOk=true}catch{}
 try{for(const refund of [false,true]){
 const invSide=refund?"credit":"debit",paySide=refund?"debit":"credit",ik=invSide+"_move_id",pk=paySide+"_move_id";
 const parts=await read("account.partial.reconcile",[["company_id","=",12],[ik+".move_id.branch_id","=",41],[ik+".move_id.move_type","=",refund?"out_refund":"out_invoice"],[ik+".move_id.state","=","posted"],[ik+".account_id.internal_type","=","receivable"],[pk+".date",">=",start],[pk+".date","<=",day],[pk+".parent_state","=","posted"]],["id",ik,pk,invSide+"_amount_currency",invSide+"_currency_id"]);
 const lineFields=["id","move_id","date","company_id","payment_id","statement_line_id","account_id","currency_id","amount_currency","balance","journal_id","parent_state"];
 const lines=new Map((await ids("account.move.line",parts.flatMap(p=>[id(p[ik]),id(p[pk])]),lineFields)).map(l=>[l.id,l]));
 const invoiceMap=new Map((await ids("account.move",parts.map(p=>id(lines.get(id(p[ik]))?.move_id)),docs)).map(i=>[i.id,i]));
 const originals=refund?new Map((await ids("account.move",[...invoiceMap.values()].map(i=>id(i.reversed_entry_id)),docs)).map(i=>[i.id,i])):new Map();
 const payLines=parts.map(p=>lines.get(id(p[pk])));assert(payLines.every(l=>l&&l.parent_state==="posted"&&id(l.company_id)===12));
 const moves=new Map((await ids("account.move",payLines.map(l=>id(l.move_id)),["id","move_type","state","reversed_entry_id"])).map(m=>[m.id,m]));
 const pays=new Map((await ids("account.payment",payLines.map(l=>id(l.payment_id)),["id","move_id","state","date","currency_id","amount","company_id","is_matched","payment_type","is_internal_transfer","partner_type"])).map(x=>[x.id,x]));
 const journals=new Map((await ids("account.journal",payLines.map(l=>id(l.journal_id)),["id","type"])).map(j=>[j.id,j.type]));
 const eligible=payLines.filter(l=>l.payment_id||l.statement_line_id).map(l=>id(l.move_id));
 const ml=await multi("account.move.line","move_id",eligible,[],lineFields),perMove=new Map();for(const l of ml){const k=id(l.move_id);perMove.set(k,[...(perMove.get(k)||[]),l])}
 const reversals=new Set((await multi("account.move","reversed_entry_id",eligible,[["state","=","posted"]],["id","reversed_entry_id"])).map(i=>id(i.reversed_entry_id)));
 const seen=new Set();for(const p of parts){assert(!seen.has(p.id));seen.add(p.id);const l=lines.get(id(p[pk])),inv=invoiceMap.get(id(lines.get(id(p[ik]))?.move_id)),mid=id(l.move_id),move=moves.get(mid),journal=journals.get(id(l.journal_id)),month=l.date.slice(0,7),b=byMonth.get(month);docOk(inv);assert(b&&move&&inv.move_type===(refund?"out_refund":"out_invoice"));
 if(["out_invoice","out_refund"].includes(move.move_type))continue; // Invoice-to-credit netting is not cash.
 const pay=pays.get(id(l.payment_id)),statement=id(l.statement_line_id),group=perMove.get(mid)||[];
 if(move.reversed_entry_id||reversals.has(mid)){warns(month,"Asiento con reversión");continue}
 if((!pay&&!statement)||!["bank","cash"].includes(journal)){warns(month,"Aplicación sin evidencia de banco o caja");continue}
 if(group.length!==2||group.some(x=>x.parent_state!=="posted"||id(x.company_id)!==12)||group[0].balance!==-group[1].balance){warns(month,"Asiento con ajustes o diferencias");continue}
 if(pay&&(id(pay.move_id)!==mid||id(pay.company_id)!==12||pay.state!=="posted"||pay.date!==l.date||pay.partner_type!=="customer"||pay.is_internal_transfer||pay.payment_type!==(refund?"outbound":"inbound")||id(l.currency_id)!==id(pay.currency_id)||money(Math.abs(l.amount_currency),currencies.get(id(pay.currency_id)))!==money(pay.amount,currencies.get(id(pay.currency_id))))){warns(month,"Pago con aplicación no verificable");continue}
 if(pay&&!statement&&journal!=="cash"&&!pay.is_matched){warns(month,"Pago registrado sin confirmación bancaria");continue}
 const cc=id(p[invSide+"_currency_id"]),amount=p[invSide+"_amount_currency"];assert(amount>=0&&cc===id(inv.currency_id));
 add(b,cc,"cash",refund?-amount:amount);if(!refund&&inv.invoice_date.slice(0,7)<month)add(b,cc,"prior",amount);
 const origin=refund?originals.get(id(inv.reversed_entry_id)):inv;
 if(!origin||origin.move_type!=="out_invoice"||id(origin.company_id)!==12||id(origin.branch_id)!==41||origin.state!=="posted"||!/^\d{4}-\d{2}-\d{2}$/.test(origin.invoice_date)||origin.invoice_date>day){warns(month,"Documento de origen fuera de alcance o sin fecha confirmada");continue}
 const stratum=origin.invoice_date>=start?"cycleCash":origin.invoice_date>="2026-09-01"?"sepCash":"olderCash";
 add(b,cc,stratum,refund?-amount:amount);
 if(stratum==="cycleCash"){
  const item=applied.get(inv.id)||{inv,cc,sign:refund?-1:1,amounts:new Map()};
  const paid=(item.amounts.get(month)||0)+money(amount,currencies.get(cc));
  assert(Number.isSafeInteger(paid));item.amounts.set(month,paid);applied.set(inv.id,item);
 }
 }
 }
 // Round cumulative untaxed cash per document, not each separate payment.
 for(const {inv,cc,sign,amounts} of applied.values()){
  const tax=basis(inv),gross=[...amounts.values()].reduce((s,v)=>s+v,0);
  let paid=0,prev=0;
  for(const [month,v] of [...amounts].sort(([a],[b])=>a.localeCompare(b))){
   const row=byMonth.get(month).get(cc);
   if(!tax?.total||gross>tax.total){
    row.missingBasis=true;warns(month,"Base sin impuestos no verificable");continue;
   }
   paid+=v;
   const subtotal=Number((BigInt(paid)*BigInt(tax.net)+BigInt(tax.total)/2n)/BigInt(tax.total));
   row.commissionBase=(row.commissionBase??0)+sign*(subtotal-prev);
   assert(Number.isSafeInteger(row.commissionBase));prev=subtotal;
  }
 }
 cashOk=true}catch{}
 const used=new Set([...portfolio.keys(),...[...byMonth.values()].flatMap(b=>[...b.keys()])]);const out=months.map(month=>({month,review:cashOk?(reviews.get(month)||{}):{},rows:[...used].map(cc=>{const c=currencies.get(cc),r=byMonth.get(month).get(cc)||{},pending=!!reviews.get(month);
 const cohort=(k)=>cashOk&&(!pending||r[k]!=null)?(r[k]??0)/10**c.decimal_places:null;
 const commissionBase=r.missingBasis?null:cohort("commissionBase");
 return {currency:c.name,sales:salesOk?(r.sales??0)/10**c.decimal_places:null,salesNet:salesOk&&!r.missingSalesNet?(r.salesNet??0)/10**c.decimal_places:null,commissionBase,cash:cohort("cash"),prior:cohort("prior"),cycleCash:cohort("cycleCash"),sepCash:cohort("sepCash"),olderCash:cohort("olderCash")}})}));
 return {policy:"generators-commissions-v1",balanceStart:start,company:12,branch:41,day,salesOk,cashOk,arOk,portfolio:arOk?[...portfolio.values()].map(r=>({currency:r.currency,balance:r.balance/10**r.digits,cycle:(r.cycle??0)/10**r.digits})):null,months:out};
}
