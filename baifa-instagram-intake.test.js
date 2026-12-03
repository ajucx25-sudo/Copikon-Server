import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {createHmac} from "node:crypto";
import {classify,inquiries,registerIG} from "./baifa-instagram-intake.js";
test("solo compra de equipo, potencia opcional, rango y localidad",()=>{
 for(const t of ["Hola, gracias","Quiero alquilar un generador","Vendo planta eléctrica","precio 12 kVA","busco 3.000 kVA","no quiero un generador","precio del aceite"])assert.equal(classify(t),null,t);
 assert.equal(classify("¿Precio de 1.250 kVA en Maracaibo?").kva,1250);
 assert.equal(classify("Necesito un generador en Valencia").city,"valencia");
 assert.equal(classify("Necesito un generador de 12500 kVA"),null);
 assert.equal(classify("Precio 1 500 kVA").kva,1500);
 assert.equal(classify("Precio 400–600 kVA").kva,null);
});
test("recepción firmada, restringida a BAIFA, sin eco; lista privada",async()=>{
 const app=express(),writes=[],account="2345",env={BAIFA_IG_ACCOUNT_ID:account,BAIFA_IG_VERIFY_TOKEN:"fixture",BAIFA_IG_APP_SECRET:"test-only"};
 registerIG(app,{env,pool:{query:async(...a)=>{writes.push(a);return{rows:[]}}},authenticate:async()=>null});
 const s=app.listen(0,"127.0.0.1");await new Promise(r=>s.once("listening",r));try{
 const base=`http://127.0.0.1:${s.address().port}`,url=base+"/integrations/instagram/baifa/events";
 const event={sender:{id:"987"},recipient:{id:account},timestamp:Date.now(),message:{mid:"m1",text:"Precio 50 kVA"}};
 assert.equal(inquiries({object:"instagram",entry:[{id:account,messaging:[{...event,message:{mid:"m1",is_deleted:true}}]}]},account)[0].removed,true);
 const body={object:"instagram",entry:[{id:account,messaging:[event,{...event,message:{...event.message,is_echo:true}}]}]};
 assert.equal(inquiries(body,"999").length,0);
 const payload=JSON.stringify(body),headers={"Content-Type":"application/json"};
 assert.equal((await fetch(url,{method:"POST",body:payload,headers})).status,403);
 headers["x-hub-signature-256"]="sha256="+createHmac("sha256",env.BAIFA_IG_APP_SECRET).update(payload).digest("hex");
 assert.equal((await fetch(url,{method:"POST",body:payload,headers})).status,200);assert.equal(writes.length,1);
 assert.equal(await (await fetch(url+"?hub.mode=subscribe&hub.verify_token=fixture&hub.challenge=123")).text(),"123");
 assert.equal((await fetch(base+"/api/generators/baifa-instagram/inquiries")).status,401);
 }finally{s.closeAllConnections();s.close();}
});
