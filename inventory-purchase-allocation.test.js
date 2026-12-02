import test from "node:test";import assert from "node:assert/strict";
import {allocateInventoryPurchase as alloc} from "./inventory-purchase-allocation.js";
const row=(received,billedNet,state="purchase")=>alloc({ordered:10,state,received,billedNet});
test("Only confirmed POs; RFQs and cancelled documents do not enter inventory",()=>{
 for(const state of ["draft","sent","to approve","cancel"])assert.deepEqual(row(0,0,state),{included:false});
});
test("Posted vendor quantities are in transit only while unreceived",()=>{
 for(const [received,billed,transit,production] of [[0,0,0,10],[0,6,6,4],[2,6,4,4],[7,6,0,3],[10,10,0,0],[10,0,0,0]]){
   assert.deepEqual(row(received,billed),{included:true,transit,production});
   assert.equal(received+transit+production,10);
 }
});
test("Missing, contradictory and closed-order balances are not guessed",()=>{
 for(const b of [null,NaN,-1,12])assert.deepEqual(row(0,b),{included:true,production:null,transit:null});
 assert.deepEqual(row(2,6,"done"),{included:true,production:null,transit:4});
});
