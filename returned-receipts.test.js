import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {settleReturn} from "./returned-receipts.js";
import {inventoryDocumentQuantities} from "./inventory-document-quantities.js";
const hash=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
function setup(){
 const unit=[1,"Units"],sku="PART",common={company_id:[12],partner_id:[202455],currency_id:[1,"USD"],state:"purchase"};
 const orders=[{...common,id:1,name:"A"},{...common,id:2,name:"B",partner_ref:"OUT"}];
 const po=orders.map(o=>({id:o.id+10,order_id:[o.id],product_id:[o.id,"[PART] Item"],company_id:[12],product_uom:unit,qty_received:o.id===1?0:7,product_qty:7,price_total:56}));
 const feed={supplierId:202455,review:[],rows:[{orderId:1,order:"A",invoiceId:20,invoice:"INV",currency:"USD",value:56,lines:[{id:11,productId:1,unit:"Units",qty:7,value:56}]}]};
 const scope=[12,202455,1,"A",20,"INV"];
 const proof={scope:hash([...scope,sku]),pair:hash([...scope,2,"B","OUT",sku,7,56,"USD"])};
 const api={searchRead:async()=>[{product_uom_qty:7,product_uom:unit,state:"done"}]};
 return {api,po,orders,feed,run:()=>settleReturn(api,{orders,po},feed,proof)};
}
test("Only the approved return settles, without changing original receipts, other goods or later orders",async()=>{
 const {run,po,feed}=setup();const settled=await run();
 assert.equal(settled.rows.length,0);assert.equal(feed.rows.length,1);assert.equal(po[0].qty_received,0);
 const products=[1,2].map(id=>({id,default_code:"PART",uom_id:[1,"Units"]}));
 const inventory=inventoryDocumentQuantities({productIndex:[],rows:[],review:["other"]},{...settled,review:["other"]},products,po);
 assert.equal(inventory.rows[0].transit,0);assert.equal(inventory.rows[0].production,0);
 assert(!JSON.stringify(inventory).includes("OUT"));
 feed.rows[0].lines.push({id:99,value:18});feed.rows.push({orderId:3,lines:[{id:77,productId:1,value:90}]});
 assert.deepEqual((await run()).rows.map(r=>r.lines.map(l=>l.id)),[[99],[77]]);
 assert.equal((await run()).rows[0].value,18);
});
test("Unconfirmed return, changed quantities, supplier, currency or reference do not remove balances",async()=>{
 for(const change of [x=>x.api.searchRead=async()=>[],x=>x.api.searchRead=async()=>{throw Error()},x=>x.po[1].qty_received=6,x=>x.orders[1].partner_ref="X",x=>x.orders[1].partner_id=[5],x=>x.orders[1].currency_id=[5,"EUR"],x=>x.feed.rows[0].lines[0].qty=6,x=>x.po[0].qty_received=1,x=>x.po.push(x.po[1])]){
   const x=setup();change(x);assert.equal(await x.run(),x.feed)
 }
});
