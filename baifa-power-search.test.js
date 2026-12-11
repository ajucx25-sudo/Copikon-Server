import {test} from "node:test";import assert from "node:assert/strict";import {readBillTransit} from "./baifa-bill-transit.js";
test("Potencias de líneas de pedido aunque el nombre corto no incluya kVA; conserva saldo y producto",async()=>{
 const company_id=[12],partner_id=[202455],order={id:100,name:"PO-TEST",state:"purchase",company_id,partner_id,currency_id:[2,"USD"],amount_total:30},line={id:33,order_id:[100],company_id,product_id:[77,"[Q-SHORT] Generador"],product_uom:[1,"U"],qty_received:0,qty_invoiced:0,product_qty:3,price_total:30,name:"POTENCIA 1250 KVA STANDBY / 1125 KVA PRIME"};
 const api={searchRead:async(model,domain,fields)=>{if(model==="purchase.order.line"){assert(fields.includes("name"));return [line]}if(model==="purchase.order")return [order];return []}};
 const d=await readBillTransit(api,true);assert.deepEqual(d.productIndex,[{id:77,label:"[Q-SHORT] Generador",ratings:["1250 kVA","1125 kVA"]}]);assert.equal(d.rows[0].lines[0].productId,77);assert.equal(d.rows[0].value,30)
});
