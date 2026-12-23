import {isAdministrator,permissionList} from "./secure-access.js";
import {createHash,timingSafeEqual} from "node:crypto";
const digest=s=>createHash("sha256").update(s).digest();
function validServiceKey(expected,provided){
 const format=/^[A-Za-z0-9_-]{43,128}$/;
 return typeof expected==="string"&&typeof provided==="string"&&format.test(expected)&&format.test(provided)&&timingSafeEqual(digest(expected),digest(provided));
}
function internal(u){return !!u&&!u.isPartner&&!u.isExternal&&!u.isExternalProvider&&u.providerId==null&&!["partner_externo","tecnico_externo"].includes(u.level)}
export function purchaseRouteGuard(sessions,env=process.env){return async(req,res,next)=>{
 const p=req.path.toLowerCase().replace(/\/+$/,""),base="/api/erp/purchases";
 if(p!==base&&!p.startsWith(base+"/"))return next();
 res.setHeader("Cache-Control","private, no-store");
 const provided=req.headers?.["x-copikon-purchases-sync-key"];
 if(provided!==undefined){
  if(req.path!==base+"/sync-odoo"||req.method!=="POST"||!validServiceKey(env.COPIKON_PURCHASES_SYNC_KEY,provided))return res.sendStatus(401);
  req.purchaseServiceSync=true;return next();
 }
 try{const u=await sessions.authenticate(req);if(!u)return res.sendStatus(401);
 const admin=internal(u)&&isAdministrator(u),buy=internal(u)&&permissionList(u.moduleAccess).includes("generators-compras"),read=["GET","HEAD"].includes(req.method);
 if(!(p===base&&read&&(admin||buy)||p===base+"/sync-odoo"&&req.method==="POST"&&admin||p===base+"/in-transit-stock"&&read&&admin))return res.sendStatus(403);
 req.baifaPurchaseScope=!admin||req.query.scope==="baifa";return next();
 }catch{return res.sendStatus(503)}
}}
import {omittedOrder} from "./baifa-order-scope.js";
export function scopedPurchaseOrders(payload){
 if(payload.companyId!==12||!Array.isArray(payload.orders)||!Array.isArray(payload.lines))return null;
 const orders=payload.orders.filter(o=>o.supplierId===202455&&!omittedOrder(o.name)),ids=new Set(orders.map(o=>o.id));
 return {orders,lines:payload.lines.filter(l=>ids.has(l.orderId))};
}
