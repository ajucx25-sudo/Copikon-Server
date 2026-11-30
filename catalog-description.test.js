import test from "node:test";import assert from "node:assert/strict";import {catalogDescription} from "./inventory-comparison.js";
test("Odoo: preserva el texto ATS incluso cuando coincide con el título",()=>{
 const ats="ATS TRANSFER MODELO ATS-630 | RATING 630A | 120/220V 3PH | MARCA BAIFA";
 assert.equal(catalogDescription(ats,ats),ats);assert.equal(catalogDescription(false,ats),ats);
 assert.equal(catalogDescription("<p><br></p>",ats),ats);assert.equal(catalogDescription("Línea 1\nLínea 2","Nombre"),"Línea 1\nLínea 2");
 assert.equal(catalogDescription("  A |  B < 3  ","Título"),"A |  B < 3");assert.equal(catalogDescription(false,null),"");
});
