import test from "node:test";
import {registerInventorySheet} from "./inventory-sheet.js";
import {PDFDocument} from "pdf-lib";
import assert from "node:assert/strict";
import express from "express";
import compression from "compression";
import {gzipSync} from "node:zlib";
import {comparison,registerInventoryComparison,freeForDispatch,inventoryOdooSale} from "./inventory-comparison.js";
test("Odoo sale: importe y moneda de la variante operativa; cero no equivale a sin verificar",()=>{
 const companies=[{id:12,name:"Copikon C.A."},{id:1,name:"Copikon Venezuela C.A."}],p={sale_ok:true,list_price:540,currency_id:[2,"USD"],company_id:[12,"Copikon"]};
 assert.deepEqual(inventoryOdooSale([{...p,company_id:[1,"Histórica"],list_price:400},p],companies),{amount:540,currency:"USD"});
 assert.deepEqual(inventoryOdooSale([{...p,company_id:false,list_price:0}],companies),{amount:0,currency:"USD"});
 assert.deepEqual(inventoryOdooSale([{...p,sale_ok:false}],companies),{amount:540,currency:"USD"});
 for(const a of [[p,p],[{...p,list_price:null}],[{...p,currency_id:false}],[{...p,company_id:[1,"Histórica"]}],[]])assert.equal(inventoryOdooSale(a,companies),null);
});
test("Despacho: ocho rutas exactas menos reservas; sin RMA, sububicaciones ni tránsito",()=>{
 const locations=["ccs/stock","BTO/Stock","TDA-B/Stock","INV/Stock","ATR/Stock","VAL/Stock","MCY/Stock","GEN/Stock"].map(name=>({name,quantity:2,reserved:1}));
 for(const l of locations)assert.equal(freeForDispatch([l]),1);
 for(const name of ["RMA-G/Stock","CCS/Stock/RMA","TDA/Stock","GEN/Tránsito","PROD/Stock","OTRA/Stock"])assert.equal(freeForDispatch([{name,quantity:50,reserved:0}]),0);
 assert.equal(freeForDispatch(locations),8);
});
const sku="BF-C90SAE-60";
test("Ficha PDF: edición, revisión, reemplazo y lectura del mismo archivo en ambos módulos",async t=>{
 const {deps}=fixture(),app=express();
 let items=[{code:sku,brand:"BAIFA",stock:12,imageSource:"manual"}],file;
 const query=async(sql,args)=>{
   if(sql.startsWith("SELECT"))return {rows:[{value:args[0]==="erpProducts"?structuredClone(items):file}]};
   if(sql.startsWith("INSERT"))file=JSON.parse(args[1]);
   if(sql.startsWith("UPDATE"))items=JSON.parse(args[0]);
 };
 deps.pool={query,connect:async()=>({release(){},query})};deps.readCol=async()=>items;
 app.use(express.json());app.use((req,res,next)=>{const role=req.headers.role;if(role)req.verifiedUser=role==="admin"?{level:"ceo"}:{moduleAccess:[role]};next()});
 registerInventorySheet(app,deps);registerInventoryComparison(app,deps);
 const s=app.listen(0,"127.0.0.1");await new Promise(r=>s.once("listening",r));t.after(()=>s.close());
 const base="http://127.0.0.1:"+s.address().port+"/api/generators/",inv="inventory/product-sheet?code="+sku,cat="seller-catalog?code="+sku;
 const call=(path,role,body)=>fetch(base+path,{headers:{"Content-Type":"application/json",...(role?{role}:{})},method:body?"PATCH":"GET",body:body&&JSON.stringify(body)});
 const stock="generators-inventario",sales="generators-ventas";
 const {product}=await(await call(inv,stock)).json();
 const doc=await PDFDocument.create();doc.addPage();const bytes=Buffer.from(await doc.save());
 const patch={revision:product.revision,changes:{sheetPdf:bytes.toString("base64")}};
 assert.equal((await call(inv,stock,patch)).status,403);
 assert.equal((await call(inv,"admin",{...patch,changes:{sheetPdf:"aGVsbG8="}})).status,400);
 const updated=await(await call(inv,"admin",patch)).json(),v=updated.product.sheetPdfVersion;
 assert.ok(v);assert.equal(items[0].stock,12);assert.equal(items[0].imageSource,"manual");assert.equal(items[0].sheetPdf,undefined);
 const list=await(await call(cat,sales)).json();assert.equal(list.products.find(x=>x.code===sku).sheetPdfVersion,v);
 const pdf="&pdf="+v;
 for(const [path,role] of [[inv,stock],[cat,sales]]){
   const r=await call(path+pdf,role);assert.equal(r.status,200);assert.equal(r.headers.get("content-type"),"application/pdf");assert.deepEqual(Buffer.from(await r.arrayBuffer()),bytes);
 }
 assert.equal((await call(cat+pdf)).status,401);assert.equal((await call(inv+pdf,sales)).status,403);
 assert.equal((await call(cat.replace(sku,"OTRO")+pdf,sales)).status,404);
 assert.equal((await call(inv,"admin",patch)).status,409);
 doc.addPage();const next=Buffer.from(await doc.save());
 const changed=await(await call(inv,"admin",{revision:updated.product.revision,changes:{sheetPdf:next.toString("base64"),priceExpress:105}})).json();
 assert.equal(changed.product.priceExpress,105);assert.notEqual(changed.product.sheetPdfVersion,v);
 assert.equal((await call(cat+pdf,sales)).status,404);
 assert.deepEqual(Buffer.from(await(await call(cat+"&pdf="+changed.product.sheetPdfVersion,sales)).arrayBuffer()),next);
});
test("el tablero recibe solo campos de valoración de la ficha; los duplicados no se valoran",async()=>{
 const {deps}=fixture(),p={code:sku,priceExpress:100,priceDirect:90,priceAlliesPct:-15,costPrice:80};
 deps.readCol=async()=>[p];
 const get=async()=>(await comparison(deps)).rows.find(x=>x.code===sku).sheetPrices;
 assert.deepEqual(await get(),{priceExpress:100,priceDirect:90,priceAlliesPct:-15});
 deps.readCol=async()=>[p,p];assert.equal(await get(),null);
});
function fixture(){
 const products=[{id:51,default_code:sku,uom_id:[1,"Unidades"]},{id:52,default_code:sku,uom_id:[1,"Unidades"]},{id:53,default_code:"ATS-BAIFA",uom_id:[1,"Unidades"]}];
 const locations=[{id:1,complete_name:"ATR/Stock",warehouse_id:[4,"Atrium"],company_id:[7,"Compañía"]},{id:2,complete_name:"GEN/Stock",warehouse_id:[5,"Generators"],company_id:[7,"Compañía"]}];
 const quants=[{id:1,product_id:51,location_id:1,quantity:1,reserved_quantity:0},{id:2,product_id:52,location_id:2,quantity:2,reserved_quantity:1},{id:3,product_id:53,location_id:2,quantity:8,reserved_quantity:0}];
 const odoo={execute:async()=>({}),searchRead:async(m,d)=>{assert.ok(d.some(x=>x[0]==="company_id"));return m==="stock.quant"?quants:m==="stock.location"?locations:products;}};
 const deps={odoo,readInventory:async()=>({source:"odoo-po-invoices",complete:true,observedAt:new Date().toISOString(),companies:[{id:7}],rows:[{code:sku,name:"Generador",uomId:1,uomLabel:"Unidades",productIds:[51,52],balance:-2,pending:0,creditUnits:5}]}),readCol:async()=>[{code:"SIN-VINCULO",brand:"BAIFA",category:"generador"}]};
 return {deps,products,quants,locations};
}
test("Catálogo HD: solo al abrir una ficha elegible; manual y duplicados no se sustituyen",async t=>{
 const {deps}=fixture(),app=express(),read=deps.odoo.searchRead;
 const product={code:sku,odooId:51,imageUrl:"/api/erp/products/odoo-image/51"};
 let catalog=[product],calls=0;
 deps.readCol=async()=>catalog;
 deps.odoo.searchRead=async(m,d,fields,opts)=>{
   if(!fields.includes("image_1920"))return read(m,d,fields,opts);
   calls++;
   assert.deepEqual(opts.context.allowed_company_ids,[12]);
   assert.deepEqual(d,[["id","=",51],["default_code","=",sku],["company_id","in",[false,12]]]);
   return [{image_1920:"/9j/2Q=="}];
 };
 app.use((req,res,next)=>{if(req.headers.role)req.verifiedUser={level:"vendedor",moduleAccess:JSON.stringify([req.headers.role])};next()});
 registerInventoryComparison(app,deps);
 const s=app.listen(0,"127.0.0.1");await new Promise(r=>s.once("listening",r));t.after(()=>s.close());
 const url="http://127.0.0.1:"+s.address().port+"/api/generators/seller-catalog",opt={headers:{role:"generators-ventas"}};
 const list=async()=> (await(await fetch(url,opt)).json()).products.find(p=>p.code===sku);
 const photo=url+"?photo="+sku;
 assert.equal((await list()).catalogHD,true);assert.equal(calls,0);
 assert.equal((await fetch(photo)).status,401);
 assert.equal((await fetch(photo,{headers:{role:"otro"}})).status,403);
 assert.equal((await fetch(url+"?photo=51",opt)).status,404);
 const res=await fetch(photo,opt);assert.equal(res.status,200);assert.equal(res.headers.get("content-type"),"image/jpeg");
 product.imageSource="manual";
 assert.equal((await fetch(photo,opt)).status,404);assert.equal((await list()).catalogHD,undefined);
 product.imageSource="odoo";product.imageUrl="data:image/jpeg;base64,AA==";
 assert.equal((await list()).catalogHD,true);
 catalog=[product,product];assert.equal((await list()).catalogHD,undefined);
 assert.equal(calls,1);
});
test("Catálogo: mismo saldo documental que Inventario, sin exponer compras ni perder existencias si falla",async t=>{
 const {deps}=fixture(),read=deps.odoo.searchRead;
 const company_id=[12],party={company_id,partner_id:[202455],currency_id:[2,"USD"]},unit=[1,"Unidades"];
 const data={
   "purchase.order":[{...party,id:1,state:"purchase",name:"OC-PRIVADA",amount_total:90}],
   "account.move":[{...party,id:90,state:"posted",name:"FAC-PRIVADA",move_type:"in_invoice",invoice_origin:"OC-PRIVADA",amount_total:40}],
   "purchase.order.line":[51,88].map((id,i)=>({id,company_id,order_id:[1],product_id:[id,"Equipo"],product_uom:unit,product_qty:i?3:6,qty_received:i?0:1,qty_invoiced:i?0:4,price_total:i?30:60})),
   "account.move.line":[{id:101,company_id,move_id:[90],product_id:[51],product_uom_id:[1],quantity:4,price_total:40,purchase_line_id:[51]}]
 };
 deps.odoo.searchRead=async(m,d,...args)=>{
   if(m in data)return data[m];
   if(m==="product.product"&&d[0][0]==="id")return [51,88].map((id,i)=>({id,name:"Equipo",default_code:i?"NUEVO":sku,uom_id:unit}));
   return read(m,d,...args);
 };
 const app=express();
 app.use((req,res,next)=>{req.verifiedUser={level:"vendedor",moduleAccess:'["generators-ventas"]'};next()});
 registerInventoryComparison(app,deps);
 const s=app.listen(0,"127.0.0.1");await new Promise(r=>s.once("listening",r));t.after(()=>s.close());
 const get=async()=> (await (await fetch("http://127.0.0.1:"+s.address().port+"/api/generators/seller-catalog")).json()).products;
 const rows=await get(),balances=p=>[p.stock,p.transit,p.production];
 assert.deepEqual(balances(rows.find(p=>p.code===sku)),[2,3,2]);
 assert.deepEqual(balances(rows.find(p=>p.code==="NUEVO")),[null,0,3]);
 assert.doesNotMatch(JSON.stringify(rows),/PRIVADA|supplierId|price_total|amount_total|orderId|invoiceId/);
 data["account.move"]=null;
 assert.deepEqual(balances((await get()).find(p=>p.code===sku)),[2,null,null]);
});
test("3 físicas en dos almacenes, una reservada, sin sumar saldo −2 ni cinco NC; incluye existencia sin PO",async()=>{
 const {deps}=fixture(),r=await comparison(deps);assert.ok(r.physicalAt);
 const p=r.rows.find(r=>r.code===sku);assert.equal(p.commercial,-2);assert.deepEqual(p.locations.map(l=>[l.name,l.quantity,l.reserved]),[["ATR/Stock",1,0],["GEN/Stock",2,1]]);
 assert.equal(r.rows.find(r=>r.code==="ATS-BAIFA").commercial,null);assert.equal(r.rows.find(r=>r.code==="ATS-BAIFA").locations[0].quantity,8);
 assert.equal(r.rows.find(r=>r.code==="SIN-VINCULO").locations,null);
});
test("CTMQ4-400: BTO operativo no duplica el BTO histórico; conserva quants y reservas legítimos",async()=>{
 const {deps,locations,quants,products}=fixture(),code="CTMQ4-400";
 products[0].default_code=products[1].default_code=code;
 const prev=deps.readInventory;deps.readInventory=async()=>{const c=await prev();c.rows[0].code=code;c.companies=[{id:7,name:"COPIKON C.A."},{id:8,name:"COPIKON VENEZUELA, C.A."}];return c;};
 locations[0].complete_name=locations[1].complete_name="BTO/Stock";locations[0].company_id=[8,"Histórica"];
 quants[0].quantity=2;quants[1].reserved_quantity=0;
 const read=async()=>(await comparison(deps)).rows.find(r=>r.code===code);
 let r=await read();assert.equal(r.locations.length,1);assert.equal(freeForDispatch(r.locations),2);assert.equal(r.commercial,-2);
 quants.push({id:8,product_id:52,location_id:2,quantity:3,reserved_quantity:1});r=await read();assert.equal(freeForDispatch(r.locations),4);
 locations[0].complete_name="CCS/Stock";r=await read();assert.equal(freeForDispatch(r.locations),4);assert.equal(r.locations.some(l=>l.name==="CCS/Stock"),false);locations[0].complete_name="BTO/Stock";
 locations[0].company_id=locations[1].company_id;r=await read();assert.equal(r.locations,null);
});
test("incluye repuestos de generadores sin marca y conserva GEN y RMA por separado",async()=>{
 const code="CUM-BOMAGUA4BT",{deps}=fixture();
 deps.readCol=async()=>[{code,brand:"",category:"repuestos_de_generadores",stock:99},
   {code:"NO-GEN",category:"repuestos_de_vehiculos"},{code:"SERV",category:"repuestos_de_generadores",type:"service"}];
 const base=deps.odoo.searchRead;
 deps.odoo.searchRead=async(m,d,...args)=>{
  const rows=await base(m,d,...args);
  if(m==="product.product"&&d.some(x=>Array.isArray(x)&&x[0]==="default_code"&&x[1]==="in"&&x[2].includes(code)))
    return [...rows,{id:54,default_code:code,uom_id:[1,"Unidades"]}];
  if(m==="stock.location")return [...rows,{id:3,complete_name:"RMA-G/Stock",warehouse_id:[6,"RMA"],company_id:[7,"Compañía"]}];
  if(m==="stock.quant")return [...rows,{id:4,product_id:54,location_id:2,quantity:2,reserved_quantity:1},{id:5,product_id:54,location_id:3,quantity:4,reserved_quantity:0}];
  return rows;
 };
 const {rows}=await comparison(deps),pump=rows.find(r=>r.code===code);
 assert.deepEqual(pump.locations.map(l=>[l.name,l.quantity,l.reserved]),[["GEN/Stock",2,1],["RMA-G/Stock",4,0]]);
 assert.equal(pump.commercial,null);assert.ok(!rows.some(r=>["NO-GEN","SERV"].includes(r.code)));
});
test("unidades incompatibles no se agregan; error de Odoo no se interpreta como cero",async()=>{
 const {deps,products,quants}=fixture();products[1].uom_id=[2,"Metros"];assert.equal((await comparison(deps)).rows.find(r=>r.code===sku).locations,null);
 quants.push(quants[0]);const failed=await comparison(deps);assert.equal(failed.physicalAt,null);assert.equal(failed.rows[0].commercial,-2);assert.equal(failed.rows[0].locations,null);
});
test("la consulta no se ejecuta sin acceso a Inventario",async()=>{
 const app=express();app.use((req,res,next)=>{if(req.headers.testuser)req.verifiedUser={level:"vendedor",moduleAccess:"[]"};next();});registerInventoryComparison(app,{});
 const s=app.listen(0,"127.0.0.1");await new Promise(r=>s.once("listening",r));try{
 const url=`http://127.0.0.1:${s.address().port}/api/generators/inventory/comparison`;assert.equal((await fetch(url)).status,401);assert.equal((await fetch(url,{headers:{testuser:"1"}})).status,403);
 }finally{s.close();}
});
test("Catálogo de solo lectura para ventas: no concede acceso a campos de inventario",async()=>{
 const {deps,products}=fixture();const app=express(),read=deps.readCol,inv=deps.readInventory;
 deps.readInventory=async()=>({...await inv(),companies:[{id:7,name:"COPIKON C.A."},{id:1,name:"Histórica"}]});
 deps.odoo.execute=async()=>({company_id:{},description_sale:{}});
 Object.assign(products[0],{company_id:[7,"COPIKON C.A."],description_sale:false,name:"Nombre completo de Odoo"});
 Object.assign(products[1],{company_id:[1,"Histórica"],description_sale:"Texto histórico"});
 deps.readCol=async(...args)=>[...await read(...args),{code:sku,descriptionManual:true,description:"Equipo de respaldo con cabina.",notes:"Solo para Inventario",costPrice:55,voltage:"120/220",phases:3}];
 app.use((req,res,next)=>{if(req.headers.role)req.verifiedUser={level:"vendedor",moduleAccess:JSON.stringify([req.headers.role])};next()});
 registerInventoryComparison(app,deps);
 const s=app.listen(0,"127.0.0.1");await new Promise(r=>s.once("listening",r));
 try{const base=`http://127.0.0.1:${s.address().port}/api/generators`,opt={headers:{role:"generators-ventas"}};
 assert.equal((await fetch(`${base}/seller-catalog`)).status,401);assert.equal((await fetch(`${base}/seller-catalog`,{headers:{role:"otro"}})).status,403);
 assert.equal((await fetch(`${base}/inventory/comparison`,opt)).status,403);
 const resp=await fetch(`${base}/seller-catalog`,opt);assert.equal(resp.status,200);
 const row=(await resp.json()).products.find(p=>p.code===sku);assert.ok(row);
 assert.equal(row.description,"Nombre completo de Odoo");assert.equal("notes" in row,false);assert.equal("descriptionManual" in row,false);
 assert.deepEqual(row.technical,{voltage:"120/220",phases:3});
 for(const k of ["costPrice","locations","dispatchSites","orders","commercial","pending","credits"])assert.equal(k in row,false);
 const ir=await fetch(`${base}/seller-catalog`,{headers:{role:"generators-inventario"}});const i=(await ir.json()).products.find(p=>p.code===sku);assert.equal(i.stock,row.stock);assert.deepEqual(i.dispatchSites,[{site:"ATR/STOCK",free:1},{site:"GEN/STOCK",free:1}]);
 deps.readCol=async()=>[{code:sku,description:"",shortDescription:"Breve de Inventario"}];const get=async()=>(await(await fetch(`${base}/seller-catalog`,opt)).json()).products.find(p=>p.code===sku);
 const ats="ATS TRANSFER MODELO ATS-630 | RATING 630A | 120/220V 3PH | MARCA BAIFA";products[0].description_sale=ats;
 assert.equal((await get()).description,ats);deps.readCol=async()=>[{code:sku,priceExpress:100,priceDirect:90,priceAllies:85}];const priced=await get();assert.deepEqual([priced.priceExpress,priced.priceDirect,priced.priceAllies],[100,90,85]);
 deps.readCol=async()=>[{code:sku,description:"Uno"},{code:sku,description:"Dos"}];const ambiguous=await get();assert.equal(ambiguous.description,ats);assert.equal(ambiguous.technical,undefined);assert.equal(ambiguous.priceDirect,undefined);
 products[0].company_id=[1,"Histórica"];assert.equal((await get()).description,undefined);
 }finally{s.close();}
});

