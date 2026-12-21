import {test} from "node:test";
import assert from "node:assert/strict";
import {withArrivals} from "./inventory-arrivals.js";
const ship=(bl,ids,eta,destination,ata="")=>({bl,modality:"BAIFA-BL:12:202455:v1",eta,destination,notes:JSON.stringify({ids,ata,owner:"private"})});
const a=ship("A",["1:1","1:2"],"2027-02-10","Puerto Cabello");
const b=ship("B",["1:3"],"2025-01-06","La Guaira","2025-01-07");
const run=(items,total=6)=>withArrivals({rows:[{code:"G",transit:total},{code:"P",transit:0,production:3}]},
 {rows:[1,2,3].map(n=>({orderId:1,invoiceId:n,lines:[{productId:4,qty:n}]}))},[{id:4,default_code:"G"}],async()=>items);
test("agrupa facturas del BL, separa destinos y prioriza fecha real sin exponer detalles",async()=>{
 const {rows}=await run([a,b]);
 assert.deepEqual(rows[0].arrivals,[{qty:3,date:"2025-01-07",actual:true,port:"La Guaira"},{qty:3,date:"2027-02-10",actual:false,port:"Puerto Cabello"}]);
 assert.equal(rows[1].arrivals,undefined);
});
test("no atribuye un puerto a facturas sin asignar, duplicadas o de otra modalidad",async()=>{
 for(const items of [[],[a,a],[{...a,modality:"other"}],[{...a,notes:"invalid"}]]){
  assert.deepEqual((await run(items)).rows[0].arrivals,[{qty:6,date:null,actual:false,port:null}]);
 }
 assert.equal((await run([a,b],7)).rows[0].arrivals,undefined);
 assert.equal((await run(null)).rows[0].transit,6);
});
test("solo asigna la factura exacta y no inventa fechas",async()=>{
 const {rows}=await run([ship("C",["1:1","2:2"],"2027-02-31","La Guaira","2999-01-01")]);
 assert.equal(rows[0].arrivals.find(a=>a.port).qty,1);
 assert.ok(rows[0].arrivals.every(a=>!a.date));
});
