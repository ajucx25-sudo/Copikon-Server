import test from "node:test";import assert from "node:assert/strict";
import {purchaseRouteGuard,scopedPurchaseOrders} from "./purchases-route-guard.js";
import {randomBytes} from "node:crypto";
test("La credencial técnica solo habilita el POST de sincronización; sin clave válida falla cerrada",async()=>{
 const key=randomBytes(32).toString("base64url"),base="/api/erp/purchases",sync=base+"/sync-odoo";
 async function call(path,method,provided,expected){let status=200,go=false;const req={path,method,query:{},headers:{"x-copikon-purchases-sync-key":provided}};
 await purchaseRouteGuard({authenticate:async()=>null},{COPIKON_PURCHASES_SYNC_KEY:expected})(req,{sendStatus:n=>status=n,setHeader:()=>{}},()=>go=true);return [status,go,req.purchaseServiceSync===true]}
 assert.deepEqual(await call(sync,"POST",key,key),[200,true,true]);
 for(const [p,m,v,k] of [[sync,"GET",key,key],[base,"GET",key,key],[base+"/in-transit-stock","GET",key,key],[sync,"POST",key,undefined],[sync,"POST","corta","corta"],[sync,"POST",[key,key],key],[sync,"POST",randomBytes(32).toString("base64url"),key]])assert.deepEqual(await call(p,m,v,k),[401,false,false]);
});
test("Sesión obligatoria y alcance de Compras en todas las rutas",async()=>{
 const base="/api/erp/purchases",buy={moduleAccess:["generators-compras"]},admin={level:"ceo"};
 async function check(user,path,method="GET",scope){let status=200,go=false;const req={path,method,query:{scope}};
 await purchaseRouteGuard({authenticate:async()=>user})(req,{sendStatus:n=>status=n,setHeader:()=>{}},()=>go=true);return [status,go,req.baifaPurchaseScope]}
 for(const [p,m] of [[base,"GET"],[base+"/sync-odoo","POST"],[base+"/in-transit-stock","GET"]])assert.equal((await check(null,p,m))[0],401);
 for(const u of [{...buy,isPartner:true},{...buy,isExternal:true},{...buy,providerId:9},{moduleAccess:["generators-ventas"]}])assert.equal((await check(u,base))[0],403);
 assert.deepEqual(await check(buy,base,"GET","other"),[200,true,true]);assert.deepEqual(await check(admin,base,"GET","baifa"),[200,true,true]);assert.deepEqual(await check(admin,base),[200,true,false]);
 assert.equal((await check(buy,base+"/sync-odoo","POST"))[0],403);assert.equal((await check(buy,base+"/in-transit-stock"))[0],403);assert.equal((await check(admin,base+"/sync-odoo","POST"))[0],200);
 const cache={companyId:12,orders:[{id:1,supplierId:202455},{id:2,supplierId:1}],lines:[{orderId:1},{orderId:2}]};assert.deepEqual(scopedPurchaseOrders(cache),{orders:[cache.orders[0]],lines:[cache.lines[0]]});assert.equal(scopedPurchaseOrders({...cache,companyId:9}),null);
});
