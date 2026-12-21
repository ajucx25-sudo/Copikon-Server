import {all} from "./baifa-client-sync.js";
import {catalogStages} from "./catalog-stages.js";
import {readBillTransit} from "./baifa-bill-transit.js";
import {canAccessPath} from "./secure-access.js";
import {sheetVersion,sendSheet} from "./product-pdf.js";
const path="/api/generators/inventory/comparison";
const dispatchPaths=new Set(["CCS/STOCK","BTO/STOCK","TDA-B/STOCK","INV/STOCK","ATR/STOCK","VAL/STOCK","MCY/STOCK","GEN/STOCK"]);
export function freeForDispatch(locations){return Math.max(0,locations.filter(l=>dispatchPaths.has(String(l.name??"").trim().toUpperCase())).reduce((n,l)=>n+l.quantity-l.reserved,0));}
const id=v=>Array.isArray(v)?v[0]:v;
const positive=v=>Number.isSafeInteger(v)&&v>0;
const requireValue=v=>{if(!v)throw Error("Lectura de inventario incompleta");};
const catalogSpecs="brand model category kva kvaNumeric kw voltage phases frequency controlPanel motorBrand motorModel motorType motorCylinders motorRpm motorDisplacement alternatorBrand alternatorModel alternatorType fuelCapacity fuelConsumption runtime towerHeight lightPower lightType coverageArea dimensions weight noiseLevel enclosure".split(" ");
// Use only the selected Odoo variant. Local technical or manual notes are not sales copy.
export function catalogDescription(salesText,odooName){
  for(const value of [salesText,odooName]){
    if(typeof value!=="string")continue;
    const text=(/<(?:p|div|br|ul|ol|span|b|strong|i|em)\b[^>]*>/i.test(value)?value.replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi,"").replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi,"\n").replace(/<\/?[a-z][^>]*>/gi,"").replace(/&(nbsp|amp|quot|lt|gt|apos);/gi,(_,k)=>({nbsp:" ",amp:"&",quot:'"',lt:"<",gt:">",apos:"'"})[k.toLowerCase()]):value).trim();
    if(text)return text;
  }
  return "";
}
// Compare dispatch paths only, not balances: equal numbers can be genuine stock.
// Within the RIF-verified companies the current company is COPIKON C.A.;
// the historical COPIKON VENEZUELA C.A. can have an identically named location.
const companyKey=n=>String(n||"").toUpperCase().replace(/[^A-Z0-9]/g,"").replace(/J294654568$/,"");
// Price is source data, independent of manual Express and of physical quantities.
export function inventoryOdooSale(variants,companies){
  const ops=companies.filter(c=>companyKey(c.name)==="COPIKONCA");
  if(ops.length!==1)return null;
  const own=variants.filter(p=>id(p.company_id)===ops[0].id);
  const candidates=own.length?own:variants.filter(p=>p.company_id===false);
  if(candidates.length!==1)return null;
  const p=candidates[0],currency=p.currency_id?.[1];
  if(!Number.isFinite(p.list_price)||p.list_price<0||typeof currency!=="string"||!/^[A-Z]{3}$/.test(currency))return null;
  return {amount:p.list_price,currency};
}
function dispatchReadings(buckets,locations,companies){
  const current=companies.filter(c=>companyKey(c.name)==="COPIKONCA");
  const operative=current.length===1?current[0].id:null;
  const others=[],groups=new Map();
  for(const [lid,v] of buckets||[]){
    const key=v.name.trim().toUpperCase();
    if(!dispatchPaths.has(key)){others.push(v);continue;}
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push({value:v,company:id(locations.get(lid).company_id)});
  }
  for(const group of groups.values()){
    if(group.length===1){if(operative===null||group[0].company===operative)others.push(group[0].value);continue;}
    const live=group.filter(g=>g.company===operative);
    if(live.length!==1||!group.every(g=>g.company===operative||companies.some(c=>c.id===g.company&&companyKey(c.name)==="COPIKONVENEZUELACA")))return null;
    others.push(live[0].value);
  }
  return others.sort((a,b)=>a.name.localeCompare(b.name));
}
export const localScope=p=>/^(TRPE|VTM)/i.test(p.code||p.sku||"")||
  (!["service","servicio"].includes(String(p.type||p.category||"").trim().toLowerCase())&&
    (["baifa","copikon_gen"].includes(String(p.brand||"").trim().toLowerCase())||
     String(p.category||"").trim().toLowerCase()==="repuestos_de_generadores"));
