import test from "node:test";import assert from "node:assert/strict";import {catalogDescription} from "./inventory-comparison.js";
test("Descripción comercial: prioriza la ficha manual sobre el texto de ventas y la descripción breve",()=>{
 const p={descriptionManual:true,description:"Ficha manual",shortDescription:"Texto breve",name:"Equipo"};
 assert.equal(catalogDescription(p,"Ventas"),"Ficha manual");assert.equal(catalogDescription({...p,descriptionManual:false},"<p>Para&nbsp;respaldo</p><p>Serie A</p>"),"Para respaldo\nSerie A");
 assert.equal(catalogDescription({...p,descriptionManual:false},"Equipo"),"Texto breve");
 assert.equal(catalogDescription({description:"Texto interno sin procedencia comercial"},null),"");
});
