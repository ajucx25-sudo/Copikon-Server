import test from "node:test";
import assert from "node:assert/strict";
import {canAccessPath} from "./secure-access.js";
test("Compras solo lee el flujo BAIFA, sin ampliar el resto de Inventario",()=>{
 const path="/api/generators/inventory/product-flow",user={level:"empleado",moduleAccess:["generators-compras"]};
 for(const m of ["GET","HEAD"])assert.equal(canAccessPath(user,path,m),true);
 for(const m of ["POST","DELETE","PATCH","PUT"])assert.equal(canAccessPath(user,path,m),false);
 for(const u of [null,{...user,isExternal:true},{...user,isPartner:true},{...user,providerId:5},{...user,moduleAccess:["generators-ventas"]}])assert.equal(canAccessPath(u,path,"GET"),false);
 assert.equal(canAccessPath(user,"/api/generators/inventory/comparison","GET"),false);
});
