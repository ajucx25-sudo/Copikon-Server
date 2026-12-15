import {isAdministrator,permissionList} from "./secure-access.js";
// Public browser configuration only. Never use a server key here.
// Restrict in Cloud Console by HTTP referrer and allowed Maps/Places APIs.
export function registerVisitMaps(app,{sessions,wrap}){
 app.get("/api/generators/ventas/visitas/mapa",wrap(async(req,res)=>{
  res.setHeader("Cache-Control","private, no-store");
  const user=await sessions.authenticate(req);
  if(!user)return res.sendStatus(401);
  if(user.isExternal||user.isPartner||user.isExternalProvider||user.providerId!=null||
    ["partner_externo","tecnico_externo"].includes(user.level)||
    !(isAdministrator(user)||permissionList(user.moduleAccess).includes("generators-ventas")))return res.sendStatus(403);
  const browserKey=process.env.COPIKON_MAPS_BROWSER_KEY?.trim();
  const mapId=process.env.COPIKON_MAPS_WEB_ID?.trim();
  if(!browserKey||!mapId||mapId==="DEMO_MAP_ID")return res.json({enabled:false});
  res.json({enabled:true,browserKey,mapId});
 }));
}
