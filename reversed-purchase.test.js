import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {reversedPurchase} from "./reversed-purchase.js";
const hash=a=>createHash("sha256").update(JSON.stringify(a)).digest("hex");
const proof=[hash([12,202455,6,"T",100,"USD"]),hash(["I","C",8,"R",1,2])];
const fields={company_id:[12],partner_id:[202455],amount_total:100,currency_id:[2,"USD"]};
const base={orders:[{...fields,id:6,name:"T",state:"purchase"}],po:[{id:9,order_id:[6],qty_received:0,qty_invoiced:0,product_qty:2}],moves:[{...fields,id:4,name:"I",move_type:"in_invoice",state:"posted"},{...fields,id:5,name:"C",move_type:"in_refund",reversed_entry_id:[4],state:"posted"}],bills:[{move_id:[4],purchase_line_id:[9]}]};
const pick={id:8,name:"R",state:"cancel"};
const check=(data=base,picks=[pick])=>reversedPurchase({searchRead:async()=>picks},data,proof);
test("only reviewed full reversal with cancelled receipt",async()=>{
 assert.deepEqual(await check(),{id:6,name:"T"});
 for(const picks of [[],[pick,pick],[{...pick,state:"assigned"}],[{...pick,id:99}]])assert.equal(await check(base,picks),null);
 for(const change of [d=>d.moves[1].amount_total=90,d=>d.moves[1].state="draft",d=>d.po[0].qty_received=1,d=>d.po[0].qty_invoiced=1,d=>d.moves.push({...d.moves[0],id:10,invoice_origin:"T"}),d=>d.orders[0].id=55]){
 const data=structuredClone(base);change(data);assert.equal(await check(data),null)
 }
 assert.equal(await reversedPurchase({searchRead:async()=>{throw Error()}},base,proof),null)
});
