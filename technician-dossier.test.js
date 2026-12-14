import test from "node:test";
import assert from "node:assert/strict";
import {technicianStatus} from "./technician-dossier.js";
const cert={providerId:1,evaluatedAt:"2026-01-01",expiresAt:"2027-01-01",competenciesCertified:["Servicio"]};
const check=(files=["cedula","rif"],civ=false,certs=[cert],active=true)=>technicianStatus({id:1,active},new Set(files),civ,certs,Date.parse("2026-06-01"));
test("Habilitación con o sin evidencias de trabajos",()=>{
  assert.equal(check().authorized,true);
  assert.deepEqual(check(["cedula","rif","trabajos"]),check());
});
test("Documentos obligatorios y CIV condicional",()=>{
  assert.deepEqual(check(["rif"]).missing,["Cédula de identidad"]);
  assert.deepEqual(check(["cedula"]).missing,["RIF"]);
  assert.deepEqual(check(undefined,true).missing,["CIV"]);
  assert.equal(check(undefined,null).authorized,false);
  assert.equal(check(["cedula","rif","civ"],true).authorized,true);
});
test("No se omiten vigencia, competencias ni actividad",()=>{
  for(const certs of [[],[{...cert,expiresAt:"2026-03-01"}],[{...cert,competenciesCertified:[]}]])
    assert.equal(check(undefined,false,certs).authorized,false);
  assert.equal(check(undefined,false,undefined,false).authorized,false);
});
