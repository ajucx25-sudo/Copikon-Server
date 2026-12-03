import test from "node:test";import assert from "node:assert/strict";
import {protectOrderParts,coordinator,reportOf} from "./service-execution.js";
import {requiresCollectionTransaction} from "./client-collection-transactions.js";
test("Parte y modificaciones de la colección comparten transacción; no se puede reasignar, borrar ni duplicar una orden con parte",()=>{
 for(const [p,m] of [["/api/generators/service-execution/order/2","PUT"],["/api/erp/maintenance-orders/2","DELETE"],["/api/erp/maintenance-orders/2","PATCH"],["/api/sync/seed","POST"]])assert(requiresCollectionTransaction(p,m));
 const o={id:2,source:"venta",clientId:15,code:"OS-2",createdAt:"2026-03-01"},ids=[{order_id:2}];protectOrderParts(ids,[o],[{...o,status:"completada"}]);for(const after of [[],[o,o],[{...o,id:3}],[{...o,clientId:16}],[{...o,createdAt:"2026-04-04"}]])assert.throws(()=>protectOrderParts(ids,[o],after));
});
test("La coordinación no técnica, técnicos externos y los desbordamientos se rechazan",()=>{const u={level:"coordinador",moduleAccess:["generators-tecnico"]};assert(!coordinator(u));assert(coordinator({...u,position:"Coordinador Técnico"}));assert(!coordinator({...u,departmentId:38,isExternal:true}));assert.throws(()=>reportOf({currency:"USD",work:"X",labor:0,parts:Array(100).fill({qty:10000,unit:1e8,name:"X"})}));});
