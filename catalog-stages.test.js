import test from "node:test";import assert from "node:assert/strict";import {catalogStages} from "./catalog-stages.js";
const o=(lineId,companyId,qtyPending,purchaseStage,state="purchase")=>({lineId,companyId,qtyPending,purchaseStage,state});
const snapshot=(orders,extras={})=>({operatingCompanyId:12,stageReadable:true,rows:[{code:"A",orders}],...extras});
test("stages net of receipt, no RFQ, no historic company or duplicate",()=>{
 const s=snapshot([o(1,12,2,"production"),o(2,12,3),o(3,12,4,"transit"),o(4,1,40,"production"),o(5,12,0,"transit"),o(6,12,50,"production","draft")]);
 assert.deepEqual(catalogStages(s).get("A"),{transit:7,production:2});
 assert.equal(catalogStages(snapshot([o(1,12,1),o(1,12,1)])),null);
});
test("unreadable, ambiguous or missing origins never become transit",()=>{
 assert.equal(catalogStages(snapshot([],{stageReadable:false})),null);assert.equal(catalogStages(snapshot([o(1,null,1)])),null);
 assert.deepEqual(catalogStages(snapshot([o(1,12,4,"unknown")])).get("A"),{transit:null,production:null});
});
import {canAccessPath as access} from "./secure-access.js";
import {strict as check} from "node:assert";
import {test as accessTest} from "node:test";
accessTest("No external identity inherits access to seller aggregates or inventory comparison",()=>{
 for(const flags of [{isExternal:true},{isExternalProvider:true},{providerId:7},{level:"tecnico_externo"},{isPartner:true},{level:"partner_externo"}]){
  for(const path of ["/api/generators/seller-catalog","/api/generators/inventory/comparison"])check.equal(access({level:"ceo",moduleAccess:["generators-ventas","generators-inventario"],...flags},path,"GET"),false);
 }
});
