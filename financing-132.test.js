import test from "node:test";
import assert from "node:assert/strict";
import {assessFinancing,requireApproval} from "./financing-authorization.js";
const name="GENERADOR ELECTRICO DIESEL TRIFÁSICO: POTENCIA 132 KVA STANDBY// MOTOR CUMMINS 6BT5.9-G2// ALTERNADOR STAMFORD UCI274D1// VOLTAJE 127V/220V// ATS 400A // MARCA BAIFA";
const product={id:1,code:"CBFC110S60 ",name};
const quote={companyName:"Ejemplo",applyTax:false,total:10000,items:[{productId:1,concepto:name+" (CBFC110S60 )",precio:10000,qty:1}]};
const plan={mode:"financiado",method:"amortizacion_mensual",frequency:"mensual",firstDate:"2027-01-15",annualRate:24,selectedBand:"40",initialPct:40,initial:4000,count:4};
test("CBFC110S60 de 132 kVA sin stock y con texto distinto, inicial 40 y 4 cuotas",()=>{
 for(const rows of [[],[{code:"CBFC110S60",financeName:"Generador BAIFA 132kVA"}],[{code:"CBFC110S60",financeName:""}]]){
  const r=assessFinancing(quote,plan,[product],rows);
  assert.equal(r.exception,false);assert.equal(r.band.annualRate,24);requireApproval(r,null);
 }
});
test("Solo se aprueban las condiciones guardadas: inicial, plazo y tasa",()=>{
 const a=assessFinancing(quote,{...plan,initialPct:39,initial:3900},[product],[]);
 const b=assessFinancing(quote,{...plan,count:5},[product],[]);
 for(const review of [a,b]){assert.equal(review.exception,true);assert.throws(()=>requireApproval(review,null));requireApproval(review,{key:review.key});}
 assert.throws(()=>requireApproval(b,{key:a.key}));
 assert.throws(()=>assessFinancing(quote,{...plan,annualRate:12},[product],[]));
});
test("Identidad ambigua, potencia contradictoria o descripción inventada no se habilitan",()=>{
 assert.ok(assessFinancing(quote,plan,[product,{...product,id:2}],[]).exception);
 assert.ok(assessFinancing(quote,plan,[product],[{code:"CBFC110S60",financeName:"BAIFA Generador 77 kVA"}]).exception);
 assert.ok(assessFinancing({...quote,items:[{...quote.items[0],concepto:"Otro generador 132 kVA"}]},plan,[product],[]).exception);
});
