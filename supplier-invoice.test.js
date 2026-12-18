import test from "node:test";
import assert from "node:assert/strict";
import {supplierInvoice} from "./supplier-invoice.js";
const base={company_id:[12],partner_id:[202455],move_type:"in_invoice",state:"posted"};
test("commercial references stay distinct for a shared proforma",()=>{
 for(const code of ["BFCI111C1","BFCI111C10","BFCI111C11","AB-82/3"]){
  for(const space of [""," "])assert.equal(supplierInvoice({...base,ref:"PI 111 / Invoice No.:"+space+code}),code);
 }
});
test("no proforma, narrative, ambiguous, refund or other company",()=>{
 for(const ref of [false,"PI 111","notes","BFCI111C1 / BFCI111C10","INVOICE NO.: PI-123"])assert.equal(supplierInvoice({...base,ref}),null);
 for(const patch of [{state:"draft"},{move_type:"in_refund"},{company_id:[1]},{partner_id:[4]}])assert.equal(supplierInvoice({...base,ref:"BFCI111C1",...patch}),null);
});
