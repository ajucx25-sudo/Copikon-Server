import test from "node:test";
import assert from "node:assert/strict";
import {zelleMatch} from "./zelle-validation.js";
import {summarize} from "./ar-installment-receipts.js";
const inv={id:9,company_id:[12],branch_id:[41],state:"posted",move_type:"out_invoice",partner_id:[10],currency_id:[2,"USD"]};
const receipt={method:"zelle",reference:"Prueba Digital"};
const sender="Su pago fue enviado\nCOPIKON\nCantidad $1,000.00\nFecha dic 14,2026\nNumero de confirmacion";
const proof="VERIFICADO - Zelle $1,000.00\nEnviado por: PRUEBA DIGITAL, LLC\nNumero Zelle: 123456789\nFecha: 14/12/2026\nCOPIKON\nPago confirmado en el banco";
const payment={id:5,ref:"123456789",date:"2026-12-14",amount:1000,move_id:[7],name:"QA",journal_id:[3,"Zelle USA"],currency_id:[2]};
async function match(o={}){
 const api={async searchRead(model,domain,fields){
  const has=(key,v)=>domain.some(x=>x[0]===key&&x[2]===v);
  if(model==="account.payment"){
   for(const [k,v] of Object.entries({company_id:12,branch_id:41,state:"posted",payment_type:"inbound",partner_type:"customer",partner_id:10,is_internal_transfer:false,date:payment.date,amount:1000,currency_id:2}))assert(has(k,v));
   return o.duplicate?[payment,{...payment,id:8}]:[{...payment,...o.p}];
  }
  if(model==="account.partial.reconcile"){
   assert(has("debit_move_id.move_id",9)&&has("credit_move_id.move_id",7));
   return o.none?[]:[{debit_currency_id:[o.currency||2],debit_amount_currency:o.amount||1000}];
  }
  assert.equal(model,"ir.attachment");assert(has("res_id",9)&&has("res_model","account.move"));
  return fields.includes("datas")?[{id:6,datas:Buffer.from(o.proof||proof).toString("base64")}]:o.missing?[]:[{id:6,res_model:"account.move",res_id:9}];
 }};
 return zelleMatch(api,{...inv,...o.inv},{...receipt,...o.r},1000,()=>o.sender||sender,x=>x.toString());
}
test("Banesco USA: dos comprobantes y aplicación única; sin confundir seguimiento y referencia",async()=>{
 const r={method:"banescoUsa",reference:"Prueba Digital"};
 const p={journal_id:[4,"Banco Banesco Copikon (zelle) USA"],ref:"20261215R123456"};
 const sender="TRANSFERENCIA BANCARIA NACIONAL\nCOPIKON VENEZUELA $1,000.00\nID de seguimiento: 1112223 Fecha de creaclon: 12/14/2026";
 const proof="pending 1000 ONLINE BANKING INTERNAL TRNSF20261215R123456 PRUEBA DIGITAL $1,000.00";
 const run=o=>match({r,p,sender,proof,...o});
 for(const transfer_number of [null,"1112223",p.ref])assert.equal((await run({r:{...r,transfer_number}})).matchBy,"banescoUsaBank");
 for(const bad of [{duplicate:true},{none:true},{amount:500},{missing:true},{r:{...r,transfer_number:"3333333"}},{r:{...r,reference:"Otro titular"}},{proof:proof.replace("123456","111111")},{sender:"COPIKON"}])assert.equal((await run(bad)).applied,undefined);
});
test("Zelle con archivos distintos: comprobante, validación y aplicación contable",async()=>{
 const result=await match();
 assert.equal(result.matchBy,"zelleBank");assert.equal(result.bankReference,payment.ref);
 const rows=summarize([{amount:1250,receipts:[{...result,amount:1000}]}]);
 assert.equal(rows[0].pending,250);assert.equal(rows[0].confirmed,1000);
 const twice=summarize([1,2].map(()=>({amount:1250,receipts:[{...result,amount:1000}]})));
 assert(twice.every(r=>r.confirmed===0&&r.receipts[0].status==="Revisar pago compartido"));
});
test("Zelle: descarta pruebas incompletas, duplicadas o contradictorias",async()=>{
 for(const o of [{inv:{branch_id:[42]}},{inv:{state:"cancel"}},{inv:{company_id:[13]}},{r:{reference:"Tercero"}},{r:{method:"usdt"}},{sender:"ilegible"},{sender:sender.replace("1,000","1,100")},{proof:proof.replace("14/","15/")},{proof:proof.replace("1,000","2,000")},{proof:proof.replace("confirmado","pendiente")},{none:true},{currency:3},{amount:900},{duplicate:true},{missing:true},{p:{ref:"123456788"}},{p:{journal_id:[1,"Caja"]}},{p:{date:"2026-12-15"}},{p:{currency_id:[3]}}]){
  assert.equal((await match(o)).paymentId,undefined,JSON.stringify(o));
 }
});
