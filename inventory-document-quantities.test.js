import test from "node:test";
import assert from "node:assert/strict";
import {inventoryDocumentQuantities} from "./inventory-document-quantities.js";
import {reconcileBillTransit} from "./baifa-bill-transit.js";
const product={id:10,default_code:"BF-C1375S-60",name:"Generador",uom_id:[1,"Units"]};
const line={id:100,order_id:[6720],company_id:[12],product_id:[10,"Generador"],product_uom:[1,"Units"],product_qty:1,qty_received:1,qty_invoiced:1};
const feed={productIndex:[],rows:[],review:["Otro pedido"]};
const project=(po,products=[product],production=feed,transit=feed)=>inventoryDocumentQuantities(production,transit,products,po).rows[0];
test("P06433: una recepción completa no hereda la alerta de otro producto",()=>{
 const other={...product,id:11,default_code:"OTRO"};
 const orders=[6720,6721].map(id=>({id,name:id===6720?"P06433":"OTRO",company_id:[12],partner_id:[202455],state:"purchase",currency_id:[2,"USD"],amount_total:100}));
 const po=[line,{...line,id:101,order_id:[6721],product_id:[11,"Otro"],qty_received:0}];
 const data={orders,po,moves:[],bills:[]};
 const prod=reconcileBillTransit(data,true),tr=reconcileBillTransit(data,false);
 assert.equal(prod.review.length,1);
 const result=inventoryDocumentQuantities({...prod,productIndex:[]},tr,[product,other],po);
 assert.equal(result.partial,true);
 assert.deepEqual(result.rows.map(r=>[r.production,r.transit]),[[0,0],[null,0]]);
 assert.equal(JSON.stringify(result).includes("P06433"),false);
});
test("Sin evidencia, recepción parcial, otra unidad o variantes incompletas no se convierten en cero",()=>{
 for(const po of [[],[line,line],[{...line,qty_received:null}],[{...line,product_uom:[2]}],[{...line,company_id:[13]}],[line,{...line,id:101,product_qty:2}]]){
   assert.equal(project(po).production,null);
 }
 assert.equal(project([line],[product,{...product,id:20}]).production,null);
});
test("Otros pedidos del mismo SKU conservan cantidades abiertas en ambas etapas",()=>{
 const po=[line,{...line,id:101,product_qty:6}];
 const stage=qty=>({...feed,rows:[{order:"OTRO",invoice:"FAC",lines:[{id:101,productId:10,unit:"Units",qty}]}]});
 const r=project(po,[product],stage(3),stage(2));
 assert.deepEqual([r.production,r.transit],[3,2]);
});
