import test from "node:test";
import assert from "node:assert/strict";
import {evidence,summarize,paymentDetails} from "./ar-installment-receipts.js";
import {zelleMatch} from "./zelle-validation.js";
const sender="Fecha transacción: 10/12/2026\nTransf Banesco Online terceros\nPARA CUENTA NO.- 1234567890 EJEMPLO\nMonto: USD -1,000.00";
const receiver="Fecha transacción: 10/12/2026\nTransf Banesco Online DE CUENTA NO.-\n9876543210 FTEXAMPLE12 A B PRUEBA CA\nMonto: USD 1,000.00";
const inv={id:90,partner_id:[7],currency_id:[2,"USD"],branch_id:[41],company_id:[12],state:"posted",move_type:"out_invoice"};
const receipt={method:"zelle",reference:"ab prueba ca"};
function api(o={}){
 return {async searchRead(model,d,fields){
  const has=(k,v)=>d.some(x=>x[0]===k&&x[2]===v);
  if(model==="account.partial.reconcile"){
   assert(has("debit_move_id.move_id",90)&&has("credit_move_id.date","2026-12-10")&&has("credit_move_id.journal_id.name","Cruce de Cuentas")&&has("credit_move_id.move_id.branch_id",41));
   return o.none?[]:(o.dup?[1,2]:[1]).map(i=>({id:i,credit_move_id:[i],debit_currency_id:[o.currency||2],debit_amount_currency:o.applied||1000}));
  }
  if(model==="account.move.line"){
   assert(has("partner_id",7)&&has("currency_id",2)&&has("parent_state","posted"));
   return (o.dup?[1,2]:[1]).map(i=>({id:i,move_id:[10+i],amount_currency:o.line||-1000}));
  }
  if(model==="account.move"){
   assert(has("company_id",12)&&has("state","posted"));
   if(has("reversed_entry_id",11))return o.reversed?[{id:33}]:[];
   assert(has("id",11)&&has("branch_id",41)&&has("move_type","entry")&&has("reversed_entry_id",false));
   return [{id:11,name:"CRUCE/QA",ref:"9876543210"}];
  }
  assert.equal(model,"ir.attachment");
  if(d.some(x=>x[0]==="checksum"))return [];
  assert(has("res_id",11)&&has("res_model","account.move"));
  return o.missing?[]:fields.includes("datas")?[{id:31,datas:Buffer.from(o.bank||receiver).toString("base64")}]:[{id:31}];
 }};
}
const match=(o={})=>zelleMatch(api(o),{...inv,...o.inv},{...receipt,...o.receipt},1000,()=>o.sender||sender,b=>b.toString());
test("Transferencia nueva y Zelle anterior: misma cuota, mismo asiento, un solo abono",async()=>{
 const newReceipt=paymentDetails({method:"banescoUsd",amount:1000,transferNumber:"000FT123",transferHolder:"AB Prueba CA"});
 const a=await match(),b=await match({receipt:newReceipt});
 assert.equal(a.matchBy,"banescoCross");assert.deepEqual(a,b);
 assert.equal(a.bankReference,"3210");assert(!JSON.stringify(a).includes("9876543210"));
 const row=summarize([{amount:1000,receipts:[a]}])[0];
 assert.equal(row.pending,0);assert.equal(row.confirmed,1000);assert.equal(row.status,"Pagada · Match");
 const twice=summarize([{amount:1000,receipts:[a]},{amount:1000,receipts:[b]}]);
 assert(twice.every(r=>r.confirmed===0&&r.status==="Revisar pago compartido"));
 assert.equal((await evidence(api(),inv,receipt,1000,()=>Buffer.from("no imagen"))).status,"Por conciliar");
});
test("No confirmar cruce sin prueba, sin asignación exacta, revertido o ambiguo",async()=>{
 for(const o of [{none:true},{missing:true},{dup:true},{reversed:true},{applied:999},{line:-2000},{currency:4},{inv:{branch_id:[72]}},{receipt:{reference:"otro nombre"}},{receipt:{method:"efectivo"}},{bank:receiver.replace("9876543210","9876543211")},{bank:receiver.replace("10/12","11/12")},{bank:receiver.replace("1,000","1,900")},{bank:receiver.replace("USD ","USD -")},{sender:sender.replace("-1","1")},{sender:sender.replace("1,000","1,100")},{sender:"ilegible"}]){
  assert.equal((await match(o)).paymentId,undefined,JSON.stringify(o));
 }
});
