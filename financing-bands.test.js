import test from "node:test";
import assert from "node:assert/strict";
import {kvaBand} from "./financing-policy.js";
import {assessFinancing,requireApproval} from "./financing-authorization.js";
import {financingSchedule,validateQuote} from "./baifa-sales-rules.js";
import {createPackagePdf} from "./baifa-sales-documents.js";
for(const [power,initialPct,count,annualRate] of [[100,50,3,36],[132,40,4,24],[375,40,4,24],[435,30,5,12]]){
 test("Plan de "+power+" kVA",async()=>{
  const code="TRPE-TEST",name="Generador BAIFA "+power+" kVA",items=[{productId:1,concepto:name+" ("+code+")",qty:1,precio:10000}];
  const raw={items,total:10000,companyName:"Ejemplo",applyTax:false},plan={mode:"financiado",method:"amortizacion_mensual",frequency:"mensual",initialPct,initial:initialPct*100,annualRate,count,selectedBand:String(initialPct),firstDate:"2027-01-31"};
  const review=(p,rows=[{code,financeName:name}])=>assessFinancing(raw,p,[{id:1,code,name}],rows);
  assert.equal(review(plan).exception,false);
  for(const rate of [12,24,36].filter(n=>n!==annualRate))assert.throws(()=>review({...plan,annualRate:rate}));
  const unknown=review(plan,[{code,financeName:name},{code,financeName:name}]);assert.throws(()=>requireApproval(unknown,null));
  const schedule=financingSchedule(10000,plan);
  assert.equal(schedule.payments.length,count);
  assert.equal(schedule.payments[0].interest,Math.round((1000000-initialPct*10000)*annualRate/1200));
  assert.equal(schedule.payments.at(-1).balance,0);
  assert.equal(schedule.initial+schedule.payments.reduce((t,r)=>t+r.amount,0),schedule.payable);
  assert.equal(schedule.payable,1000000+schedule.interest);
  if(process.env.CHECK_PLAN_PDF){
   const {execFileSync}=await import("node:child_process");
   const pdf=await createPackagePdf(validateQuote(raw),plan,[],"EJEMPLO","2026-12-14");
   const text=execFileSync("pdftotext",["-layout","-","-"],{input:Buffer.from(pdf)}).toString();
   const row=text.split("\n").find(line=>/^\s*Inicial\s/.test(line));
   assert.equal(row?.match(/[\d.]+%/)?.[0],initialPct+"%");
   const printed=text.split("\n").filter(line=>/^\s*(Inicial\s|Cuota \d+\s)/.test(line));
   assert.equal(printed.reduce((sum,line)=>sum+Math.round(parseFloat(line.match(/[\d.]+%/)[0])*100),0),10000);
   assert.ok(text.includes("Inicial: "+initialPct+"% del precio de venta"));
   if(power===132){
     assert.ok(!text.includes("38.8%"));
     assert.match(text,/Total a pagar\s+\$10,000\.00\s+\$302\.98\s+\$10,302\.98\s+100%/);
   }
   assert.ok(text.includes(annualRate+"% ("+annualRate/12+"% mensual"));
   assert.equal((text.match(/Cuota \d+/g)||[]).length,count);
   console.log(power,schedule.installment,schedule.interest,schedule.payable);
  }
 });
}
test("Standby, huecos y mezcla",()=>{
 assert.equal(kvaBand([{name:"Generador BAIFA 1250 kVA Standby / 1125 kVA Prime"}]).annualRate,12);
 for(const n of [19,101,110,124,376,400,434])assert.equal(kvaBand([{kva:n}]),null);
 assert.equal(kvaBand([{kva:100},{kva:125}]),null);
});
