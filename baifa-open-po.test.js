import test from "node:test";
import assert from "node:assert/strict";
import {reconcileBillTransit} from "./baifa-bill-transit.js";
const setup=()=>{const company_id=[12],partner_id=[202455],order={company_id,partner_id,state:"purchase",name:"QA-1",id:1,currency_id:[2,"USD"],amount_total:900};
 const po={company_id,id:11,order_id:[1],product_id:[8,"Equipo"],product_qty:10,qty_invoiced:0,qty_received:0,product_uom:[1,"U"],price_total:900};
 return {orders:[order],po:[po],moves:[],bills:[]}};
function invoice(d,n){d.moves.push({...d.orders[0],id:33,name:"BILL",invoice_origin:"QA-1",move_type:"in_invoice",state:"posted"});d.bills.push({id:40,move_id:[33],company_id:[12],product_id:[8],product_uom_id:[1],quantity:n,price_total:80*n,purchase_line_id:false})}
const calc=d=>reconcileBillTransit(d,true);
test("Sin factura usa el importe real de la línea; parcial al precio del pedido, no de la factura",()=>{const d=setup();assert.equal(calc(d).rows[0].value,900);invoice(d,4);let r=calc(d).rows[0];assert.equal(r.value,540);assert.equal(r.lines[0].qty,6);d.po[0].qty_received=5;assert.equal(calc(d).rows[0].value,450)});
test("No duplica pedido bloqueado ni factura completa sin enlace directo",()=>{const d=setup();invoice(d,10);d.orders.push({...d.orders[0],id:2,state:"done",name:"OLD"});d.po.push({...d.po[0],id:12,order_id:[2]});assert.deepEqual(calc(d).rows,[]);assert.deepEqual(calc(d).review,[])});
test("Ambigüedad, línea incompleta o cantidad Odoo no respaldada no aparecen como cero",()=>{for(const modify of [d=>{invoice(d,2);d.po.push({...d.po[0],id:12})},d=>{d.po[0].price_total=null},d=>{d.po[0].qty_invoiced=4}]){const d=setup();modify(d);assert.deepEqual(calc(d).rows,[]);assert.ok(calc(d).review.length)}});