export async function comparison({odoo,readCol,readInventory}){
  const [c,catalog]=await Promise.all([readInventory(),readCol("erpProducts")]);
  requireValue(c?.complete&&c.source==="odoo-po-invoices"&&Array.isArray(catalog)&&Array.isArray(c.rows));
  const companies=c.companies.map(x=>x.id);requireValue(companies.length&&companies.every(positive));
  const operative=c.companies.filter(x=>companyKey(x.name)==="COPIKONCA");
  const context={allowed_company_ids:operative.length===1?[operative[0].id,...companies.filter(i=>i!==operative[0].id)]:companies},map=new Map();
  for(const r of c.rows)map.set(r.code,{code:r.code,name:r.name,unit:r.uomLabel,commercial:r.balance,pending:r.pending,credits:r.creditUnits,locations:null});
  for(const p of catalog){const code=String(p.code||p.sku||"").trim();if(!code||(!map.has(code)&&!localScope(p)))continue;
    if(!map.has(code))map.set(code,{code,name:p.name||code,commercial:null,pending:null,credits:null,locations:null});
    const r=map.get(code);if(!r.catalogName&&p.name)r.catalogName=p.name;
    if(p.kva||p.kvaNumeric)r.power=String(p.kva||`${p.kvaNumeric} kVA`);}
  const staged=catalogStages(c),original=[...map.values()];
  // Commercial tiers are shared with the read-only seller catalog; costs are not.
  const tierKeys=["salePrice","priceExpress","priceExpressPct","priceDirect","priceDirectPct","priceAllies","priceAlliesPct"];
  try{
    const fields=await odoo.execute("product.product","fields_get",[],{attributes:["type"]});
    const clauses=[["name","ilike","BAIFA"],["default_code","=ilike","TRPE%"],["default_code","=ilike","VTM%"],
      ...["x_studio_marca","x_studio_marca_1"].filter(f=>fields[f]).map(f=>[f,"ilike","BAIFA"])];
    const scop=[["type","in",["product","consu"]],"|",["company_id","=",false],["company_id","in",companies]];
    const candidates=await all(odoo,"product.product",[...scop,...Array(clauses.length-1).fill("|"),...clauses],["id","default_code","name"],50000,context);
    for(const p of candidates)if(typeof p.default_code==="string"&&p.default_code.trim()&&!map.has(p.default_code))map.set(p.default_code,{code:p.default_code,name:p.name,commercial:null,pending:null,credits:null,locations:null,physicalOnly:true});
    const codes=[...map.keys()],rows=[...map.values()];
    const seenSheets=new Set();
    for(const p of catalog){
      const code=String(p.code||p.sku||"").trim(),r=map.get(code);
      if(!r)continue;
      r.sheetPrices=seenSheets.has(code)?null:Object.fromEntries(tierKeys.filter(k=>typeof p[k]==="number"||typeof p[k]==="string").map(k=>[k,p[k]]));
      seenSheets.add(code);
    }
    const priceFields=["list_price","currency_id","company_id"];
    const withPrices=priceFields.every(k=>Object.hasOwn(fields,k));
    const prods=[], seen=new Set();
    for(let n=0;n<codes.length;n+=300)prods.push(...await all(odoo,"product.product",[
      ["default_code","in",codes.slice(n,n+300)],["type","in",["product","consu"]],"|",["company_id","=",false],["company_id","in",companies]],
      [...new Set(["id","default_code","uom_id","name",...(withPrices?priceFields:[]),...(fields.company_id?["company_id"]:[]),...(fields.description_sale?["description_sale"]:[])])],50000,context));
    const priceVariants=new Map();
    for(const p of prods){if(!priceVariants.has(p.default_code))priceVariants.set(p.default_code,[]);priceVariants.get(p.default_code).push(p);}
    for(const r of rows){
      const variants=priceVariants.get(r.code)||[];
      r.odooSale=withPrices?inventoryOdooSale(variants,c.companies):null;
      if(operative.length===1){const current=variants.filter(p=>id(p.company_id)===operative[0].id),eligible=current.length?current:variants.filter(p=>p.company_id===false);
        if(eligible.length===1)r.catalogSalesText=catalogDescription(eligible[0].description_sale,eligible[0].name);}
    }
    const byId=new Map(),units=new Map(),conflict=new Set();
    for(const p of prods){const code=p.default_code,u=id(p.uom_id);requireValue(map.has(code)&&positive(p.id)&&positive(u)&&!byId.has(p.id));byId.set(p.id,code);
      if(units.has(code)&&units.get(code)!==u)conflict.add(code);units.set(code,u);
      if(!map.get(code).unit)map.get(code).unit=p.uom_id[1];}
    for(const r of c.rows)if(r.productIds.some(i=>byId.get(i)!==r.code)||units.get(r.code)!==r.uomId)conflict.add(r.code);
    const locs=await all(odoo,"stock.location",[["usage","=","internal"],["company_id","in",companies]],["id","complete_name","warehouse_id","company_id"],50000,context);
    const locations=new Map(locs.map(l=>[l.id,l]));requireValue(locations.size&&locations.size===locs.length&&locs.every(l=>companies.includes(id(l.company_id))&&l.complete_name));
    const totals=new Map(),ids=[...byId.keys()];
    for(let n=0;n<ids.length;n+=300){
      const batch=ids.slice(n,n+300),quants=await all(odoo,"stock.quant",[["product_id","in",batch],["location_id","in",[...locations.keys()]],["company_id","in",companies]],
        ["id","product_id","location_id","quantity","reserved_quantity"],100000,context);
      for(const q of quants){const pid=id(q.product_id),lid=id(q.location_id),code=byId.get(pid),l=locations.get(lid);
        requireValue(positive(q.id)&&!seen.has(q.id)&&batch.includes(pid)&&l&&Number.isFinite(q.quantity)&&Number.isFinite(q.reserved_quantity)&&q.reserved_quantity>=0);
        seen.add(q.id);if(!q.quantity&&!q.reserved_quantity)continue;if(!totals.has(code))totals.set(code,new Map());const buckets=totals.get(code);
        const v=buckets.get(lid)||{name:l.complete_name,warehouse:l.warehouse_id?.[1]||"Sin almacén asignado",quantity:0,reserved:0};v.quantity+=q.quantity;v.reserved+=q.reserved_quantity;buckets.set(lid,v);}
    }
    for(const r of rows)if(units.has(r.code)&&!conflict.has(r.code))r.locations=dispatchReadings(totals.get(r.code),locations,c.companies);
    return {rows:rows.filter(r=>!r.physicalOnly||r.locations===null||r.locations.some(l=>l.quantity||l.reserved)).map(r=>({...r,stages:staged?(staged.get(r.code)||{transit:0,production:0}):null})),commercialAt:c.observedAt,physicalAt:new Date().toISOString()};
  }catch{return {rows:original.map(r=>({...r,locations:null})),commercialAt:c.observedAt,physicalAt:null};}
}
function catalogPhotoId(p){
  if(!p?.imageUrl||p.imageSource==="manual"||["inactivo","archived","archivado"].includes(p.status))return null;
  const proxy=String(p.imageUrl).match(/^\/api\/erp\/products\/odoo-image\/(\d+)(?:[?#].*)?$/);
  if(!proxy&&!(p.imageSource==="odoo"&&String(p.imageUrl).startsWith("data:image/")))return null;
  const id=Number(proxy?.[1]??p.odooId);
  return positive(id)&&(!p.odooId||Number(p.odooId)===id)?id:null;
}
export function registerInventoryComparison(app,deps){
  // Only products actually returned in an authorized seller catalog are eligible.
  let photos=new Map(),expires=0;
  let pendingDocuments;
  const documents=()=>pendingDocuments??=readBillTransit(deps.odoo,true,true,false,deps.readShipmentArrivals).then(feed=>{
    requireValue(feed?.ok===true&&feed.companyId===12&&feed.supplierId===202455&&
      feed.policy==="inventory-document-quantities-v1"&&typeof feed.partial==="boolean"&&Array.isArray(feed.rows));
    const result=new Map();
    for(const {code,name,unit,transit,production,arrivals} of feed.rows){
      requireValue(code&&unit&&!result.has(code)&&[transit,production].every(n=>n===null||(Number.isFinite(n)&&n>=0)));
      result.set(code,{code,name,unit,transit,production,arrivals});
    }
    return result;
  }).catch(()=>new Map()).finally(()=>{pendingDocuments=undefined;});
  let running;
  const load=()=>running??=comparison(deps).finally(()=>{running=undefined;});
  app.get("/api/generators/seller-catalog",async(req,res)=>{
    res.set("Cache-Control","private, no-store");
    if(!req.verifiedUser)return res.sendStatus(401);
    if(!canAccessPath(req.verifiedUser,"/api/generators/seller-catalog","GET"))return res.sendStatus(403);
    if(Object.hasOwn(req.query,"photo")){
      const code=req.query.photo;
      if(typeof code!=="string"||!photos.has(code)||Date.now()>=expires)return res.sendStatus(404);
      const id=photos.get(code);
      try{
        const current=(await deps.readCol("erpProducts")).filter(p=>String(p.code||p.sku||"").trim()===code);
        if(current.length!==1||catalogPhotoId(current[0])!==id)return res.sendStatus(404);
        const [product]=await deps.odoo.searchRead("product.product",
          [["id","=",id],["default_code","=",code],["company_id","in",[false,12]]],
          ["image_1920"],{limit:1,context:{allowed_company_ids:[12],bin_size:false}});
        const raw=product?.image_1920;
        if(typeof raw!=="string"||!raw||raw.length>20*1024*1024)return res.sendStatus(404);
        const b=Buffer.from(raw,"base64");
        const type=b.subarray(0,3).toString("hex")==="ffd8ff"?"jpeg":
          b.subarray(0,8).toString("hex")==="89504e470d0a1a0a"?"png":
          b.toString("ascii",0,4)==="RIFF"&&b.toString("ascii",8,12)==="WEBP"?"webp":
          /^GIF8[79]a/.test(b.toString("ascii",0,6))?"gif":null;
        if(!type)return res.sendStatus(404);
        return res.set("X-Content-Type-Options","nosniff").type("image/"+type).send(b);
      }catch{return res.sendStatus(502);}
    }
    try{const [inventory,catalog,flow]=await Promise.all([load(),deps.readCol("erpProducts"),documents()]);
      if(!inventory.physicalAt)throw Error();
      const byCode=new Map(),ambiguous=new Set();for(const p of catalog){const code=String(p.code||p.sku||"").trim();if(byCode.has(code))ambiguous.add(code);byCode.set(code,p);}
      const showSites=canAccessPath(req.verifiedUser,path,"GET");
      const rows=new Map(inventory.rows.map(r=>[r.code,r]));
      for(const {code,name,unit,transit,production} of flow.values()){
        if(!rows.has(code)&&(transit>0||production>0))rows.set(code,{code,name,unit,locations:null});
      }
      const eligible=new Map();
      const products=[...rows.values()].flatMap(r=>{
        const p=byCode.get(r.code)||{};
        const doc=flow.get(r.code);
        const stages=(!r.unit||r.unit===doc?.unit)?doc:null;
        if(["inactivo","archived"].includes(p.status)||(!Array.isArray(r.locations)&&!(stages?.transit>0||stages?.production>0)))return [];
        const stock=Array.isArray(r.locations)?freeForDispatch(r.locations):null;
        const out={id:r.code,code:r.code,name:r.catalogName||r.name||r.code,stock,transit:stages?.transit??null,production:stages?.production??null,unit:r.unit||stages?.unit||"",_catalogDispatch:true};
        if(stages?.transit>0&&stages.arrivals)out.arrivals=stages.arrivals;
        if(r.catalogSalesText)out.description=r.catalogSalesText;
        if(byCode.has(r.code)&&!ambiguous.has(r.code)){
          const photoId=catalogPhotoId(p);
          if(sheetVersion(p))out.sheetPdfVersion=sheetVersion(p);
          if(photoId){eligible.set(r.code,photoId);out.catalogHD=true;}
          Object.assign(out,r.sheetPrices||{});
          out.technical=Object.fromEntries(catalogSpecs.filter(k=>(typeof p[k]==="string"&&p[k].trim())||Number.isFinite(p[k])).map(k=>[k,p[k]]));
        }
        if(showSites&&Array.isArray(r.locations))out.dispatchSites=r.locations.filter(l=>dispatchPaths.has(l.name.trim().toUpperCase())&&l.quantity-l.reserved!==0).map(l=>({site:l.name.trim().toUpperCase(),free:l.quantity-l.reserved}));
        for(const k of ["brand","category","model","kva","kw","imageUrl"])if(!ambiguous.has(r.code)&&["number","string"].includes(typeof p[k]))out[k]=p[k];
        return [out];
      });
      if(Object.hasOwn(req.query,"pdf")){
        const item=products.find(p=>p.code===req.query.code);
        if(!item)return res.sendStatus(404);
        return await sendSheet(deps.pool,res,item.code,item.sheetPdfVersion,req.query.pdf);
      }
      photos=eligible;expires=Date.now()+30*60*1000;
      res.json({physicalAt:inventory.physicalAt,products});
    }catch{res.status(503).json({message:"No se pudo verificar el catálogo."});}
  });
  app.get(path,async(req,res)=>{res.set("Cache-Control","private, no-store");
    if(!req.verifiedUser)return res.status(401).json({message:"Inicia sesión."});
    if(!canAccessPath(req.verifiedUser,path,"GET"))return res.status(403).json({message:"Se requiere acceso a Inventario."});
    if(Object.keys(req.query).length)return res.status(400).json({message:"Consulta no permitida."});
    try{res.json(await load());}catch{res.status(503).json({message:"No se pudo verificar el inventario."});}
  });
}