test("JSON sin comprimir y con gzip; Inventario y Catálogo conservan contenido y permisos con gzip",async()=>{
 const {deps}=fixture(),app=express();
 const readCol=deps.readCol;
 deps.readCol=async(...args)=>[...await readCol(...args),{code:sku,name:"Equipo de prueba ".repeat(120),brand:"BAIFA",category:"generador"}];
 app.use(compression({level:6,threshold:1024}));
 app.use(express.json({limit:"150mb"}));
 app.post("/qa/echo",(req,res)=>res.json(req.body));
 app.use((req,res,next)=>{if(req.headers.role)req.verifiedUser={level:"vendedor",moduleAccess:JSON.stringify([req.headers.role])};next()});
 registerInventoryComparison(app,deps);
 const s=app.listen(0,"127.0.0.1");await new Promise(r=>s.once("listening",r));
 try{const base=`http://127.0.0.1:${s.address().port}`,payload={producto:"Prueba",unidades:2};
   for(const zipped of [false,true]){
     const body=JSON.stringify(payload),r=await fetch(base+"/qa/echo",{method:"POST",headers:{"Content-Type":"application/json",...(zipped?{"Content-Encoding":"gzip"}:{})},body:zipped?gzipSync(body):body});
     assert.equal(r.status,200);assert.deepEqual(await r.json(),payload);
   }
   for(const [route,role,key] of [["inventory/comparison","generators-inventario","rows"],["seller-catalog","generators-ventas","products"]]){
     const url=`${base}/api/generators/${route}`; assert.equal((await fetch(url,{headers:{"Accept-Encoding":"gzip"}})).status,401);
     let reference;
     for(const encoding of ["identity","gzip"]){
       const r=await fetch(url,{headers:{role,"Accept-Encoding":encoding}});assert.equal(r.status,200);
       assert.equal(r.headers.get("content-encoding"),encoding==="gzip"?"gzip":null);
       const rows=(await r.json())[key];assert.ok(rows.some(x=>x.code===sku));
       if(reference)assert.deepEqual(rows,reference);else reference=rows;
     }
   }
 }finally{await new Promise(resolve=>s.close(resolve));}
});
