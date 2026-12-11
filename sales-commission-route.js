import {isAdministrator,permissionList} from "./secure-access.js";
import {commissionLedger} from "./sales-commission-ledger.js";
export function registerCommissionLedger(app,{sessions,odoo,wrap}){
 app.get("/api/generators/ventas/comisiones",wrap(async(req,res)=>{res.setHeader("Cache-Control","private, no-store");const u=await sessions.authenticate(req);if(!u)return res.sendStatus(401);
 if(u.isExternal||u.isPartner||u.isExternalProvider||u.providerId!=null||["partner_externo","tecnico_externo"].includes(u.level)||!(isAdministrator(u)||permissionList(u.moduleAccess).includes("generators-administracion")))return res.sendStatus(403);
 try{res.json(await commissionLedger(odoo))}catch{res.status(502).json({message:"No se pudo verificar la información en Odoo."})}}));
}
