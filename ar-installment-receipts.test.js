import test from "node:test";import assert from "node:assert/strict";
import {receiptFile,evidence} from "./ar-installment-receipts.js";
test("Número obligatorio y separado del titular; ceros y letras intactos",()=>{
 for(const method of ["banescoUsd","banescoUsa","zelle"]){
  const p={method,amount:50,transferHolder:"Ejemplo"};
  for(const transferNumber of [undefined,"  ",123])assert.throws(()=>paymentDetails({...p,transferNumber}));
  const r=paymentDetails({...p,transferNumber:" 000FT-A1 "});
  assert.equal(r.reference,"Ejemplo");assert.equal(r.transferNumber,"000FT-A1");
 }
 assert.equal(paymentDetails({method:"bolivares",bank:"Banco",reference:"00001",amount:50}).reference,"00001");
 assert.throws(()=>paymentDetails({method:"bolivares",bank:"Banco",reference:" ",amount:50}));
});
const data=Buffer.from("%PDF-1.4 recibo ficticio QA").toString("base64"),f=receiptFile(data);
test("Banesco USA: titular obligatorio y soporte exacto, sin cruce de Panamá",async()=>{
 const {paymentDetails}=await import("./ar-installment-receipts.js");
 const input={method:"banescoUsa",transferHolder:"Titular QA",transferNumber:"000FT123",amount:100};
 assert.throws(()=>paymentDetails({...input,transferHolder:" "}));
 const r={...f,...paymentDetails(input)};
 assert.equal(r.method,"banescoUsa");assert.equal(r.reference,"Titular QA");
 assert.equal((await evidence(api(),inv,r,100)).matchBy,"file");
 assert.equal((await evidence(api({doc:false}),inv,r,100,()=>assert.fail())).status,"Por conciliar");
});
const inv={id:27,partner_id:[3,"Cliente QA"],company_id:[12],currency_id:[2,"USD"],state:"posted"},receipt={reference:"PAGO/1",...f};
function api({pay=true,duplicates=false,applied=100,curr=2,doc=true,bytes=data,ref="PAGO/1"}={}){return {searchRead:async(model,domain,fields,opts)=>{assert.deepEqual(opts.context.allowed_company_ids,[12]);if(model==="account.payment"){assert(domain.some(x=>x[0]==="company_id"&&x[2]===12)&&domain.some(x=>x[0]==="state"&&x[2]==="posted"));const p={id:1,name:ref,ref:false,move_id:[4],date:"2026-12-10"};return pay?duplicates?[p,{...p,id:2}]:[p]:[]}if(model==="account.partial.reconcile"){assert(domain.some(x=>x[0]==="debit_move_id.move_id"&&x[2]===27));assert(domain.some(x=>x[0]==="credit_move_id.move_id"&&x[2]===4));return applied?[{id:5,debit_currency_id:[curr],debit_amount_currency:applied}]:[]}if(model==="ir.attachment"){if(fields.includes("datas"))return [{id:7,datas:bytes}];assert(domain.some(x=>x[0]==="checksum"&&x[2]===f.sha1));return doc?[{id:7,res_model:"account.move",res_id:4}]:[]}throw Error("Lectura inesperada")}}}
test("Confirmación exige documento idéntico y pago aplicado al importe de la cuota",async()=>{let result=await evidence(api(),inv,receipt,100);assert.equal(result.status,"Pagada · Match");assert.equal((await evidence(api({ref:"BANCO/0007"}),inv,{...receipt,reference:"COPIKON/0321"},100)).status,"Pagada · Match");assert.equal(result.paymentDate,"2026-12-10");for(const opts of [{pay:false},{duplicates:true},{applied:0},{applied:20},{curr:4},{doc:false},{bytes:Buffer.from("otro recibo").toString("base64")}])assert.notEqual((await evidence(api(opts),inv,receipt,100)).status,"Pagada · Match");assert.notEqual((await evidence(api(),{...inv,state:"cancel"},receipt,100)).status,"Pagada · Match")});
test("No se aceptan HTML, archivos vacíos ni formatos inventados",()=>{for(const bad of ["","$$",Buffer.from("<html>test</html>").toString("base64")])assert.throws(()=>receiptFile(bad));assert.equal(f.mime,"application/pdf")});
import express from "express";
test("Orden USDT sin archivo idéntico: solo un pago exacto con soporte de la factura",async()=>{
 const invoice={...inv,move_type:"out_invoice",branch_id:[41]},proof={...receipt,method:"usdt",reference:"123456789012345678"};
 for(const opt of [{},{ref:"otra"},{duplicates:true},{pay:false},{applied:0},{applied:90},{curr:4},{missing:true},{multiple:true},{other:true},{wrongAmount:true}]){
  const mock=api({...opt,doc:false});
  const service={searchRead:async(m,d,fields,k)=>{
   if(m==="ir.attachment"&&d.some(x=>x[0]==="create_date")){
    assert(d.some(x=>x[0]==="res_id"&&x[2]===27));
    return Array.from({length:opt.missing?0:opt.multiple?2:1},(_,i)=>({id:i+1,res_id:27,res_model:"account.move"}));
   }
   const rows=await mock.searchRead(m,d,fields,k);
   if(m==="account.payment"){
    assert(d.some(x=>x[0]==="ref"&&x[2]===proof.reference));
    return rows.map(p=>({...p,ref:opt.ref||proof.reference,journal_id:[5,opt.other?"Banco":"Caja USDT"],amount:opt.wrongAmount?101:100,currency_id:[2]}))
   }
   return rows
  }};
  const result=await evidence(service,invoice,proof,100);
  assert.equal(result.matchBy==="usdtOrder",!Object.keys(opt).length,JSON.stringify(opt));
  if(Object.keys(opt).length)assert.notEqual(result.status,"Pagada · Match");
 }
});
test("Soporte en factura: referencia exacta, documento, moneda y aplicación únicos",async()=>{
 const invoice={...inv,move_type:"out_invoice",branch_id:[41]},proof={...receipt,method:"usdt",reference:"123456789012345678"};
 for(const opt of [{},{ref:"otro"},{duplicates:true},{pay:false},{applied:0},{applied:99},{curr:4},{bytes:"YWJj"},{wrongInvoice:true},{amount:null}]){
  const mock=api(opt);
  const service={searchRead:async(m,d,fields,k)=>{
   const rows=await mock.searchRead(m,d,fields,k);
   if(m==="ir.attachment"&&!fields.includes("datas"))return rows.map(r=>({...r,res_id:opt.wrongInvoice?28:27}));
   if(m==="account.payment"){
    if(opt.wrongInvoice)return [];
    assert(d.some(c=>c[0]==="partner_id"&&c[2]===3));
    assert(d.some(c=>c[0]==="payment_type"&&c[2]==="inbound"));
    if(opt.amount!==null)assert(d.some(c=>c[0]==="ref"&&c[1]==="="&&c[2]===proof.reference));
    return rows.map(r=>({...r,ref:opt.ref||proof.reference}));
   }
   return rows
  }};
  const result=await evidence(service,invoice,proof,opt.amount===null?null:100);
  assert.equal(result.status==="Pagada · Match",!Object.keys(opt).length,JSON.stringify(opt));
  if(!Object.keys(opt).length){
   const row=summarize([{amount:125,receipts:[{...result,amount:100}]}])[0];
   assert.deepEqual([row.confirmed,row.pending,row.status],[100,25,"Pago parcial"]);
  }
 }
});
test("Eliminar: solo CEO, exige coincidencia, rechaza conciliado y no afecta otros recibos",async()=>{
 const app=express(),plan={id:27,revision:1,currency:"USD",rows:[{amount:100}]};
 let user={id:3,level:"manager",username:"admin"},matched=true,rev=1;
 const stored=[{...f,reference:"QA",amount:100,uploaded_at:new Date()}, {...f,digest:"b".repeat(64),reference:"otro"}];
 const db={release(){},query:async(sql,args)=>{
  if(sql.startsWith("SELECT reference"))return {rows:stored.filter(r=>r.digest===args[3])};
  if(sql.startsWith("DELETE")){assert.deepEqual(args.slice(0,5),[27,1,1,f.digest,"QA"]);stored.splice(0,1);return {rowCount:1}}
  return {rows:[]}
 }};
 registerReceivables(app,{sessions:{authenticate:async()=>user},odoo:{searchRead:async(m,...args)=>m==="account.move"?[{...inv,name:"QA-F",branch_id:[41],move_type:"out_invoice"}]:api({doc:matched}).searchRead(m,...args)},readCol:async()=>[{...plan,revision:rev}],pool:{query:db.query,connect:async()=>db},wrap:fn=>(q,s,n)=>fn(q,s).catch(n)});
 app.use((e,q,s,n)=>s.status(e.status||500).json({}));const srv=await new Promise(r=>{const s=app.listen(0,"127.0.0.1",()=>r(s))});
 const body={revision:1,digest:f.digest,reference:"QA",invoiceNumber:"QA-F",uploadedAt:stored[0].uploaded_at.toISOString(),confirm:true};
 const del=async(extra={})=>(await fetch("http://127.0.0.1:"+srv.address().port+base+"/recibos-cuotas/27/1/archivo",{method:"DELETE",headers:{"Content-Type":"application/json"},body:JSON.stringify({...body,...extra})})).status;
 try{
  assert.equal(await del(),403);user={id:4,level:"ceo"};
  assert.equal(await del(),409);matched=false;
  assert.equal(await del({confirm:false}),400);assert.equal(await del({reference:"otro"}),409);
  rev=2;assert.equal(await del(),409);rev=1;
  assert.equal(stored.length,2);assert.equal(await del(),200);assert.equal(await del(),409);
  assert.deepEqual(stored.map(r=>r.reference),["otro"]);
 }finally{srv.closeAllConnections();srv.close()}
});
import {paymentDetails,summarize} from "./ar-installment-receipts.js";
test("Cuatro medios: datos específicos y monto obligatorio",()=>{
 for(const [method,key] of Object.entries({zelle:"transferHolder",usdt:"orderId",efectivo:"cashReceipt",bolivares:"reference"})){
  const payload={method,transferNumber:"00012",amount:20.15,[key]:"0012",bank:"Banco de prueba"};
  assert.equal(paymentDetails(payload).reference,"0012");
  assert.throws(()=>paymentDetails({...payload,[key]:"  "}));
  for(const amount of [undefined,0,-1,0.001,"50",Infinity])assert.throws(()=>paymentDetails({...payload,amount}));
 }
 assert.throws(()=>paymentDetails({method:"bolivares",reference:"1",amount:10}));
});
test("Cuota con dos soportes: parcial, completa, pago duplicado y datos sin verificar",()=>{
 const ok=(paymentId,amount)=>({paymentId,amount,applied:amount,status:"Pagada · Match"});
 const read=(receipts,checked=true)=>summarize([{amount:100,receipts}],checked)[0];
 const partial=read([ok(1,40),{status:"Por conciliar",amount:60}]);
 assert.deepEqual([partial.registered,partial.confirmed,partial.pending,partial.status],[100,40,60,"Pago parcial"]);
 assert.equal(read([ok(1,40),ok(2,60)]).status,"Pagada · Match");
 assert.equal(read([ok(1,50),ok(1,50)]).confirmed,0);
 assert.equal(read([ok(1,40)],false).pending,null);
 assert.equal(read([{amount:null,status:"Por conciliar"}]).registered,null);
});
import {registerReceivables,base} from "./generators-receivables.js";
test("API de recibos: acceso, duplicados, factura cerrada y fallo de verificación",async()=>{
 const app=express();let user=null,saved=null,offline=false;const i={...inv,id:27,branch_id:[41],move_type:"out_invoice",name:"QA",amount_residual:0,payment_state:"paid"};
 const plan={id:27,currency:"USD",revision:1,balance:100,rows:[{date:"2026-11-10",amount:100}]};
 const db={release(){},query:async(sql,args)=>{if(sql.startsWith("INSERT")){if(saved)return {rowCount:0};saved={installment:1,reference:args[3],mime:args[4],contents:args[5],sha1:args[6],digest:args[7]};return {rowCount:1}}return {rows:saved?[saved]:[]}}};
 registerReceivables(app,{sessions:{authenticate:async()=>user},odoo:{searchRead:async(m,...args)=>{if(m==="account.move")return [i];if(offline)throw Error("offline");return api().searchRead(m,...args)}},readCol:async()=>[plan],pool:{query:db.query,connect:async()=>db},wrap:fn=>(q,s,n)=>fn(q,s).catch(n)});
 app.use((e,q,s,n)=>s.status(e.status||500).json({}));const srv=await new Promise(r=>{const s=app.listen(0,"127.0.0.1",()=>r(s))});const url="http://127.0.0.1:"+srv.address().port+base+"/recibos-cuotas";
 try{assert.equal((await fetch(url+"/27/1/archivo")).status,401);user={id:3,isExternal:true};assert.equal((await fetch(url)).status,403);user={id:3,moduleAccess:["generators-administracion"]};
 assert.equal((await(await fetch(url)).json()).plans[0].balance,0);const post=data=>fetch(url+"/27/1",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({data,revision:1,method:"bolivares",amount:100,bank:"Prueba",reference:"PAGO/1"})});
 assert.equal((await post("bad")).status,400);assert.equal((await post(data)).status,201);assert.equal((await post(data)).status,409);const download=await fetch(url+"/27/1/archivo");assert.equal(download.headers.get("cache-control"),"no-store");assert.deepEqual(Buffer.from(await download.arrayBuffer()),f.b);
 const read=async()=>(await(await fetch(url+"/27")).json()).rows[0];let row=await read();assert.equal(row.status,"Pagada · Match");assert.equal(row.date,"2026-11-10");offline=true;assert.equal((await read()).status,"Sin verificar en Odoo");
 }finally{srv.closeAllConnections();srv.close()}
});
