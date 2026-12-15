import test from "node:test";import assert from "node:assert/strict";import {commissionLedger} from "./sales-commission-ledger.js";
test("Devolución: proporción de la nota y fecha de la factura original",async()=>{
 for(const date of ["2026-09-25","2026-10-02"]){
  const base=taxed(date);
  const d=await commissionLedger({searchRead:async(m,q,...rest)=>{
   if(m==="account.partial.reconcile")return q.some(a=>a[0]==="credit_move_id.move_id.branch_id")?[{id:57,credit_move_id:[10],debit_move_id:[20],credit_currency_id:[2],credit_amount_currency:54}]:[];
   const rows=await base.searchRead(m,q,...rest);
   if(m==="account.move"&&q[0][0]==="id"&&q[0][2].includes(3))return [{id:3,state:"posted",company_id:[12],branch_id:[41],currency_id:[2],invoice_date:"2026-11-01",move_type:"out_refund",reversed_entry_id:[1],amount_total:108,amount_untaxed:100}];
   if(m==="account.move.line")return rows.map(r=>({...r,move_id:r.id===10?[3]:r.move_id,amount_currency:-r.amount_currency,balance:-r.balance}));
   if(m==="account.payment")rows[0].payment_type="outbound";
   return rows
  }},"2026-12-15");
  const r=d.months[1].rows[0];assert.equal(r.cash,-54);assert.equal(r.commissionBase,date.startsWith("2026-09")?0:-50);
 }
});
function taxed(date="2026-10-02",net=100,total=116,partial=58){
 const mock=odoo(false,date);
 return {searchRead:async(m,...args)=>{
  const rows=await mock.searchRead(m,...args);
  if(m==="account.move")for(const r of rows){
   if(r.id===1)Object.assign(r,{amount_total:total,amount_untaxed:net});
   if(r.id===2)Object.assign(r,{amount_total:5.8,amount_untaxed:5});
  }
  if(m==="account.partial.reconcile")for(const r of rows)r.debit_amount_currency=partial;
  return rows
 }}
}
test("La comisión usa el cobro proporcional sin impuestos. La nota de crédito reduce ventas, no simula una devolución",async()=>{
 const d=await commissionLedger(taxed(),"2026-12-15");
 assert.equal(d.months[0].rows[0].salesNet,95);
 const r=d.months[1].rows[0];assert.equal(r.cycleCash,58);assert.equal(r.commissionBase,50);
 assert.equal(d.portfolio[0].balance,70);
});
test("Sin tasa fija, sin gravamen, corte de septiembre y datos fiscales ausentes",async()=>{
 for(const [date,net,total,v,expected] of [["2026-10-02",100,108,54,50],["2026-10-02",100,100,50,50],["2026-09-20",100,116,58,0],["2026-10-02",null,116,58,null],["2026-10-02",100,116,116,100]]){
  const d=await commissionLedger(taxed(date,net,total,v),"2026-12-15");
  assert.equal(d.months[1].rows[0].commissionBase,expected);
  assert.equal(d.months[1].rows[0].cash,v);
 }
});
function odoo(fail=false,invoiceDate="2026-10-02"){const pair=n=>[n,"x"],inv={id:1,company_id:pair(12),branch_id:pair(41),currency_id:pair(2),move_type:"out_invoice",state:"posted",invoice_date:invoiceDate,amount_total:100,amount_residual:70},note={...inv,id:2,move_type:"out_refund",amount_total:5},line=(id,move,date,amt,payment)=>({id,move_id:pair(move),date,company_id:pair(12),payment_id:payment?pair(4):false,statement_line_id:false,currency_id:pair(2),amount_currency:amt,balance:amt,journal_id:pair(3),parent_state:"posted"});
const lines=[line(10,1,"2026-10-02",100,false),line(20,5,"2026-11-15",-60,true),line(21,5,"2026-11-15",60,true)];
return {searchRead:async(model,d,f,k)=>{assert.deepEqual(k.context.allowed_company_ids,[12]);assert.deepEqual(k.context.allowed_branch_ids,[41]);if(model==="res.currency")return [{id:2,name:"USD",decimal_places:2}];
if(model==="account.move"&&d.some(x=>x[0]==="branch_id"))return d.some(x=>x[0]==="amount_residual")?[inv]:[inv,note];
if(model==="account.partial.reconcile"){if(fail)throw Error("sin cobertura");return d.some(x=>x[0]==="debit_move_id.move_id.branch_id")?[{id:55,debit_move_id:pair(10),credit_move_id:pair(20),debit_currency_id:pair(2),debit_amount_currency:30}]:[]}
if(model==="account.move.line")return d[0][0]==="id"?lines.filter(l=>d[0][2].includes(l.id)):lines.filter(l=>l.move_id[0]===5);
if(model==="account.move"){if(d[0][0]==="reversed_entry_id")return [];return [inv,{id:5,move_type:"entry",state:"posted"}].filter(m=>d[0][2].includes(m.id))}
if(model==="account.payment")return [{id:4,move_id:pair(5),date:"2026-11-15",state:"posted",currency_id:pair(2),amount:60,company_id:pair(12),is_matched:true,payment_type:"inbound",is_internal_transfer:false,partner_type:"customer"}];
if(model==="account.journal")return [{id:3,type:"bank"}];throw Error(model)}}}
test("Venta neta en octubre; solo la parte aplicada en noviembre; cartera independiente",async()=>{let d=await commissionLedger(odoo(),"2026-12-11");assert.equal(d.salesOk&&d.cashOk&&d.arOk,true);assert.equal(d.portfolio[0].balance,70);assert.equal(d.months[0].rows[0].sales,95);assert.equal(d.months[0].rows[0].cash,0);assert.equal(d.months[1].rows[0].cash,30);assert.equal(d.months[1].rows[0].prior,30)});
test("Sin conciliaciones accesibles no se inventan cobros cero",async()=>{let d=await commissionLedger(odoo(true),"2026-12-11");assert.equal(d.cashOk,false);assert.equal(d.months[0].rows[0].cash,null);assert.equal(d.months[0].rows[0].sales,95)});
test("El origen y no la fecha del pago define el corte de octubre",async()=>{for(const [date,key] of [["2026-09-30","sepCash"],["2026-08-31","olderCash"],["2026-10-01","cycleCash"]]){const d=await commissionLedger(odoo(false,date),"2026-12-11"),r=d.months[1].rows[0];assert.equal(r.cash,30);assert.equal(r[key],30);assert.equal(r.cycleCash,key==="cycleCash"?30:0)}});
