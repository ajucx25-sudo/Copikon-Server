// ============================================================
// Copikon Backend ligero — Express + Postgres
// ============================================================
// Modelo: una tabla `kv` con (key TEXT PRIMARY KEY, value JSONB).
// Cada colección (employees, projects, projectTasks, erpProducts, …)
// se guarda como un array JSON bajo su clave. La API expone CRUD
// genérico compatible con las rutas /api/... que ya usa el frontend.
// ============================================================

import express from "express";
import {schemaIG,registerIG,expireIG} from "./baifa-instagram-intake.js";
import {oauthSchema,registerIgOAuth} from "./baifa-instagram-oauth.js";
import compression from "compression";
import cors from "cors";
import pkg from "pg";
import * as odoo from "./odoo-client.js";
import { registerPlaybooksRoutes } from "./playbooks.js";
import { registerSalesDocumentRoutes, SALES_DOCUMENTS_PATH } from "./baifa-sales-documents.js";
import {workflowSchema,protectPipelineQuotes} from "./flash-quote-workflow.js";
import {registerDeviceCompat,compatPath,compatSchema} from "./device-compat.js";
import {registerCorrectiveCalendar} from "./corrective-calendar.js";
import {dossierPath,dossierSchema,registerDossiers,requiredProviders,guardedWork,statuses,dossierRights} from "./technician-dossier.js";
import {visibleLead,authorizeLeadWrite,manageLeads} from "./lead-access.js";
import { registerPricelistsRoutes } from "./pricelists.js";
import { registerPreventaRoutes } from "./preventa.js";
import { registerShipmentsRoutes } from "./shipments.js";
import { createSessions, safeUser, canAccessPath, verifyPassword, protectCredentials } from "./secure-access.js";
import {purchaseRouteGuard,scopedPurchaseOrders} from "./purchases-route-guard.js";
import { generalAccess, financeGuard, ownsNotice, daysToDate, noticeForBell } from "./general-collections-access.js";
import { isClientMutation, isClientResource, validateClientCreate, validateClientEdit } from "./client-edit-access.js";
import {collectionContext, requiresCollectionTransaction, runCollectionTransaction, isPricelistClientMutation} from "./client-collection-transactions.js";
import { isEquipmentMutation, isPosventaEquipmentPath, validateEquipmentEdit } from "./equipment-edit-access.js";
import {isLocationContactPath,planLocationContact} from "./posventa-location-contact.js";
import {registerWelcomes} from "./posventa-welcome.js";
import {registerReceivables,base as receivablesPath,assertNoGeneratorsPlan} from "./generators-receivables.js";
import {receiptSchema} from "./ar-installment-receipts.js";
import {registerPayables,payPrioritySchema} from "./generators-payables.js";
import {registerServiceExecution,executionPath,executionSchema,protectOrderParts} from "./service-execution.js";
import { registerBaifaClientSync, isBaifaSyncPath } from "./baifa-client-sync.js";
import { registerMonthlyClose } from "./baifa-monthly-close.js";
import {registerCommissionLedger} from "./sales-commission-route.js";
import {registerVisitMaps} from "./lead-visit-maps.js";
import { registerInventory, isInventoryPath } from "./generators-inventory.js";
import { registerInventory as registerBaifaInventory, createInventoryReader } from "./baifa-inventory.js";
import {registerProductFlow} from "./inventory-product-flow.js";
import {comparison,registerInventoryComparison} from "./inventory-comparison.js";
import {registerInventorySheet,gallerySchema} from "./inventory-sheet.js";
import {photoFromSync,photoFromEdit,withCatalogLock} from "./catalog-photo.js";
import {productAccess,productRead,productCollectionWrite} from "./product-access.js";
import { registerPosventaClientSync, POSVENTA_SYNC_POLICY } from "./posventa-client-sync.js";
import {soldParkRefresh} from "./sold-park-refresh.js";
import {applyApprovedWelcomesOnce,verifyWelcomeRelease} from "./welcome-backfill-once.js";
let releaseCheck="pending";
import {isEquipmentResource, isEquipmentDocumentResource, EQUIPMENT_DOCUMENT_KEYS, validateEquipmentDocuments} from "./equipment-reference-access.js";
import { randomBytes } from "node:crypto";
import XLSX from "xlsx";
import { createRequire } from "module";
const _require = createRequire(import.meta.url);

const { Pool } = pkg;

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("[copikon-server] DATABASE_URL no configurado. Render Postgres lo inyecta automáticamente.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL.includes("render.com") ? { rejectUnauthorized: false } : false,
  max: 5,
});

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at BIGINT NOT NULL
    );
  `);
  await pool.query(`CREATE TABLE IF NOT EXISTS secure_sessions (
    token_hash TEXT PRIMARY KEY, subject TEXT NOT NULL,
    credential_digest TEXT NOT NULL, expires_at BIGINT NOT NULL
  )`);
  await pool.query("DELETE FROM secure_sessions WHERE expires_at < $1", [Date.now()]);
  await pool.query(workflowSchema);
  await pool.query(oauthSchema);
  await pool.query(payPrioritySchema);
  await pool.query(receiptSchema);
  await pool.query(schemaIG);await expireIG(pool);setInterval(()=>expireIG(pool).catch(()=>console.error("[baifa-ig] Limpieza pendiente")),3600000).unref();
  await pool.query(compatSchema);
  await pool.query(dossierSchema);
  await pool.query(gallerySchema);
  await pool.query(executionSchema);
}

async function readCol(key) {
  const r = await (collectionContext.getStore() || pool).query("SELECT value FROM kv WHERE key = $1", [key]);
  if (!r.rows[0]) return [];
  const v = r.rows[0].value;
  return Array.isArray(v) ? v : [];
}

async function writeCol(key, arr) {
  if(key==="erpMaintenanceOrders"){
    const tx=collectionContext.getStore();if(!tx)throw Error("La escritura de órdenes necesita transacción.");
    protectOrderParts((await tx.query("SELECT order_id FROM generator_service_execution")).rows,await readCol(key),arr);
  }
  if(guardedWork.has(key)){
    const needed=requiredProviders(key,await readCol(key),arr,await readCol("employees"));
    if(needed.length){
      const states=await statuses(collectionContext.getStore()||pool,readCol);
      for(const id of needed){const state=states.find(s=>String(s.providerId)===id);
        if(!state?.authorized)throw Object.assign(Error("Técnico no autorizado para realizar trabajos. Revisa su habilitación en el directorio."),{status:409});
      }
    }
  }
  if(key==="erpLeads"){
    if(!collectionContext.getStore())throw Error("La escritura de pipeline necesita transacción.");
    protectPipelineQuotes(await readCol(key),arr);
  }
  if (String(key).startsWith("baifa.sales.")) {
    throw Object.assign(new Error("Los documentos de ventas son inmutables; utiliza sus rutas protegidas."), { status: 403 });
  }
  if ((["erpClients","erpClientEquipment"].includes(key) || EQUIPMENT_DOCUMENT_KEYS.has(key)) && !collectionContext.getStore()) {
    throw Error("Escritura de clientes/equipos fuera de una transacción protegida.");
  }
  if (EQUIPMENT_DOCUMENT_KEYS.has(key)) {
    validateEquipmentDocuments(arr, await readCol(key), await readCol("erpClientEquipment"));
  }
  if (key === "erpClientEquipment") {
    const old = await readCol(key);
    const clients = new Set((await readCol("erpClients")).map(c => Number(c.id)));
    const oldById = new Map(old.map(e => [String(e.id),e]));
    for (const equipment of arr) {
      const previous = oldById.get(String(equipment.id));
      if (equipment.clientId != null && (!previous || Number(previous.clientId) !== Number(equipment.clientId)) &&
          !clients.has(Number(equipment.clientId))) throw Error("El cliente asignado al equipo no existe.");
    }
  }
  if ((key === "employees" || key === "salesPartners") && Array.isArray(arr)) arr = await protectCredentials(arr);
  await (collectionContext.getStore() || pool).query(
    `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, JSON.stringify(arr ?? []), Date.now()]
  );
}

// Mapa de rutas REST → key en la tabla kv
const ROUTES = {
  "/api/employees": "employees",
  "/api/projects": "projects",
  "/api/project-tasks": "projectTasks",
  "/api/copikon-gen-activities": "copikonGenActivities",
  "/api/erp/clients": "erpClients",
  "/api/erp/suppliers": "erpSuppliers",
  "/api/erp/products": "erpProducts",
  "/api/erp/quotes": "erpQuotes",
  "/api/erp/invoices": "erpInvoices",
  "/api/erp/purchase-orders": "erpPurchaseOrders",
  "/api/erp/service-orders": "erpServiceOrders",
  "/api/erp/dispatches": "erpDispatches",
  "/api/erp/visits": "erpVisits",
  "/api/erp/contracts": "erpContracts",
  "/api/erp/leads": "erpLeads",
  "/api/erp/reservations": "erpReservations",
  "/api/salary-bands": "salaryBands",
  "/api/erp/price-bands": "priceBands",
  "/api/erp/rental-contracts": "erpRentalContracts",
  "/api/erp/rental-payments": "erpRentalPayments",
  "/api/erp/rental-maintenance": "erpRentalMaintenance",
  "/api/erp/rental-invoices": "erpRentalInvoices",
  "/api/erp/maintenance-orders": "erpMaintenanceOrders",
  "/api/erp/maintenance-plans": "erpMaintenancePlans",
  "/api/erp/maintenance-contracts": "erpMaintenanceContracts",
  // Contratos de servicio Generators v2 (multi-equipo mixto: venta+externo+alquiler)
  "/api/erp/service-contracts": "erpServiceContracts",
  "/api/erp/service-package-templates": "erpServicePackageTemplates",
  // Certificación de técnicos externos (plantillas de checklist + certificaciones aplicadas)
  "/api/technical-certification-templates": "technicalCertificationTemplates",
  "/api/technical-certifications": "technicalCertifications",
  // Embajadores de marca BAIFA (empresas y personas naturales que representan Copikon Generators)
  "/api/brand-ambassadors": "brandAmbassadors",
  "/api/brand-ambassador-certification-templates": "brandAmbassadorCertificationTemplates",
  "/api/brand-ambassador-certifications": "brandAmbassadorCertifications",
  "/api/erp/client-equipment": "erpClientEquipment",
  "/api/erp/external-equipment": "erpExternalEquipment",
  "/api/erp/rental-equipment": "erpRentalEquipment",
  "/api/erp/supplier-bills": "erpSupplierBills",
  "/api/erp/operating-expenses": "erpOperatingExpenses",
  "/api/erp/suppliers": "erpSuppliers",
  "/api/maintenance-packages": "maintenancePackages",
  "/api/extra-services": "extraServices",
  "/api/service-packages": "servicePackages",
  "/api/technical-providers": "technicalProviders",
  "/api/erp/sales-invoices": "erpSalesInvoices",
  "/api/sales-partners": "salesPartners",
  // CPK Logística v37 (nuevo módulo)
  "/api/logistica/shipments": "logisticaShipments",
  "/api/logistica/imports": "logisticaImports",
  "/api/logistica/carriers": "logisticaCarriers",
  // WMS v53 (módulo principal transversal)
  "/api/wms/locations": "wmsLocations",
  "/api/wms/receipts": "wmsReceipts",
  "/api/wms/picks": "wmsPicks",
  "/api/wms/cycle-counts": "wmsCycleCounts",
  "/api/wms/packings": "wmsPackings",
  "/api/wms/dispatches": "wmsDispatches",
  // Infraestructura y Mantenimiento Corporativo v1
  "/api/erp/infra-assets": "infraAssets",
  "/api/erp/infra-maintenance-plans": "infraMaintenancePlans",
  "/api/erp/infra-maintenance-orders": "infraMaintenanceOrders",
  "/api/erp/infra-incidents": "infraIncidents",
  "/api/erp/infra-transfers": "infraTransfers",
  "/api/erp/infra-components": "infraComponents",
  "/api/erp/infra-component-movements": "infraComponentMovements",
  // Requerimientos especiales (Operaciones) - solicitudes ad-hoc entre unidades
  "/api/erp/special-requirements": "specialRequirements",
  // Pre-Leads (carga masiva antes de convertir a lead)
  "/api/erp/pre-leads": "preLeads",
  // Notificaciones in-app y reportes semanales de bitácora
  "/api/bitacora-reports": "bitacoraReports",
  // Lista de precios BAIFA (Generators) - CRUD + endpoint público para website
  // (settings es un singleton, se maneja con handlers explícitos más abajo)
  "/api/generators/price-list-items": "generatorsPriceListItems",
};

const STATIC_KEYS = ["departments", "announcements", "jobDescriptions", "processMaps", "courses"];

const app = express();
app.use(compression({ level: 6, threshold: 1024 })); // gzip — reduce respuestas JSON ~70%
const allowedOrigins = new Set([
  "https://copikon-intranet.pplx.app",
  "https://www.perplexity.ai",
  ...(process.env.COPIKON_ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean),
]);
app.use(cors({
  origin: (origin, done) => done(null, !!origin && allowedOrigins.has(origin)),
  credentials: false,
}));
const legacyJsonParser = express.json({ limit: "150mb" });
registerIG(app,{pool,authenticate:req=>sessions.authenticate(req)});
registerIgOAuth(app,{pool,authenticate:req=>sessions.authenticate(req)});
// Document uploads authenticate before their smaller, route-specific JSON parser.
app.use((req, res, next) => req.path.toLowerCase()===receivablesPath||[executionPath,receivablesPath,SALES_DOCUMENTS_PATH,compatPath,dossierPath].some(p=>req.path.toLowerCase().startsWith(p+"/"))
  ? next() : legacyJsonParser(req, res, next));

const wrap = (fn) => (req, res) =>
  Promise.resolve(productCollectionWrite(req.path,req.method)
    ? runCollectionTransaction(pool,req,res,fn,true) : requiresCollectionTransaction(req.path, req.method)
    ? runCollectionTransaction(pool, req, res, fn) : fn(req, res)).catch((err) => {
    console.error("[handler]", err);
    const status = Number(err?.status);
    res.status(status >= 400 && status < 600 ? status : 500).json({
      message: status >= 400 && status < 500 ? err?.message : "internal",
      ...(status >= 400 && status < 500 ? { error: err?.message } : {}),
    });
  });

const sessions = createSessions(pool, readCol, buildPartnerUser);
registerCommissionLedger(app,{sessions,odoo,wrap});
registerVisitMaps(app,{sessions,wrap});
app.use(purchaseRouteGuard(sessions));
app.use("/api/admin/finanzas", financeGuard(sessions));
app.use("/api/notifications", wrap(async (req,res,next) => {
  res.set("Cache-Control","private, no-store");
  const user = await sessions.authenticate(req);
  if(!user) return res.status(401).json({message:"Inicia sesión."});
  const path=req.path.replace(/\/$/, "");
  if(["GET","HEAD"].includes(req.method)){
    const mine=(await readCol("notifications")).filter(n=>ownsNotice(user,n)).map(n=>noticeForBell(user,n));
    if(!path)return res.json(mine);
    const n=mine.find(n=>"/"+n.id===path);
    return n?res.json(n):res.sendStatus(404);
  }
  if(req.method==="POST" && (path==="/read-all" || /^\/[^/]+\/read$/.test(path))){
    const result=await withNoticeLock(async()=>{
    const all=await readCol("notifications");
    const mine=all.filter(n=>ownsNotice(user,n) && (path==="/read-all" || "/"+n.id+"/read"===path));
    if(!mine.length && path!=="/read-all")return null;
    const unread=mine.filter(n=>!n.readAt);
    for(const n of unread)n.readAt=new Date().toISOString();
    if(unread.length)await writeCol("notifications",all);
    return path==="/read-all"?{ok:true,updated:unread.length}:mine[0];
    });
    return result?res.json(result):res.sendStatus(404);
  }
  return res.sendStatus(405);
}));
registerReceivables(app,{sessions,odoo,readCol,writeCol,wrap,pool:{connect:()=>pool.connect(),query:(...args)=>(collectionContext.getStore()||pool).query(...args)}});
registerPayables(app,{sessions,odoo,wrap,pool});
registerServiceExecution(app,{sessions,odoo,pool:{query:(sql,...args)=>{const tx=collectionContext.getStore();if(!tx&&/^\s*(insert|update|delete)\b/i.test(sql))throw Error("La escritura del parte necesita transacción.");return (tx||pool).query(sql,...args)}},readCol,wrap});
app.use(productAccess(sessions));
registerCorrectiveCalendar(app,{sessions,readCol});
registerDossiers(app,{pool,sessions,readCol});
app.use((req,res,next)=>{
  if(["GET","HEAD","OPTIONS"].includes(req.method)||!Object.entries(ROUTES).some(([route,key])=>guardedWork.has(key)&&(req.path.toLowerCase()===route||req.path.toLowerCase().startsWith(route+"/"))))return next();
  sessions.authenticate(req).then(async u=>{
    if(!u)return res.status(401).json({message:"Inicia sesión."});
    // Leads have their own seller / assigned field technician policy.
    const rights=dossierRights(u,await readCol("departments"));
    if(!/^\/api\/erp\/leads(?:\/|$)/i.test(req.path)&&!(req.path.toLowerCase().includes("/infra-")?rights.infra:rights.generators))return res.status(403).json({message:"Sin permiso para gestionar estos trabajos."});
    next();
  }).catch(()=>res.status(503).json({message:"No se pudo verificar el acceso."}));
});
app.use(["/api/technical-providers","/api/technical-certifications","/api/technical-certification-templates"],(req,res,next)=>{
  if(req.method==="OPTIONS")return next();
  Promise.resolve().then(async()=>{
    const u=await sessions.authenticate(req);
    if(!u)return res.status(401).json({message:"Inicia sesión."});
    const rights=dossierRights(u,await readCol("departments"));res.set("Cache-Control","private, no-store");
    if(["GET","HEAD"].includes(req.method)){
      if(!rights.status)return res.status(403).json({message:"Sin permiso para consultar el directorio."});
      if(!rights.manager&&req.baseUrl.toLowerCase().includes("providers")){
        const send=res.json.bind(res),summary=p=>Object.fromEntries(["id","name","companyName","type","affiliation","region","specialties","active","city","yearsExperience"].filter(k=>Object.hasOwn(p,k)).map(k=>[k,p[k]]));res.json=body=>send(res.statusCode>=400?body:Array.isArray(body)?body.map(summary):summary(body));
      }
      return next();
    }
    if(!rights.manager)return res.status(403).json({message:"Se requiere CEO o coordinación de Generators."});
    if(req.baseUrl.toLowerCase().includes("providers") && (["POST","PUT"].includes(req.method) || Object.hasOwn(req.body || {},"affiliation")) && !["baifa","externo"].includes(req.body?.affiliation))return res.status(400).json({message:"Selecciona una vinculación válida: interno BAIFA o externo."});
    if(req.baseUrl.toLowerCase().includes("templates"))return next();
    if(req.method==="DELETE"||req.body?.id!=null||req.baseUrl.toLowerCase().replace(/\/$/,"").endsWith("certifications")&&req.method!=="POST")return res.status(409).json({message:"Se conserva la identidad y el historial. Inactiva el técnico o emite una nueva certificación."});
    if(req.baseUrl.toLowerCase().includes("certifications")&&(!req.body?.providerId||!(await readCol("technicalProviders")).some(p=>p.id===req.body.providerId)||!Array.isArray(req.body.answers)||!req.body.answers.length||!Array.isArray(req.body.competenciesCertified)||!Number.isFinite(req.body.globalScore)||!(Date.parse(req.body.expiresAt)>Date.parse(req.body.evaluatedAt))))return res.status(400).json({message:"Evaluación o vigencia del certificado inválida."});
    next();
  }).catch(()=>res.status(503).json({message:"No se pudo verificar la autorización."}));
});
registerDeviceCompat(app,{pool,sessions,readCol});
const readBaifaInventory = createInventoryReader(odoo);
registerSalesDocumentRoutes(app, { sessions, pool, readCol, readInventory: readBaifaInventory });
// Require a server-issued session before the exposed legacy families and the
// new Generators modules. Public BAIFA and token-scoped ally portals stay public.
app.use((req, res, next) => {
  const path = req.path.toLowerCase();
  const clientMutation = isClientMutation(path, req.method);
  const equipmentMutation = isEquipmentMutation(path, req.method);
  const posventaEquipment = isPosventaEquipmentPath(path);
  const equipmentRead = isEquipmentResource(path) && ["GET","HEAD"].includes(req.method);
  const equipmentDocument = isEquipmentDocumentResource(path);
  const equipmentCreate = /^\/api\/erp\/client-equipment(?:\/|$)/.test(path) && req.method === "POST";
  const protectedPath = isInventoryPath(path) || equipmentRead || equipmentDocument || isPricelistClientMutation(path, req.method) || isClientResource(path) || equipmentCreate || isBaifaSyncPath(path) || clientMutation || equipmentMutation || posventaEquipment || /^\/api\/(?:logistica|employees|sales-partners|admin\/(?:users|sales-partners|providers|technical-providers)|sync)(?:\/|$)/.test(path) ||
    /^\/api\/erp\/(?:pre-leads|leads|sale-orders\/from-lead)(?:\/|$)/.test(path) || /^\/api\/sales\/dashboard-summary\/?$/.test(path) ||
    /^\/api\/generators\/(?:shipments|seller-catalog|price-list-settings|price-list-items)(?:\/|$)/.test(path) ||
    /^\/api\/auth\/(?:me|change-password|logout)$/.test(path);
  if (!protectedPath) return next();
  res.setHeader("Cache-Control", "no-store");
  sessions.authenticate(req).then(user => {
    if (!user) return res.status(401).json({ message: "Sesión vencida o no válida. Inicia sesión de nuevo." });
    if(/^\/api\/sales\/dashboard-summary\/?$/.test(path)&&!manageLeads(user))return res.status(403).json({message:"Sin permiso para el resumen general de ventas."});
    if (!canAccessPath(user, path, req.method)) return res.status(403).json({ message: "No tienes permisos para esta operación." });
    if (equipmentDocument && ["POST","PATCH","PUT"].includes(req.method)) {
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
          Object.keys(req.body).some(key => ["__proto__","constructor","prototype"].includes(key) ||
            (["PATCH","PUT"].includes(req.method) && key === "id"))) {
        return res.status(400).json({message:"Datos del documento inválidos."});
      }
    }
    if (clientMutation && ["PATCH", "PUT"].includes(req.method)) {
      const { patch, error } = validateClientEdit(req.body);
      if (error) return res.status(400).json({ message: error });
      req.body = patch;
    }
    if (isClientResource(path) && req.method === "POST") {
      const {patch,error} = validateClientCreate(req.body);
      if (error) return res.status(400).json({message:error});
      req.body = patch;
    }
    if ((equipmentMutation || posventaEquipment) && !isLocationContactPath(path) && ["PATCH","PUT"].includes(req.method)) {
      const {patch,error} = validateEquipmentEdit(req.body, equipmentMutation);
      if (error) return res.status(400).json({message:error});
      req.body = patch;
    }
    req.verifiedUser = user;
    if (/^\/api\/(?:employees|admin\/users|auth)(?:\/|$)/.test(path)) {
      const send = res.json.bind(res);
      res.json = body => send(Array.isArray(body) ? body.map(safeUser) : safeUser(body));
    }
    next();
  }).catch(error => {
    console.error("[session verification failed]", error?.code || "internal");
    res.status(503).json({ message: "No se pudo verificar la sesión. Intenta nuevamente." });
  });
});

registerBaifaClientSync(app, {odoo, readCol, pool, wrap});
registerMonthlyClose(app, {odoo, wrap});
registerInventory(app, {odoo, wrap});
registerBaifaInventory(app, {odoo, wrap, readInventory: readBaifaInventory});
async function readShipmentArrivals(){
 const result=await pool.query("SELECT value->'items' AS items FROM kv WHERE key = $1",["generatorsShipments"]);
 return result.rows[0]?.items;
}
registerProductFlow(app,{odoo,wrap,readCol,readInventory:readBaifaInventory,readShipmentArrivals});
registerInventoryComparison(app,{odoo,readCol,pool,readInventory:readBaifaInventory,readShipmentArrivals});
registerInventorySheet(app,{readCol,pool,inInventory:async code=>(await comparison({odoo,readCol,readInventory:readBaifaInventory})).rows.find(r=>r.code===code)});
const soldPark=soldParkRefresh({pool,odoo,readCol,writeCol});
registerPosventaClientSync(app,{sync:soldPark.sync});
registerWelcomes(app,{readCol,writeCol,wrap});

app.patch("/api/generators/posventa/equipment/:id/location-contact",wrap(async(req,res)=>{
  const eq=await readCol("erpClientEquipment"),clients=await readCol("erpClients");
  const plan=planLocationContact(req.body,eq,clients,req.params.id);
  if(plan.status!==200)return res.status(plan.status).json({message:plan.message});
  const {result}=plan;
  if(Object.hasOwn(result,"location"))await writeCol("erpClientEquipment",eq.map(r=>r.id===result.equipmentId?{...r,location:result.location}:r));
  if(Object.hasOwn(result,"contact"))await writeCol("erpClients",clients.map(c=>c.id===result.clientId?{...c,contact:result.contact}:c));
  res.json(result);
}));
app.patch("/api/generators/posventa/equipment/:id", wrap(async (req,res) => {
  const rows = await readCol("erpClientEquipment");
  const index = rows.findIndex(row => String(row.id) === req.params.id);
  if (index === -1) return res.status(404).json({message:"Equipo no encontrado."});
  if (rows[index].active === false || ["externo","alquiler"].includes(rows[index].source)) {
    return res.status(403).json({message:"Solo se pueden editar equipos activos vendidos por Copikon."});
  }
  rows[index] = {...rows[index],...req.body};
  await writeCol("erpClientEquipment",rows);
  res.json(rows[index]);
}));

// ───── Salud ────────────────────────────────────────────────
app.get("/api/health", wrap(async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true, time: Date.now(), version: "1.1", db: "postgres",
    releaseCheck,
    posventaClientSyncPolicy: POSVENTA_SYNC_POLICY,
    revision: /^[a-f0-9]{40}$/i.test(process.env.RENDER_GIT_COMMIT || "") ? process.env.RENDER_GIT_COMMIT : undefined,
  });
}));

// ───── Login simple (sin hash) ──────────────────────────────
// Construye user shape para partner externo
function buildPartnerUser(p) {
  return {
    id: `p-${p.id}`,
    salesPartnerId: p.id,
    username: p.username || "",
    firstName: p.firstName || "",
    lastName: p.lastName || "",
    email: p.email || "",
    phone: p.phone || "",
    cedula: p.cedula || "",
    position: "Partner Externo",
    company: p.company || "",
    region: p.region || "",
    level: "partner_externo",
    role: "partner_externo",
    isPartner: true,
    tier: p.tier || "bronze",
    commissionPct: Number(p.commissionPct) || 0,
    monthlyGoalUsd: Number(p.monthlyGoalUsd) || 0,
    annualGoalUsd: Number(p.annualGoalUsd) || 0,
    canAccessGeneralMenu: false,
    moduleAccess: ["generators-ventas", "modo-campo", "mi-portal"],
    menuAccess: ["dashboard", "leads", "rutas", "catalogo", "mi_perfil"],
    status: p.status || "active",
  };
}

app.post("/api/auth/login", wrap(async (req, res) => {
  const { username, password } = req.body || {};
  res.setHeader("Cache-Control", "no-store");
  if (typeof username !== "string" || !username.trim() || typeof password !== "string" || !password) {
    return res.status(401).json({ message: "Credenciales inválidas" });
  }
  const employees = await readCol("employees");
  const emp = employees.find(e => e && e.username === username);
  if (emp && await verifyPassword(password, emp.password)) {
    if (["inactive", "disabled", "inactivo"].includes(emp.status) || [false, 0, "false"].includes(emp.canLogin)) return res.status(403).json({ message: "Acceso desactivado." });
    return res.json({ token: await sessions.issue(emp), user: safeUser(emp) });
  }
  // Buscar en partners externos
  const partners = await readCol("salesPartners").catch(() => []);
  const p = (Array.isArray(partners) ? partners : []).find(
    (x) => x && x.username && String(x.username) === String(username)
  );
  if (p && await verifyPassword(password, p.password)) {
    if (p.canLogin === false || p.canLogin === 0 || p.canLogin === "false") {
      return res.status(403).json({ message: "Acceso desactivado. Contacta al administrador." });
    }
    if (p.status === "inactive") {
      return res.status(403).json({ message: "Partner inactivo." });
    }
    return res.json({ token: await sessions.issue(p, true), user: buildPartnerUser(p) });
  }
  return res.status(401).json({ message: "Credenciales inválidas" });
}));

app.get("/api/auth/me", wrap(async (req, res) => {
  return res.json(req.verifiedUser);
}));

app.post("/api/auth/logout", wrap(async (req, res) => {
  await sessions.revoke(req);
  res.json({ ok: true });
}));

// ───── Cambio de contraseña (usuario autenticado) ───────────
app.post("/api/auth/change-password", wrap(async (req, res) => {
  const auth = req.headers.authorization || "";
  const token = auth.replace(/^Bearer\s+/, "");
  const m = token.match(/^srv-(\d+)-/);
  if (!m) return res.status(401).json({ message: "Unauthorized" });
  const id = Number(m[1]);
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ error: "La nueva contraseña debe tener al menos 6 caracteres" });
  }
  const employees = await readCol("employees");
  const idx = employees.findIndex((e) => Number(e.id) === id);
  if (idx < 0) return res.status(401).json({ error: "Usuario no encontrado" });
  const emp = employees[idx];
  if (!await verifyPassword(currentPassword, emp.password)) {
    return res.status(400).json({ error: "La contraseña actual es incorrecta" });
  }
  if (String(newPassword) === String(currentPassword)) {
    return res.status(400).json({ error: "La nueva contraseña debe ser distinta a la actual" });
  }
  employees[idx] = { ...emp, password: String(newPassword), mustChangePassword: 0 };
  await writeCol("employees", employees);
  return res.json({ ok: true, user: safeUser(employees[idx]) });
}));

// ───── Statics (read-only) ──────────────────────────────────
for (const key of STATIC_KEYS) {
  const route = `/api/${key.replace(/([A-Z])/g, "-$1").toLowerCase()}`;
  app.get(route, wrap(async (_req, res) => res.json(await readCol(key))));
}

// ───── Migración: subir snapshot de IndexedDB del cliente ──
app.post("/api/sync/migrate", wrap(async (req, res) => {
  const { snapshot, mode = "merge" } = req.body || {};
  if (!snapshot || typeof snapshot !== "object") {
    return res.status(400).json({ message: "snapshot inválido" });
  }
  const results = {};
  for (const [key, arr] of Object.entries(snapshot)) {
    if(["notifications","generalAlertScanDay"].includes(key))continue;
    if(["technicalProviders","technicalCertifications","technicalCertificationTemplates","departments"].includes(key)||guardedWork.has(key))continue;
    if (!Array.isArray(arr)) continue;
    if (["erpClients","erpClientEquipment","erpLeads"].includes(key) || key.startsWith("baifaClientSync") || key.startsWith("baifa.sales.")) {
      results[key] = {skipped:true, reason:"Colección protegida: usar sus formularios o la sincronización dedicada."};
      continue;
    }
    if (mode === "replace") {
      await writeCol(key, arr);
      results[key] = { mode: "replace", count: arr.length };
    } else {
      const existing = await readCol(key);
      const byId = new Map(existing.map((it) => [String(it?.id ?? ""), it]));
      for (const it of arr) {
        if (it && it.id != null) byId.set(String(it.id), it);
      }
      const merged = [
        ...byId.values(),
        ...arr.filter((it) => it && it.id == null),
      ];
      await writeCol(key, merged);
      results[key] = { mode: "merge", incoming: arr.length, final: merged.length };
    }
  }
  return res.json({ ok: true, results });
}));

// ───── Seed inicial ─────────────────────────────────────────
app.post("/api/sync/seed", wrap(async (req, res) => {
  const { seed } = req.body || {};
  if (!seed || typeof seed !== "object") {
    return res.status(400).json({ message: "seed inválido" });
  }
  const written = {};
  for (const [key, arr] of Object.entries(seed)) {
    if(["notifications","generalAlertScanDay"].includes(key))continue;
    if(["technicalProviders","technicalCertifications","technicalCertificationTemplates","departments"].includes(key)||guardedWork.has(key))continue;
    if (!Array.isArray(arr)) continue;
    if (["erpClients","erpClientEquipment","erpLeads"].includes(key) || key.startsWith("baifaClientSync")) continue;
    const existing = await readCol(key);
    if (existing.length === 0) {
      await writeCol(key, arr);
      written[key] = arr.length;
    }
  }
  return res.json({ ok: true, written });
}));

// ───── Rutas ESPECIALES (deben ir ANTES del CRUD genérico) ─
// Si se registran después del loop, /api/salary-bands/by-employee
// es atrapado por el handler PUT /api/salary-bands/:id genérico
// (Express casa la primera ruta registrada) → :id = "by-employee"
// → Number(NaN) → 404. Por eso este bloque va aquí.

// PUT /api/salary-bands/by-employee — upsert por employeeId
app.put("/api/salary-bands/by-employee", wrap(async (req, res) => {
  const body = req.body || {};
  const empId = Number(body.employeeId);
  if (!empId) return res.status(400).json({ message: "employeeId requerido" });
  const items = await readCol("salaryBands");
  const idx = items.findIndex((b) => Number(b.employeeId) === empId);
  const stamped = { ...body, updatedAt: new Date().toISOString() };
  if (idx >= 0) {
    items[idx] = { ...items[idx], ...stamped };
    await writeCol("salaryBands", items);
    return res.json(items[idx]);
  }
  const nextId = items.reduce((m, it) => Math.max(m, Number(it?.id) || 0), 0) + 1;
  const created = { ...stamped, id: nextId };
  items.push(created);
  await writeCol("salaryBands", items);
  return res.status(201).json(created);
}));

// ───── Tarifario de Alquiler (singleton key-value) ─────────
// Guarda un objeto (no array) en kv bajo la clave 'rentalTariff'
async function readSingleton(key) {
  const r = await pool.query("SELECT value FROM kv WHERE key = $1", [key]);
  if (!r.rows[0]) return null;
  return r.rows[0].value;
}
async function writeSingleton(key, obj) {
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, JSON.stringify(obj ?? {}), Date.now()]
  );
}

const DEFAULT_RENTAL_TARIFF = {
  pricePerKvaPerDay: 1.5,
  weeklyDiscountPct: 10,
  monthlyDiscountPct: 25,
  lightTowerPricePerDay: 45,
  transportFlatFee: 50,
  transportPerKm: 0.8,
  fuelPricePerLiter: 1.2,
  fuelDefaultMode: "dry",
  operatorPerDay: 60,
  depositPctOfMonthly: 50,
  currency: "USD",
  notes: "",
};

app.get("/api/erp/rental-tariff", wrap(async (_req, res) => {
  const t = await readSingleton("rentalTariff");
  res.json(t && typeof t === "object" && !Array.isArray(t) ? t : DEFAULT_RENTAL_TARIFF);
}));

app.put("/api/erp/rental-tariff", wrap(async (req, res) => {
  const body = req.body || {};
  const merged = { ...DEFAULT_RENTAL_TARIFF, ...body, updatedAt: new Date().toISOString() };
  await writeSingleton("rentalTariff", merged);
  res.json(merged);
}));

// ───── Banda "Comisión Generators" (singleton) ──────────────────────
// Tabla Única de tramos que aplica ADITIVAMENTE a los gerentes de otras
// unidades (Tiendas, USA, Distribución, etc.) sobre ventas de Copikon Generators.
// Se guarda como singleton bajo la clave 'salary:generators-band'.
//
// Estructura:
//   { tramos: [{ minVenta, maxVenta, porcentaje }, ...],
//     notas: string,
//     updatedAt: ISO }
const DEFAULT_GENERATORS_BAND = {
  tramos: [],
  notas: "",
};

app.get("/api/salary/generators-band", wrap(async (_req, res) => {
  const b = await readSingleton("salary:generators-band");
  res.json(b && typeof b === "object" && !Array.isArray(b) ? b : DEFAULT_GENERATORS_BAND);
}));

app.put("/api/salary/generators-band", wrap(async (req, res) => {
  const body = req.body || {};
  const tramos = Array.isArray(body.tramos) ? body.tramos : [];
  // Sanitizar tramos
  const cleanTramos = tramos.map((t) => ({
    minVenta: Number(t.minVenta) || 0,
    maxVenta: t.maxVenta === null || t.maxVenta === undefined || t.maxVenta === "" ? null : Number(t.maxVenta),
    porcentaje: Number(t.porcentaje) || 0,
  }));
  const merged = {
    tramos: cleanTramos,
    notas: typeof body.notas === "string" ? body.notas : "",
    updatedAt: new Date().toISOString(),
  };
  await writeSingleton("salary:generators-band", merged);
  res.json(merged);
}));

// ───── Sanitizado GET sales-partners (oculta password) ─────────
function sanitizePartner(p) {
  if (!p || typeof p !== "object") return p;
  const out = { ...p };
  if (out.password != null) {
    out.hasPassword = true;
    delete out.password;
  } else {
    out.hasPassword = false;
  }
  return out;
}
app.get("/api/sales-partners", wrap(async (_req, res) => {
  const arr = await readCol("salesPartners").catch(() => []);
  res.json((Array.isArray(arr) ? arr : []).map(sanitizePartner));
}));
app.get("/api/sales-partners/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const arr = await readCol("salesPartners").catch(() => []);
  const it = (Array.isArray(arr) ? arr : []).find((x) => Number(x.id) === id);
  if (!it) return res.status(404).json({ message: "not found" });
  res.json(sanitizePartner(it));
}));

// ───── CRUD genérico por colección ──────────────────────────
for (const [route, key] of Object.entries(ROUTES)) {
  // Skip GET para sales-partners (ya manejado arriba con sanitización)
  if (route !== "/api/sales-partners") {
    app.get(route, wrap(async (req, res) => {const all=await readCol(key);res.json(key==="erpLeads"?all.filter(l=>visibleLead(req.verifiedUser,l)):key==="erpProducts"?all.map(p=>productRead(p,req.verifiedUser)):all);}));
  }

  if (route !== "/api/sales-partners") {
    // Regex :id(\d+) para que solo capture IDs numéricos y no colisione con subpaths como
    // /api/erp/products/sync-odoo, /api/erp/products/odoo-fields-inspect, etc.
    app.get(`${route}/:id(\\d+)`, wrap(async (req, res) => {
      const id = Number(req.params.id);
      const items = await readCol(key);
      const item = items.find((x) => Number(x.id) === id);
      if(key==="erpLeads"&&!visibleLead(req.verifiedUser,item))return res.status(404).json({message:"not found"});
      if (!item) return res.status(404).json({ message: "not found" });
      res.json(key==="erpProducts"?productRead(item,req.verifiedUser):item);
    }));
  }

  app.post(route, wrap(async (req, res) => {
    const items = await readCol(key);
    const body = req.body || {};
    if(key==="erpLeads")authorizeLeadWrite(req.verifiedUser,null,body,"POST");
    // Anti-duplicado: si el body trae un id que ya existe, devolver el existente
    // (idempotencia para retries/clicks múltiples). Aplica a TODAS las rutas /api/...
    if (body.id != null) {
      const existing = items.find((it) => Number(it?.id) === Number(body.id));
      if (existing) {
        return res.status(200).json(existing);
      }
    }
    // Anti-duplicado específico para clientes ERP: si viene convertedFromLeadId,
    // y ya existe un cliente con ese leadId, devolver el existente (no crear copia).
    if (key === "erpClients" && body.convertedFromLeadId != null) {
      const existing = items.find((it) => Number(it?.convertedFromLeadId) === Number(body.convertedFromLeadId));
      if (existing) {
        return res.status(200).json(existing);
      }
    }
    const historicalMax=key==="technicalProviders"?(await readCol("technicalCertifications")).reduce((m,c)=>Math.max(m,Number(c.providerId)||0),0):0;
    const nextId = items.reduce((m, it) => Math.max(m, Number(it?.id) || 0), historicalMax) + 1;
    const created = { ...body, id: body.id ?? nextId };
    if(key==="erpProducts")Object.assign(created,photoFromEdit(null,body));
    items.push(created);
    await writeCol(key, items);
    res.status(201).json(created);
  }));

  // Matcher tolerante a IDs numéricos y string (ej. "baifa-1787259478849-000")
  const matchId = (x, rawId) => {
    if (x?.id == null) return false;
    if (String(x.id) === String(rawId)) return true;
    const nx = Number(x.id);
    const nr = Number(rawId);
    return Number.isFinite(nx) && Number.isFinite(nr) && nx === nr;
  };

  app.patch(`${route}/:id`, wrap(async (req, res) => {
    const rawId = req.params.id;
    const items = await readCol(key);
    const idx = items.findIndex((x) => matchId(x, rawId));
    if (idx < 0) return res.status(404).json({ message: "not found" });
    if(key==="erpLeads")authorizeLeadWrite(req.verifiedUser,items[idx],req.body,"PATCH");
    items[idx] = { ...items[idx], ...(req.body || {}), ...(key==="erpProducts"?photoFromEdit(items[idx],req.body||{}):{}) };
    await writeCol(key, items);
    res.json(key==="erpProducts"?productRead(items[idx],req.verifiedUser):items[idx]);
  }));

  app.put(`${route}/:id`, wrap(async (req, res) => {
    const rawId = req.params.id;
    const items = await readCol(key);
    const idx = items.findIndex((x) => matchId(x, rawId));
    if (idx < 0) return res.status(404).json({ message: "not found" });
    const preservedId = items[idx].id; // preservar id string tal cual
    if(key==="erpLeads")authorizeLeadWrite(req.verifiedUser,items[idx],req.body,"PUT");
    items[idx] = { ...items[idx], ...(req.body || {}), ...(key==="erpProducts"?photoFromEdit(items[idx],req.body||{}):{}), id: preservedId };
    await writeCol(key, items);
    res.json(items[idx]);
  }));

  app.delete(`${route}/:id`, wrap(async (req, res) => {
    const rawId = req.params.id;
    const items = await readCol(key);
    const idx = items.findIndex((x) => matchId(x, rawId));
    if (idx < 0) return res.status(404).json({ message: "not found" });
    const [removed] = items.splice(idx, 1);
    if(key==="erpLeads")authorizeLeadWrite(req.verifiedUser,removed,null,"DELETE");
    await writeCol(key, items);
    res.json(removed);
  }));
}

// ───── Otras rutas especiales ───────────────────────────────

// GET /api/admin/users — lista de empleados con permisos formateada
app.get("/api/admin/users", wrap(async (_req, res) => {
  const employees = await readCol("employees");
  const departments = await readCol("departments");
  const parseArr = (v) => {
    if (Array.isArray(v)) return v;
    if (typeof v === "string") {
      try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
    }
    return [];
  };
  const out = employees.map((emp) => {
    const dept = departments.find((d) => Number(d.id) === Number(emp.departmentId));
    return {
      id: emp.id,
      firstName: emp.firstName,
      lastName: emp.lastName,
      position: emp.position,
      department: dept?.shortName ?? dept?.name ?? "—",
      departmentId: emp.departmentId,
      cedula: emp.cedula,
      email: emp.email,
      phone: emp.phone,
      level: emp.level,
      username: emp.username || "",
      hasPassword: !!emp.password,
      mustChangePassword: !!emp.mustChangePassword,
      canAccessGeneralMenu: !!emp.canAccessGeneralMenu,
      moduleAccess: parseArr(emp.moduleAccess),
      menuAccess: parseArr(emp.menuAccess),
      status: emp.status,
    };
  });
  res.json(out);
}));

// GET /api/erp/products/:id/serials — stub: devuelve arreglo (vacío por ahora)
app.get("/api/erp/products/:id/serials", wrap(async (req, res) => {
  const all = await readCol("productSerials").catch(() => []);
  const list = Array.isArray(all) ? all.filter(s => Number(s.productId) === Number(req.params.id)) : [];
  res.json(list);
}));

// POST /api/erp/products/:id/serials — agregar serial
app.post("/api/erp/products/:id/serials", wrap(async (req, res) => {
  const productId = Number(req.params.id);
  const items = await readCol("productSerials").catch(() => []);
  const arr = Array.isArray(items) ? items : [];
  const nextId = arr.reduce((m, it) => Math.max(m, Number(it?.id) || 0), 0) + 1;
  const created = { ...(req.body || {}), id: nextId, productId, createdAt: new Date().toISOString() };
  arr.push(created);
  await writeCol("productSerials", arr);
  res.status(201).json(created);
}));

// PATCH /api/erp/product-serials/:id
app.patch("/api/erp/product-serials/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const arr = (await readCol("productSerials").catch(() => [])) || [];
  if (!Array.isArray(arr)) return res.status(404).json({ message: "not found" });
  const idx = arr.findIndex(s => Number(s.id) === id);
  if (idx < 0) return res.status(404).json({ message: "not found" });
  arr[idx] = { ...arr[idx], ...(req.body || {}) };
  await writeCol("productSerials", arr);
  res.json(arr[idx]);
}));

// DELETE /api/erp/product-serials/:id
app.delete("/api/erp/product-serials/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const arr = (await readCol("productSerials").catch(() => [])) || [];
  if (!Array.isArray(arr)) return res.status(404).json({ message: "not found" });
  const idx = arr.findIndex(s => Number(s.id) === id);
  if (idx < 0) return res.status(404).json({ message: "not found" });
  const [removed] = arr.splice(idx, 1);
  await writeCol("productSerials", arr);
  res.json(removed);
}));

// ───── Sincronización catálogo Odoo → erpProducts ────────────
// Trae productos vendibles (sale_ok=True) de Odoo y los mergea con
// los productos manuales del catálogo Copikon (por SKU/odooId).
// El endpoint puede llamarse manualmente (para forzar refresh) o desde
// el cron nocturno.

function toStrOrEmpty(v) {
  if (v == null || v === false) return "";
  return String(v).trim();
}

// Mapea un product.product de Odoo al shape de erpProducts en Copikon
function mapOdooProduct(op, existingByOdooId = new Map(), existingBySku = new Map()) {
  const sku = toStrOrEmpty(op.default_code) || toStrOrEmpty(op.barcode);
  const existing =
    (op.id && existingByOdooId.get(op.id)) ||
    (sku && existingBySku.get(sku.toUpperCase())) ||
    null;

  // Categoría de Odoo (categ_id es many2one → [id, display_name])
  const odooCateg = Array.isArray(op.categ_id) ? op.categ_id[1] : "";
  // UoM (uom_id many2one → [id, name])
  const uomName = Array.isArray(op.uom_id) ? String(op.uom_id[1] || "und").toLowerCase() : "und";

  const base = existing ? { ...existing } : {
    id: null, // se asigna abajo
    stock: 0,
    stockCommitted: 0,
    minStock: 0,
    status: "activo",
    location: "",
    warehouse: "",
    syncStatus: "odoo",
    documents: null,
    galleryImages: null,
    maintenanceSchedule: null,
    serialNumber: null,
  };

  // Sobrescribir con datos de Odoo (Odoo es la fuente de verdad para SKU/nombre/precio)
  base.odooId = op.id;
  base.odooSku = sku;
  base.sku = sku || base.sku || "";
  base.code = sku || base.code || "";
  base.name = toStrOrEmpty(op.name) || base.name || "";
  base.unit = uomName || base.unit || "und";
  base.category = odooCateg ? odooCateg.toLowerCase().replace(/[\s\/]+/g, "_").slice(0, 60) : (base.category || "otros");
  base.brand = base.brand || ""; // Odoo estándar no tiene brand; se conserva el manual
  base.barcode = toStrOrEmpty(op.barcode) || base.barcode || "";
  base.salePrice = op.list_price != null ? String(op.list_price) : (base.salePrice || "");
  base.costPrice = op.standard_price != null ? String(op.standard_price) : (base.costPrice || "");

  // Landed cost (costo aterrizado = estándar + fletes + impuestos). Campo custom Studio.
  const landedRaw = op.x_studio_costo_landed;
  if (landedRaw != null && landedRaw !== false && Number(landedRaw) > 0) {
    base.landedCost = String(landedRaw);
  } else if (!base.landedCost || Number(base.landedCost) === 0) {
    // Fallback: si no hay landed cargado, usar el standard_price
    base.landedCost = base.costPrice || "";
  }

  // Precio mínimo de venta (piso comercial). Campo custom Studio.
  const minRaw = op.x_studio_precio_mnimo_de_venta;
  if (minRaw != null && minRaw !== false && Number(minRaw) > 0) {
    base.minPrice = String(minRaw);
  }

  // Marca: preferir el char x_studio_marca; fallback al selection x_studio_marca_1.
  const brandRaw = toStrOrEmpty(op.x_studio_marca);
  if (brandRaw) {
    base.brand = brandRaw;
  } else if (Array.isArray(op.x_studio_marca_1) && op.x_studio_marca_1.length >= 2) {
    // selection viene como [key, label] o como string directo
    base.brand = String(op.x_studio_marca_1[1] || op.x_studio_marca_1[0] || base.brand || "");
  } else if (typeof op.x_studio_marca_1 === "string" && op.x_studio_marca_1) {
    base.brand = op.x_studio_marca_1;
  }

  // Modelo
  const modelRaw = toStrOrEmpty(op.x_studio_modelo);
  if (modelRaw&&!base.modelManual) base.model = modelRaw;

  // Garantía (selection Odoo)
  if (Array.isArray(op.x_studio_garantia) && op.x_studio_garantia.length >= 2) {
    base.warranty = String(op.x_studio_garantia[1] || op.x_studio_garantia[0] || "");
  } else if (typeof op.x_studio_garantia === "string" && op.x_studio_garantia) {
    base.warranty = op.x_studio_garantia;
  }

  base.stock = typeof op.qty_available === "number" ? op.qty_available : (base.stock || 0);
  base.status = op.active ? "activo" : "archivado";
  base.syncStatus = "odoo";
  base.lastSyncAt = new Date().toISOString();

  Object.assign(base,photoFromSync(existing,op));

  // Descripción corta
  const desc = toStrOrEmpty(op.description_sale) || toStrOrEmpty(op.description);
  if (desc&&!base.descriptionManual) base.description = desc;

  return base;
}

// Cache de metadata de campos disponibles en Odoo (se refresca al arrancar y cada sync)
let _odooProductFieldsCache = null;
async function getOdooProductAvailableFields() {
  if (_odooProductFieldsCache) return _odooProductFieldsCache;
  try {
    const meta = await odoo.execute("product.product", "fields_get", [], { attributes: ["type"] });
    _odooProductFieldsCache = new Set(Object.keys(meta || {}));
    return _odooProductFieldsCache;
  } catch (e) {
    console.warn("[odoo] fields_get fall\u00f3, usando fallback conservador:", e.message);
    _odooProductFieldsCache = new Set();
    return _odooProductFieldsCache;
  }
}

async function syncOdooCatalog({ limit = 25000, includeImages = false } = {}) {
  if (!odoo.isConfigured()) {
    throw new Error("Odoo no configurado en el servidor");
  }

  // JSON-RPC sin context.lang devuelve el texto base, que puede diferir de
  // la ficha visible en Odoo. Usar el idioma del usuario de integración,
  // sin copiar allowed_company_ids y alterar el catálogo multi-company.
  const userContext = await odoo.execute("res.users", "context_get", [], {});
  const catalogLang = typeof userContext?.lang === "string" ? userContext.lang.trim() : "";
  if (!catalogLang) throw new Error("No se pudo determinar el idioma del catálogo Odoo");
  const catalogContext = { lang: catalogLang };

  // Detectar qué campos existen en Odoo para incluir landed_cost y mínimo si están disponibles
  const availableFields = await getOdooProductAvailableFields();

  // 1. Traer variantes vendibles activas de Odoo
  //    Campos mínimos + imagen 128px para picker (baja resolución = pesa poco)
  const fields = [
    "id", "default_code", "barcode", "name", "active",
    "list_price", "standard_price", "qty_available",
    "uom_id", "categ_id",
    "product_tmpl_id",
    "description_sale", "description",
  ];
  // Campos opcionales (se agregan solo si existen en la instancia Odoo).
  // Confirmados por fields_get en la instancia Copikon (v15 con Studio):
  //   x_studio_costo_landed         monetary  → landedCost
  //   x_studio_precio_mnimo_de_venta monetary → minPrice
  //   x_studio_marca (char) / x_studio_marca_1 (selection) → brand
  //   x_studio_modelo (char) → model
  //   x_studio_garantia (selection) → warranty
  const OPTIONAL_FIELDS = [
    "x_studio_costo_landed",
    "x_studio_precio_mnimo_de_venta",
    "x_studio_marca",
    "x_studio_marca_1",
    "x_studio_modelo",
    "x_studio_garantia",
  ];
  const usedOptionalFields = OPTIONAL_FIELDS.filter(f => availableFields.has(f));
  fields.push(...usedOptionalFields);
  fields.push("company_id"); // para debug/log
  if (includeImages) fields.push("image_128");

  // v56-21: Traer TODOS los productos vendibles activos, sin filtrar por company.
  // Odoo tiene dos companies históricas: id=1 (COPIKON VENEZUELA, C.A. antiguo)
  // e id=12 (COPIKON C.A. actual con Generators). Filtrar solo por id=12 dejaba
  // fuera ~10.700 productos válidos (incluidos casi todos los BAIFA de Generators),
  // reduciendo el catálogo de ~19.600 a ~8.900. Ahora traemos todos y deduplicamos
  // más abajo por default_code (SKU) prefiriendo el de company 12 cuando hay choque.
  const copikonCompanyId = await getCopikonCompanyId();
  const domain = [
    ["sale_ok", "=", true],
    ["active", "=", true],
  ];
  console.log("[syncOdooCatalog] sync sin filtro de company (multi-company). companyId preferida =", copikonCompanyId);

  // Odoo aplica límite server-side de 10.000 en search_read; paginamos manualmente
  const pageSize = 2000;
  const odooRows = [];
  let offset = 0;
  while (odooRows.length < limit) {
    const remaining = Math.min(pageSize, limit - odooRows.length);
    const page = await odoo.searchRead(
      "product.product",
      domain,
      fields,
      { order: "id asc", limit: remaining, offset, context: catalogContext }
    );
    odooRows.push(...page);
    if (page.length < remaining) break; // última página
    offset += page.length;
  }

  // 1b. Deduplicar por default_code (SKU): cuando el mismo SKU aparece en
  //     company 12 y en company 1, preferimos el de company 12 (Copikon C.A.).
  //     Los que no tienen default_code no se deduplican (cada uno queda con su
  //     propio odooId).
  const bySku = new Map();
  const noSku = [];
  let dedupedOut = 0;
  for (const op of odooRows) {
    const sku = op.default_code ? String(op.default_code).trim().toUpperCase() : "";
    if (!sku) { noSku.push(op); continue; }
    const prev = bySku.get(sku);
    if (!prev) { bySku.set(sku, op); continue; }
    // Ambos tienen el mismo SKU: elegir preferido
    const prevCid = Array.isArray(prev.company_id) ? prev.company_id[0] : prev.company_id;
    const opCid   = Array.isArray(op.company_id) ? op.company_id[0] : op.company_id;
    const prevPref = prevCid === copikonCompanyId ? 2 : (prevCid ? 1 : 0);
    const opPref   = opCid === copikonCompanyId ? 2 : (opCid ? 1 : 0);
    if (opPref > prevPref || (opPref === prevPref && Number(op.id) > Number(prev.id))) {
      bySku.set(sku, op);
    }
    dedupedOut += 1;
  }
  const dedupedRows = [...bySku.values(), ...noSku];
  console.log(`[syncOdooCatalog] dedup por SKU: ${odooRows.length} → ${dedupedRows.length} (removidos ${dedupedOut} duplicados de company alt)`);

  const {total,created,updated,purged}=await withCatalogLock(pool,collectionContext,async()=>{
  // 2. Leer la última foto manual después de obtener el bloqueo.
  const manual = await readCol("erpProducts");
  const existingByOdooId = new Map();
  const existingBySku = new Map();
  let maxId = 0;
  for (const p of manual) {
    if (p.odooId) existingByOdooId.set(p.odooId, p);
    if (p.sku) existingBySku.set(String(p.sku).trim().toUpperCase(), p);
    if (Number(p.id) > maxId) maxId = Number(p.id);
  }

  // 3. Mapear y mergear
  const merged = new Map(); // key = id de Copikon
  // Primero conservar productos MANUALES no vinculados a Odoo (syncStatus !== 'odoo' o sin odooId)
  for (const p of manual) {
    if (!p.odooId && p.syncStatus !== "odoo") {
      merged.set(p.id, p);
    }
  }

  // Luego procesar los de Odoo (crear o actualizar)
  const seenOdooIds = new Set();
  let created = 0;
  let updated = 0;
  for (const op of dedupedRows) {
    const mapped = mapOdooProduct(op, existingByOdooId, existingBySku);
    if (!mapped.id) {
      maxId += 1;
      mapped.id = maxId;
      created += 1;
    } else {
      updated += 1;
    }
    if (mapped.odooId) seenOdooIds.add(Number(mapped.odooId));
    merged.set(mapped.id, mapped);
  }

  // 3b. PURGA: eliminar productos con syncStatus="odoo" cuyo odooId ya no está
  // en el resultado del sync. Esto es lo que borra los duplicados históricos
  // de company_id=1 (COPIKON VENEZUELA, C.A.) que quedaron huérfanos al filtrar
  // el sync a company=12 (COPIKON C.A.).
  //
  // SAFETY GUARD: si la purga borraría más del 30% del catálogo actual (o más
  // que odooCount), abortamos la purga porque probablemente
  // getCopikonCompanyId() esté devolviendo la company equivocada. Preferimos
  // dejar duplicados temporales antes que vaciar el catálogo.
  let purged = 0;
  const orphans = manual.filter(p => p.syncStatus === "odoo" && p.odooId && !seenOdooIds.has(Number(p.odooId)));
  const totalOdooExisting = manual.filter(p => p.syncStatus === "odoo").length;
  const purgeRatio = totalOdooExisting > 0 ? orphans.length / totalOdooExisting : 0;
  const purgeAllowed = orphans.length < 100 || (purgeRatio < 0.30 && odooRows.length > orphans.length);

  if (purgeAllowed) {
    for (const p of orphans) {
      merged.delete(p.id);
      purged += 1;
    }
  } else {
    console.warn(
      "[syncOdooCatalog] PURGA ABORTADA por safety guard.",
      "orphans=", orphans.length,
      "totalOdooExisting=", totalOdooExisting,
      "ratio=", purgeRatio.toFixed(2),
      "odooCount=", odooRows.length,
      "→ Se conservan los productos huérfanos."
    );
  }

  const finalArr = Array.from(merged.values()).sort((a, b) => Number(a.id) - Number(b.id));

  // 4. Guardar en kv.erpProducts
  await writeCol("erpProducts", finalArr);
  return {total:finalArr.length,created,updated,purged};
  });

  // 5. Registrar la sincronización
  const meta = {
    lastSyncAt: new Date().toISOString(),
    odooCount: odooRows.length,
    odooDeduped: dedupedRows.length,
    total,
    created,
    updated,
    purged,
    companyId: copikonCompanyId,
    language: catalogLang,
    manualPreserved: total - created - updated,
  };
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    ["erpProductsOdooSyncMeta", JSON.stringify(meta), Date.now()]
  );

  return meta;
}

// POST /api/erp/products/bulk-update-manual-prices
// Actualiza precios manuales (priceExpress/Direct/Allies y sus %). Match por SKU o por id.
// Body: { rows: [{ sku|id, priceExpress?, priceExpressPct?, priceDirect?, priceDirectPct?, priceAllies?, priceAlliesPct? }, ...] }
// Solo escribe los campos manuales — no toca precio de venta, mínimo, costo landed, stock, etc.
app.post("/api/erp/products/bulk-update-manual-prices", wrap(async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) return res.status(400).json({ ok: false, error: "rows vacío" });

  const MANUAL_FIELDS = ["priceExpress", "priceExpressPct", "priceDirect", "priceDirectPct", "priceAllies", "priceAlliesPct"];
  const items = await readCol("erpProducts");
  const bySku = new Map();
  const byId = new Map();
  for (const it of items) {
    if (it.sku) bySku.set(String(it.sku).trim().toUpperCase(), it);
    if (it.id != null) byId.set(Number(it.id), it);
  }

  let matched = 0, missing = 0, updated = 0;
  const missingSkus = [];
  for (const row of rows) {
    const sku = (row.sku || "").toString().trim().toUpperCase();
    const id = row.id != null ? Number(row.id) : null;
    const target = (id && byId.get(id)) || (sku && bySku.get(sku)) || null;
    if (!target) { missing += 1; if (sku && missingSkus.length < 20) missingSkus.push(sku); continue; }
    matched += 1;
    let touched = false;
    for (const f of MANUAL_FIELDS) {
      if (row[f] !== undefined) {
        // Solo actualiza si es un número válido o cadena vacía (para borrar).
        const v = row[f];
        if (v === "" || v === null) { target[f] = ""; touched = true; }
        else if (!isNaN(Number(v))) { target[f] = String(v); touched = true; }
      }
    }
    if (touched) updated += 1;
  }
  await writeCol("erpProducts", items);
  res.json({ ok: true, received: rows.length, matched, updated, missing, missingSkusSample: missingSkus });
}));

// POST /api/erp/products/sync-odoo — dispara sincronización manual
app.post("/api/erp/products/sync-odoo", wrap(async (req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  // Tope 30k para seguridad; el catálogo real tiene ~19.622
  const limit = Math.min(Number(req.body?.limit) || 25000, 30000);
  const includeImages = req.body?.includeImages !== false;
  try {
    const meta = await syncOdooCatalog({ limit, includeImages });
    res.json({ ok: true, ...meta });
  } catch (e) {
    console.error("[odoo-sync]", e);
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// GET /api/erp/products/odoo-brand-count?q=BAIFA — DEBUG: cuántos productos vendibles hay en Odoo con esa marca
app.get("/api/erp/products/odoo-brand-count", wrap(async (req, res) => {
  if (!odoo.isConfigured()) return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  const q = String(req.query.q || "BAIFA").trim();
  try {
    // Buscar por x_studio_marca (char) e y_studio_marca_1 (selection)
    const domainChar = [
      ["sale_ok", "=", true], ["active", "=", true],
      ["x_studio_marca", "=ilike", `%${q}%`]
    ];
    const domainSel = [
      ["sale_ok", "=", true], ["active", "=", true],
      ["x_studio_marca_1", "=ilike", `%${q}%`]
    ];
    // También por nombre y categoría
    const domainName = [
      ["sale_ok", "=", true], ["active", "=", true],
      ["name", "ilike", q]
    ];
    const [byChar, bySel, byName] = await Promise.all([
      odoo.count("product.product", domainChar).catch(() => -1),
      odoo.count("product.product", domainSel).catch(() => -1),
      odoo.count("product.product", domainName).catch(() => -1),
    ]);
    // Samples: primero prueba x_studio_marca_1 (selection), luego char, luego name
    let sample = await odoo.searchRead("product.product", domainSel,
      ["id", "default_code", "name", "x_studio_marca", "x_studio_marca_1", "company_id", "categ_id", "active", "sale_ok"],
      { limit: 10 }
    ).catch(() => []);
    if (!sample.length) {
      sample = await odoo.searchRead("product.product", domainChar,
        ["id", "default_code", "name", "x_studio_marca", "x_studio_marca_1", "company_id", "categ_id", "active", "sale_ok"],
        { limit: 10 }
      ).catch(() => []);
    }
    if (!sample.length) {
      sample = await odoo.searchRead("product.product", domainName,
        ["id", "default_code", "name", "x_studio_marca", "x_studio_marca_1", "company_id", "categ_id", "active", "sale_ok"],
        { limit: 10 }
      ).catch(() => []);
    }
    // Distribución de marcas
    const brandsField = await odoo.execute("product.product", "read_group",
      [[["sale_ok", "=", true], ["active", "=", true]], ["x_studio_marca"], ["x_studio_marca"]],
      { lazy: false, limit: 200 }
    ).catch(() => []);
    res.json({ ok: true, q, counts: { byMarcaChar: byChar, byMarcaSel: bySel, byName: byName }, sample, marcaDistribution: brandsField.slice(0, 30) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
}));

// GET /api/erp/products/odoo-fields-inspect — DEBUG: lista campos disponibles en product.product
// Útil para descubrir si existe landed_cost, precio mínimo custom (x_studio_*), etc.
app.get("/api/erp/products/odoo-fields-inspect", wrap(async (_req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  try {
    // fields_get devuelve TODOS los campos con su tipo y label
    const fields = await odoo.execute("product.product", "fields_get", [], { attributes: ["string", "type", "help"] });
    // Filtrar los que suenen a costo, precio, min
    const relevant = {};
    for (const [k, v] of Object.entries(fields)) {
      const kl = k.toLowerCase();
      const sl = String(v.string || "").toLowerCase();
      if (
        kl.includes("cost") || kl.includes("landed") || kl.includes("price") ||
        kl.includes("minim") || kl.startsWith("x_studio") || kl.startsWith("x_") ||
        sl.includes("costo") || sl.includes("landed") || sl.includes("m\u00ednim") || sl.includes("precio")
      ) {
        relevant[k] = { string: v.string, type: v.type, help: v.help };
      }
    }
    res.json({ ok: true, count: Object.keys(relevant).length, fields: relevant });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// POST /api/erp/products/sync-odoo/preview — solo cuenta cuántos productos vendrían (sin escribir)
app.post("/api/erp/products/sync-odoo/preview", wrap(async (_req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  try {
    const total = await odoo.count("product.product", [
      ["sale_ok", "=", true],
      ["active", "=", true],
    ]);
    res.json({ ok: true, wouldSync: total });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// GET /api/erp/products/odoo-sync-status — devuelve la última sincronización
app.get("/api/erp/products/odoo-sync-status", wrap(async (_req, res) => {
  const r = await pool.query("SELECT value FROM kv WHERE key = 'erpProductsOdooSyncMeta'");
  const meta = r.rows[0]?.value || null;
  res.json({ configured: odoo.isConfigured(), meta });
}));

// ============================================================
// SALE ORDER SYNC — Copikon Generators
// Cuando un lead se aprueba en la etapa de negociación, se crea la
// orden de venta correspondiente en Odoo con sus líneas de producto.
// ============================================================

// Normaliza un RIF venezolano al formato canónico J-XXXXXXXX-X (o G-, V-, E-, P-)
function normalizeRif(rif) {
  if (!rif) return null;
  const clean = String(rif).replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  if (clean.length < 8) return null;
  const letter = /^[JGVEP]/.test(clean) ? clean[0] : "J";
  const digits = clean.replace(/^[JGVEP]/, "").replace(/[^0-9]/g, "");
  if (digits.length < 7) return null;
  // Formato: L-XXXXXXXXX-X (usar los últimos 10 dígitos si sobran)
  const body = digits.slice(0, digits.length - 1);
  const check = digits.slice(-1);
  return `${letter}-${body}-${check}`;
}

// Busca o crea un res.partner en Odoo a partir del cliente local.
// Estrategia: 1) buscar por VAT/RIF, 2) por email, 3) por nombre exacto,
// 4) crear nuevo. Devuelve el partner_id (int).
async function findOrCreatePartner(client, companyId) {
  const rif = normalizeRif(client.rif || client.vat);
  const email = (client.email || "").trim().toLowerCase();
  const name = (client.name || client.contactName || "").trim();

  // Filtro multi-company: aceptamos partners "compartidos" (company_id = false)
  // o los que pertenecen específicamente a la company objetivo. Esto evita
  // el error "no tienes permiso para acceder a res.partner" que ocurre cuando
  // sale.order en company=12 apunta a un partner de company=1.
  const companyFilter = ["|", ["company_id", "=", false], ["company_id", "=", companyId]];

  // 1) Búsqueda por VAT/RIF
  if (rif) {
    const found = await odoo.searchRead(
      "res.partner", [...companyFilter, ["vat", "=", rif]], ["id", "name", "company_id"], { limit: 1 }
    );
    if (found[0]) return { partnerId: found[0].id, matched: "vat", partnerName: found[0].name };
  }

  // 2) Búsqueda por email
  if (email) {
    const found = await odoo.searchRead(
      "res.partner", [...companyFilter, ["email", "=ilike", email]], ["id", "name", "company_id"], { limit: 1 }
    );
    if (found[0]) return { partnerId: found[0].id, matched: "email", partnerName: found[0].name };
  }

  // 3) Búsqueda por nombre exacto (case-insensitive)
  if (name) {
    const found = await odoo.searchRead(
      "res.partner", [...companyFilter, ["name", "=ilike", name]], ["id", "name", "company_id"], { limit: 1 }
    );
    if (found[0]) return { partnerId: found[0].id, matched: "name", partnerName: found[0].name };
  }

  // 4) Crear nuevo. Se crea en la company objetivo (12) porque en esta
  // instancia de Odoo company_id es obligatorio en res.partner.
  if (!name) throw new Error("Cliente sin nombre — no se puede crear en Odoo");
  const partnerVals = {
    name,
    company_id: companyId,
    customer_rank: 1,
    is_company: true,
  };
  if (rif) partnerVals.vat = rif;
  if (email) partnerVals.email = email;
  if (client.phone) partnerVals.phone = String(client.phone).slice(0, 32);
  const partnerId = await odoo.execute("res.partner", "create", [partnerVals]);
  return { partnerId, matched: "created", partnerName: name };
}

// GET /api/erp/odoo/sale-order/:id — debug: lee un sale.order arbitrario incluyendo user_id/team_id
app.get("/api/erp/odoo/sale-order/:id", wrap(async (req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: "id requerido" });
  try {
    const orders = await odoo.searchRead(
      "sale.order", [["id", "=", id]],
      ["id", "name", "state", "user_id", "team_id", "partner_id", "company_id",
       "date_order", "create_uid", "origin", "amount_total"],
      { limit: 1 }
    );
    res.json({ ok: true, order: orders[0] || null });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// GET /api/erp/odoo/users — lista res.users de Odoo Venezuela (company 12 acepta la lista global,
// pero filtramos active=true y usuarios internos que puedan actuar como salesperson).
// Uso: pantalla admin "Mapeo Vendedores Odoo" para vincular empleados Copikon ↔ usuarios Odoo.
app.get("/api/erp/odoo/users", wrap(async (_req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  try {
    // share=false excluye portal/public users; active=true excluye inactivos
    const users = await odoo.searchRead(
      "res.users",
      [["active", "=", true], ["share", "=", false]],
      ["id", "name", "login", "email", "company_id", "company_ids"],
      { limit: 500, order: "name asc" }
    );
    const mapped = users.map(u => ({
      id: u.id,
      name: u.name,
      login: u.login,
      email: u.email || u.login || "",
      companyId: Array.isArray(u.company_id) ? u.company_id[0] : u.company_id,
      companyName: Array.isArray(u.company_id) ? u.company_id[1] : "",
    }));
    res.json({ ok: true, users: mapped, count: mapped.length });
  } catch (e) {
    console.error("[odoo/users] failed", e);
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// Helper: resolver odoo user_id para un empleado Copikon
// 1) Si empleado tiene odooUserId explícito -> lo usa
// 2) Fallback: busca en Odoo un res.users cuyo login o email coincida con el email del empleado
// 3) Si no hay match -> null (Odoo usará el usuario que autentica la sesión)
async function resolveOdooUserIdForEmployee(employee) {
  if (!employee) return null;
  if (employee.odooUserId && Number(employee.odooUserId) > 0) {
    return Number(employee.odooUserId);
  }
  const email = String(employee.email || "").trim().toLowerCase();
  if (!email) return null;
  try {
    const users = await odoo.searchRead(
      "res.users",
      ["|", ["login", "=ilike", email], ["email", "=ilike", email]],
      ["id", "name", "login", "email"],
      { limit: 1 }
    );
    if (users[0]) {
      console.log(`[resolveOdooUserId] employee=${employee.id} email=${email} → odoo user_id=${users[0].id} (${users[0].name})`);
      return users[0].id;
    }
  } catch (e) {
    console.warn(`[resolveOdooUserId] lookup fail for ${email}:`, e.message);
  }
  return null;
}

// POST /api/erp/sale-orders/from-lead — crea sale.order en Odoo a partir de
// un lead aprobado de Copikon Generators.
// Body: { leadId: number, confirmOrder?: boolean }
app.post("/api/erp/sale-orders/from-lead", wrap(async (req, res) => {
  const { leadId, confirmOrder = false } = req.body || {};
  if(!manageLeads(req.verifiedUser))return res.status(403).json({message:"La creación de la orden requiere autorización comercial."});
  if (!leadId) return res.status(400).json({ ok: false, error: "leadId requerido" });
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }

  const leads = await readCol("erpLeads");
  const lead = leads.find(l => Number(l.id) === Number(leadId));
  if (!lead) return res.status(404).json({ ok: false, error: "Lead no encontrado" });

  // Idempotencia: si ya tiene orden creada, devolver la existente
  if (lead.odooSaleOrderId) {
    const existing = await odoo.searchRead(
      "sale.order", [["id", "=", Number(lead.odooSaleOrderId)]],
      ["id", "name", "state", "amount_total", "partner_id"],
      { limit: 1 }
    );
    if (existing[0]) {
      return res.json({
        ok: true, already: true,
        odooSaleOrderId: existing[0].id,
        odooSaleOrderName: existing[0].name,
        state: existing[0].state,
        amount_total: existing[0].amount_total,
      });
    }
  }

  // Resolver cliente
  const clientId = lead.convertedClientId;
  if (!clientId) return res.status(400).json({ ok: false, error: "Lead sin cliente vinculado" });
  const clients = await readCol("erpClients");
  const client = clients.find(c => Number(c.id) === Number(clientId));
  if (!client) return res.status(404).json({ ok: false, error: `Cliente #${clientId} no existe` });

  // Copikon Generators pertenece a company_id=12 (COPIKON C.A.)
  const COMPANY_ID = 12;

  // 1) Buscar/crear partner en Odoo
  const partnerResult = await findOrCreatePartner(client, COMPANY_ID);

  // 2) Parsear items del lead
  let rawItems = lead.quoteItems;
  if (typeof rawItems === "string") {
    try { rawItems = JSON.parse(rawItems); } catch { rawItems = []; }
  }
  if (!Array.isArray(rawItems)) rawItems = [];
  if (rawItems.length === 0) {
    return res.status(400).json({ ok: false, error: "Lead sin items de cotización" });
  }

  // 3) Resolver productos Copikon → Odoo
  const products = await readCol("erpProducts");
  const productById = new Map(products.map(p => [Number(p.id), p]));
  const productByCode = new Map();
  for (const p of products) {
    const k = String(p.code || p.sku || "").trim().toUpperCase();
    if (k) productByCode.set(k, p);
  }

  const orderLines = [];
  const unresolvedItems = [];
  for (const it of rawItems) {
    const qty = Number(it.qty || it.cantidad || it.quantity || 1);
    const priceUnit = Number(it.precio || it.price || it.priceUnit || 0);
    const pid = Number(it.productId || it.product_id || 0);
    const code = String(it.productCode || it.code || "").trim().toUpperCase();
    let prod = pid ? productById.get(pid) : null;
    if (!prod && code) prod = productByCode.get(code);
    const odooProductId = prod?.odooId ? Number(prod.odooId) : null;
    if (!odooProductId) {
      // Línea sin producto Odoo: la agrego como línea de descripción (name-only)
      unresolvedItems.push({
        name: it.concepto || it.productName || prod?.name || `Item sin código`,
        qty, priceUnit,
      });
      orderLines.push([0, 0, {
        name: it.concepto || it.productName || prod?.name || "Item",
        product_uom_qty: qty,
        price_unit: priceUnit,
        display_type: false,
      }]);
      continue;
    }
    const lineVals = {
      product_id: odooProductId,
      product_uom_qty: qty,
      price_unit: priceUnit,
    };
    // Si viene un concepto/descripción custom distinto al nombre del producto
    if (it.concepto && String(it.concepto).trim() && it.concepto !== prod?.name) {
      lineVals.name = String(it.concepto).trim();
    }
    orderLines.push([0, 0, lineVals]);
  }

  // 3.5) Resolver vendedor Odoo desde el assigneeId del lead
  //   • Si el empleado tiene odooUserId explícito -> lo usa
  //   • Sino, fallback: busca por email/login en Odoo
  //   • Sino, Odoo asigna el usuario que autentica (por defecto)
  let salespersonOdooUserId = null;
  let salespersonSource = "default";
  if (lead.assigneeId) {
    try {
      const employees = await readCol("employees");
      const assignee = employees.find(e => Number(e.id) === Number(lead.assigneeId));
      if (assignee) {
        salespersonOdooUserId = await resolveOdooUserIdForEmployee(assignee);
        if (salespersonOdooUserId) {
          salespersonSource = assignee.odooUserId ? "mapped" : "email-fallback";
        }
      }
    } catch (e) {
      console.warn("[sale-order-from-lead] resolve salesperson fail", e.message);
    }
  }

  // 4) Construir sale.order
  const orderVals = {
    partner_id: partnerResult.partnerId,
    company_id: COMPANY_ID,
    order_line: orderLines,
    origin: `Copikon Generators · Lead #${leadId}${lead.contractNumber ? ` · Contrato ${lead.contractNumber}` : ""}`,
  };
  if (salespersonOdooUserId) {
    orderVals.user_id = salespersonOdooUserId;
  }
  if (lead.contractNumber) {
    orderVals.client_order_ref = String(lead.contractNumber);
  }
  if (lead.deliveryDate) {
    orderVals.commitment_date = String(lead.deliveryDate).slice(0, 19).replace("T", " ");
  }

  let saleOrderId, saleOrderName, saleOrderState = "draft";
  try {
    saleOrderId = await odoo.execute("sale.order", "create", [orderVals]);
    const readBack = await odoo.searchRead(
      "sale.order", [["id", "=", saleOrderId]],
      ["id", "name", "state", "amount_total"], { limit: 1 }
    );
    if (readBack[0]) {
      saleOrderName = readBack[0].name;
      saleOrderState = readBack[0].state;
    }
  } catch (e) {
    console.error("[sale-order-from-lead] create failed", e);
    return res.status(500).json({ ok: false, error: `Error al crear sale.order: ${e.message}` });
  }

  // 5) Confirmar la orden si el frontend lo pide (opcional)
  let confirmed = false;
  if (confirmOrder) {
    try {
      await odoo.execute("sale.order", "action_confirm", [[saleOrderId]]);
      confirmed = true;
      const readBack2 = await odoo.searchRead(
        "sale.order", [["id", "=", saleOrderId]], ["state"], { limit: 1 }
      );
      if (readBack2[0]) saleOrderState = readBack2[0].state;
    } catch (e) {
      console.warn("[sale-order-from-lead] confirm failed, keeping draft", e.message);
    }
  }

  // 6) Guardar de vuelta en el lead (idempotencia futura)
  const updatedLeads = leads.map(l => {
    if (Number(l.id) === Number(leadId)) {
      return {
        ...l,
        odooSaleOrderId: saleOrderId,
        odooSaleOrderName: saleOrderName,
        odooSaleOrderState: saleOrderState,
        odooSaleOrderSyncedAt: new Date().toISOString(),
        odooPartnerId: partnerResult.partnerId,
      };
    }
    return l;
  });
  await writeCol("erpLeads", updatedLeads);

  const readBackFinal = await odoo.searchRead(
    "sale.order", [["id", "=", saleOrderId]], ["amount_total"], { limit: 1 }
  );

  res.json({
    ok: true,
    odooSaleOrderId: saleOrderId,
    odooSaleOrderName: saleOrderName,
    state: saleOrderState,
    confirmed,
    amount_total: readBackFinal[0]?.amount_total || 0,
    partner: partnerResult,
    lines: orderLines.length,
    unresolvedItems: unresolvedItems.length,
    salesperson: {
      odooUserId: salespersonOdooUserId,
      source: salespersonSource, // "mapped" | "email-fallback" | "default"
      copikonEmployeeId: lead.assigneeId || null,
    },
  });
}));

// GET /api/erp/sale-orders/from-lead/:leadId — inspeccionar estado actual
// Devuelve: sale.order actual, sus facturas (account.move) y estados de cada una,
// y además persiste el estado devuelto en el lead (odooSaleOrderState, invoices).
app.get("/api/erp/sale-orders/from-lead/:leadId", wrap(async (req, res) => {
  const leadId = Number(req.params.leadId);
  const leads = await readCol("erpLeads");
  const idx = leads.findIndex(l => Number(l.id) === leadId);
  if (idx < 0) return res.status(404).json({ ok: false, error: "Lead no encontrado" });
  const lead = leads[idx];
  if(!visibleLead(req.verifiedUser,lead))return res.status(404).json({message:"Oportunidad no encontrada."});
  if (!lead.odooSaleOrderId) {
    return res.json({ ok: true, exists: false, leadId });
  }
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  const orders = await odoo.searchRead(
    "sale.order", [["id", "=", Number(lead.odooSaleOrderId)]],
    [
      "id", "name", "state", "amount_total", "amount_untaxed", "amount_tax",
      "partner_id", "date_order", "commitment_date", "origin",
      "invoice_status", "invoice_ids", "currency_id", "company_id",
      "user_id", "team_id",
    ],
    { limit: 1 }
  );
  const order = orders[0] || null;

  let invoices = [];
  if (order && Array.isArray(order.invoice_ids) && order.invoice_ids.length) {
    invoices = await odoo.searchRead(
      "account.move", [["id", "in", order.invoice_ids]],
      [
        "id", "name", "state", "move_type", "payment_state",
        "invoice_date", "invoice_date_due", "partner_id",
        "amount_total", "amount_untaxed", "amount_tax", "amount_residual",
        "currency_id", "company_id", "branch_id", "ref",
      ],
      { order: "invoice_date desc", limit: 50 }
    );
  }

  // Deducir etapa unificada del ciclo Odoo para el frontend
  //   presupuesto | presupuesto_enviado | orden_venta | facturada | pagada | cancelada
  let stage = "presupuesto";
  const s = order?.state;
  if (s === "cancel") stage = "cancelada";
  else if (s === "sent") stage = "presupuesto_enviado";
  else if (s === "sale" || s === "done") {
    stage = "orden_venta";
    // Si hay factura posted → facturada; si además pagada → pagada
    const posted = invoices.filter(i => i.state === "posted" && i.move_type === "out_invoice");
    if (posted.length) {
      const allPaid = posted.every(i => i.payment_state === "paid" || i.payment_state === "in_payment" || i.payment_state === "reversed");
      stage = allPaid ? "pagada" : "facturada";
    }
  }

  // Persistir el estado en el lead para que la vista funcione offline
  const patch = {
    odooSaleOrderState: order?.state ?? lead.odooSaleOrderState ?? null,
    odooSaleOrderStage: stage,
    odooSaleOrderInvoiceStatus: order?.invoice_status ?? null,
    odooSaleOrderAmountTotal: order?.amount_total ?? null,
    odooInvoiceIds: invoices.map(i => i.id),
    odooInvoiceNames: invoices.map(i => i.name),
    odooSaleOrderSyncedAt: new Date().toISOString(),
  };
  leads[idx] = { ...lead, ...patch };
  await writeCol("erpLeads", leads);

  res.json({
    ok: true,
    exists: !!order,
    order,
    invoices,
    stage,
    lead: {
      id: lead.id,
      odooSaleOrderId: lead.odooSaleOrderId,
      odooSaleOrderName: lead.odooSaleOrderName,
      odooSaleOrderState: patch.odooSaleOrderState,
      odooSaleOrderStage: patch.odooSaleOrderStage,
      odooSaleOrderInvoiceStatus: patch.odooSaleOrderInvoiceStatus,
      odooSaleOrderAmountTotal: patch.odooSaleOrderAmountTotal,
      odooInvoiceIds: patch.odooInvoiceIds,
      odooInvoiceNames: patch.odooInvoiceNames,
      odooSaleOrderSyncedAt: patch.odooSaleOrderSyncedAt,
    },
  });
}));

// GET /api/erp/invoices/:invoiceId/pdf — descarga el PDF oficial de la factura Odoo.
// Usa el reporte estándar 'account.report_invoice' (v15). El binario se transmite
// directamente al cliente para permitir preview (inline) o descarga (download=1).
app.get("/api/erp/invoices/:invoiceId/pdf", wrap(async (req, res) => {
  const invoiceId = Number(req.params.invoiceId);
  if (!invoiceId) return res.status(400).json({ ok: false, error: "invoiceId requerido" });
  if (!odoo.isConfigured()) return res.status(503).json({ ok: false, error: "Odoo no configurado" });

  // Leer el nombre y estado para incluirlos en el filename
  const rows = await odoo.searchRead(
    "account.move", [["id", "=", invoiceId]],
    ["id", "name", "state", "move_type", "partner_id"], { limit: 1 }
  );
  if (!rows.length) return res.status(404).json({ ok: false, error: "Factura no encontrada" });
  const inv = rows[0];

  // v15 estable: llamar report_download para renderizar el reporte account.report_invoice
  // El endpoint XML-RPC estable es ir.actions.report -> _render_qweb_pdf.
  let pdfBase64 = null;
  const reportRefsToTry = ["account.account_invoices", "account.report_invoice", "account.report_invoice_document"];
  let lastErr = null;
  for (const ref of reportRefsToTry) {
    try {
      const result = await odoo.execute(
        "ir.actions.report",
        "_render_qweb_pdf",
        [ref, [invoiceId]],
        {}
      );
      // v15 devuelve [pdf_bytes_base64, 'pdf'] a través del bus binary
      if (Array.isArray(result) && result[0]) {
        pdfBase64 = result[0];
        break;
      }
    } catch (e) {
      lastErr = e;
    }
  }

  if (!pdfBase64) {
    return res.status(500).json({
      ok: false,
      error: "No se pudo generar el PDF de la factura",
      detail: String(lastErr?.message || lastErr || ""),
    });
  }

  const buf = Buffer.from(pdfBase64, "base64");
  const download = req.query.download === "1";
  const safeName = String(inv.name || `factura-${invoiceId}`).replace(/[^\w\-\.]/g, "_") + ".pdf";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Length", buf.length);
  res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${safeName}"`);
  res.setHeader("Cache-Control", "private, max-age=60");
  res.end(buf);
}));

// ============================================================
// ADMINISTRACIÓN GENERATORS — datos financieros filtrados por rama
// Rama N-COPIKON GENERATOR = branch_id 41 en company_id 12 (COPIKON C.A.)
// ============================================================
const GENERATORS_BRANCH_ID = 41;
const GENERATORS_COMPANY_ID = 12;
const USD_CURRENCY_ID = 2; // res.currency USD en Odoo Copikon

// GET /api/erp/generators/finanzas/resumen?from=YYYY-MM-DD&to=YYYY-MM-DD
// Consolida en una sola llamada:
//   - CxC (receivable no reconciliadas)
//   - CxP (payable no reconciliadas)
//   - Ventas facturadas del rango (out_invoice posted)
//   - Compras/gastos facturadas del rango (in_invoice + in_refund posted)
//   - Pagos in/out del rango (account.payment)
//   - Rentabilidad: ingresos - costos - gastos (aproximada vía amount_untaxed_signed)
app.get("/api/erp/generators/finanzas/resumen", wrap(async (req, res) => {
  if (!odoo.isConfigured()) return res.status(503).json({ ok: false, error: "Odoo no configurado" });

  // Rango por defecto: mes en curso
  const now = new Date();
  const defFrom = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
  const defTo = now.toISOString().slice(0, 10);
  const from = String(req.query.from || defFrom);
  const to = String(req.query.to || defTo);
  const asOf = String(req.query.as_of || to);

  const branchFilter = ["branch_id", "=", GENERATORS_BRANCH_ID];
  const companyFilter = ["company_id", "=", GENERATORS_COMPANY_ID];
  const usdFilter = ["currency_id", "=", USD_CURRENCY_ID];
  // Permite en el futuro cambiar la moneda del reporte vía query ?currency=USD|VES|all
  const currencyParam = String(req.query.currency || "USD").toUpperCase();
  const useUsdOnly = currencyParam === "USD";

  // ── 1) CxC y CxP a la fecha ─────────────────────────────────
  const arDomain = [
    ["parent_state", "=", "posted"],
    ["full_reconcile_id", "=", false],
    ["date", "<=", asOf],
    ["account_id.user_type_id.type", "=", "receivable"],
    companyFilter,
    branchFilter,
    ...(useUsdOnly ? [usdFilter] : []),
  ];
  const apDomain = [
    ["parent_state", "=", "posted"],
    ["full_reconcile_id", "=", false],
    ["date", "<=", asOf],
    ["account_id.user_type_id.type", "=", "payable"],
    companyFilter,
    branchFilter,
    ...(useUsdOnly ? [usdFilter] : []),
  ];

  const [arLines, apLines] = await Promise.all([
    odoo.searchRead("account.move.line", arDomain,
      ["id", "move_id", "move_name", "partner_id", "date", "date_maturity", "amount_residual", "balance", "currency_id", "name"],
      { limit: 5000, order: "date_maturity asc" }),
    odoo.searchRead("account.move.line", apDomain,
      ["id", "move_id", "move_name", "partner_id", "date", "date_maturity", "amount_residual", "balance", "currency_id", "name"],
      { limit: 5000, order: "date_maturity asc" }),
  ]);

  // Suma de amount_residual: en AR positivo = nos deben; en AP negativo = debemos
  const cxc_total = arLines.reduce((s, l) => s + Math.max(0, (l.amount_residual || 0)), 0);
  const cxp_total = apLines.reduce((s, l) => s + Math.max(0, -(l.amount_residual || 0)), 0);

  // Aging simple
  function ageBuckets(lines, sign) {
    const today = new Date(asOf); today.setHours(0,0,0,0);
    const b = { al_dia: 0, d0_30: 0, d31_60: 0, d61_90: 0, dmas90: 0 };
    for (const l of lines) {
      const amount = sign > 0 ? Math.max(0, (l.amount_residual || 0)) : Math.max(0, -(l.amount_residual || 0));
      if (amount <= 0.01) continue;
      const due = l.date_maturity ? new Date(l.date_maturity) : null;
      if (!due) { b.al_dia += amount; continue; }
      due.setHours(0,0,0,0);
      const days = Math.floor((today - due) / 86400000);
      if (days <= 0) b.al_dia += amount;
      else if (days <= 30) b.d0_30 += amount;
      else if (days <= 60) b.d31_60 += amount;
      else if (days <= 90) b.d61_90 += amount;
      else b.dmas90 += amount;
    }
    return b;
  }
  const cxc_aging = ageBuckets(arLines, 1);
  const cxp_aging = ageBuckets(apLines, -1);

  // ── 2) Movimientos del rango (ventas / compras / notas) ─────
  const moveDomain = [
    ["state", "=", "posted"],
    ["invoice_date", ">=", from],
    ["invoice_date", "<=", to],
    companyFilter,
    branchFilter,
    ...(useUsdOnly ? [usdFilter] : []),
  ];
  const moves = await odoo.searchRead("account.move",
    [...moveDomain, ["move_type", "in", ["out_invoice", "out_refund", "in_invoice", "in_refund"]]],
    ["id", "name", "move_type", "payment_state", "invoice_date", "invoice_date_due",
     "partner_id", "amount_total", "amount_untaxed", "amount_tax", "amount_residual",
     "amount_total_signed", "amount_untaxed_signed", "currency_id", "invoice_origin"],
    { limit: 5000, order: "invoice_date desc" }
  );

  let ventas_facturado = 0, ventas_neto = 0;
  let compras_facturado = 0, compras_neto = 0;
  const salesInvoices = [];
  const purchaseInvoices = [];
  for (const m of moves) {
    const total = m.amount_total || 0;
    const neto = m.amount_untaxed || 0;
    if (m.move_type === "out_invoice") { ventas_facturado += total; ventas_neto += neto; salesInvoices.push(m); }
    else if (m.move_type === "out_refund") { ventas_facturado -= total; ventas_neto -= neto; salesInvoices.push(m); }
    else if (m.move_type === "in_invoice") { compras_facturado += total; compras_neto += neto; purchaseInvoices.push(m); }
    else if (m.move_type === "in_refund") { compras_facturado -= total; compras_neto -= neto; purchaseInvoices.push(m); }
  }

  // ── 3) Pagos del rango (cobros y pagos) ──────────────────────
  // account.payment es la fuente de flujo de caja real efectivo
  let payments = [];
  try {
    payments = await odoo.searchRead("account.payment",
      [
        ["state", "in", ["posted", "paid", "in_process"]],
        ["date", ">=", from],
        ["date", "<=", to],
        companyFilter,
        branchFilter,
        ...(useUsdOnly ? [usdFilter] : []),
      ],
      ["id", "name", "partner_id", "payment_type", "amount", "date", "ref",
       "journal_id", "currency_id", "partner_type", "state"],
      { limit: 5000, order: "date desc" }
    );
  } catch (e) {
    // Si la instancia no expone branch_id en account.payment, hacer fallback sin branch
    // filtrando luego por partner o journal (por ahora devolvemos vacío)
    payments = [];
  }

  let cobros = 0, pagos = 0;
  for (const p of payments) {
    if (p.payment_type === "inbound") cobros += p.amount || 0;
    else if (p.payment_type === "outbound") pagos += p.amount || 0;
  }

  // ── 4) Rentabilidad aproximada del rango ─────────────────────
  // ingresos = ventas_neto ; egresos = compras_neto (esto NO separa costo vs gasto
  // porque en Odoo v15 sin analytic el desglose real requiere el P&L).
  const rentabilidad_bruta = ventas_neto - compras_neto;
  const margen_pct = ventas_neto > 0 ? (rentabilidad_bruta / ventas_neto) * 100 : 0;

  res.json({
    ok: true,
    branch_id: GENERATORS_BRANCH_ID,
    branch_name: "N-COPIKON GENERATOR",
    company_id: GENERATORS_COMPANY_ID,
    currency: useUsdOnly ? "USD" : "all",
    period: { from, to, as_of: asOf },
    cxc: {
      total: cxc_total,
      aging: cxc_aging,
      lines: arLines.slice(0, 500),
    },
    cxp: {
      total: cxp_total,
      aging: cxp_aging,
      lines: apLines.slice(0, 500),
    },
    ventas: {
      facturado: ventas_facturado,
      neto: ventas_neto,
      count: salesInvoices.length,
      invoices: salesInvoices.slice(0, 200),
    },
    compras_gastos: {
      facturado: compras_facturado,
      neto: compras_neto,
      count: purchaseInvoices.length,
      invoices: purchaseInvoices.slice(0, 200),
    },
    flujo_caja: {
      cobros,
      pagos,
      neto: cobros - pagos,
      count: payments.length,
      payments: payments.slice(0, 500),
    },
    rentabilidad: {
      ingresos_neto: ventas_neto,
      costos_gastos_neto: compras_neto,
      utilidad_bruta: rentabilidad_bruta,
      margen_pct,
    },
    generatedAt: new Date().toISOString(),
  });
}));

// GET /api/erp/invoices/:invoiceId — metadata de la factura (para refresh sin PDF)
app.get("/api/erp/invoices/:invoiceId", wrap(async (req, res) => {
  const invoiceId = Number(req.params.invoiceId);
  if (!invoiceId) return res.status(400).json({ ok: false, error: "invoiceId requerido" });
  if (!odoo.isConfigured()) return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  const rows = await odoo.searchRead(
    "account.move", [["id", "=", invoiceId]],
    [
      "id", "name", "state", "move_type", "payment_state",
      "invoice_date", "invoice_date_due", "partner_id",
      "amount_total", "amount_untaxed", "amount_tax", "amount_residual",
      "currency_id", "company_id", "branch_id", "ref", "invoice_origin",
    ], { limit: 1 }
  );
  if (!rows.length) return res.status(404).json({ ok: false, error: "Factura no encontrada" });
  res.json({ ok: true, invoice: rows[0] });
}));

// ============================================================
// STOCK POR BODEGA / SUCURSAL — Requerimientos especiales v2
// Filtrado a compañía Copikon Venezuela, C.A. (J-29465456-8)
// Rutas fuera de /api/erp/products/* para no chocar con CRUD /:id.
// ============================================================

// Copikon C.A. — RIF J-29465456-8. Se prueba en múltiples formatos.
// IMPORTANTE: existen dos companies en Odoo con el mismo RIF:
//   id=1  "COPIKON VENEZUELA, C.A." (vieja, mantenida solo para histórico)
//   id=12 "COPIKON C.A."           (NUEVA, actual, la que contiene la rama Generators)
// El sistema debe usar SIEMPRE la id=12 (COPIKON C.A. sin "VENEZUELA").
const COPIKON_RIF_FORMATS = ["J294654568", "J-29465456-8", "J29465456-8", "J-294654568"];
// Orden de prioridad: primero "COPIKON C.A." (nueva), luego el fallback viejo.
const COPIKON_NAME_INCLUDES = ["COPIKON C.A", "COPIKON CA", "COPIKON, C.A", "COPIKON VENEZUELA"];
// Nombres a EXCLUIR aunque contengan "COPIKON" (otras compañías del grupo)
const COPIKON_NAME_EXCLUDES = ["LOGAN", "JJEL", "MANGO", "2BC", "CJR", "COPIKON JR", "GENERATOR", "CELLTEK"];
// Override explícito por variable de entorno (último recurso). Si se define,
// gana sobre cualquier heurística.
const COPIKON_COMPANY_ID_OVERRIDE = process.env.COPIKON_COMPANY_ID ? Number(process.env.COPIKON_COMPANY_ID) : null;

// Cache del companyId de Copikon C.A. (evita lookups repetidos)
let _copikonCompanyId = null;
async function getCopikonCompanyId() {
  if (_copikonCompanyId) return _copikonCompanyId;
  const debug = { tried: [] };

  // Override explícito por env (último recurso operativo).
  if (COPIKON_COMPANY_ID_OVERRIDE) {
    _copikonCompanyId = COPIKON_COMPANY_ID_OVERRIDE;
    console.log("[getCopikonCompanyId] hit via COPIKON_COMPANY_ID env override →", _copikonCompanyId);
    return _copikonCompanyId;
  }

  // Estrategia 1: buscar por VAT en varios formatos. Si hay más de una company
  // con el mismo RIF (caso real: id=1 vieja y id=12 nueva), preferimos la que
  // NO contenga "VENEZUELA" en el nombre (esa es la vieja).
  for (const rif of COPIKON_RIF_FORMATS) {
    const partners = await odoo.searchRead(
      "res.partner", [["vat", "=", rif]],
      ["id", "name", "vat"], { limit: 5 }
    );
    debug.tried.push({ strategy: "partner.vat=" + rif, hits: partners.length });
    if (partners.length) {
      const partnerIds = partners.map(p => p.id);
      const companies = await odoo.searchRead(
        "res.company", [["partner_id", "in", partnerIds]],
        ["id", "name"], { limit: 5, order: "id desc" }
      );
      if (companies.length) {
        // Prioridad 1: cualquier company cuyo nombre NO contenga "VENEZUELA"
        // (la vieja se llama "COPIKON VENEZUELA, C.A.", la nueva "COPIKON C.A.").
        const preferred = companies.find(c => !/venezuela/i.test(c.name || ""));
        const chosen = preferred || companies[0];
        _copikonCompanyId = chosen.id;
        console.log("[getCopikonCompanyId] hit via VAT", rif, "→", chosen, "(candidatos:", companies.map(c => `${c.id}:${c.name}`).join(" | "), ")");
        return _copikonCompanyId;
      }
    }
  }

  // Estrategia 2: listar TODAS las compañías, filtrar por nombre válido / excluir otras
  const allCompanies = await odoo.searchRead(
    "res.company", [], ["id", "name", "vat", "partner_id"], { limit: 100, order: "id asc" }
  );
  debug.tried.push({ strategy: "res.company all", hits: allCompanies.length });

  // Buscar por nombre exacto en el orden de includes
  for (const needle of COPIKON_NAME_INCLUDES) {
    const found = allCompanies.find(c => {
      const n = (c.name || "").toUpperCase();
      if (!n.includes(needle.toUpperCase())) return false;
      // no debe caer en excludes
      return !COPIKON_NAME_EXCLUDES.some(x => n.includes(x.toUpperCase()));
    });
    if (found) {
      _copikonCompanyId = found.id;
      console.log("[getCopikonCompanyId] hit via name", needle, "→", found);
      return _copikonCompanyId;
    }
  }

  // Estrategia 3: cualquier compañía que contenga COPIKON pero no esté en excludes
  const fallback = allCompanies.find(c => {
    const n = (c.name || "").toUpperCase();
    return n.includes("COPIKON") && !COPIKON_NAME_EXCLUDES.some(x => n.includes(x.toUpperCase()));
  });
  if (fallback) {
    _copikonCompanyId = fallback.id;
    console.log("[getCopikonCompanyId] hit via fallback COPIKON", fallback);
    return _copikonCompanyId;
  }

  console.warn("[getCopikonCompanyId] NO MATCH. Companies=", allCompanies.map(c => `${c.id}:${c.name}`).join(" | "));
  return null;
}

// GET /api/erp/companies-debug — lista todas las compañías del ERP (diagnóstico)
app.get("/api/erp/companies-debug", wrap(async (_req, res) => {
  if (!odoo.isConfigured()) return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  try {
    const companies = await odoo.searchRead(
      "res.company", [], ["id", "name", "vat", "partner_id", "currency_id", "parent_id"],
      { limit: 100, order: "id asc" }
    );
    // Además intenta resolver el partner de cada compañía para ver el VAT real del partner
    const partnerIds = companies.map(c => Array.isArray(c.partner_id) ? c.partner_id[0] : null).filter(Boolean);
    const partners = partnerIds.length ? await odoo.searchRead(
      "res.partner", [["id", "in", partnerIds]],
      ["id", "name", "vat"], { limit: 100 }
    ) : [];
    const partnerMap = Object.fromEntries(partners.map(p => [p.id, p]));
    const enriched = companies.map(c => ({
      id: c.id,
      name: c.name,
      company_vat: c.vat || null,
      partner_id: Array.isArray(c.partner_id) ? c.partner_id[0] : c.partner_id,
      partner_vat: (partnerMap[Array.isArray(c.partner_id) ? c.partner_id[0] : c.partner_id] || {}).vat || null,
      parent_id: c.parent_id || null,
    }));
    const detected = await getCopikonCompanyId();
    res.json({ ok: true, count: companies.length, detectedCopikonId: detected, companies: enriched });
  } catch (e) {
    console.error("[companies-debug]", e);
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// Sedes principales visibles por defecto en el UI de requerimientos.
// CCS=Central (Caracas), BTO=Barquisimeto, VAL=Valencia, MCY=Maracay, ATR=Atrium,
// INV=Inversiones, TDA-B=Tienda Copikon, GP1-B=Galpón 1, GP2-B=Galpón 2,
// EXH-C=Exhibición Caracas, ALQ-B=Alquiler.
// BTO (Barquisimeto) es Central — se muestra primero.
const PRIMARY_WAREHOUSE_CODES = ["BTO", "CCS", "VAL", "MCY", "ATR", "INV", "TDA-B", "GP1-B", "GP2-B", "EXH-C", "ALQ-B"];
const CENTRAL_WAREHOUSE_CODE = "BTO";
// Coordenadas aproximadas para calcular "más cercana" (lat, lng)
const WAREHOUSE_COORDS = {
  "CCS":   { lat: 10.4806, lng: -66.9036, city: "Caracas" },
  "BTO":   { lat:  9.9986, lng: -69.3223, city: "Barquisimeto" },
  "VAL":   { lat: 10.1621, lng: -68.0078, city: "Valencia" },
  "MCY":   { lat: 10.2469, lng: -67.5958, city: "Maracay" },
  "ATR":   { lat: 10.4874, lng: -66.8781, city: "Caracas (Atrium)" },
  "INV":   { lat: 10.4750, lng: -66.9000, city: "Caracas (Inversiones)" },
  "TDA-B": { lat:  9.9986, lng: -69.3223, city: "Barquisimeto (Tienda)" },
  "GP1-B": { lat: 10.0100, lng: -69.3300, city: "Barquisimeto (Galpón 1)" },
  "GP2-B": { lat: 10.0100, lng: -69.3300, city: "Barquisimeto (Galpón 2)" },
  "EXH-C": { lat: 10.4806, lng: -66.9036, city: "Caracas (Exhib.)" },
  "ALQ-B": { lat: 10.0100, lng: -69.3300, city: "Barquisimeto (Alquiler)" },
};

// GET /api/erp/warehouses — lista bodegas activas de Copikon C.A. desde Odoo
app.get("/api/erp/warehouses", wrap(async (req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  try {
    const companyId = await getCopikonCompanyId();
    const domain = [["active", "=", true]];
    if (companyId) domain.push(["company_id", "=", companyId]);
    const raw = await odoo.searchRead(
      "stock.warehouse", domain,
      ["id", "name", "code", "lot_stock_id", "partner_id", "company_id"],
      { order: "sequence asc, name asc" }
    );
    // Enriquecer con isPrimary + coords
    const warehouses = raw.map(w => {
      const code = w.code || "";
      const coords = WAREHOUSE_COORDS[code] || null;
      return {
        ...w,
        isPrimary: PRIMARY_WAREHOUSE_CODES.includes(code),
        isCentral: code === CENTRAL_WAREHOUSE_CODE,
        coords,
      };
    });
    const primary = warehouses.filter(w => w.isPrimary);
    // Ordenar primary segun el orden declarado
    primary.sort((a, b) => PRIMARY_WAREHOUSE_CODES.indexOf(a.code) - PRIMARY_WAREHOUSE_CODES.indexOf(b.code));
    const onlyPrimary = String(req.query.primary || "").toLowerCase() === "true";
    res.json({
      ok: true,
      companyId,
      totalCount: warehouses.length,
      primaryCount: primary.length,
      centralCode: CENTRAL_WAREHOUSE_CODE,
      warehouses: onlyPrimary ? primary : warehouses,
      primary,
    });
  } catch (e) {
    console.error("[warehouses]", e);
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// POST /api/erp/stock-by-warehouse/sync
// Recorre bodegas de Copikon C.A. + stock.quant, guarda cache en kv.stockByWarehouse.
app.post("/api/erp/stock-by-warehouse/sync", wrap(async (_req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  try {
    const t0 = Date.now();
    const companyId = await getCopikonCompanyId();
    const whDomain = [["active", "=", true]];
    if (companyId) whDomain.push(["company_id", "=", companyId]);
    const warehouses = await odoo.searchRead(
      "stock.warehouse", whDomain,
      ["id", "name", "code", "view_location_id", "company_id"],
      { order: "sequence asc, name asc" }
    );
    if (!warehouses.length) {
      return res.json({ ok: true, warehouses: 0, products: 0, note: "Sin bodegas activas para Copikon C.A." });
    }

    // Ubicaciones internas de esas bodegas
    const whIds = warehouses.map(w => w.id);
    const allInternal = await odoo.searchRead(
      "stock.location",
      [["usage", "=", "internal"], ["active", "=", true], ["warehouse_id", "in", whIds]],
      ["id", "warehouse_id"],
      { limit: 20000 }
    );
    const internalLocIds = allInternal.map(l => l.id);
    if (!internalLocIds.length) {
      return res.json({ ok: true, warehouses: warehouses.length, products: 0, note: "Sin ubicaciones internas" });
    }

    // Agrupar stock.quant por (product_id, location_id)
    // Paginado defensivo por si excede el límite de Odoo
    const quantGroups = await odoo.readGroup(
      "stock.quant",
      [["location_id", "in", internalLocIds], ["quantity", "!=", 0]],
      ["product_id", "location_id", "quantity"],
      ["product_id", "location_id"],
      { lazy: false, limit: 200000 }
    );

    // Set de warehouse IDs pertenecientes a Copikon C.A. (para filtrar quants
    // cuya ubicación apunte a warehouses de OTRAS companies via inherit).
    const validWhIds = new Set(warehouses.map(w => w.id));

    // locId -> whId (solo si el warehouse está en el set de Copikon C.A.)
    const locToWh = new Map();
    for (const loc of allInternal) {
      const whId = Array.isArray(loc.warehouse_id) ? loc.warehouse_id[0] : null;
      if (whId && validWhIds.has(whId)) locToWh.set(loc.id, whId);
    }
    const whMeta = new Map();
    for (const w of warehouses) whMeta.set(w.id, { name: w.name, code: w.code });

    // { productId: { whId: { warehouseName, warehouseCode, qty } } }
    const stockByWh = {};
    let droppedInvalidWh = 0;
    for (const g of quantGroups) {
      const pid = Array.isArray(g.product_id) ? g.product_id[0] : null;
      const lid = Array.isArray(g.location_id) ? g.location_id[0] : null;
      const qty = Number(g.quantity) || 0;
      if (!pid || !lid) continue;
      const whId = locToWh.get(lid);
      // Descartar quants cuyo warehouse esté fuera de Copikon C.A. (whId invalido
      // o warehouse no top-level) para evitar contaminar el KPI de disponibilidad.
      if (!whId || !validWhIds.has(whId)) { droppedInvalidWh += 1; continue; }
      if (!stockByWh[pid]) stockByWh[pid] = {};
      if (!stockByWh[pid][whId]) {
        const meta = whMeta.get(whId) || { name: "?", code: "?" };
        stockByWh[pid][whId] = { warehouseName: meta.name, warehouseCode: meta.code, qty: 0 };
      }
      stockByWh[pid][whId].qty += qty;
    }

    const payload = {
      companyId,
      warehouses: warehouses.map(w => ({ id: w.id, name: w.name, code: w.code })),
      stockByProduct: stockByWh,
      updatedAt: new Date().toISOString(),
      productCount: Object.keys(stockByWh).length,
      elapsedMs: Date.now() - t0,
    };
    await pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      ["stockByWarehouse", JSON.stringify(payload), Date.now()]
    );
    res.json({
      ok: true,
      companyId,
      warehouses: warehouses.length,
      warehouseList: payload.warehouses,
      products: payload.productCount,
      quantRows: quantGroups.length,
      droppedInvalidWh,
      elapsedMs: payload.elapsedMs,
    });
  } catch (e) {
    console.error("[sync-stock-by-warehouse]", e);
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// ═══════════════════════════════════════════════════════════════════════════
// COMPRAS ODOO (RFQ + PO) — Copikon C.A. company_id=12
// ═══════════════════════════════════════════════════════════════════════════
// Estados en purchase.order.state:
//   draft      = RFQ borrador
//   sent       = RFQ enviada al proveedor
//   to approve = requiere aprobación
//   purchase   = PO confirmada (compromiso de compra)
//   done       = PO cerrada / recibida completa
//   cancel     = cancelada
//
// Sincroniza compras + calcula stock en tránsito (qty pendiente por recibir)
// agrupado por product_id. Guarda en kv.purchasesInTransit para el frontend.

const PURCHASE_ACTIVE_STATES = ["draft", "sent", "to approve", "purchase"];
// 'done' y 'cancel' se excluyen: done ya sumó al stock físico, cancel no cuenta.

async function fetchOdooPurchases(companyId) {
  const domain = [
    ["state", "in", PURCHASE_ACTIVE_STATES],
  ];
  if (companyId) domain.push(["company_id", "=", companyId]);

  const orders = await odoo.searchRead(
    "purchase.order",
    domain,
    [
      "id", "name", "state", "partner_id", "date_order", "date_planned",
      "amount_total", "currency_id", "picking_type_id", "company_id",
      "user_id", "origin", "notes",
    ],
    { order: "date_order desc", limit: 5000 }
  );
  if (!orders.length) return { orders: [], lines: [] };

  const orderIds = orders.map(o => o.id);
  const lines = await odoo.searchRead(
    "purchase.order.line",
    [["order_id", "in", orderIds]],
    [
      "id", "order_id", "product_id", "name", "product_qty", "qty_received",
      "qty_invoiced", "price_unit", "price_subtotal", "date_planned",
      "product_uom", "currency_id",
    ],
    { limit: 100000 }
  );

  // Bodega destino de cada orden (via picking_type_id.warehouse_id)
  const pickingTypeIds = Array.from(new Set(
    orders.map(o => Array.isArray(o.picking_type_id) ? o.picking_type_id[0] : null).filter(Boolean)
  ));
  const pickingTypes = pickingTypeIds.length ? await odoo.searchRead(
    "stock.picking.type",
    [["id", "in", pickingTypeIds]],
    ["id", "name", "warehouse_id"],
  ) : [];
  const pickingTypeToWh = new Map();
  for (const pt of pickingTypes) {
    const whId = Array.isArray(pt.warehouse_id) ? pt.warehouse_id[0] : null;
    const whName = Array.isArray(pt.warehouse_id) ? pt.warehouse_id[1] : null;
    pickingTypeToWh.set(pt.id, { warehouseId: whId, warehouseName: whName });
  }

  const enrichedOrders = orders.map(o => {
    const ptId = Array.isArray(o.picking_type_id) ? o.picking_type_id[0] : null;
    const wh = ptId ? pickingTypeToWh.get(ptId) : null;
    return {
      id: o.id,
      name: o.name,
      state: o.state,
      supplierId: Array.isArray(o.partner_id) ? o.partner_id[0] : null,
      supplierName: Array.isArray(o.partner_id) ? o.partner_id[1] : null,
      dateOrder: o.date_order,
      datePlanned: o.date_planned,
      amountTotal: o.amount_total,
      currency: Array.isArray(o.currency_id) ? o.currency_id[1] : null,
      warehouseId: wh?.warehouseId || null,
      warehouseName: wh?.warehouseName || null,
      buyerName: Array.isArray(o.user_id) ? o.user_id[1] : null,
      origin: o.origin || null,
      notes: o.notes || null,
    };
  });

  const enrichedLines = lines.map(l => ({
    id: l.id,
    orderId: Array.isArray(l.order_id) ? l.order_id[0] : null,
    orderName: Array.isArray(l.order_id) ? l.order_id[1] : null,
    productId: Array.isArray(l.product_id) ? l.product_id[0] : null,
    productName: Array.isArray(l.product_id) ? l.product_id[1] : null,
    description: l.name,
    qtyOrdered: Number(l.product_qty) || 0,
    qtyReceived: Number(l.qty_received) || 0,
    qtyPending: Math.max(0, (Number(l.product_qty) || 0) - (Number(l.qty_received) || 0)),
    qtyInvoiced: Number(l.qty_invoiced) || 0,
    priceUnit: Number(l.price_unit) || 0,
    priceSubtotal: Number(l.price_subtotal) || 0,
    datePlanned: l.date_planned,
    uom: Array.isArray(l.product_uom) ? l.product_uom[1] : null,
  }));

  return { orders: enrichedOrders, lines: enrichedLines };
}

// POST /api/erp/purchases/sync-odoo — sincroniza RFQ+PO desde Odoo
app.post("/api/erp/purchases/sync-odoo", wrap(async (_req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  try {
    const t0 = Date.now();
    const companyId = await getCopikonCompanyId();
    if(_req.purchaseServiceSync && companyId!==12)return res.status(409).json({ok:false,error:"Compañía de Compras inesperada"});
    const { orders, lines } = await fetchOdooPurchases(companyId);

    // Agregar por producto: qtyPending total + lista de órdenes que lo traen
    const orderById = new Map(orders.map(o => [o.id, o]));
    const inTransitByProduct = {};
    for (const l of lines) {
      if (!l.productId || l.qtyPending <= 0) continue;
      const o = orderById.get(l.orderId);
      if (!o) continue;
      // Solo estados activos suman a en tránsito (draft/sent/to approve/purchase)
      if (!PURCHASE_ACTIVE_STATES.includes(o.state)) continue;

      if (!inTransitByProduct[l.productId]) {
        inTransitByProduct[l.productId] = {
          productId: l.productId,
          productName: l.productName,
          qtyPending: 0,
          valueUsd: 0,
          orders: [],
        };
      }
      const entry = inTransitByProduct[l.productId];
      entry.qtyPending += l.qtyPending;
      entry.valueUsd += l.qtyPending * l.priceUnit;
      entry.orders.push({
        orderId: o.id,
        orderName: o.name,
        state: o.state,
        supplierName: o.supplierName,
        datePlanned: l.datePlanned || o.datePlanned,
        qtyPending: l.qtyPending,
        priceUnit: l.priceUnit,
        warehouseName: o.warehouseName,
      });
    }

    const payload = {
      companyId,
      orders,
      lines,
      inTransitByProduct,
      updatedAt: new Date().toISOString(),
      orderCount: orders.length,
      lineCount: lines.length,
      productCount: Object.keys(inTransitByProduct).length,
      elapsedMs: Date.now() - t0,
    };
    await pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      ["purchasesInTransit", JSON.stringify(payload), Date.now()]
    );
    res.json({
      ok: true,
      companyId,
      orderCount: payload.orderCount,
      lineCount: payload.lineCount,
      productCount: payload.productCount,
      elapsedMs: payload.elapsedMs,
      breakdownByState: orders.reduce((acc, o) => {
        acc[o.state] = (acc[o.state] || 0) + 1;
        return acc;
      }, {}),
    });
  } catch (e) {
    console.error("[sync-purchases-odoo]", e);
    res.status(500).json({ ok: false, error: e.message });
  }
}));

// GET /api/erp/purchases — lista de RFQ + PO cacheadas
// Query params:
//   ?state=draft,sent,purchase   filtrar por estados (default: todos)
//   ?productOdooIds=1,2,3        filtrar solo órdenes que contengan estos productos
app.get("/api/erp/purchases", wrap(async (req, res) => {
  const r = await pool.query("SELECT value, updated_at FROM kv WHERE key = 'purchasesInTransit'");
  const payload = r.rows[0]?.value || null;
  if (!payload) {
    return res.json({ ok: true, cached: false, orders: [], lines: [], updatedAt: null });
  }
  const stateFilter = String(req.query.state || "").split(",").map(s => s.trim()).filter(Boolean);
  const productFilter = String(req.query.productOdooIds || "").split(",").map(s => Number(s.trim())).filter(Boolean);

  let orders = payload.orders || [];
  let lines = payload.lines || [];
  if(req.baifaPurchaseScope){
    const scoped=scopedPurchaseOrders(payload);
    if(!scoped)return res.status(503).json({message:"No se pudo verificar la compañía de las compras."});
    orders=scoped.orders;lines=scoped.lines;
  }

  if (stateFilter.length) {
    orders = orders.filter(o => stateFilter.includes(o.state));
    const orderIds = new Set(orders.map(o => o.id));
    lines = lines.filter(l => orderIds.has(l.orderId));
  }
  if (productFilter.length) {
    const pset = new Set(productFilter);
    lines = lines.filter(l => pset.has(l.productId));
    const orderIds = new Set(lines.map(l => l.orderId));
    orders = orders.filter(o => orderIds.has(o.id));
  }

  res.json({
    ok: true,
    cached: true,
    orders,
    lines,
    orderCount: orders.length,
    lineCount: lines.length,
    updatedAt: payload.updatedAt,
    ...(req.baifaPurchaseScope?{companyId:12,supplierId:202455}:{}),
    breakdownByState: orders.reduce((acc, o) => {
      acc[o.state] = (acc[o.state] || 0) + 1;
      return acc;
    }, {}),
  });
}));

// GET /api/erp/purchases/in-transit-stock — mapa producto → cantidad pendiente
// Uso: sumar al KPI Valor Inventario y a la columna 'En tránsito' del listado.
app.get("/api/erp/purchases/in-transit-stock", wrap(async (_req, res) => {
  const r = await pool.query("SELECT value, updated_at FROM kv WHERE key = 'purchasesInTransit'");
  const payload = r.rows[0]?.value || null;
  if (!payload) {
    return res.json({ ok: true, cached: false, inTransitByProduct: {}, updatedAt: null });
  }
  res.json({
    ok: true,
    cached: true,
    inTransitByProduct: payload.inTransitByProduct || {},
    productCount: Object.keys(payload.inTransitByProduct || {}).length,
    updatedAt: payload.updatedAt,
  });
}));

// GET /api/erp/stock-by-warehouse — devuelve el cache
// Query params:
//   ?odooIds=1,2,3      filtra por odoo product ids
//   ?primary=true       solo bodegas principales en la respuesta
//   ?suggest=true       agrega suggestion { origin, reason } por producto
app.get("/api/erp/stock-by-warehouse", wrap(async (req, res) => {
  const r = await pool.query("SELECT value, updated_at FROM kv WHERE key = 'stockByWarehouse'");
  const payload = r.rows[0]?.value || null;
  if (!payload) {
    return res.json({ ok: true, cached: false, warehouses: [], primary: [], stockByProduct: {} });
  }
  const filter = String(req.query.odooIds || "").trim();
  const onlyPrimary = String(req.query.primary || "").toLowerCase() === "true";
  const withSuggest = String(req.query.suggest || "").toLowerCase() === "true";

  // Enriquecer bodegas del cache con isPrimary/isCentral por CODE
  const allWhs = (payload.warehouses || []).map(w => ({
    ...w,
    isPrimary: PRIMARY_WAREHOUSE_CODES.includes(w.code || ""),
    isCentral: (w.code || "") === CENTRAL_WAREHOUSE_CODE,
  }));
  const primary = allWhs.filter(w => w.isPrimary)
    .sort((a, b) => PRIMARY_WAREHOUSE_CODES.indexOf(a.code) - PRIMARY_WAREHOUSE_CODES.indexOf(b.code));
  const primaryIds = new Set(primary.map(w => w.id));

  let stockByProduct = payload.stockByProduct || {};
  if (filter) {
    const ids = new Set(filter.split(",").map(s => Number(s.trim())).filter(Boolean));
    stockByProduct = Object.fromEntries(
      Object.entries(stockByProduct).filter(([k]) => ids.has(Number(k)))
    );
  }

  // Si solo se piden bodegas primarias, filtrar también el stock por producto
  if (onlyPrimary) {
    stockByProduct = Object.fromEntries(
      Object.entries(stockByProduct).map(([pid, byWh]) => [
        pid,
        Object.fromEntries(Object.entries(byWh).filter(([whId]) => primaryIds.has(Number(whId))))
      ])
    );
  }

  // Sugerencia de origen: Central > mayor stock (primary only)
  let suggestions = null;
  if (withSuggest) {
    suggestions = {};
    for (const [pid, byWh] of Object.entries(stockByProduct)) {
      // 1. Buscar en central (CCS)
      const central = primary.find(w => w.isCentral);
      if (central && byWh[central.id] && Number(byWh[central.id].qty) > 0) {
        suggestions[pid] = {
          origin: "warehouse",
          warehouseId: central.id,
          warehouseCode: central.code,
          warehouseName: central.name,
          qty: Number(byWh[central.id].qty),
          reason: "central",
        };
        continue;
      }
      // 2. Sucursal con mayor stock (entre primaries)
      const primaryEntries = Object.entries(byWh)
        .filter(([whId]) => primaryIds.has(Number(whId)))
        .map(([whId, s]) => ({ whId: Number(whId), qty: Number(s.qty) || 0, name: s.warehouseName, code: s.warehouseCode }))
        .filter(e => e.qty > 0)
        .sort((a, b) => b.qty - a.qty);
      if (primaryEntries.length) {
        const top = primaryEntries[0];
        suggestions[pid] = {
          origin: "warehouse",
          warehouseId: top.whId,
          warehouseCode: top.code,
          warehouseName: top.name,
          qty: top.qty,
          reason: "max-stock",
        };
        continue;
      }
      // 3. Sin stock → Compras
      suggestions[pid] = { origin: "purchase", reason: "no-stock" };
    }
  }

  res.json({
    ok: true,
    cached: true,
    updatedAt: payload.updatedAt,
    warehouses: onlyPrimary ? primary : allWhs,
    primary,
    centralCode: CENTRAL_WAREHOUSE_CODE,
    primaryCodes: PRIMARY_WAREHOUSE_CODES,
    stockByProduct,
    productCount: Object.keys(stockByProduct).length,
    suggestions,
  });
}));

// GET /api/erp/analysis/turnover-6m
// Análisis de rotación de inventario de Copikon C.A. últimos 6 meses.
// Devuelve por SKU: stock actual (total), unidades vendidas 6M,
// costo estándar, precio de venta, valor de inventario. Optimizado para exportar.
app.get("/api/erp/analysis/turnover-6m", wrap(async (req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado" });
  }
  const t0 = Date.now();
  const companyId = await getCopikonCompanyId();
  if (!companyId) return res.status(500).json({ ok: false, error: "companyId Copikon C.A. no detectado" });

  const now = new Date();
  const start = new Date(now.getTime() - 183 * 24 * 60 * 60 * 1000);
  const startStr = start.toISOString().slice(0, 19).replace("T", " ");

  // 1) Productos storables activos
  const products = await odoo.searchRead(
    "product.product",
    [
      ["active", "=", true],
      ["type", "=", "product"],
      ["sale_ok", "=", true],
      "|", ["company_id", "=", false], ["company_id", "=", companyId],
    ],
    [
      "id", "default_code", "name", "categ_id",
      "list_price", "standard_price",
      "x_studio_costo_landed", "x_studio_precio_mnimo_de_venta",
      "x_studio_marca", "x_studio_marca_1",
      "company_id", "uom_id",
    ],
    { limit: 20000 }
  );

  const byKey = new Map();
  for (const p of products) {
    const sku = (p.default_code || "").trim();
    const cid = Array.isArray(p.company_id) ? p.company_id[0] : p.company_id;
    const key = sku || `NOSKU-${p.id}`;
    const existing = byKey.get(key);
    if (!existing || (cid === companyId && existing.companyId !== companyId)) {
      byKey.set(key, {
        id: p.id,
        sku,
        name: p.name,
        categ: Array.isArray(p.categ_id) ? p.categ_id[1] : "",
        marca: p.x_studio_marca_1 || p.x_studio_marca || "",
        listPrice: Number(p.list_price) || 0,
        costPrice: Number(p.standard_price) || 0,
        costLanded: Number(p.x_studio_costo_landed) || 0,
        priceMin: Number(p.x_studio_precio_mnimo_de_venta) || 0,
        companyId: cid,
        uom: Array.isArray(p.uom_id) ? p.uom_id[1] : "",
      });
    }
  }
  const productIds = Array.from(byKey.values()).map(p => p.id);

  // 2) Ventas 6M via sale.order.line
  let salesGrouped = [];
  try {
    salesGrouped = await odoo.readGroup(
      "sale.order.line",
      [
        ["company_id", "=", companyId],
        ["state", "in", ["sale", "done"]],
        ["order_id.date_order", ">=", startStr],
        ["product_id", "in", productIds],
      ],
      ["product_id", "product_uom_qty:sum", "price_subtotal:sum"],
      ["product_id"],
      { limit: 20000 }
    );
  } catch (e) {
    console.error("[turnover-6m] sale.order.line read_group error:", e.message);
  }
  const salesByPid = new Map();
  for (const g of salesGrouped) {
    const pid = Array.isArray(g.product_id) ? g.product_id[0] : g.product_id;
    salesByPid.set(pid, {
      qty: Number(g.product_uom_qty) || 0,
      revenue: Number(g.price_subtotal) || 0,
    });
  }

  // 3) Stock actual por producto (sum de stock.quant en ubicaciones internas)
  // Primero obtener location_ids internas de la compañía
  const internalLocs = await odoo.searchRead(
    "stock.location",
    [["usage", "=", "internal"], ["company_id", "=", companyId]],
    ["id"],
    { limit: 500 }
  );
  const internalLocIds = internalLocs.map(l => l.id);
  let quantsGrouped = [];
  try {
    quantsGrouped = await odoo.readGroup(
      "stock.quant",
      [
        ["product_id", "in", productIds],
        ["location_id", "in", internalLocIds],
      ],
      ["product_id", "quantity:sum"],
      ["product_id"],
      { limit: 20000 }
    );
  } catch (e) {
    console.error("[turnover-6m] stock.quant read_group error:", e.message);
  }
  const stockByPid = new Map();
  for (const g of quantsGrouped) {
    const pid = Array.isArray(g.product_id) ? g.product_id[0] : g.product_id;
    stockByPid.set(pid, Number(g.quantity) || 0);
  }

  // 4) Consolidar
  const rows = [];
  for (const p of byKey.values()) {
    const sales = salesByPid.get(p.id) || { qty: 0, revenue: 0 };
    const stock = stockByPid.get(p.id) || 0;
    const cost = p.costPrice || 0;
    // Preferir costo landed si existe (Odoo Studio), luego standard_price, si nada usar precio*0.5 como proxy
    const effCost = p.costLanded || cost || (p.listPrice ? +(p.listPrice * 0.5).toFixed(2) : 0);
    rows.push({
      productId: p.id,
      sku: p.sku,
      name: p.name,
      category: p.categ,
      brand: p.marca,
      uom: p.uom,
      stockQty: stock,
      costUsd: effCost,
      costLandedUsd: p.costLanded,
      costStandardUsd: cost,
      priceUsd: p.listPrice,
      priceMinUsd: p.priceMin,
      stockValueUsd: +(stock * effCost).toFixed(2),
      qtySold6m: sales.qty,
      revenue6mUsd: +sales.revenue.toFixed(2),
    });
  }

  res.json({
    ok: true,
    generatedAt: new Date().toISOString(),
    windowStart: startStr,
    companyId,
    productCount: rows.length,
    withStock: rows.filter(r => r.stockQty > 0).length,
    withSales: rows.filter(r => r.qtySold6m > 0).length,
    tookMs: Date.now() - t0,
    rows,
  });
}));

// GET /api/erp/products/odoo-image/:odooId — sirve la imagen del producto desde Odoo (on-demand)
// Cache 24h en cliente. Reduce el payload del catálogo (imagenes lazy).
const _odooImageCache = new Map(); // odooId -> { dataUrl, at }
const ODOO_IMG_TTL = 12 * 60 * 60 * 1000; // 12h
app.get("/api/erp/products/odoo-image/:odooId", wrap(async (req, res) => {
  const id = Number(req.params.odooId);
  if (!id) return res.status(400).json({ error: "invalid id" });
  const now = Date.now();
  const cached = _odooImageCache.get(id);
  if (cached && (now - cached.at) < ODOO_IMG_TTL) {
    res.set("Cache-Control", "public, max-age=86400");
    return res.type("image/jpeg").send(cached.buffer);
  }
  try {
    const rows = await odoo.searchRead("product.product", [["id", "=", id]], ["image_128"], { limit: 1 });
    const b64 = rows[0]?.image_128;
    if (!b64) return res.status(404).end();
    const buffer = Buffer.from(b64, "base64");
    _odooImageCache.set(id, { buffer, at: now });
    // limpiar cache si crece demasiado
    if (_odooImageCache.size > 500) {
      const oldest = Array.from(_odooImageCache.entries())
        .sort((a, b) => a[1].at - b[1].at)
        .slice(0, 100);
      for (const [k] of oldest) _odooImageCache.delete(k);
    }
    res.set("Cache-Control", "public, max-age=86400");
    res.type("image/jpeg").send(buffer);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}));

// ───── Adjuntos de tareas de proyectos ──────────────────────
// Los attachments viven inline en cada projectTask bajo la propiedad
// `attachments` (array). dataUrl base64 embebido (max 25MB por request).

function parseAttachments(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === "string" && v) {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
  }
  return [];
}

// Almacenamiento de blobs de adjuntos de tareas en filas kv separadas.
// Clave: `task-attachment:<fileId>` — así la tarea guarda solo metadatos +
// referencia (fileId) y NO se carga el blob al listar tareas.
async function readTaskAttachmentBlob(fileId) {
  const r = await pool.query("SELECT value FROM kv WHERE key = $1", [`task-attachment:${fileId}`]);
  if (!r.rows[0]) return null;
  const v = r.rows[0].value;
  if (!v || typeof v !== "object") return null;
  return v;
}
async function writeTaskAttachmentBlob(fileId, data) {
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [`task-attachment:${fileId}`, JSON.stringify(data), Date.now()]
  );
}
async function deleteTaskAttachmentBlob(fileId) {
  await pool.query("DELETE FROM kv WHERE key = $1", [`task-attachment:${fileId}`]);
}

// Límite por adjunto de tarea (Postgres puede soportar filas grandes, pero el body-parser limita a 150 MB)
const TASK_ATTACHMENT_MAX_BYTES = 100 * 1024 * 1024; // 100 MB por archivo

// POST /api/project-tasks/:id/attachments — agregar adjunto
app.post("/api/project-tasks/:id/attachments", wrap(async (req, res) => {
  const taskId = Number(req.params.id);
  const items = await readCol("projectTasks");
  const idx = items.findIndex((t) => Number(t.id) === taskId);
  if (idx < 0) return res.status(404).json({ message: "task not found" });
  const body = req.body || {};
  const mime = body.mimeType || "application/octet-stream";
  const rawB64 = typeof body.dataBase64 === "string" ? body.dataBase64.replace(/\s/g, "") : "";

  // Validar tamaño antes de escribir
  const size = body.size ?? (rawB64 ? Math.floor((rawB64.length * 3) / 4) : 0);
  if (size > TASK_ATTACHMENT_MAX_BYTES) {
    return res.status(413).json({ message: `archivo excede ${Math.round(TASK_ATTACHMENT_MAX_BYTES/1024/1024)} MB` });
  }

  const attId = `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const newAttachment = {
    id: attId,
    filename: body.filename || "archivo",
    mimeType: mime,
    size,
    uploadedAt: new Date().toISOString(),
    uploadedBy: body.uploadedBy ?? null,
    uploadedByName: body.uploadedByName ?? null,
  };

  // Guardar el blob en su propia fila kv (fuera de projectTasks) para no
  // inflar la fila de la tarea y evitar timeouts/rechazo del UPDATE.
  if (rawB64) {
    try {
      await writeTaskAttachmentBlob(attId, {
        filename: newAttachment.filename,
        mimeType: mime,
        dataBase64: rawB64,
        size,
        uploadedAt: newAttachment.uploadedAt,
      });
      newAttachment.blobId = attId; // marcador: el blob vive en task-attachment:<attId>
    } catch (e) {
      return res.status(500).json({ message: "no se pudo guardar el archivo", error: e?.message || String(e) });
    }
  } else if (body.dataUrl) {
    // Cliente viejo: dataUrl inline (legacy). Aceptado pero se almacena en la fila de la tarea.
    newAttachment.dataUrl = body.dataUrl;
  }

  const current = parseAttachments(items[idx].attachments);
  items[idx] = { ...items[idx], attachments: [...current, newAttachment] };
  await writeCol("projectTasks", items);
  res.status(201).json(newAttachment);
}));

// GET /api/project-tasks/:id/attachments/:attId — descargar
app.get("/api/project-tasks/:id/attachments/:attId", wrap(async (req, res) => {
  const taskId = Number(req.params.id);
  const attId = req.params.attId;
  const items = await readCol("projectTasks");
  const task = items.find((t) => Number(t.id) === taskId);
  if (!task) return res.status(404).json({ message: "task not found" });
  const atts = parseAttachments(task.attachments);
  const att = atts.find((a) => a.id === attId);
  if (!att) return res.status(404).json({ message: "attachment not found" });

  const download = req.query.download === "1";

  // 1) Nuevo esquema: blob en fila kv separada
  if (att.blobId) {
    const blob = await readTaskAttachmentBlob(att.blobId);
    if (blob && blob.dataBase64) {
      const buf = Buffer.from(blob.dataBase64, "base64");
      res.setHeader("Content-Type", blob.mimeType || att.mimeType || "application/octet-stream");
      if (download) res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(att.filename || blob.filename || "archivo")}"`);
      else res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(att.filename || blob.filename || "archivo")}"`);
      res.setHeader("Content-Length", buf.length);
      return res.end(buf);
    }
  }

  // 2) Legacy: dataUrl inline en la propia tarea
  if (att.dataUrl && typeof att.dataUrl === "string") {
    const m = att.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (m) {
      const buf = Buffer.from(m[2], "base64");
      res.setHeader("Content-Type", m[1]);
      if (download) res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(att.filename || "archivo")}"`);
      return res.end(buf);
    }
  }

  // 3) Solo metadata
  res.json(att);
}));

// DELETE /api/project-tasks/:id/attachments/:attId — eliminar adjunto
app.delete("/api/project-tasks/:id/attachments/:attId", wrap(async (req, res) => {
  const taskId = Number(req.params.id);
  const attId = req.params.attId;
  const items = await readCol("projectTasks");
  const idx = items.findIndex((t) => Number(t.id) === taskId);
  if (idx < 0) return res.status(404).json({ message: "task not found" });
  const current = parseAttachments(items[idx].attachments);
  const target = current.find((a) => a.id === attId);
  const next = current.filter((a) => a.id !== attId);
  items[idx] = { ...items[idx], attachments: next };
  await writeCol("projectTasks", items);
  // Best-effort: borrar también el blob asociado si existía
  if (target?.blobId) {
    try { await deleteTaskAttachmentBlob(target.blobId); } catch (e) { console.warn("[task-attachment] no se pudo borrar blob", e?.message || e); }
  }
  res.json({ ok: true });
}));

// POST /api/admin/migrate-task-attachments — mueve adjuntos legacy (dataUrl inline)
// a filas separadas task-attachment:<id> para desinflar la fila projectTasks.
app.post("/api/admin/migrate-task-attachments", wrap(async (req, res) => {
  const items = await readCol("projectTasks");
  let migratedCount = 0;
  let bytesFreed = 0;
  let taskCount = 0;
  const errors = [];

  for (let i = 0; i < items.length; i++) {
    const t = items[i];
    const atts = parseAttachments(t.attachments);
    if (!atts.length) continue;
    let changedInTask = false;
    const nextAtts = [];
    for (const att of atts) {
      // Solo migrar los que tienen dataUrl inline y NO blobId
      if (att && att.dataUrl && !att.blobId && typeof att.dataUrl === "string") {
        const m = att.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (m) {
          const mime = m[1];
          const b64 = m[2];
          const blobId = att.id || `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          try {
            await writeTaskAttachmentBlob(blobId, {
              filename: att.filename || "archivo",
              mimeType: mime,
              dataBase64: b64,
              size: Math.floor((b64.length * 3) / 4),
              uploadedAt: att.uploadedAt || new Date().toISOString(),
            });
            const migrated = { ...att, blobId, mimeType: att.mimeType || mime, size: att.size || Math.floor((b64.length * 3) / 4) };
            delete migrated.dataUrl;
            delete migrated.storagePath;
            nextAtts.push(migrated);
            migratedCount++;
            bytesFreed += att.dataUrl.length;
            changedInTask = true;
            continue;
          } catch (e) {
            errors.push({ taskId: t.id, attId: att.id, error: String(e?.message || e) });
            nextAtts.push(att); // conservar sin migrar en caso de error
            continue;
          }
        }
      }
      // Adjuntos con storagePath (formato viejo distinto) o ya migrados
      nextAtts.push(att);
    }
    if (changedInTask) {
      items[i] = { ...t, attachments: nextAtts };
      taskCount++;
    }
  }

  if (migratedCount > 0) {
    await writeCol("projectTasks", items);
  }

  res.json({
    ok: true,
    migratedAttachments: migratedCount,
    tasksTouched: taskCount,
    approxBytesFreed: bytesFreed,
    approxMBFreed: (bytesFreed / 1024 / 1024).toFixed(2),
    errors,
  });
}));

// PATCH /api/admin/users/:id — credenciales/permisos
app.patch("/api/admin/users/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const items = await readCol("employees");
  const idx = items.findIndex((e) => Number(e.id) === id);
  if (idx < 0) return res.status(404).json({ message: "not found" });
  const body = { ...(req.body || {}) };
  // Normalizar: el frontend manda arrays pero algunas filas viejas usan JSON-string
  if (Array.isArray(body.moduleAccess)) body.moduleAccess = body.moduleAccess;
  if (Array.isArray(body.menuAccess)) body.menuAccess = body.menuAccess;
  items[idx] = { ...items[idx], ...body };
  await writeCol("employees", items);
  res.json(items[idx]);
}));

// POST /api/admin/users/:id/reset-password — reset al cédula o copikon2026
app.post("/api/admin/users/:id/reset-password", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const items = await readCol("employees");
  const idx = items.findIndex((e) => Number(e.id) === id);
  if (idx < 0) return res.status(404).json({ message: "not found" });
  const cedula = items[idx].cedula && String(items[idx].cedula).trim();
  const newPass = cedula || "copikon2026";
  items[idx] = { ...items[idx], password: newPass, mustChangePassword: 1 };
  await writeCol("employees", items);
  res.json({ ok: true, newPassword: newPass });
}));

// ───── Credenciales de partners externos ───────────────────
// POST /api/sales-partners/:id/set-credentials — { username, password, canLogin }
app.post("/api/sales-partners/:id/set-credentials", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const arr = await readCol("salesPartners").catch(() => []);
  if (!Array.isArray(arr)) return res.status(404).json({ message: "not found" });
  const idx = arr.findIndex((p) => Number(p.id) === id);
  if (idx < 0) return res.status(404).json({ message: "partner not found" });
  const body = req.body || {};
  const updates = {};
  if (typeof body.username === "string") {
    const u = body.username.trim().toLowerCase();
    if (u) {
      // Validar unicidad contra employees y otros partners
      const employees = await readCol("employees").catch(() => []);
      const empClash = (employees || []).some((e) => e && String(e.username || "").toLowerCase() === u);
      const partnerClash = arr.some((p, i) => i !== idx && String(p.username || "").toLowerCase() === u);
      if (empClash || partnerClash) {
        return res.status(409).json({ message: "El nombre de usuario ya está en uso" });
      }
      updates.username = u;
    } else {
      updates.username = "";
    }
  }
  if (typeof body.password === "string" && body.password.length > 0) {
    if (body.password.length < 6) {
      return res.status(400).json({ message: "La contraseña debe tener al menos 6 caracteres" });
    }
    updates.password = body.password;
    updates.mustChangePassword = body.mustChangePassword ? 1 : 0;
  }
  if (typeof body.canLogin === "boolean") {
    updates.canLogin = body.canLogin;
  }
  arr[idx] = { ...arr[idx], ...updates };
  await writeCol("salesPartners", arr);
  const safe = { ...arr[idx] };
  delete safe.password;
  res.json({ ok: true, partner: safe });
}));

// ───── Acceso a Partners Externos (panel Usuarios y Permisos) ─────
// Endpoints "one-click" para gestionar credenciales desde el panel admin,
// análogos a los de technical-providers. Genera username/password si no
// se proveen y devuelve las credenciales en la respuesta.

function generatePartnerUsername(p) {
  const email = String(p.email || "").trim().toLowerCase();
  if (email.includes("@")) {
    const local = email.split("@")[0];
    const clean = local.replace(/[^a-z0-9.]/g, "").slice(0, 24);
    if (clean) return clean;
  }
  const first = String(p.firstName || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  const last = String(p.lastName || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (first && last) return `${first}.${last}`.slice(0, 30);
  if (first) return first;
  return `partner${p.id}`;
}

function generatePartnerPassword() {
  const chars = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 10; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

// GET /api/admin/sales-partners — lista para panel Usuarios y Permisos
app.get("/api/admin/sales-partners", wrap(async (_req, res) => {
  const arr = await readCol("salesPartners").catch(() => []);
  const out = (arr || []).map((p) => {
    const safe = { ...p };
    delete safe.password;
    safe.hasLogin = !!(p.username && p.password && p.canLogin !== false);
    safe.hasPassword = !!p.password;
    return safe;
  });
  res.json(out);
}));

// POST /api/admin/sales-partners/:id/grant-access — crea o reactiva acceso
app.post("/api/admin/sales-partners/:id/grant-access", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const arr = await readCol("salesPartners").catch(() => []);
  const idx = (arr || []).findIndex((p) => Number(p.id) === id);
  if (idx < 0) return res.status(404).json({ message: "partner not found" });
  const p = arr[idx];
  const body = req.body || {};

  let username = String(body.username || p.username || "").trim().toLowerCase();
  if (!username) username = generatePartnerUsername(p);
  // Validar unicidad
  const employees = await readCol("employees").catch(() => []);
  const empClash = (employees || []).some((e) => e && String(e.username || "").toLowerCase() === username);
  const partnerClash = arr.some((other, i) => i !== idx && String(other.username || "").toLowerCase() === username);
  if (empClash || partnerClash) {
    // probar variantes con sufijo numérico
    let resolved = false;
    for (let i = 2; i <= 99; i++) {
      const candidate = `${username}${i}`;
      const c1 = (employees || []).some((e) => e && String(e.username || "").toLowerCase() === candidate);
      const c2 = arr.some((other, j) => j !== idx && String(other.username || "").toLowerCase() === candidate);
      if (!c1 && !c2) { username = candidate; resolved = true; break; }
    }
    if (!resolved) return res.status(409).json({ message: "No se pudo generar un username único" });
  }

  const password = String(body.password || "").trim() || generatePartnerPassword();
  if (password.length < 6) return res.status(400).json({ message: "La contraseña debe tener al menos 6 caracteres" });

  arr[idx] = {
    ...p,
    username,
    password,
    canLogin: true,
    mustChangePassword: 1,
  };
  await writeCol("salesPartners", arr);
  res.json({
    ok: true,
    action: p.username && p.password ? "updated" : "created",
    partnerId: id,
    username,
    password,
  });
}));

// POST /api/admin/sales-partners/:id/reset-access — resetea contraseña
app.post("/api/admin/sales-partners/:id/reset-access", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const arr = await readCol("salesPartners").catch(() => []);
  const idx = (arr || []).findIndex((p) => Number(p.id) === id);
  if (idx < 0) return res.status(404).json({ message: "partner not found" });
  const p = arr[idx];
  if (!p.username) return res.status(400).json({ message: "El partner no tiene acceso aún. Usá grant-access primero." });
  const newPassword = String(req.body?.password || "").trim() || generatePartnerPassword();
  if (newPassword.length < 6) return res.status(400).json({ message: "La contraseña debe tener al menos 6 caracteres" });
  arr[idx] = { ...p, password: newPassword, canLogin: true, mustChangePassword: 1 };
  await writeCol("salesPartners", arr);
  res.json({ ok: true, partnerId: id, username: p.username, newPassword });
}));

// DELETE /api/admin/sales-partners/:id/revoke-access — revoca acceso (mantiene partner)
app.delete("/api/admin/sales-partners/:id/revoke-access", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const arr = await readCol("salesPartners").catch(() => []);
  const idx = (arr || []).findIndex((p) => Number(p.id) === id);
  if (idx < 0) return res.status(404).json({ message: "partner not found" });
  arr[idx] = { ...arr[idx], canLogin: false };
  await writeCol("salesPartners", arr);
  res.json({ ok: true, partnerId: id });
}));

// ───── Acceso a técnicos externos (proveedores) ────────────
// Cada proveedor externo puede tener un "employee sintético" asociado vía
// providerId. Este empleado existe solo para autenticar y aparecer como
// usuario del PWA en modo campo. NO se debe mostrar en organigrama ni
// listados de personal interno.

function normalizeUsernameFromEmail(emailOrName) {
  const s = String(emailOrName || "").trim();
  if (!s) return "";
  // Si parece email, usar parte local o el email completo
  if (s.includes("@")) return s.toLowerCase().replace(/\s+/g, "");
  return s.toLowerCase().replace(/[^a-z0-9.]/g, ".").replace(/\.+/g, ".");
}

function splitName(fullName) {
  const parts = String(fullName || "").trim().split(/\s+/);
  if (parts.length <= 1) return { firstName: parts[0] || "Técnico", lastName: "Externo" };
  const firstName = parts.slice(0, Math.ceil(parts.length / 2)).join(" ");
  const lastName = parts.slice(Math.ceil(parts.length / 2)).join(" ");
  return { firstName, lastName };
}

// GET /api/admin/technical-providers — lista con campo derivado hasLogin
app.get("/api/admin/technical-providers", wrap(async (_req, res) => {
  const providers = await readCol("technicalProviders");
  const employees = await readCol("employees");
  const out = (providers || []).map((p) => {
    const emp = employees.find((e) => Number(e.providerId) === Number(p.id));
    return {
      ...p,
      hasLogin: !!emp,
      loginUsername: emp ? emp.username : null,
      loginUserId: emp ? emp.id : null,
      mustChangePassword: emp ? !!emp.mustChangePassword : false,
    };
  });
  res.json(out);
}));

// POST /api/admin/technical-providers/:id/grant-access
// Crea o actualiza el empleado sintético para el proveedor. Devuelve
// credenciales (sólo en la respuesta, no se vuelven a exponer).
// Body opcional: { username?, password? } — si vacío, se generan.
app.post("/api/admin/technical-providers/:id/grant-access", wrap(async (req, res) => {
  const providerId = Number(req.params.id);
  const providers = await readCol("technicalProviders");
  const provider = providers.find((p) => Number(p.id) === providerId);
  if (!provider) return res.status(404).json({ message: "proveedor no encontrado" });

  const employees = await readCol("employees");
  const existingIdx = employees.findIndex((e) => Number(e.providerId) === providerId);

  const body = req.body || {};
  const desiredUsername = String(body.username || "").trim() ||
    normalizeUsernameFromEmail(provider.email || provider.name) ||
    `tecnico${providerId}`;

  // Generar contraseña si no se provee (cedula del proveedor o aleatoria)
  const cedula = String(provider.taxId || "").replace(/[^a-zA-Z0-9-]/g, "");
  const defaultPassword = cedula || `tec${providerId}${Math.random().toString(36).slice(2, 6)}`;
  const desiredPassword = String(body.password || "").trim() || defaultPassword;

  // Validar que el username no esté tomado por OTRO empleado
  const clash = employees.find((e) =>
    String(e.username || "").toLowerCase() === desiredUsername.toLowerCase() &&
    Number(e.providerId || 0) !== providerId
  );
  if (clash) {
    return res.status(409).json({ message: "username ya está en uso por otro usuario" });
  }

  const { firstName, lastName } = splitName(provider.contactName || provider.name);

  if (existingIdx >= 0) {
    // Actualizar credenciales
    employees[existingIdx] = {
      ...employees[existingIdx],
      username: desiredUsername,
      password: desiredPassword,
      mustChangePassword: 1,
      providerId,
      role: "tecnico_externo",
      level: "tecnico_externo",
      firstName,
      lastName,
      email: provider.email || employees[existingIdx].email || "",
      phone: provider.phone || employees[existingIdx].phone || "",
      status: "active",
      isExternalProvider: true,
      position: "Técnico Externo",
    };
    await writeCol("employees", employees);
    return res.json({
      ok: true,
      action: "updated",
      userId: employees[existingIdx].id,
      username: desiredUsername,
      password: desiredPassword,
      providerId,
    });
  }

  // Crear nuevo empleado sintético
  const nextId = employees.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0) + 1;
  const synthetic = {
    id: nextId,
    firstName,
    lastName,
    position: "Técnico Externo",
    email: provider.email || "",
    phone: provider.phone || "",
    cedula: provider.taxId || "",
    username: desiredUsername,
    password: desiredPassword,
    mustChangePassword: 1,
    status: "active",
    level: "tecnico_externo",
    role: "tecnico_externo",
    providerId,
    isExternalProvider: true,
    canAccessGeneralMenu: false,
    moduleAccess: [],
    menuAccess: ["modo-campo"],
    departmentId: null,
    createdAt: new Date().toISOString(),
  };
  employees.push(synthetic);
  await writeCol("employees", employees);
  res.status(201).json({
    ok: true,
    action: "created",
    userId: nextId,
    username: desiredUsername,
    password: desiredPassword,
    providerId,
  });
}));

// POST /api/admin/technical-providers/:id/reset-access — resetea password
app.post("/api/admin/technical-providers/:id/reset-access", wrap(async (req, res) => {
  const providerId = Number(req.params.id);
  const providers = await readCol("technicalProviders");
  const provider = providers.find((p) => Number(p.id) === providerId);
  if (!provider) return res.status(404).json({ message: "proveedor no encontrado" });
  const employees = await readCol("employees");
  const idx = employees.findIndex((e) => Number(e.providerId) === providerId);
  if (idx < 0) return res.status(404).json({ message: "no hay acceso creado para este proveedor" });
  const cedula = String(provider.taxId || "").replace(/[^a-zA-Z0-9-]/g, "");
  const newPass = String(req.body?.password || "").trim() || cedula || `tec${providerId}${Math.random().toString(36).slice(2, 6)}`;
  employees[idx] = { ...employees[idx], password: newPass, mustChangePassword: 1 };
  await writeCol("employees", employees);
  res.json({ ok: true, newPassword: newPass, username: employees[idx].username });
}));

// DELETE /api/admin/technical-providers/:id/revoke-access — revoca acceso
app.delete("/api/admin/technical-providers/:id/revoke-access", wrap(async (req, res) => {
  const providerId = Number(req.params.id);
  const employees = await readCol("employees");
  const idx = employees.findIndex((e) => Number(e.providerId) === providerId);
  if (idx < 0) return res.status(404).json({ message: "no hay acceso" });
  const [removed] = employees.splice(idx, 1);
  await writeCol("employees", employees);
  res.json({ ok: true, removedUserId: removed.id });
}));

// ───── Producto · Media (ficha técnica, manual, video) ────────────────────
// Endpoints genéricos para subir archivos que quedan asociados a los campos
// datasheetUrl / manualUrl / videoUrl del producto. Se guardan en kv como
// `product-media:<fileId>` con { filename, mimeType, dataBase64, size, kind, uploadedAt }.
// El endpoint de upload devuelve la URL `/api/product-media/<fileId>/download`
// que el frontend guarda en el campo correspondiente.

function newProductMediaId() {
  return `pm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readProductMedia(fileId) {
  const r = await pool.query("SELECT value FROM kv WHERE key = $1", [`product-media:${fileId}`]);
  if (!r.rows[0]) return null;
  const v = r.rows[0].value;
  if (!v || typeof v !== "object") return null;
  return {
    id: fileId,
    filename: v.filename || "documento",
    mimeType: v.mimeType || "application/octet-stream",
    dataBase64: typeof v.dataBase64 === "string" ? v.dataBase64 : "",
    size: Number(v.size) || 0,
    kind: v.kind || "file",
    uploadedAt: v.uploadedAt || null,
  };
}

async function writeProductMedia(fileId, data) {
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [`product-media:${fileId}`, JSON.stringify(data), Date.now()]
  );
}

async function deleteProductMedia(fileId) {
  await pool.query("DELETE FROM kv WHERE key = $1", [`product-media:${fileId}`]);
}

// POST /api/product-media/upload — sube un archivo (base64) y devuelve la URL
const PRODUCT_MEDIA_KINDS = {
  datasheet: { defaultName: "ficha-tecnica.pdf", defaultMime: "application/pdf", maxBytes: 30 * 1024 * 1024 },
  manual:    { defaultName: "manual.pdf",         defaultMime: "application/pdf", maxBytes: 50 * 1024 * 1024 },
  video:     { defaultName: "video.mp4",          defaultMime: "video/mp4",       maxBytes: 100 * 1024 * 1024 }, // 100 MB — body limit del server es 150 MB
};

app.post("/api/product-media/upload", wrap(async (req, res) => {
  const { kind, filename, mimeType, dataBase64 } = req.body || {};
  const kindDef = PRODUCT_MEDIA_KINDS[String(kind || "").toLowerCase()];
  if (!kindDef) return res.status(400).json({ message: "kind inválido (datasheet | manual | video)" });
  if (!dataBase64 || typeof dataBase64 !== "string") {
    return res.status(400).json({ message: "dataBase64 requerido" });
  }
  const cleaned = dataBase64.replace(/\s/g, "");
  const size = Math.floor((cleaned.length * 3) / 4) - (cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0);
  if (size > kindDef.maxBytes) {
    return res.status(413).json({ message: `archivo excede ${Math.round(kindDef.maxBytes / 1024 / 1024)} MB` });
  }
  const fileId = newProductMediaId();
  const data = {
    filename: String(filename || kindDef.defaultName),
    mimeType: String(mimeType || kindDef.defaultMime),
    dataBase64: cleaned,
    size,
    kind: String(kind).toLowerCase(),
    uploadedAt: new Date().toISOString(),
  };
  await writeProductMedia(fileId, data);
  const url = `/api/product-media/${fileId}/download`;
  res.json({ ok: true, fileId, url, filename: data.filename, size, mimeType: data.mimeType, kind: data.kind });
}));

// GET /api/product-media/:fileId/download — descarga el archivo inline
app.get("/api/product-media/:fileId/download", wrap(async (req, res) => {
  const fileId = String(req.params.fileId || "");
  const file = await readProductMedia(fileId);
  if (!file) return res.status(404).json({ message: "archivo no encontrado" });
  const buf = Buffer.from(file.dataBase64, "base64");
  res.setHeader("Content-Type", file.mimeType);
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(file.filename)}"`);
  res.setHeader("Content-Length", buf.length);
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(buf);
}));

// GET /api/product-media/:fileId — metadata sin blob
app.get("/api/product-media/:fileId", wrap(async (req, res) => {
  const fileId = String(req.params.fileId || "");
  const file = await readProductMedia(fileId);
  if (!file) return res.status(404).json({ message: "archivo no encontrado" });
  res.json({
    ok: true,
    fileId,
    filename: file.filename,
    mimeType: file.mimeType,
    size: file.size,
    kind: file.kind,
    uploadedAt: file.uploadedAt,
    url: `/api/product-media/${fileId}/download`,
  });
}));

// DELETE /api/product-media/:fileId — borra el archivo
app.delete("/api/product-media/:fileId", wrap(async (req, res) => {
  const fileId = String(req.params.fileId || "");
  const file = await readProductMedia(fileId);
  if (!file) return res.status(404).json({ message: "archivo no encontrado" });
  await deleteProductMedia(fileId);
  res.json({ ok: true });
}));

// ───── Marketing · Materiales Corporativos (v2 — storage por archivo) ─────
// Esquema:
//   `material:<key>:meta`         → { url, fileIds: [...], updatedAt }
//   `material:<key>:file:<id>`    → { filename, mimeType, dataBase64, size, uploadedAt }
//
// Migración automática desde el esquema viejo `material:<key>` (un solo blob con
// todos los archivos) la primera vez que se accede a cada key.

const MATERIAL_DEFS = [
  { key: "presentacion_corporativa", title: "Presentación Corporativa", kind: "pdf" },
  { key: "catalogo_productos",       title: "Catálogo de Productos",   kind: "pdf" },
  { key: "brochure",                 title: "Brochure de Generadores",   kind: "pdf" },
  { key: "casos_exito",              title: "Casos de Éxito / Referencias", kind: "pdf" },
  { key: "certificaciones",          title: "Certificaciones y Garantías",  kind: "pdf" },
  { key: "video_corporativo",        title: "Video Corporativo",        kind: "video" },
];

function newFileId() {
  return `f-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readMaterialMeta(key) {
  const r = await pool.query("SELECT value FROM kv WHERE key = $1", [`material:${key}:meta`]);
  if (!r.rows[0]) return null;
  const v = r.rows[0].value;
  if (!v || typeof v !== "object") return null;
  return {
    url: typeof v.url === "string" ? v.url : "",
    fileIds: Array.isArray(v.fileIds) ? v.fileIds.map(String) : [],
    updatedAt: v.updatedAt || null,
  };
}

async function writeMaterialMeta(key, meta) {
  const payload = {
    url: meta.url || "",
    fileIds: Array.isArray(meta.fileIds) ? meta.fileIds : [],
    updatedAt: meta.updatedAt || new Date().toISOString(),
  };
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [`material:${key}:meta`, JSON.stringify(payload), Date.now()]
  );
}

async function deleteMaterialMeta(key) {
  await pool.query("DELETE FROM kv WHERE key = $1", [`material:${key}:meta`]);
}

async function readMaterialFile(key, fileId) {
  const r = await pool.query("SELECT value FROM kv WHERE key = $1", [`material:${key}:file:${fileId}`]);
  if (!r.rows[0]) return null;
  const v = r.rows[0].value;
  if (!v || typeof v !== "object") return null;
  return {
    id: fileId,
    filename: v.filename || "documento",
    mimeType: v.mimeType || "application/octet-stream",
    dataBase64: typeof v.dataBase64 === "string" ? v.dataBase64 : "",
    size: Number(v.size) || 0,
    uploadedAt: v.uploadedAt || null,
  };
}

async function readMaterialFileMeta(key, fileId) {
  // Sólo metadata, sin el blob (para no cargar MBs por nada)
  const r = await pool.query(
    "SELECT value - 'dataBase64' AS m FROM kv WHERE key = $1",
    [`material:${key}:file:${fileId}`]
  );
  if (!r.rows[0]) return null;
  const m = r.rows[0].m;
  if (!m || typeof m !== "object") return null;
  return {
    id: fileId,
    filename: m.filename || "documento",
    mimeType: m.mimeType || "application/octet-stream",
    size: Number(m.size) || 0,
    uploadedAt: m.uploadedAt || null,
  };
}

async function writeMaterialFile(key, fileId, fileData) {
  const payload = {
    filename: String(fileData.filename || "documento"),
    mimeType: String(fileData.mimeType || "application/octet-stream"),
    dataBase64: String(fileData.dataBase64 || ""),
    size: Number(fileData.size) || 0,
    uploadedAt: fileData.uploadedAt || new Date().toISOString(),
  };
  await pool.query(
    `INSERT INTO kv (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [`material:${key}:file:${fileId}`, JSON.stringify(payload), Date.now()]
  );
}

async function deleteMaterialFile(key, fileId) {
  await pool.query("DELETE FROM kv WHERE key = $1", [`material:${key}:file:${fileId}`]);
}

async function deleteAllMaterialFiles(key) {
  await pool.query("DELETE FROM kv WHERE key LIKE $1", [`material:${key}:file:%`]);
}

// Migración automática desde esquema viejo `material:<key>` (un solo blob).
async function migrateIfNeeded(key) {
  const meta = await readMaterialMeta(key);
  if (meta) return; // ya migrado
  const r = await pool.query("SELECT value FROM kv WHERE key = $1", [`material:${key}`]);
  if (!r.rows[0]) return;
  const old = r.rows[0].value;
  if (!old || typeof old !== "object") return;

  const filesOld = [];
  if (Array.isArray(old.files) && old.files.length > 0) {
    for (const f of old.files) {
      if (!f) continue;
      filesOld.push({
        id: f.id || newFileId(),
        filename: f.filename || "documento",
        mimeType: f.mimeType || "application/octet-stream",
        dataBase64: f.dataBase64 || "",
        size: Number(f.size) || 0,
        uploadedAt: f.uploadedAt || old.updatedAt || new Date().toISOString(),
      });
    }
  } else if (old.dataBase64) {
    filesOld.push({
      id: newFileId(),
      filename: old.filename || "documento.pdf",
      mimeType: old.mimeType || "application/pdf",
      dataBase64: old.dataBase64,
      size: Number(old.size) || 0,
      uploadedAt: old.updatedAt || new Date().toISOString(),
    });
  }

  const fileIds = [];
  for (const f of filesOld) {
    try {
      await writeMaterialFile(key, f.id, f);
      fileIds.push(f.id);
    } catch (e) {
      console.warn(`[materials] migracion: error con archivo de ${key}:`, e?.message || e);
    }
  }
  await writeMaterialMeta(key, {
    url: typeof old.url === "string" ? old.url : "",
    fileIds,
    updatedAt: old.updatedAt || new Date().toISOString(),
  });
  if (fileIds.length === filesOld.length) {
    try {
      await pool.query("DELETE FROM kv WHERE key = $1", [`material:${key}`]);
      console.log(`[materials] migrado ${key}: ${fileIds.length} archivos a esquema v2`);
    } catch (e) {
      console.warn(`[materials] no se pudo borrar blob viejo de ${key}:`, e?.message || e);
    }
  }
}

async function readMaterial(key) {
  await migrateIfNeeded(key);
  const meta = await readMaterialMeta(key);
  if (!meta) return { files: [], url: "", updatedAt: null };
  const files = [];
  for (const id of meta.fileIds) {
    const fm = await readMaterialFileMeta(key, id);
    if (fm) files.push(fm);
  }
  return { files, url: meta.url || "", updatedAt: meta.updatedAt || null };
}

function fileMeta(f) {
  return {
    id: f.id,
    filename: f.filename,
    mimeType: f.mimeType,
    size: f.size || 0,
    uploadedAt: f.uploadedAt || null,
  };
}

// GET /api/materials — lista los 6 materiales (sin blobs)
app.get("/api/materials", wrap(async (_req, res) => {
  const out = [];
  for (const def of MATERIAL_DEFS) {
    const data = await readMaterial(def.key);
    const first = data.files[0] || null;
    out.push({
      key: def.key,
      title: def.title,
      kind: def.kind,
      hasFile: data.files.length > 0,
      filename: first?.filename || null,
      mimeType: first?.mimeType || null,
      size: first?.size || null,
      url: data.url || "",
      updatedAt: data.updatedAt || null,
      files: data.files.map(fileMeta),
      filesCount: data.files.length,
    });
  }
  res.json(out);
}));

// GET /api/materials/:key
app.get("/api/materials/:key", wrap(async (req, res) => {
  const key = String(req.params.key || "");
  const def = MATERIAL_DEFS.find((d) => d.key === key);
  if (!def) return res.status(404).json({ message: "material no existe" });
  const data = await readMaterial(key);
  res.json({
    key: def.key,
    title: def.title,
    kind: def.kind,
    url: data.url || "",
    updatedAt: data.updatedAt || null,
    files: data.files.map(fileMeta),
  });
}));

// POST /api/materials/:key/upload — agrega un archivo (storage individual)
app.post("/api/materials/:key/upload", wrap(async (req, res) => {
  const key = String(req.params.key || "");
  const def = MATERIAL_DEFS.find((d) => d.key === key);
  if (!def) return res.status(404).json({ message: "material no existe" });
  const { filename, mimeType, dataBase64 } = req.body || {};
  if (!dataBase64 || typeof dataBase64 !== "string") {
    return res.status(400).json({ message: "dataBase64 requerido" });
  }
  const cleaned = dataBase64.replace(/\s/g, "");
  const size = Math.floor((cleaned.length * 3) / 4) - (cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0);
  if (size > 50 * 1024 * 1024) {
    return res.status(413).json({ message: "archivo excede 50 MB" });
  }
  await migrateIfNeeded(key);
  const fileId = newFileId();
  const newFile = {
    filename: String(filename || (def.kind === "video" ? "video.mp4" : "documento.pdf")),
    mimeType: String(mimeType || (def.kind === "video" ? "video/mp4" : "application/pdf")),
    dataBase64: cleaned,
    size,
    uploadedAt: new Date().toISOString(),
  };
  // Escribir el archivo nuevo (1 fila independiente — no toca a los anteriores)
  await writeMaterialFile(key, fileId, newFile);
  // Actualizar meta agregando el fileId a la lista
  const meta = (await readMaterialMeta(key)) || { url: "", fileIds: [], updatedAt: null };
  meta.fileIds = [...meta.fileIds, fileId];
  meta.updatedAt = new Date().toISOString();
  await writeMaterialMeta(key, meta);
  res.json({ ok: true, key, file: fileMeta({ id: fileId, ...newFile }), filesCount: meta.fileIds.length });
}));

// PATCH /api/materials/:key/url
app.patch("/api/materials/:key/url", wrap(async (req, res) => {
  const key = String(req.params.key || "");
  const def = MATERIAL_DEFS.find((d) => d.key === key);
  if (!def) return res.status(404).json({ message: "material no existe" });
  await migrateIfNeeded(key);
  const url = String(req.body?.url || "").trim();
  const meta = (await readMaterialMeta(key)) || { url: "", fileIds: [], updatedAt: null };
  meta.url = url;
  meta.updatedAt = new Date().toISOString();
  await writeMaterialMeta(key, meta);
  res.json({ ok: true, key, url });
}));

// DELETE /api/materials/:key/files/:fileId — borra un archivo individual
app.delete("/api/materials/:key/files/:fileId", wrap(async (req, res) => {
  const key = String(req.params.key || "");
  const fileId = String(req.params.fileId || "");
  const def = MATERIAL_DEFS.find((d) => d.key === key);
  if (!def) return res.status(404).json({ message: "material no existe" });
  await migrateIfNeeded(key);
  const meta = await readMaterialMeta(key);
  if (!meta || !meta.fileIds.includes(fileId)) {
    return res.status(404).json({ message: "archivo no encontrado" });
  }
  await deleteMaterialFile(key, fileId);
  meta.fileIds = meta.fileIds.filter((id) => id !== fileId);
  meta.updatedAt = new Date().toISOString();
  if (meta.fileIds.length === 0 && !meta.url) {
    await deleteMaterialMeta(key);
  } else {
    await writeMaterialMeta(key, meta);
  }
  res.json({ ok: true, key, fileId, filesCount: meta.fileIds.length });
}));

// DELETE /api/materials/:key/file — compat: borra TODOS los archivos
app.delete("/api/materials/:key/file", wrap(async (req, res) => {
  const key = String(req.params.key || "");
  const def = MATERIAL_DEFS.find((d) => d.key === key);
  if (!def) return res.status(404).json({ message: "material no existe" });
  await migrateIfNeeded(key);
  const meta = await readMaterialMeta(key);
  const url = meta?.url || "";
  await deleteAllMaterialFiles(key);
  if (url) {
    await writeMaterialMeta(key, { url, fileIds: [], updatedAt: new Date().toISOString() });
  } else {
    await deleteMaterialMeta(key);
  }
  res.json({ ok: true, key });
}));

// GET /api/materials/:key/files/:fileId/download
app.get("/api/materials/:key/files/:fileId/download", wrap(async (req, res) => {
  const key = String(req.params.key || "");
  const fileId = String(req.params.fileId || "");
  const def = MATERIAL_DEFS.find((d) => d.key === key);
  if (!def) return res.status(404).json({ message: "material no existe" });
  await migrateIfNeeded(key);
  const file = await readMaterialFile(key, fileId);
  if (!file || !file.dataBase64) {
    return res.status(404).json({ message: "archivo no encontrado" });
  }
  try {
    const buf = Buffer.from(file.dataBase64, "base64");
    res.setHeader("Content-Type", file.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${(file.filename || key).replace(/"/g, "")}"`);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(buf);
  } catch (e) {
    res.status(500).json({ message: "error decodificando archivo", error: e?.message });
  }
}));

// GET /api/materials/:key/download — compat: sirve el PRIMER archivo
app.get("/api/materials/:key/download", wrap(async (req, res) => {
  const key = String(req.params.key || "");
  const def = MATERIAL_DEFS.find((d) => d.key === key);
  if (!def) return res.status(404).json({ message: "material no existe" });
  await migrateIfNeeded(key);
  const meta = await readMaterialMeta(key);
  const firstId = meta?.fileIds?.[0];
  if (!firstId) return res.status(404).json({ message: "sin archivo subido" });
  const file = await readMaterialFile(key, firstId);
  if (!file || !file.dataBase64) {
    return res.status(404).json({ message: "sin archivo subido" });
  }
  try {
    const buf = Buffer.from(file.dataBase64, "base64");
    res.setHeader("Content-Type", file.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${(file.filename || key).replace(/"/g, "")}"`);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(buf);
  } catch (e) {
    res.status(500).json({ message: "error decodificando archivo", error: e?.message });
  }
}));

// ───── Dashboard de Ventas (resumen agregado) ──────────────
app.get("/api/sales/dashboard-summary", wrap(async (_req, res) => {
  const [leads, employees, partners, visits, maintOrders] = await Promise.all([
    readCol("erpLeads"),
    readCol("employees"),
    readCol("salesPartners"),
    readCol("erpVisits"),
    readCol("erpMaintenanceOrders"),
  ]);
  const now = new Date();
  const startMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const startYear = new Date(now.getFullYear(), 0, 1);
  const toNum = (v) => Number(v) || 0;
  const stageOf = (l) => String(l?.stage || l?.stageId || "").toLowerCase();
  const won = (l) => ["aprobada", "cerrada_ganada", "instalacion"].includes(stageOf(l));
  const lost = (l) => ["perdida", "cerrada_perdida"].includes(stageOf(l));
  const active = (l) => !won(l) && !lost(l);
  const amount = (l) => toNum(l?.amount || l?.totalAmount || l?.value || 0);
  const inDate = (d, start) => d && new Date(d) >= start;

  // KPIs hero
  const pipelineUsd = leads.filter(active).reduce((s, l) => s + amount(l), 0);
  const closedMonthUsd = leads.filter((l) => won(l) && inDate(l.closedAt || l.updatedAt, startMonth)).reduce((s, l) => s + amount(l), 0);
  const closedYearUsd = leads.filter((l) => won(l) && inDate(l.closedAt || l.updatedAt, startYear)).reduce((s, l) => s + amount(l), 0);
  const allClosed = leads.filter((l) => won(l) || lost(l)).length;
  const conversionRate = allClosed > 0 ? (leads.filter(won).length / allClosed) * 100 : 0;
  const activeLeadsCount = leads.filter(active).length;
  const todayStr = now.toISOString().slice(0, 10);
  const visitsToday = visits.filter((v) => String(v.scheduledDate || v.date || "").slice(0, 10) === todayStr).length;
  const pendingInspections = leads.filter((l) => stageOf(l) === "inspeccion_tecnica").length;

  // Embudo por etapa
  const stages = ["nuevo", "presentacion_corporativa", "inspeccion_tecnica", "cotizacion", "negociacion", "aprobada", "instalacion"];
  const funnel = stages.map((s) => ({
    stage: s,
    count: leads.filter((l) => stageOf(l) === s).length,
    amount: leads.filter((l) => stageOf(l) === s).reduce((sum, l) => sum + amount(l), 0),
  }));

  // Ranking vendedores (internos + partners) por USD cerrado este mes
  const sellerMap = new Map();
  for (const l of leads) {
    if (!won(l) || !inDate(l.closedAt || l.updatedAt, startMonth)) continue;
    const partnerId = l.salesPartnerId ? `p-${l.salesPartnerId}` : null;
    const empId = l.assigneeId ? `e-${l.assigneeId}` : null;
    const k = partnerId || empId;
    if (!k) continue;
    const prev = sellerMap.get(k) || { id: k, type: partnerId ? "partner" : "internal", closedUsd: 0, deals: 0 };
    prev.closedUsd += amount(l);
    prev.deals += 1;
    sellerMap.set(k, prev);
  }
  const ranking = Array.from(sellerMap.values())
    .map((r) => {
      let name = "", goal = 0;
      if (r.type === "partner") {
        const p = partners.find((x) => `p-${x.id}` === r.id);
        name = p ? `${p.firstName || ""} ${p.lastName || ""}`.trim() : "Partner";
        goal = toNum(p?.monthlyGoalUsd);
      } else {
        const e = employees.find((x) => `e-${x.id}` === r.id);
        name = e ? `${e.firstName || ""} ${e.lastName || ""}`.trim() : "Vendedor";
        goal = toNum(e?.monthlySalesGoalUsd);
      }
      return { ...r, name, monthlyGoalUsd: goal, progressPct: goal > 0 ? Math.round((r.closedUsd / goal) * 100) : null };
    })
    .sort((a, b) => b.closedUsd - a.closedUsd)
    .slice(0, 5);

  // Rutas: contadores simples
  const routesVentas = new Set(leads.filter((l) => l.routeId && stageOf(l) !== "inspeccion_tecnica").map((l) => l.routeId)).size;
  const routesTecnicas = new Set(leads.filter((l) => l.routeId && stageOf(l) === "inspeccion_tecnica").map((l) => l.routeId)).size;

  // Actividad reciente: últimos 10 leads modificados
  const recent = [...leads]
    .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0).getTime() - new Date(a.updatedAt || a.createdAt || 0).getTime())
    .slice(0, 10)
    .map((l) => ({ id: l.id, name: l.name || l.clientName, stage: stageOf(l), amount: amount(l), updatedAt: l.updatedAt || l.createdAt, assigneeId: l.assigneeId, salesPartnerId: l.salesPartnerId }));

  res.json({
    pipelineUsd,
    closedMonthUsd,
    closedYearUsd,
    conversionRate,
    activeLeadsCount,
    visitsToday,
    pendingInspections,
    funnel,
    ranking,
    routesVentas,
    routesTecnicas,
    recent,
    totalsByType: {
      internal: ranking.filter((r) => r.type === "internal").length,
      partner: ranking.filter((r) => r.type === "partner").length,
    },
    generatedAt: now.toISOString(),
  });
}));

// ─────────────────────────────────────────────────────────────
// RSI Global (Wialon) — proxy seguro para dashboard de flota GPS
// Mantiene un sid de sesión en cache; re-autentica si caduca.
// Credenciales en env vars RSI_USER / RSI_PASS — nunca en frontend.
// ─────────────────────────────────────────────────────────────
const RSI_USER = process.env.RSI_USER;
const RSI_PASS = process.env.RSI_PASS;
const WIALON_HOST = "https://hst-api.wialon.com";

let wialonSid = null;
let wialonSidExpiresAt = 0; // ms

async function wialonLogin() {
  // Wialon Hosting requiere token de aplicación (no user/password)
  // trim() para tolerar espacios o saltos de línea al pegar en Render
  const token = (process.env.RSI_TOKEN || "").trim();
  if (!token) {
    throw new Error("RSI_TOKEN env var no configurado");
  }
  const params = { token };
  const url = `${WIALON_HOST}/wialon/ajax.html?svc=token/login&params=${encodeURIComponent(JSON.stringify(params))}`;
  const res = await fetch(url);
  const data = await res.json();
  if (data.error || !data.eid) {
    throw new Error(`Wialon login falló: ${JSON.stringify(data)}`);
  }
  wialonSid = data.eid;
  // Wialon mantiene la sesión activa por ~5 min de inactividad; refrescamos cada 4 min
  wialonSidExpiresAt = Date.now() + 4 * 60 * 1000;
  return wialonSid;
}

async function wialonCall(svc, params) {
  if (!wialonSid || Date.now() > wialonSidExpiresAt) {
    await wialonLogin();
  }
  const url = `${WIALON_HOST}/wialon/ajax.html?svc=${svc}&params=${encodeURIComponent(JSON.stringify(params))}&sid=${wialonSid}`;
  const res = await fetch(url);
  const data = await res.json();
  // Si el sid expiró, re-loguear y reintentar una vez
  if (data.error === 1 || data.error === 5) {
    await wialonLogin();
    const url2 = `${WIALON_HOST}/wialon/ajax.html?svc=${svc}&params=${encodeURIComponent(JSON.stringify(params))}&sid=${wialonSid}`;
    const res2 = await fetch(url2);
    return res2.json();
  }
  // Cada llamada exitosa extiende la vida del sid
  wialonSidExpiresAt = Date.now() + 4 * 60 * 1000;
  return data;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Cache de unidades — 30 s para no martillar la API
let unitsCache = null;
let unitsCacheAt = 0;

async function getUnits() {
  if (unitsCache && Date.now() - unitsCacheAt < 30 * 1000) return unitsCache;
  const data = await wialonCall("core/search_items", {
    spec: { itemsType: "avl_unit", propName: "sys_name", propValueMask: "*", sortType: "sys_name" },
    force: 1,
    flags: 1 + 8 + 256 + 1024, // base + lastMessage + position + sensors
    from: 0,
    to: 0,
  });
  const items = (data.items || []).map((u) => {
    const lastReportSec = u.lmsg?.t || 0;
    const minsSinceReport = lastReportSec ? Math.floor((Date.now() / 1000 - lastReportSec) / 60) : null;
    return {
      id: u.id,
      name: u.nm,
      iconUrl: u.uri ? `${WIALON_HOST}${u.uri}?b=${u.bact || 0}` : null,
      position: u.pos
        ? { lat: u.pos.y, lng: u.pos.x, speed: u.pos.s, course: u.pos.c, altitude: u.pos.z, satellites: u.pos.sc }
        : null,
      lastReportAt: lastReportSec ? new Date(lastReportSec * 1000).toISOString() : null,
      minutesSinceReport: minsSinceReport,
      status: !lastReportSec
        ? "sin_reporte"
        : minsSinceReport > 60
        ? "sin_reporte"
        : (u.pos?.s || 0) > 5
        ? "en_movimiento"
        : "detenido",
    };
  });
  unitsCache = { count: items.length, items, fetchedAt: new Date().toISOString() };
  unitsCacheAt = Date.now();
  return unitsCache;
}

// Cache por unidad para los datos del día — 60 s
const todayCache = new Map();

async function getUnitToday(unitId) {
  const cached = todayCache.get(unitId);
  if (cached && Date.now() - cached.at < 60 * 1000) return cached.data;

  const now = Math.floor(Date.now() / 1000);
  const startOfDay = Math.floor(new Date(new Date().toDateString()).getTime() / 1000);

  const data = await wialonCall("messages/load_interval", {
    itemId: unitId,
    timeFrom: startOfDay,
    timeTo: now,
    flags: 0,
    flagsMask: 0,
    loadCount: 10000,
  });

  let totalKm = 0;
  let maxSpeed = 0;
  let movingSec = 0;
  let stoppedSec = 0;
  let lastPos = null;
  let lastTime = null;
  const track = [];
  const positions = (data.messages || []).filter((m) => m.pos);
  positions.forEach((m) => {
    if (lastPos) {
      const km = haversineKm(lastPos.y, lastPos.x, m.pos.y, m.pos.x);
      totalKm += km;
      const dt = m.t - lastTime;
      if (m.pos.s > 0) movingSec += dt;
      else stoppedSec += dt;
    }
    if (m.pos.s > maxSpeed) maxSpeed = m.pos.s;
    lastPos = m.pos;
    lastTime = m.t;
    // Track: muestreamos cada N para no devolver 1000 puntos
  });

  // Track reducido: máximo 200 puntos para el mapa
  const step = Math.max(1, Math.floor(positions.length / 200));
  for (let i = 0; i < positions.length; i += step) {
    const m = positions[i];
    track.push({ t: m.t, lat: m.pos.y, lng: m.pos.x, speed: m.pos.s });
  }

  const result = {
    unitId,
    date: new Date(startOfDay * 1000).toISOString().slice(0, 10),
    totalKm: Number(totalKm.toFixed(2)),
    maxSpeed,
    movingMinutes: Math.round(movingSec / 60),
    stoppedMinutes: Math.round(stoppedSec / 60),
    messageCount: positions.length,
    track,
  };
  todayCache.set(unitId, { data: result, at: Date.now() });
  return result;
}

// Endpoint de diagnóstico — muestra qué env vars relacionadas con RSI ve el server
app.get("/api/rsi/_debug", wrap(async (_req, res) => {
  const allEnvKeys = Object.keys(process.env);
  const rsiKeys = allEnvKeys.filter((k) => k.toUpperCase().includes("RSI") || k.toUpperCase().includes("WIALON"));
  res.json({
    rsiTokenSet: !!process.env.RSI_TOKEN,
    rsiTokenLength: (process.env.RSI_TOKEN || "").length,
    rsiUserSet: !!process.env.RSI_USER,
    rsiUserLength: (process.env.RSI_USER || "").length,
    rsiPassSet: !!process.env.RSI_PASS,
    rsiPassLength: (process.env.RSI_PASS || "").length,
    relatedKeys: rsiKeys,
    nodeVersion: process.version,
    totalEnvCount: allEnvKeys.length,
    sampleNonSecretKeys: allEnvKeys.filter((k) => !k.toLowerCase().match(/pass|secret|token|key|auth/)).slice(0, 30),
  });
}));

app.get("/api/rsi/units", wrap(async (_req, res) => {
  try {
    const data = await getUnits();
    res.json(data);
  } catch (e) {
    res.status(503).json({ error: e.message });
  }
}));

app.get("/api/rsi/unit/:id/today", wrap(async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const data = await getUnitToday(id);
    res.json(data);
  } catch (e) {
    res.status(503).json({ error: e.message });
  }
}));

app.get("/api/rsi/fleet/summary", wrap(async (_req, res) => {
  try {
    const units = await getUnits();
    const enMovimiento = units.items.filter((u) => u.status === "en_movimiento").length;
    const detenido = units.items.filter((u) => u.status === "detenido").length;
    const sinReporte = units.items.filter((u) => u.status === "sin_reporte").length;

    // Sumar km del día de todas las unidades activas
    const activeUnits = units.items.filter((u) => u.status !== "sin_reporte");
    const todayData = await Promise.all(
      activeUnits.map((u) => getUnitToday(u.id).catch(() => null))
    );
    const totalKmToday = todayData.filter(Boolean).reduce((sum, d) => sum + (d.totalKm || 0), 0);
    const totalMovingMin = todayData.filter(Boolean).reduce((sum, d) => sum + (d.movingMinutes || 0), 0);

    res.json({
      totalUnits: units.count,
      enMovimiento,
      detenido,
      sinReporte,
      totalKmToday: Number(totalKmToday.toFixed(2)),
      totalMovingMinutes: totalMovingMin,
      generatedAt: new Date().toISOString(),
    });
  } catch (e) {
    res.status(503).json({ error: e.message });
  }
}));

// ───── Arranque ─────────────────────────────────────────────
// Bitacora - Recordatorios y Reportes Semanales
// Cada área tiene su propio prefijo de módulo y su propio manager referente.
// Config unificada de bitácoras por área (Generators, Administración Corporativa, ...)
const BITACORA_AREAS = {
  generators: {
    modulePrefix: "gen-",
    label: "Copikon Generators",
    managerDeptId: 31,
    reportLinkBase: "/copikon-generators?module=bitacora",
  },
  administracion: {
    modulePrefix: "adm-",
    label: "Área Administrativa Corporativa",
    // Departamento de la Central Administrativa Corporativa (raiz del área).
    // Si no existe manager específico, notifica solo al CEO + directiva.
    managerDeptId: null,
    reportLinkBase: "/administracion?module=bitacora",
  },
  operaciones: {
    modulePrefix: "ops-",
    label: "Área de Operaciones",
    // Logística, Almacén Central, Infraestructura y Mantenimiento.
    managerDeptId: null,
    reportLinkBase: "/operaciones?module=bitacora",
  },
};

// Backward-compat: algún codigo puede referirse al prefijo Generators por const
const BITACORA_MODULE_PREFIX = BITACORA_AREAS.generators.modulePrefix;

function caracasNow() {
  return new Date(Date.now() - 4 * 60 * 60 * 1000);
}

function isWeekday(date) {
  const day = date.getUTCDay();
  return day >= 1 && day <= 5;
}

async function getBitacoraRecipients(managerDeptId = null) {
  const employees = await readCol("employees");
  const ceo = employees.find((e) => e && (e.level === "ceo" || e.username === "admin"));
  const areaManager = managerDeptId
    ? employees.find(
        (e) => e && Number(e.departmentId) === Number(managerDeptId) && (e.level === "manager" || e.level === "gerente")
      )
    : null;
  const managers = employees.filter((e) => e && (e.level === "manager" || e.level === "ceo"));
  return { ceo, areaManager, generatorsManager: areaManager, directiva: managers };
}

async function pushNotification({ userId, title, message, type = "info", link = null }) {
  if (!userId) return null;
  return withNoticeLock(async()=>{
  const items = await readCol("notifications");
  const nextId = items.reduce((m, it) => Math.max(m, Number(it?.id) || 0), 0) + 1;
  const notif = {
    id: nextId,
    userId: Number(userId),
    title,
    message,
    type,
    link,
    createdAt: new Date().toISOString(),
    readAt: null,
  };
  items.push(notif);
  const trimmed = items.length > 500 ? items.slice(-500) : items;
  await writeCol("notifications", trimmed);
  return notif;
  });
}

// Endpoint genérico parametrizado por área: /api/bitacora/:area/check-daily
// (mantengo también /api/generators/bitacora/... por compatibilidad con crons existentes)
async function bitacoraCheckDailyHandler(areaKey, res) {
  const areaCfg = BITACORA_AREAS[areaKey];
  if (!areaCfg) return res.status(404).json({ ok: false, error: `Área desconocida: ${areaKey}` });

  const caracasToday = caracasNow();
  const yesterday = new Date(caracasToday.getTime() - 24 * 60 * 60 * 1000);
  const yDateStr = yesterday.toISOString().slice(0, 10);

  if (!isWeekday(yesterday)) {
    return res.json({ ok: true, skipped: true, reason: "yesterday-was-weekend", date: yDateStr, area: areaKey });
  }

  const activities = await readCol("copikonGenActivities");
  const yActivities = (activities || []).filter((a) => {
    if (!a || a.type !== "bitacora") return false;
    if (typeof a.module !== "string" || !a.module.startsWith(areaCfg.modulePrefix)) return false;
    const dates = [a.createdAt, a.startDate, a.completedDate, a.dueDate].filter(Boolean);
    return dates.some((d) => String(d).slice(0, 10) === yDateStr);
  });

  if (yActivities.length > 0) {
    return res.json({
      ok: true,
      skipped: true,
      reason: "activities-found",
      date: yDateStr,
      count: yActivities.length,
      area: areaKey,
    });
  }

  const { ceo, areaManager } = await getBitacoraRecipients(areaCfg.managerDeptId);
  const sent = [];
  const ddmm = yDateStr.split("-").reverse().slice(0, 2).join("/");
  const title = `Sin actividades en bitacora ${areaCfg.label} (${ddmm})`;
  const message = `No se registro ninguna actividad en la bitacora de ${areaCfg.label} el dia ${ddmm}. Por favor verificar con los responsables.`;
  const link = areaCfg.reportLinkBase;

  if (ceo) {
    const n = await pushNotification({ userId: ceo.id, title, message, type: "warning", link });
    sent.push({ userId: ceo.id, who: "ceo", id: n?.id });
  }
  if (areaManager && areaManager.id !== ceo?.id) {
    const n = await pushNotification({ userId: areaManager.id, title, message, type: "warning", link });
    sent.push({ userId: areaManager.id, who: `gerente-${areaKey}`, id: n?.id });
  }

  res.json({ ok: true, date: yDateStr, area: areaKey, recipients: sent });
}

app.post("/api/generators/bitacora/check-daily", wrap((_req, res) => bitacoraCheckDailyHandler("generators", res)));
app.post("/api/bitacora/:area/check-daily", wrap((req, res) => bitacoraCheckDailyHandler(req.params.area, res)));

async function bitacoraWeeklyReportHandler(areaKey, res) {
  const areaCfg = BITACORA_AREAS[areaKey];
  if (!areaCfg) return res.status(404).json({ ok: false, error: `Área desconocida: ${areaKey}` });

  const caracas = caracasNow();
  const dow = caracas.getUTCDay();
  const monday = new Date(caracas);
  const diffToMon = (dow === 0 ? 6 : dow - 1);
  monday.setUTCDate(caracas.getUTCDate() - diffToMon);
  monday.setUTCHours(0, 0, 0, 0);
  const friday = new Date(monday);
  friday.setUTCDate(monday.getUTCDate() + 4);
  friday.setUTCHours(23, 59, 59, 999);

  const fromStr = monday.toISOString().slice(0, 10);
  const toStr = friday.toISOString().slice(0, 10);

  const [activities, employees] = await Promise.all([
    readCol("copikonGenActivities"),
    readCol("employees"),
  ]);

  const inWeek = (a) => {
    const candidates = [a.createdAt, a.startDate, a.completedDate, a.dueDate].filter(Boolean);
    return candidates.some((d) => {
      const s = String(d).slice(0, 10);
      return s >= fromStr && s <= toStr;
    });
  };

  const weekActivities = (activities || []).filter(
    (a) =>
      a && a.type === "bitacora" &&
      typeof a.module === "string" &&
      a.module.startsWith(areaCfg.modulePrefix) &&
      inWeek(a)
  );

  const totalActivities = weekActivities.length;
  const completadas = weekActivities.filter((a) => a.status === "completada").length;
  const enProgreso = weekActivities.filter((a) => a.status === "en_progreso").length;
  const pendientes = weekActivities.filter((a) => a.status === "pendiente").length;
  const altaPrioridad = weekActivities.filter((a) => a.priority === "alta").length;

  const byModule = {};
  for (const a of weekActivities) {
    const m = a.module;
    if (!byModule[m]) byModule[m] = { total: 0, completadas: 0, enProgreso: 0, pendientes: 0, items: [] };
    byModule[m].total++;
    if (a.status === "completada") byModule[m].completadas++;
    else if (a.status === "en_progreso") byModule[m].enProgreso++;
    else if (a.status === "pendiente") byModule[m].pendientes++;
    const emp = employees.find((e) => Number(e.id) === Number(a.assigneeId));
    byModule[m].items.push({
      id: a.id,
      title: a.title,
      description: a.description,
      status: a.status,
      priority: a.priority,
      assignee: emp ? `${emp.firstName} ${emp.lastName}`.trim() : null,
      createdAt: a.createdAt,
      completedDate: a.completedDate,
      dueDate: a.dueDate,
    });
  }

  // byAssignee indexado por employeeId (clave numérica) para que el frontend pueda hacer lookup
  const byAssignee = {};
  for (const a of weekActivities) {
    if (!a.assigneeId) continue;
    const emp = employees.find((e) => Number(e.id) === Number(a.assigneeId));
    if (!emp) continue;
    const key = String(emp.id);
    const name = `${emp.firstName} ${emp.lastName}`.trim();
    if (!byAssignee[key]) byAssignee[key] = { total: 0, completadas: 0, nombre: name };
    byAssignee[key].total++;
    if (a.status === "completada") byAssignee[key].completadas++;
  }

  const report = {
    id: Date.now(),
    area: areaKey,
    weekStart: fromStr,
    weekEnd: toStr,
    generatedAt: new Date().toISOString(),
    stats: {
      totalActivities,
      completadas,
      enProgreso,
      pendientes,
      altaPrioridad,
      completionRate: totalActivities > 0 ? Math.round((completadas / totalActivities) * 100) : 0,
    },
    byModule,
    byAssignee,
    activities: weekActivities,
  };

  const reports = await readCol("bitacoraReports");
  // Cada área tiene su propia serie de reportes (previa a este cambio no habia campo area,
  // por lo que los que no tienen area se tratan como generators para compatibilidad)
  const existingIdx = reports.findIndex((r) => r.weekStart === fromStr && ((r.area || "generators") === areaKey));
  if (existingIdx >= 0) {
    reports[existingIdx] = report;
  } else {
    reports.push(report);
  }
  const trimmed = reports.length > 104 ? reports.slice(-104) : reports;
  await writeCol("bitacoraReports", trimmed);

  const { ceo, areaManager, directiva } = await getBitacoraRecipients(areaCfg.managerDeptId);
  const recipients = new Map();
  if (ceo) recipients.set(ceo.id, { who: "ceo", emp: ceo });
  if (areaManager) recipients.set(areaManager.id, { who: `gerente-${areaKey}`, emp: areaManager });
  for (const m of directiva) recipients.set(m.id, { who: "directiva", emp: m });

  const fmtDdMm = (s) => s.split("-").reverse().slice(0, 2).join("/");
  const title = `Reporte semanal bitacora ${areaCfg.label} (${fmtDdMm(fromStr)} - ${fmtDdMm(toStr)})`;
  const message = `Disponible el reporte de bitacora de ${areaCfg.label} de la semana. Total: ${totalActivities} actividades, ${completadas} completadas (${report.stats.completionRate}%), ${enProgreso} en progreso, ${pendientes} pendientes.`;
  const link = `${areaCfg.reportLinkBase}&report=${report.id}`;

  const sent = [];
  for (const [userId, info] of recipients.entries()) {
    const n = await pushNotification({ userId, title, message, type: "info", link });
    sent.push({ userId, who: info.who, id: n?.id });
  }

  res.json({ ok: true, report, recipients: sent });
}

app.post("/api/generators/bitacora/generate-weekly-report", wrap((_req, res) => bitacoraWeeklyReportHandler("generators", res)));
app.post("/api/bitacora/:area/generate-weekly-report", wrap((req, res) => bitacoraWeeklyReportHandler(req.params.area, res)));


// ============================================================
// MÓDULO ADMINISTRACIÓN — Endpoints Odoo (P&L, Balance, AR/AP, Cashflow)
// ============================================================
// Multi-company nativo. Todos los endpoints aceptan company_id (int).
// Si company_id se omite o es 0 → CONSOLIDADO (todas las compañías).
// Fechas en formato YYYY-MM-DD. Montos en la moneda de la compañía.
// ============================================================

function parseCompanyIds(q) {
  const raw = q.company_id;
  if (!raw || raw === "0" || raw === "all" || raw === "consolidado") return null; // null = todas
  // Acepta CSV: "1,12" → [1, 12]
  if (typeof raw === "string" && raw.includes(",")) {
    const ids = raw.split(",").map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n) && n > 0);
    return ids.length ? ids : null;
  }
  const id = parseInt(raw, 10);
  return Number.isFinite(id) && id > 0 ? [id] : null;
}

function todayIso() { return new Date().toISOString().slice(0, 10); }
function firstDayOfMonthIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}

// Contexto Odoo con allowed_company_ids para forzar multi-company
function ctxCompanies(companyIds) {
  if (!companyIds) return {}; // sin restricción = ve todas las permitidas al usuario
  return { allowed_company_ids: companyIds, force_company: companyIds[0] };
}

// GET /api/admin/finanzas/ping — test de conexión con Odoo
app.get("/api/admin/finanzas/ping", wrap(async (_req, res) => {
  if (!odoo.isConfigured()) {
    return res.status(503).json({ ok: false, error: "Odoo no configurado (faltan env vars ODOO_URL / ODOO_DB / ODOO_LOGIN / ODOO_API_KEY)" });
  }
  const info = await odoo.ping();
  res.json(info);
}));

// GET /api/admin/finanzas/companies — lista de compañías
app.get("/api/admin/finanzas/companies", wrap(async (_req, res) => {
  const rows = await odoo.searchRead(
    "res.company",
    [],
    ["id", "name", "vat", "currency_id", "country_id"],
    { order: "name asc" }
  );
  res.json({ companies: rows });
}));

// GET /api/admin/finanzas/debug-branch — descubrir la dimensión "rama" para Generators
// Odoo puede modelar ramas como: branch_id, journal_id.name, analytic_account, tag_ids, o department.
// Este endpoint sondea todas para dar visibilidad y elegir el filtro correcto.
app.get("/api/admin/finanzas/debug-branch", wrap(async (_req, res) => {
  const out = {};

  // 1) branch_id nativo en account.move / account.move.line
  try {
    const fields = await odoo.execute("account.move", "fields_get", [], {
      context: { lang: "es_VE" },
    });
    out.account_move_branch_fields = Object.keys(fields).filter(f =>
      /branch|rama|division|segment/i.test(f)
    ).map(k => ({ name: k, type: fields[k].type, string: fields[k].string, relation: fields[k].relation }));
  } catch (e) { out.account_move_branch_error = String(e.message || e); }

  // 2) Analytic accounts
  try {
    const analytics = await odoo.searchRead("account.analytic.account", [], ["id", "name", "code", "company_id"], { limit: 100, order: "name asc" });
    out.analytic_accounts = analytics.map(a => ({ id: a.id, code: a.code, name: a.name, company: a.company_id?.[1] }));
  } catch (e) { out.analytic_error = String(e.message || e); }

  // 3) Analytic tags
  try {
    const tags = await odoo.searchRead("account.analytic.tag", [], ["id", "name"], { limit: 100, order: "name asc" });
    out.analytic_tags = tags;
  } catch (e) { out.analytic_tags_error = String(e.message || e); }

  // 4) Journals (por si Generators tiene su propio diario)
  try {
    const journals = await odoo.searchRead("account.journal", [], ["id", "name", "code", "type", "company_id"], { limit: 200, order: "name asc" });
    out.journals = journals.filter(j => /generat|gener|N-|rama|copikon/i.test(j.name || "")).map(j => ({ id: j.id, code: j.code, name: j.name, type: j.type, company: j.company_id?.[1] }));
    out.journals_total = journals.length;
  } catch (e) { out.journals_error = String(e.message || e); }

  // 5) Departments (por si es dimensión HR)
  try {
    const depts = await odoo.searchRead("hr.department", [], ["id", "name", "parent_id"], { limit: 100 });
    out.departments = depts.filter(d => /generat|N-|rama/i.test(d.name || ""));
  } catch (e) { out.departments_error = String(e.message || e); }

  // 6) Sample de una factura reciente con campos branch explícitos
  try {
    const recentMoves = await odoo.searchRead(
      "account.move",
      [["move_type", "in", ["out_invoice", "in_invoice"]], ["state", "=", "posted"]],
      ["id", "name", "branch_id", "branch_name", "journal_id", "company_id", "move_type"],
      { limit: 3, order: "id desc" }
    );
    out.sample_moves = recentMoves;
  } catch (e) { out.sample_move_error = String(e.message || e); }

  // 7) Listado de todas las ramas res.branch
  try {
    const branches = await odoo.searchRead("res.branch", [], ["id", "name", "company_id"], { limit: 100, order: "name asc" });
    out.branches = branches;
  } catch (e) { out.branches_error = String(e.message || e); }

  // 8) Distribución de facturas abiertas por rama
  try {
    const grouped = await odoo.readGroup(
      "account.move",
      [["move_type", "in", ["out_invoice", "in_invoice"]], ["state", "=", "posted"], ["payment_state", "in", ["not_paid", "partial"]]],
      ["branch_id", "branch_name", "move_type"],
      ["branch_id", "move_type"],
      { context: { lang: "es_VE" }, lazy: false }
    );
    out.branch_distribution = grouped.map(g => ({
      branch_id: g.branch_id?.[0] || null,
      branch_name: g.branch_id?.[1] || "(sin rama)",
      move_type: g.move_type,
      count: g.__count,
    }));
  } catch (e) { out.branch_distribution_error = String(e.message || e); }

  res.json(out);
}));

// GET /api/admin/finanzas/pnl — Estado de Resultados
// Query params: company_id, date_from, date_to
app.get("/api/admin/finanzas/pnl", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const date_from = String(req.query.date_from || firstDayOfMonthIso());
  const date_to = String(req.query.date_to || todayIso());
  const ctx = ctxCompanies(companyIds);

  // Dominio: solo asientos posted + rango de fechas + tipos Income/Expense
  // account.account.internal_group: 'income' | 'expense' | 'asset' | 'liability' | 'equity' | 'off_balance'
  const domainBase = [
    ["parent_state", "=", "posted"],
    ["date", ">=", date_from],
    ["date", "<=", date_to],
  ];
  if (companyIds) domainBase.push(["company_id", "in", companyIds]);

  // Ingresos (internal_group = 'income') → balance típicamente negativo, se muestra positivo
  const incomeDomain = [...domainBase, ["account_id.internal_group", "=", "income"]];
  const expenseDomain = [...domainBase, ["account_id.internal_group", "=", "expense"]];

  const [incomeGroups, expenseGroups] = await Promise.all([
    odoo.readGroup(
      "account.move.line",
      incomeDomain,
      ["balance:sum", "account_id"],
      ["account_id"],
      { context: ctx, lazy: false, limit: 500 }
    ),
    odoo.readGroup(
      "account.move.line",
      expenseDomain,
      ["balance:sum", "account_id"],
      ["account_id"],
      { context: ctx, lazy: false, limit: 500 }
    ),
  ]);

  // En Odoo, ingresos tienen balance negativo (credit > debit).
  // Invertimos signo para mostrar ingresos como positivos.
  const income = incomeGroups.map(g => ({
    account_id: g.account_id?.[0],
    account_name: g.account_id?.[1],
    amount: -(g.balance || 0),
    count: g.__count || 0,
  })).filter(r => Math.abs(r.amount) > 0.005);

  const expense = expenseGroups.map(g => ({
    account_id: g.account_id?.[0],
    account_name: g.account_id?.[1],
    amount: g.balance || 0,
    count: g.__count || 0,
  })).filter(r => Math.abs(r.amount) > 0.005);

  const totalIncome = income.reduce((s, r) => s + r.amount, 0);
  const totalExpense = expense.reduce((s, r) => s + r.amount, 0);
  const netIncome = totalIncome - totalExpense;

  res.json({
    filters: { company_ids: companyIds, date_from, date_to },
    income,
    expense,
    totals: {
      income: totalIncome,
      expense: totalExpense,
      net_income: netIncome,
      margin_pct: totalIncome !== 0 ? (netIncome / totalIncome) * 100 : 0,
    },
  });
}));

// GET /api/admin/finanzas/balance — Balance General
// Query params: company_id, as_of (fecha corte, default hoy)
app.get("/api/admin/finanzas/balance", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const as_of = String(req.query.as_of || todayIso());
  const ctx = ctxCompanies(companyIds);

  const domainBase = [
    ["parent_state", "=", "posted"],
    ["date", "<=", as_of],
  ];
  if (companyIds) domainBase.push(["company_id", "in", companyIds]);

  // Traer agrupado por internal_group (asset/liability/equity)
  const groups = ["asset", "liability", "equity"];
  const results = await Promise.all(
    groups.map(g => odoo.readGroup(
      "account.move.line",
      [...domainBase, ["account_id.internal_group", "=", g]],
      ["balance:sum", "account_id"],
      ["account_id"],
      { context: ctx, lazy: false, limit: 500 }
    ))
  );

  // También trae la utilidad del período (income - expense acumulada hasta as_of)
  const [incomeGroups, expenseGroups] = await Promise.all([
    odoo.readGroup(
      "account.move.line",
      [...domainBase, ["account_id.internal_group", "=", "income"]],
      ["balance:sum"],
      [],
      { context: ctx, lazy: false }
    ),
    odoo.readGroup(
      "account.move.line",
      [...domainBase, ["account_id.internal_group", "=", "expense"]],
      ["balance:sum"],
      [],
      { context: ctx, lazy: false }
    ),
  ]);

  const totalIncome = -(incomeGroups[0]?.balance || 0);
  const totalExpense = expenseGroups[0]?.balance || 0;
  const retainedEarnings = totalIncome - totalExpense;

  const mapAccounts = (arr, invert = false) => arr.map(g => ({
    account_id: g.account_id?.[0],
    account_name: g.account_id?.[1],
    amount: invert ? -(g.balance || 0) : (g.balance || 0),
  })).filter(r => Math.abs(r.amount) > 0.005);

  // Activo: balance positivo (débito). Pasivo/Patrimonio: balance negativo (crédito) → invertir.
  const assets = mapAccounts(results[0], false);
  const liabilities = mapAccounts(results[1], true);
  const equity = mapAccounts(results[2], true);

  const totalAssets = assets.reduce((s, r) => s + r.amount, 0);
  const totalLiabilities = liabilities.reduce((s, r) => s + r.amount, 0);
  const totalEquity = equity.reduce((s, r) => s + r.amount, 0);

  res.json({
    filters: { company_ids: companyIds, as_of },
    assets,
    liabilities,
    equity,
    retained_earnings: retainedEarnings,
    totals: {
      assets: totalAssets,
      liabilities: totalLiabilities,
      equity: totalEquity + retainedEarnings,
      liabilities_plus_equity: totalLiabilities + totalEquity + retainedEarnings,
      balance_check: totalAssets - (totalLiabilities + totalEquity + retainedEarnings),
    },
  });
}));

// GET /api/admin/finanzas/ar-ap — Cuentas x Cobrar y x Pagar con aging
// Query params: company_id, as_of (default hoy)
//
// ENFOQUE: se recorren account.move.line NO reconciliadas en cuentas receivable
// (AR) y payable (AP). Esto refleja el BALANCE REAL FINAL por partner,
// considerando facturas abiertas MENOS pagos a cuenta / anticipos ya registrados
// aunque aún no estén conciliados con una factura específica.
//
// - move.line.balance      → débito - crédito en moneda de compañía (USD)
// - move.line.amount_residual → residual firmado, en moneda de compañía
//   AR: positivo = cliente nos debe; negativo = anticipo del cliente
//   AP: negativo = le debemos al proveedor; positivo = anticipo dado
app.get("/api/admin/finanzas/ar-ap", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const as_of = String(req.query.as_of || todayIso());
  const ctx = ctxCompanies(companyIds);
  const asOfDate = new Date(as_of);

  // ── SALDO CONTABLE (Balance General): sum(balance) de todas las líneas posteadas
  //     en cuentas receivable/payable hasta as_of. Esto coincide con la línea
  //     "Cuentas por Cobrar" / "Cuentas por Pagar" del Balance General de Odoo.
  const glDomainBase = [
    ["parent_state", "=", "posted"],
    ["date", "<=", as_of],
  ];
  if (companyIds) glDomainBase.push(["company_id", "in", companyIds]);

  const [arGlLines, apGlLines] = await Promise.all([
    odoo.searchRead("account.move.line",
      [...glDomainBase, ["account_id.user_type_id.type", "=", "receivable"]],
      ["balance"], { context: ctx, limit: 50000 }),
    odoo.searchRead("account.move.line",
      [...glDomainBase, ["account_id.user_type_id.type", "=", "payable"]],
      ["balance"], { context: ctx, limit: 50000 }),
  ]);
  const ar_gl_balance = arGlLines.reduce((s, l) => s + (l.balance || 0), 0);
  const ap_gl_balance = Math.abs(apGlLines.reduce((s, l) => s + (l.balance || 0), 0));

  // IMPORTANTE: usamos el MISMO filtro del reporte Aged Receivable de Odoo v15:
  //   full_reconcile_id = false  (no totalmente reconciliadas — incluye parcialmente reconciliadas)
  //   date <= as_of              (excluye facturas emitidas después del corte)
  // Antes usabamos reconciled=false, que excluía las líneas parcialmente reconciliadas
  // y por eso el KPI no cuadraba con el reporte oficial de Odoo.
  const lineDomainBase = [
    ["parent_state", "=", "posted"],
    ["full_reconcile_id", "=", false],
    ["date", "<=", as_of],
  ];
  if (companyIds) lineDomainBase.push(["company_id", "in", companyIds]);

  const lineFields = [
    "id", "move_id", "move_name", "partner_id", "account_id",
    "debit", "credit", "balance", "amount_residual", "amount_residual_currency",
    "currency_id", "company_id", "company_currency_id",
    "date", "date_maturity", "name", "ref",
    "branch_id",
  ];

  const [arLines, apLines] = await Promise.all([
    odoo.searchRead(
      "account.move.line",
      [...lineDomainBase, ["account_id.user_type_id.type", "=", "receivable"]],
      lineFields,
      { context: ctx, limit: 20000, order: "date_maturity asc" }
    ),
    odoo.searchRead(
      "account.move.line",
      [...lineDomainBase, ["account_id.user_type_id.type", "=", "payable"]],
      lineFields,
      { context: ctx, limit: 20000, order: "date_maturity asc" }
    ),
  ]);

  // Enriquecer con move_type, payment_state y branch en un solo call
  const allMoveIds = Array.from(new Set([...arLines, ...apLines].map(l => l.move_id?.[0]).filter(Boolean)));
  const moveInfoArr = allMoveIds.length ? await odoo.searchRead(
    "account.move",
    [["id", "in", allMoveIds]],
    ["id", "move_type", "payment_state", "invoice_date", "invoice_date_due", "name", "amount_total_signed", "currency_id", "branch_id"],
    { context: ctx, limit: allMoveIds.length }
  ) : [];
  const moveInfo = new Map(moveInfoArr.map(m => [m.id, m]));

  function buildAging(lines, isAR) {
    // isAR=true → AR: cliente nos debe si residual > 0 (positivo); anticipo si residual < 0
    // isAR=false → AP: le debemos si residual < 0 (negativo); anticipo dado si residual > 0
    const sign = isAR ? 1 : -1; // multiplicar residual por sign → positivo = deuda del partner

    const buckets = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0 };
    let advancesTotal = 0; // absoluto: monto de anticipos/pagos-a-cuenta
    let advancesCount = 0;
    const byPartner = new Map();
    const rows = [];
    const advanceRows = [];

    for (const l of lines) {
      const partnerId = l.partner_id?.[0] || 0;
      const partnerName = l.partner_id?.[1] || "(sin partner)";
      const moveId = l.move_id?.[0];
      const mi = moveInfo.get(moveId) || {};
      const moveType = mi.move_type || "entry";
      const paymentState = mi.payment_state || null;

      // Residual signed en USD (moneda de compañía)
      const residSigned = l.amount_residual || 0;
      const debtUsd = residSigned * sign; // positivo = partner debe / negativo = anticipo

      const isAdvance = debtUsd < 0; // línea contraria al signo esperado → anticipo

      if (!byPartner.has(partnerId)) {
        byPartner.set(partnerId, {
          partner_id: partnerId, partner_name: partnerName,
          total: 0, current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0,
          advances: 0, count: 0, advance_count: 0,
        });
      }
      const p = byPartner.get(partnerId);

      if (isAdvance) {
        // Anticipo o pago a cuenta — reduce el neto del partner pero no va a aging
        const advAbs = Math.abs(debtUsd);
        advancesTotal += advAbs;
        advancesCount += 1;
        p.advances += advAbs;
        p.advance_count += 1;
        p.total += debtUsd; // negativo, reduce total

        advanceRows.push({
          id: l.id,
          move_id: moveId,
          move_name: l.move_name || mi.name || l.name || "(sin nombre)",
          partner_id: partnerId,
          partner_name: partnerName,
          amount: advAbs,
          date: l.date,
          move_type: moveType,
          reference: l.ref || l.name,
          branch_id: (mi.branch_id?.[0]) || (l.branch_id?.[0]) || null,
          branch_name: (mi.branch_id?.[1]) || (l.branch_id?.[1]) || null,
        });
      } else {
        // Deuda normal — aging por fecha de vencimiento
        const due = l.date_maturity ? new Date(l.date_maturity) : (l.date ? new Date(l.date) : null);
        const daysOverdue = due ? Math.floor((asOfDate - due) / (1000 * 60 * 60 * 24)) : 0;
        let bucket = "current";
        if (daysOverdue > 90) bucket = "d90plus";
        else if (daysOverdue > 60) bucket = "d61_90";
        else if (daysOverdue > 30) bucket = "d31_60";
        else if (daysOverdue > 0) bucket = "d1_30";

        buckets[bucket] += debtUsd;
        p[bucket] += debtUsd;
        p.total += debtUsd;
        p.count += 1;

        rows.push({
          id: l.id,
          move_id: moveId,
          name: l.move_name || mi.name || "(sin nombre)",
          partner_id: partnerId,
          partner_name: partnerName,
          company_id: l.company_id?.[0],
          company_name: l.company_id?.[1],
          invoice_date: mi.invoice_date || l.date,
          due_date: l.date_maturity,
          days_overdue: daysOverdue,
          bucket,
          amount_total: Math.abs(mi.amount_total_signed || 0),
          amount_residual: debtUsd,
          currency: l.company_currency_id?.[1] || "USD",
          currency_original: l.currency_id?.[1] || "USD",
          amount_residual_original: l.amount_residual_currency || null,
          move_type: moveType,
          payment_state: paymentState,
          branch_id: (mi.branch_id?.[0]) || (l.branch_id?.[0]) || null,
          branch_name: (mi.branch_id?.[1]) || (l.branch_id?.[1]) || null,
        });
      }
    }

    // === Aplicar anticipos por partner a los buckets, empezando por los más vencidos ===
    // Fase 1: cada partner aplica sus anticipos a SUS propios buckets (d90plus → current).
    // Fase 2: los sobrantes de cada partner (anticipo > su deuda) se agrupan y aplican al
    //   bucket global vencido más antiguo. Esto refleja que el saldo NETO del Balance
    //   General ya considera esos anticipos, por lo que los buckets deben sumar exactamente
    //   el saldo neto (y el % vencido no puede pasar del 100%).
    const bucketsGross = { ...buckets };
    const bucketOrder = ["d90plus", "d61_90", "d31_60", "d1_30", "current"];
    let unappliedByPartner = 0;

    // Fase 1 — aplicar anticipos dentro de cada partner
    for (const p of byPartner.values()) {
      let remaining = p.advances;
      if (remaining <= 0) continue;
      for (const b of bucketOrder) {
        if (remaining <= 0) break;
        const bucketVal = p[b];
        if (bucketVal <= 0) continue;
        const applied = Math.min(remaining, bucketVal);
        p[b] = bucketVal - applied;
        buckets[b] -= applied;
        remaining -= applied;
      }
      if (remaining > 0) {
        // Este partner tiene anticipo sobrante (nos debe menos de lo que nos pagó por adelantado)
        unappliedByPartner += remaining;
        p.advances_unapplied = remaining;
      }
    }

    // Fase 2 — aplicar sobrantes globales al bucket más vencido del total
    // Esto asegura que sum(buckets) == netTotal (saldo neto real del Balance General)
    let netAdvances = unappliedByPartner;
    let overflow = unappliedByPartner;
    for (const b of bucketOrder) {
      if (overflow <= 0) break;
      const bucketVal = buckets[b];
      if (bucketVal <= 0) continue;
      const applied = Math.min(overflow, bucketVal);
      buckets[b] = bucketVal - applied;
      overflow -= applied;
    }
    // Si aún queda overflow, significa que hay más anticipos que deuda total
    // (raro, solo si el saldo neto es realmente negativo). Se refleja como saldo a favor.
    netAdvances = overflow;

    // Ordenar y limpiar partners (algunos pueden tener total=0 si anticipos == deuda)
    const byPartnerArr = Array.from(byPartner.values())
      .filter(p => p.total !== 0 || p.advances > 0)
      .sort((a, b) => b.total - a.total);

    const grossTotal = bucketsGross.current + bucketsGross.d1_30 + bucketsGross.d31_60 + bucketsGross.d61_90 + bucketsGross.d90plus;
    const netTotal = grossTotal - advancesTotal;

    return {
      rows,
      advances: advanceRows,
      buckets,                    // NETO por bucket (anticipos ya aplicados desde d90plus hacia abajo)
      buckets_gross: bucketsGross, // Bruto por bucket (sin aplicar anticipos, para auditoría)
      total: netTotal,             // NETO tras aplicar anticipos (balance final real)
      gross_total: grossTotal,     // Bruto sin anticipos (facturas abiertas)
      advances_total: advancesTotal,
      advances_unapplied: netAdvances, // Anticipos sobrantes (mayor que deuda del partner)
      advances_count: advancesCount,
      by_partner: byPartnerArr,
    };
  }

  const arAging = buildAging(arLines, true);
  const apAging = buildAging(apLines, false);
  arAging.gl_balance = ar_gl_balance;   // saldo contable según Balance General
  apAging.gl_balance = ap_gl_balance;

  // NUEVO: traer el reporte OFICIAL de Odoo (Aged Receivable/Payable) vía get_html
  // Extrae los buckets y el total exactos que Odoo calcula
  const odooReport = { ar: null, ap: null };
  async function fetchOdooAgedReport(modelName) {
    try {
      const options = {
        date: { date_to: as_of, filter: "custom", mode: "single", string: as_of },
        all_entries: false,
        unfold_all: false,
        unposted_in_period: false,
        partner_ids: null,
        partner_categories: null,
        analytic_accounts: null,
        analytic_tags: null,
        journals: [],
        filter_account_type: modelName === "account.aged.receivable" ? "receivable" : "payable",
        multi_company: companyIds ? companyIds.map(id => ({ id })) : [],
      };
      const html = await odoo.execute(modelName, "get_html", [[], options], { context: ctx });
      const htmlStr = String(html);
      const parseAmt = s => {
        if (!s) return 0;
        const norm = String(s).replace(/\./g, '').replace(',', '.');
        return parseFloat(norm) || 0;
      };
      // Extraer todos los cells de valor
      const cellPattern = /o_account_report_column_value">\s*\$?\s*([\-\d\.,]+)\s*</g;
      const allCells = [];
      let m;
      while ((m = cellPattern.exec(htmlStr)) !== null) allCells.push(m[1]);
      if (allCells.length < 7) return { error: "HTML sin celdas suficientes", cells_count: allCells.length };
      const last7 = allCells.slice(-7);
      const [current_g, d1_30_g, d31_60_g, d61_90_g, d91_120_g, older_g, total] = last7.map(parseAmt);

      // NUEVO: extraer filas por partner del HTML para hacer buckets NETOS
      // Cada partner tiene un total y buckets brutos; agrupamos su neto en el bucket más antiguo con saldo
      const trPattern = /<tr\b[\s\S]*?<\/tr>/g;
      const allTrs = htmlStr.match(trPattern) || [];
      const partnerRows = [];
      for (const trHtml of allTrs) {
        const cellVals = [...trHtml.matchAll(/o_account_report_column_value">\s*\$?\s*([\-\d\.,]+)\s*</g)].map(x => parseAmt(x[1]));
        if (cellVals.length >= 7) {
          const textOnly = trHtml.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
          const name = textOnly.split(/\s+Conciliar\s+/)[0].replace(/\s+/g, ' ').trim().slice(0, 100);
          // Filas relevantes: partner headers (7 buckets exactos) - excluir fila Total
          const isTotalRow = /^Total\s+Total/i.test(name);
          if (!isTotalRow && cellVals.length === 7) {
            const [c, d1, d3, d6, d9, o, t] = cellVals.slice(-7);
            partnerRows.push({ name, current: c, d1_30: d1, d31_60: d3, d61_90: d6, d91_120: d9, older: o, total: t });
          }
        }
      }

      // Deduplicar por nombre (el HTML tiene filas anidadas: header + detalle)
      const seenPartners = new Map();
      for (const p of partnerRows) {
        if (!seenPartners.has(p.name)) seenPartners.set(p.name, p);
      }

      // Buckets NETOS por partner (FIFO desde el más NUEVO):
      // Para cada partner con NETO POSITIVO (nos debe/le debemos):
      //   1) Tomar solo sus buckets con saldo positivo (deuda real)
      //   2) Aplicar sus anticipos (buckets negativos) empezando por el bucket más NUEVO
      //      Esto es la lógica contable estándar: el anticipo cubre primero la deuda más reciente
      //   3) Lo que queda son los buckets NETOS del partner (todos >= 0)
      // Para cada partner con NETO NEGATIVO (tenemos anticipo neto sobrante):
      //   → Se cuenta como 'anticipos_netos' aparte, NO se resta de ningún bucket
      const bucketsNet = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d91_120: 0, older: 0 };
      let anticiposNetosSobrantes = 0;
      let partnersWithNetPositive = 0;
      let partnersWithNetNegative = 0;

      for (const p of seenPartners.values()) {
        const bruteBuckets = { current: p.current, d1_30: p.d1_30, d31_60: p.d31_60, d61_90: p.d61_90, d91_120: p.d91_120, older: p.older };
        const net = p.total;
        if (Math.abs(net) < 0.01) continue;

        if (net < 0) {
          // Partner con anticipo NETO sobrante: no toca ningún bucket, se contabiliza aparte
          anticiposNetosSobrantes += net; // negativo
          partnersWithNetNegative++;
          continue;
        }

        partnersWithNetPositive++;
        // Partner con NETO POSITIVO: aplicar anticipos internos desde el bucket más nuevo
        const positives = { current: Math.max(0, bruteBuckets.current), d1_30: Math.max(0, bruteBuckets.d1_30), d31_60: Math.max(0, bruteBuckets.d31_60), d61_90: Math.max(0, bruteBuckets.d61_90), d91_120: Math.max(0, bruteBuckets.d91_120), older: Math.max(0, bruteBuckets.older) };
        let negTotal = 0;
        for (const b of Object.keys(bruteBuckets)) if (bruteBuckets[b] < 0) negTotal += bruteBuckets[b];
        let remainingAdvance = -negTotal;

        const orderNewestFirst = ['current', 'd1_30', 'd31_60', 'd61_90', 'd91_120', 'older'];
        for (const b of orderNewestFirst) {
          if (remainingAdvance <= 0) break;
          const applied = Math.min(remainingAdvance, positives[b]);
          positives[b] -= applied;
          remainingAdvance -= applied;
        }
        // Ahora positives[] contiene los buckets netos del partner (todos >= 0, suman net)
        for (const b of Object.keys(positives)) bucketsNet[b] += positives[b];
      }

      return {
        buckets_gross: {
          current: current_g, d1_30: d1_30_g, d31_60: d31_60_g,
          d61_90: d61_90_g, d91_120: d91_120_g, older: older_g,
          d90plus: d91_120_g + older_g,
        },
        buckets: {
          current: bucketsNet.current,
          d1_30: bucketsNet.d1_30,
          d31_60: bucketsNet.d31_60,
          d61_90: bucketsNet.d61_90,
          d91_120: bucketsNet.d91_120,
          older: bucketsNet.older,
          d90plus: bucketsNet.d91_120 + bucketsNet.older,
        },
        total,
        partner_count: seenPartners.size,
        partners_positive: partnersWithNetPositive,
        partners_negative: partnersWithNetNegative,
        anticipos_netos_sobrantes: anticiposNetosSobrantes, // valor negativo: monto de anticipos que no compensan deuda del mismo partner
        source: "odoo_official_report_html_net_by_partner",
      };
    } catch (e) {
      return { error: String(e).slice(0, 300) };
    }
  }

  try {
    const [arRep, apRep] = await Promise.all([
      fetchOdooAgedReport("account.aged.receivable"),
      fetchOdooAgedReport("account.aged.payable"),
    ]);
    odooReport.ar = arRep;
    odooReport.ap = apRep;
  } catch (e) {
    odooReport.error = String(e).slice(0, 300);
  }

  // Si tenemos el reporte oficial, sobreescribimos el total y buckets con los de Odoo
  // para que el KPI cuadre 100% con lo que ve el usuario en Odoo.
  // gl_balance queda como el saldo contable original del Balance General (para auditoría cruzada).
  if (odooReport.ar && !odooReport.ar.error && Math.abs(odooReport.ar.total) > 0) {
    arAging.odoo_report = odooReport.ar;
    arAging.total = odooReport.ar.total;
    arAging.buckets = {
      current: odooReport.ar.buckets.current,
      d1_30: odooReport.ar.buckets.d1_30,
      d31_60: odooReport.ar.buckets.d31_60,
      d61_90: odooReport.ar.buckets.d61_90,
      d90plus: odooReport.ar.buckets.d90plus,
    };
    arAging.anticipos_netos_sobrantes = odooReport.ar.anticipos_netos_sobrantes || 0;
    // gl_balance ahora se toma del propio reporte de Odoo (que ES el saldo oficial)
    arAging.gl_balance = odooReport.ar.total;
  }
  if (odooReport.ap && !odooReport.ap.error && Math.abs(odooReport.ap.total) > 0) {
    apAging.odoo_report = odooReport.ap;
    apAging.total = odooReport.ap.total;
    apAging.buckets = {
      current: odooReport.ap.buckets.current,
      d1_30: odooReport.ap.buckets.d1_30,
      d31_60: odooReport.ap.buckets.d31_60,
      d61_90: odooReport.ap.buckets.d61_90,
      d90plus: odooReport.ap.buckets.d90plus,
    };
    apAging.anticipos_netos_sobrantes = odooReport.ap.anticipos_netos_sobrantes || 0;
    apAging.gl_balance = odooReport.ap.total;
  }

  // ── Breakdown por rama (branch_id) ──
  // Agrupamos los rows y advance_rows de AR/AP por branch_id para dar visibilidad
  // consolidada + drill por rama en el frontend.
  function buildBranchBreakdown(aging) {
    const map = new Map();
    const getBucket = (branchId, branchName) => {
      const key = branchId ?? "__none__";
      if (!map.has(key)) {
        map.set(key, {
          branch_id: branchId,
          branch_name: branchName || (branchId ? `Rama ${branchId}` : "Sin rama"),
          total: 0,
          count: 0,
          buckets: { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0 },
          advances: 0,
          advance_count: 0,
        });
      }
      return map.get(key);
    };
    for (const r of aging.rows || []) {
      const b = getBucket(r.branch_id, r.branch_name);
      b.total += r.amount_residual || 0;
      b.count += 1;
      if (r.bucket && b.buckets[r.bucket] !== undefined) {
        b.buckets[r.bucket] += r.amount_residual || 0;
      }
    }
    for (const a of aging.advance_rows || []) {
      // advance_rows no tienen branch en las lineas (se obtiene del move) — el enrich lo cubre
      const b = getBucket(a.branch_id, a.branch_name);
      b.advances += a.amount || 0;
      b.advance_count += 1;
    }
    return Array.from(map.values()).sort((x, y) => Math.abs(y.total) - Math.abs(x.total));
  }

  arAging.by_branch = buildBranchBreakdown(arAging);
  apAging.by_branch = buildBranchBreakdown(apAging);

  // Enriquecer rows con promesas de pago activas (si existen)
  try {
    const promises = await readCol("paymentPromises");
    const byMoveId = new Map();
    for (const p of promises) {
      if (!p.move_id || p.status === "cancelled" || p.status === "paid") continue;
      byMoveId.set(String(p.move_id), p);
    }
    const attachPromise = (rows) => rows.map(r => {
      const p = byMoveId.get(String(r.move_id));
      if (p) return { ...r, promise: p };
      return r;
    });
    arAging.rows = attachPromise(arAging.rows);
    apAging.rows = attachPromise(apAging.rows);
  } catch (e) {
    console.warn("[ar-ap] no se pudieron cargar promesas:", e.message);
  }

  res.json({
    filters: { company_ids: companyIds, as_of },
    ar: arAging,
    ap: apAging,
  });
}));

// ─── Promesas de pago (CxC/CxP manuales sobre facturas de Odoo) ───
// Modelo: PaymentPromise
//   id, kind: 'ar'|'ap', move_id, move_name, partner_id, partner_name,
//   branch_id, branch_name, company_id, invoice_amount, currency,
//   mode: 'single' | 'installments',
//   promise_date?: 'YYYY-MM-DD',  // si mode='single'
//   promise_amount?: number,       // si mode='single'
//   installments?: [{ id, date: 'YYYY-MM-DD', amount, status: 'pending'|'paid'|'overdue', paid_at?, paid_amount? }],
//   status: 'pending'|'partially_paid'|'paid'|'overdue'|'cancelled',
//   notes?, created_by, created_at, updated_at

function nowMs() { return Date.now(); }
function newId() { return `pp_${nowMs()}_${Math.random().toString(36).slice(2,8)}`; }
function todayIsoUtc() { return new Date().toISOString().slice(0, 10); }

function computePromiseStatus(p, todayIso) {
  if (p.status === "cancelled") return "cancelled";
  const today = todayIso || todayIsoUtc();
  if (p.mode === "installments" && Array.isArray(p.installments)) {
    const inst = p.installments;
    const allPaid = inst.every(x => x.status === "paid");
    if (allPaid) return "paid";
    const anyPaid = inst.some(x => x.status === "paid");
    const anyOverdue = inst.some(x => x.status !== "paid" && x.date && x.date < today);
    if (anyOverdue) return "overdue";
    if (anyPaid) return "partially_paid";
    return "pending";
  }
  if (p.status === "paid") return "paid";
  if (p.promise_date && p.promise_date < today) return "overdue";
  return "pending";
}

// GET /api/admin/finanzas/payment-promises — lista todas (o filtra por kind/company/branch)
app.get("/api/admin/finanzas/payment-promises", wrap(async (req, res) => {
  const promises = await readCol("paymentPromises");
  const kind = req.query.kind ? String(req.query.kind) : null;
  const branchId = req.query.branch_id ? String(req.query.branch_id) : null;
  const status = req.query.status ? String(req.query.status) : null;
  const today = todayIsoUtc();
  const enriched = promises.map(p => ({ ...p, status: computePromiseStatus(p, today) }));
  const filtered = enriched.filter(p => {
    if (kind && p.kind !== kind) return false;
    if (branchId && String(p.branch_id ?? "") !== branchId) return false;
    if (status && p.status !== status) return false;
    return true;
  });
  res.json({ ok: true, count: filtered.length, promises: filtered });
}));

// GET /api/admin/finanzas/payment-promises/alerts — devuelve promesas con alertas activas
app.get("/api/admin/finanzas/payment-promises/alerts", wrap(async (req, res) => {
  const promises = await readCol("paymentPromises");
  const today = new Date();
  const todayIso = today.toISOString().slice(0, 10);
  const daysDiff = dateIso => daysToDate(dateIso, todayIso);
  const alerts = [];
  for (const p of promises) {
    if (p.status === "cancelled" || p.status === "paid") continue;
    const currentStatus = computePromiseStatus(p, todayIso);
    if (currentStatus === "paid") continue;
    // Recopilar todas las "fechas de compromiso" activas
    const dates = [];
    if (p.mode === "installments" && Array.isArray(p.installments)) {
      for (const i of p.installments) {
        if (i.status !== "paid" && i.date) dates.push({ date: i.date, amount: i.amount, installment_id: i.id });
      }
    } else if (p.promise_date) {
      dates.push({ date: p.promise_date, amount: p.promise_amount ?? p.invoice_amount, installment_id: null });
    }
    for (const d of dates) {
      const diff = daysDiff(d.date);
      let level = null;
      if (diff === 3) level = "preview_3d";
      else if (diff === 0) level = "due_today";
      else if (diff === -1) level = "overdue_1d";
      else if (diff <= -7) level = "escalate_ceo";
      else if (diff < 0) level = "overdue";
      if (level) alerts.push({ promise_id: p.id, kind: p.kind, partner_name: p.partner_name, branch_name: p.branch_name, move_name: p.move_name, promise_date: d.date, amount: d.amount, installment_id: d.installment_id, days_diff: diff, level });
    }
  }
  res.json({ ok: true, alerts, today: todayIso });
}));

// POST /api/admin/finanzas/payment-promises — crear
app.post("/api/admin/finanzas/payment-promises", wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.move_id || !b.kind || (b.kind !== "ar" && b.kind !== "ap")) {
    return res.status(400).json({ ok: false, error: "move_id y kind (ar|ap) requeridos" });
  }
  await assertNoGeneratorsPlan(readCol,{kind:b.kind,move_id:b.move_id});
  const mode = b.mode === "installments" ? "installments" : "single";
  if (mode === "single" && (!b.promise_date || !b.promise_amount)) {
    return res.status(400).json({ ok: false, error: "promise_date y promise_amount requeridos para modo simple" });
  }
  if (mode === "installments" && (!Array.isArray(b.installments) || b.installments.length === 0)) {
    return res.status(400).json({ ok: false, error: "installments[] requerido para modo cuotas" });
  }
  const promises = await readCol("paymentPromises");
  // Si ya existe una activa para el mismo move_id, error
  const existing = promises.find(p => String(p.move_id) === String(b.move_id) && p.status !== "cancelled" && p.status !== "paid");
  if (existing) {
    return res.status(409).json({ ok: false, error: "Ya existe una promesa activa para esta factura", existing_id: existing.id });
  }
  const now = nowMs();
  const promise = {
    id: newId(),
    kind: b.kind,
    move_id: b.move_id,
    move_name: b.move_name || null,
    partner_id: b.partner_id || null,
    partner_name: b.partner_name || null,
    branch_id: b.branch_id ?? null,
    branch_name: b.branch_name || null,
    company_id: b.company_id ?? null,
    invoice_amount: Number(b.invoice_amount) || 0,
    currency: b.currency || "USD",
    mode,
    promise_date: mode === "single" ? b.promise_date : null,
    promise_amount: mode === "single" ? Number(b.promise_amount) : null,
    installments: mode === "installments"
      ? b.installments.map((i, idx) => ({
          id: `i_${now}_${idx}`,
          date: i.date,
          amount: Number(i.amount) || 0,
          status: "pending",
        }))
      : null,
    status: "pending",
    notes: b.notes || null,
    created_by: b.created_by || null,
    created_at: now,
    updated_at: now,
  };
  promises.push(promise);
  await writeCol("paymentPromises", promises);
  res.json({ ok: true, promise });
}));

// PATCH /api/admin/finanzas/payment-promises/:id — actualizar (marcar pagada, cambiar fechas, cancelar)
app.patch("/api/admin/finanzas/payment-promises/:id", wrap(async (req, res) => {
  const id = req.params.id;
  const promises = await readCol("paymentPromises");
  const idx = promises.findIndex(p => p.id === id);
  if (idx < 0) return res.status(404).json({ ok: false, error: "promesa no encontrada" });
  const b = req.body || {};
  const p = { ...promises[idx] };
  if (b.status && ["pending","partially_paid","paid","cancelled"].includes(b.status)) p.status = b.status;
  if (b.promise_date !== undefined) p.promise_date = b.promise_date;
  if (b.promise_amount !== undefined) p.promise_amount = Number(b.promise_amount);
  if (b.notes !== undefined) p.notes = b.notes;
  if (b.mark_installment_paid) {
    const iid = b.mark_installment_paid.installment_id;
    if (Array.isArray(p.installments)) {
      p.installments = p.installments.map(i => i.id === iid ? { ...i, status: "paid", paid_at: nowMs(), paid_amount: Number(b.mark_installment_paid.amount) || i.amount } : i);
    }
  }
  if (b.mark_paid) {
    p.status = "paid";
    if (Array.isArray(p.installments)) p.installments = p.installments.map(i => ({ ...i, status: "paid", paid_at: i.paid_at || nowMs(), paid_amount: i.paid_amount || i.amount }));
  }
  p.updated_at = nowMs();
  p.status = computePromiseStatus(p, todayIsoUtc());
  await assertNoGeneratorsPlan(readCol,p);
  promises[idx] = p;
  await writeCol("paymentPromises", promises);
  res.json({ ok: true, promise: p });
}));

// DELETE /api/admin/finanzas/payment-promises/:id
app.delete("/api/admin/finanzas/payment-promises/:id", wrap(async (req, res) => {
  const id = req.params.id;
  const promises = await readCol("paymentPromises");
  const filtered = promises.filter(p => p.id !== id);
  if (filtered.length === promises.length) return res.status(404).json({ ok: false, error: "promesa no encontrada" });
  await writeCol("paymentPromises", filtered);
  res.json({ ok: true });
}));

// POST /api/admin/finanzas/payment-promises/scan-alerts — genera notificaciones in-app (llamado por cron)
async function scanGeneralAlerts(){
  const promises = await readCol("paymentPromises");
  const today = new Date();
  const todayIso = today.toISOString().slice(0, 10);
  const daysDiff = dateIso => daysToDate(dateIso, todayIso);
  // Cargar usuarios para saber quién es CEO y quién Coordinador Admin
  const users = await readCol("employees");
  const recipients = users.filter(u => {
    if(!generalAccess(u)||["inactive","disabled","inactivo"].includes(u.status)||[false,0,"false"].includes(u.canLogin))return false;
    const lvl = (u.level || "").toLowerCase();
    const role = (u.role || u.cargo || "").toLowerCase();
    if (lvl === "ceo" || u.username === "admin") return true;
    if (/coordinador.*administr|administraci.*coord|jefe.*administr/i.test(role)) return true;
    return false;
  }).map(u => u.username || u.email).filter(Boolean);
  if(promises.some(p=>!["cancelled","paid"].includes(p.status)) && !recipients.length)throw Error("No hay destinatarios habilitados para las alertas.");

  const notifications = await readCol("notifications");
  let created = 0;
  const nowT = nowMs();

  const emit = (p, dateInfo, level) => {
    const kindLabel = p.kind === "ar" ? "Cobranza" : "Pago a proveedor";
    const branchLabel = p.branch_name ? ` · ${p.branch_name}` : "";
    const amountStr = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(dateInfo.amount);
    let title, urgency;
    switch (level) {
      case "preview_3d":
        title = `${kindLabel}: ${p.partner_name} vence en 3 días ($${amountStr})${branchLabel}`;
        urgency = "info";
        break;
      case "due_today":
        title = `${kindLabel}: ${p.partner_name} vence HOY ($${amountStr})${branchLabel}`;
        urgency = "warning";
        break;
      case "overdue_1d":
        title = `${kindLabel} VENCIDA 1 día: ${p.partner_name} ($${amountStr})${branchLabel}`;
        urgency = "warning";
        break;
      case "escalate_ceo":
        title = `⚠️ ESCALAMIENTO CEO: ${kindLabel} vencida +7 días: ${p.partner_name} ($${amountStr})${branchLabel}`;
        urgency = "critical";
        break;
    }
    const dedupeKey = `promise:${p.id}:${dateInfo.installment_id || "single"}:${level}:${todayIso}`;
    if (notifications.some(n => n.dedupe_key === dedupeKey)) return;
    for (const r of recipients) {
      notifications.push({
        id: `n_${nowT}_${Math.random().toString(36).slice(2,7)}`,
        recipient: r,
        title,
        body: p.notes ? `Nota: ${p.notes}` : `Factura ${p.move_name || ""}`,
        url: "/administracion?tab=cobranza-pagos",
        urgency,
        module: "administracion",
        dedupe_key: dedupeKey,
        read: false,
        created_at: nowT,
      });
      created++;
    }
  };

  for (const p of promises) {
    if (p.status === "cancelled" || p.status === "paid") continue;
    const dates = [];
    if (p.mode === "installments" && Array.isArray(p.installments)) {
      for (const i of p.installments) {
        if (i.status !== "paid" && i.date) dates.push({ date: i.date, amount: i.amount, installment_id: i.id });
      }
    } else if (p.promise_date) {
      dates.push({ date: p.promise_date, amount: p.promise_amount ?? p.invoice_amount, installment_id: null });
    }
    for (const d of dates) {
      const diff = daysDiff(d.date);
      if (diff === 3) emit(p, d, "preview_3d");
      else if (diff === 0) emit(p, d, "due_today");
      else if (diff === -1) emit(p, d, "overdue_1d");
      else if (diff <= -7) emit(p, d, "escalate_ceo");
    }
  }

  if(created) await writeCol("notifications", notifications);
  return { ok: true, notifications_created: created, recipients, promises_scanned: promises.length };
}
async function lockedGeneralScan(scheduled=false){
  return withNoticeLock(async()=>{
      const day=new Date().toISOString().slice(0,10);
      if(scheduled && (await readCol("generalAlertScanDay"))[0]===day)return;
      const summary=await scanGeneralAlerts();
      if(scheduled)await writeCol("generalAlertScanDay",[day]);
      return summary;
  });
}
async function withNoticeLock(fn){
  const db=collectionContext.getStore() || await pool.connect(),nested=!!collectionContext.getStore();
  try{
    if(!nested)await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(812565)");
    const result=await collectionContext.run(db,fn);
    if(nested)return result;
    await db.query("COMMIT");
    return result;
  }catch(e){if(!nested)await db.query("ROLLBACK");throw e;}finally{if(!nested)db.release();}
}
app.post("/api/admin/finanzas/payment-promises/scan-alerts",wrap(async(req,res)=>res.json(await lockedGeneralScan())));
app.get("/api/health/general-alerts",wrap(async(req,res)=>{
  res.set("Cache-Control","no-store").json({last_completed_utc:(await readCol("generalAlertScanDay"))[0]||null});
}));

// GET /api/admin/finanzas/ar-ap/diag/aged-html — Devuelve el HTML crudo del reporte Aged
app.get("/api/admin/finanzas/ar-ap/diag/aged-html", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const as_of = String(req.query.as_of || todayIso());
  const kind = String(req.query.kind || "payable"); // 'payable' or 'receivable'
  const modelName = kind === "receivable" ? "account.aged.receivable" : "account.aged.payable";
  const ctx = ctxCompanies(companyIds);
  const options = {
    date: { date_to: as_of, filter: "custom", mode: "single", string: as_of },
    all_entries: false,
    unfold_all: true,
    unposted_in_period: false,
    partner_ids: null,
    partner_categories: null,
    analytic_accounts: null,
    analytic_tags: null,
    journals: [],
    filter_account_type: kind,
    multi_company: companyIds ? companyIds.map(id => ({ id })) : [],
  };
  const html = await odoo.execute(modelName, "get_html", [[], options], { context: ctx });
  // Parsear filas para entender la estructura: cada partner con sus 7 buckets
  const htmlStr = String(html);
  const parseAmt = s => {
    if (!s) return 0;
    const norm = s.replace(/\./g, '').replace(',', '.');
    return parseFloat(norm) || 0;
  };
  // Extraer TODAS las filas <tr>...</tr> del HTML
  const trPattern = /<tr\b[\s\S]*?<\/tr>/g;
  const allTrs = htmlStr.match(trPattern) || [];
  const partnerRows = [];
  for (const trHtml of allTrs) {
    // Extraer nombre: primer texto no vacío que no sea vacío
    const textOnly = trHtml.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    const cellVals = [...trHtml.matchAll(/o_account_report_column_value">\s*\$?\s*([\-\d\.,]+)\s*</g)].map(x => parseAmt(x[1]));
    if (cellVals.length >= 7) {
      partnerRows.push({
        text: textOnly.slice(0, 100),
        buckets: cellVals.slice(-7),
        cell_count: cellVals.length,
      });
    }
  }
  // Sumar cada bucket manualmente
  const bucketSums = [0, 0, 0, 0, 0, 0, 0];
  for (const r of partnerRows) {
    for (let i = 0; i < 7; i++) bucketSums[i] += r.buckets[i] || 0;
  }
  // Fila total del reporte (última que tenga clase o_account_report_total)
  const totalRowMatch = htmlStr.match(/<tr[^>]*class="[^"]*o_account_report_total[^"]*"[\s\S]*?<\/tr>/);
  const totalCells = totalRowMatch ? [...totalRowMatch[0].matchAll(/o_account_report_column_value">\s*\$?\s*([\-\d\.,]+)\s*</g)].map(x => parseAmt(x[1])) : null;

  res.json({
    kind, as_of, companyIds,
    html_length: htmlStr.length,
    partner_rows_count: partnerRows.length,
    bucket_sums_from_partners: {
      current: bucketSums[0],
      d1_30: bucketSums[1],
      d31_60: bucketSums[2],
      d61_90: bucketSums[3],
      d91_120: bucketSums[4],
      older: bucketSums[5],
      total: bucketSums[6],
    },
    total_row_cells: totalCells,
    top_20_by_total: partnerRows
      .filter(r => Math.abs(r.buckets[6]) > 0)
      .sort((a, b) => Math.abs(b.buckets[6]) - Math.abs(a.buckets[6]))
      .slice(0, 20)
      .map(r => ({
        text: r.text, total: r.buckets[6],
        current: r.buckets[0], d1_30: r.buckets[1], d31_60: r.buckets[2],
        d61_90: r.buckets[3], d91_120: r.buckets[4], older: r.buckets[5],
      })),
    top_20_older: partnerRows
      .filter(r => Math.abs(r.buckets[5]) > 0)
      .sort((a, b) => Math.abs(b.buckets[5]) - Math.abs(a.buckets[5]))
      .slice(0, 20)
      .map(r => ({ text: r.text, older: r.buckets[5], total: r.buckets[6], d31_60: r.buckets[2] })),
    top_20_negative_31_60: partnerRows
      .filter(r => r.buckets[2] < 0)
      .sort((a, b) => a.buckets[2] - b.buckets[2])
      .slice(0, 20)
      .map(r => ({ text: r.text, d31_60: r.buckets[2], total: r.buckets[6], older: r.buckets[5] })),
  });
}));

// GET /api/admin/finanzas/ar-ap/diag/odoo — Ejecuta el report EXACTO Aged Receivable de Odoo
app.get("/api/admin/finanzas/ar-ap/diag/odoo", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const as_of = String(req.query.as_of || todayIso());
  const ctx = ctxCompanies(companyIds);

  // Odoo v15: model account.aged.partner.balance — no existe como model
  // El reporte usa account.report.aged.trial.balance con context o hits directos a account_move_line
  //
  // Prueba 1: llamar directamente a account.report.aged.receivable con `_get_lines`
  const attempts = {};

  // Attempt A: account.move.line con SOLO account_type=receivable y filter parent_state='posted' y date_maturity
  try {
    const dom = [
      ["parent_state", "=", "posted"],
      ["account_id.internal_type", "=", "receivable"],
      ["date", "<=", as_of],
      ["reconciled", "=", false],
    ];
    if (companyIds) dom.push(["company_id", "in", companyIds]);
    const lines = await odoo.searchRead("account.move.line", dom,
      ["amount_residual", "balance"], { context: ctx, limit: 50000 });
    attempts.internal_type_receivable = {
      count: lines.length,
      sum_residual: lines.reduce((s, l) => s + (l.amount_residual || 0), 0),
      sum_balance: lines.reduce((s, l) => s + (l.balance || 0), 0),
    };
  } catch (e) { attempts.internal_type_receivable = { error: String(e).slice(0,200) }; }

  // Attempt B: mismo pero SIN filter parent_state (incluye drafts?)
  try {
    const dom = [
      ["account_id.user_type_id.type", "=", "receivable"],
      ["date", "<=", as_of],
      ["reconciled", "=", false],
    ];
    if (companyIds) dom.push(["company_id", "in", companyIds]);
    const lines = await odoo.searchRead("account.move.line", dom,
      ["amount_residual", "balance", "parent_state"], { context: ctx, limit: 50000 });
    const posted = lines.filter(l => l.parent_state === "posted");
    const draft = lines.filter(l => l.parent_state === "draft");
    attempts.without_posted_filter = {
      count_total: lines.length,
      count_posted: posted.length,
      count_draft: draft.length,
      sum_residual_all: lines.reduce((s, l) => s + (l.amount_residual || 0), 0),
      sum_residual_posted: posted.reduce((s, l) => s + (l.amount_residual || 0), 0),
      sum_residual_draft: draft.reduce((s, l) => s + (l.amount_residual || 0), 0),
      sum_balance_all: lines.reduce((s, l) => s + (l.balance || 0), 0),
    };
  } catch (e) { attempts.without_posted_filter = { error: String(e).slice(0,200) }; }

  // Attempt C: intentar leer el reporte vía action account_reports
  try {
    // En Odoo v15 con account_reports (Enterprise) existe account.report
    const reports = await odoo.searchRead("ir.model", [["model", "=", "account.aged.receivable"]], ["id", "model"], { limit: 5 });
    attempts.aged_receivable_model_exists = reports.length > 0;
  } catch (e) { attempts.aged_receivable_model_exists = { error: String(e).slice(0,200) }; }

  // Attempt D: sin filtro reconciled, usando full_reconcile_id o matched_debit_ids/matched_credit_ids
  // Simula el SQL del reporte: (lines where reconciled=False) OR (lines fully reconciled after as_of)
  try {
    const dom = [
      ["parent_state", "=", "posted"],
      ["account_id.user_type_id.type", "=", "receivable"],
      ["date", "<=", as_of],
    ];
    if (companyIds) dom.push(["company_id", "in", companyIds]);
    const allLines = await odoo.searchRead("account.move.line", dom,
      ["amount_residual", "balance", "reconciled", "full_reconcile_id", "date", "date_maturity", "id"],
      { context: ctx, limit: 50000 });

    // Para lineas reconciled=true con full_reconcile: verificar si el full reconcile fue DESPUES del as_of
    const reconciledLines = allLines.filter(l => l.reconciled && l.full_reconcile_id && l.full_reconcile_id[0]);
    const fullReconIds = Array.from(new Set(reconciledLines.map(l => l.full_reconcile_id[0])));
    let reversedFromFull = 0;
    if (fullReconIds.length > 0) {
      const fullRecs = await odoo.searchRead("account.full.reconcile",
        [["id", "in", fullReconIds]], ["id", "reconciled_line_ids", "create_date"], { limit: 50000 });
      const fullRecInfo = new Map(fullRecs.map(f => [f.id, f]));
      // Las lineas con full_reconcile creado después del as_of deben incluirse
      for (const line of reconciledLines) {
        const fr = fullRecInfo.get(line.full_reconcile_id[0]);
        if (fr && fr.create_date && fr.create_date.slice(0,10) > as_of) {
          reversedFromFull += line.balance || 0;
        }
      }
    }
    const openLinesSum = allLines.filter(l => !l.reconciled).reduce((s, l) => s + (l.balance || 0), 0);
    const openLinesResidualSum = allLines.filter(l => !l.reconciled).reduce((s, l) => s + (l.amount_residual || 0), 0);
    attempts.reverse_full_recon_after_asof = {
      lines_total: allLines.length,
      lines_open: allLines.filter(l => !l.reconciled).length,
      lines_recon: reconciledLines.length,
      sum_balance_open_only: openLinesSum,
      sum_residual_open_only: openLinesResidualSum,
      reversed_from_full_after_asof: reversedFromFull,
      total_v15_exact: openLinesResidualSum + reversedFromFull,
      total_v15_balance: openLinesSum + reversedFromFull,
    };
  } catch (e) { attempts.reverse_full_recon_after_asof = { error: String(e).slice(0,300) }; }

  // Attempt E: reversar PARTIAL reconciles creados después del as_of (además de full)
  // Odoo Aged Receivable v15 hace: para cada línea, calcular amount_residual como si el as_of fuera hoy
  // Esto significa: si una línea fue parcialmente reconciliada DESPUÉS del as_of, el reporte debe
  // reversar esa parcial y mostrar el residual ORIGINAL (o al as_of).
  try {
    const dom = [
      ["parent_state", "=", "posted"],
      ["account_id.user_type_id.type", "=", "receivable"],
      ["date", "<=", as_of],
    ];
    if (companyIds) dom.push(["company_id", "in", companyIds]);
    const allLines = await odoo.searchRead("account.move.line", dom,
      ["amount_residual", "balance", "reconciled", "full_reconcile_id", "matched_debit_ids", "matched_credit_ids", "date", "id"],
      { context: ctx, limit: 50000 });

    // Recolectar todos los partial_reconcile IDs de líneas open y reconciled
    const allPartialIds = new Set();
    for (const line of allLines) {
      (line.matched_debit_ids || []).forEach(id => allPartialIds.add(id));
      (line.matched_credit_ids || []).forEach(id => allPartialIds.add(id));
    }

    let reversalsAfterAsof = 0;  // total amount to add back
    let partialsAfterCount = 0;
    let partialsAfterTotal = 0;
    if (allPartialIds.size > 0) {
      // Leer partial reconciles en batches
      const partialIdsArr = Array.from(allPartialIds);
      const BATCH = 5000;
      const partialsAfter = [];
      for (let i = 0; i < partialIdsArr.length; i += BATCH) {
        const batch = partialIdsArr.slice(i, i + BATCH);
        const partials = await odoo.searchRead("account.partial.reconcile",
          [["id", "in", batch]],
          ["id", "amount", "debit_move_id", "credit_move_id", "create_date", "max_date"],
          { limit: 50000 });
        for (const p of partials) {
          const pdate = (p.max_date || (p.create_date ? p.create_date.slice(0,10) : null));
          if (pdate && pdate > as_of) {
            partialsAfter.push(p);
            partialsAfterTotal += p.amount || 0;
          }
        }
      }
      partialsAfterCount = partialsAfter.length;
      reversalsAfterAsof = partialsAfterTotal;
    }

    // Sum balance/residual actual
    const currentResidual = allLines.reduce((s, l) => s + (l.amount_residual || 0), 0);
    const currentBalance = allLines.reduce((s, l) => s + (l.balance || 0), 0);

    // Restaurar reversals: si la línea es AR (debit), la partial reduce el residual → sumamos back
    // El signo depende. Simplemente sumamos el monto (positive) al residual actual.
    attempts.reverse_partials_after_asof = {
      lines_total: allLines.length,
      partials_total_ids: allPartialIds.size,
      partials_after_asof: partialsAfterCount,
      reversals_amount: reversalsAfterAsof,
      current_residual: currentResidual,
      current_balance: currentBalance,
      total_with_reversals: currentResidual + reversalsAfterAsof,
      total_balance_with_reversals: currentBalance + reversalsAfterAsof,
    };
  } catch (e) { attempts.reverse_partials_after_asof = { error: String(e).slice(0,300) }; }

  // Attempt F: agrupar por partner y filtrar out los sin partner + drafts. Y con date_maturity
  try {
    const dom = [
      ["parent_state", "=", "posted"],
      ["account_id.user_type_id.type", "=", "receivable"],
      ["date", "<=", as_of],
      ["partner_id", "!=", false],
      ["full_reconcile_id", "=", false],
    ];
    if (companyIds) dom.push(["company_id", "in", companyIds]);
    const lines = await odoo.searchRead("account.move.line", dom,
      ["amount_residual", "balance", "partner_id", "date_maturity"], { context: ctx, limit: 50000 });
    const groups = new Map();
    for (const l of lines) {
      const pid = l.partner_id ? l.partner_id[0] : 0;
      const cur = groups.get(pid) || { residual: 0, balance: 0, count: 0 };
      cur.residual += l.amount_residual || 0;
      cur.balance += l.balance || 0;
      cur.count += 1;
      groups.set(pid, cur);
    }
    // Aged receivable NO netea partners con saldo positivo y negativo por defecto — muestra todo
    // Pero SI netea líneas dentro de la misma línea (residual ya es neto).
    attempts.by_partner_no_null = {
      count_lines: lines.length,
      count_partners: groups.size,
      sum_residual: lines.reduce((s, l) => s + (l.amount_residual || 0), 0),
      sum_balance: lines.reduce((s, l) => s + (l.balance || 0), 0),
      // Top partners con mayor deuda
      top_5_partners: Array.from(groups.entries())
        .sort((a,b) => b[1].residual - a[1].residual)
        .slice(0, 5)
        .map(([pid, v]) => ({ partner_id: pid, residual: v.residual, count: v.count })),
    };
  } catch (e) { attempts.by_partner_no_null = { error: String(e).slice(0,300) }; }

  // Attempt H: search_read contra el MODELO abstracto account.aged.receivable
  // Este modelo abstracto ES el que usa el reporte de Odoo v15
  // REQUIERE report_options con filter_account_type en el context
  try {
    const reportOptions = {
      date: { date_to: as_of, filter: "custom", mode: "single", date_from: as_of },
      all_entries: false,
      unfold_all: false,
      unposted_in_period: false,
      partner_ids: null,
      partner_categories: null,
      analytic_accounts: null,
      analytic_tags: null,
      journals: [],
      filter_account_type: "receivable",
      account_type: [{ id: "trade_receivable", selected: true }],
      multi_company: [{ id: 12, name: "COPIKON C.A." }],
    };
    // Primero: descubrir todos los fields del modelo
    let fieldNames = [];
    try {
      const fg = await odoo.execute("account.aged.receivable", "fields_get", [], { attributes: ["string", "type", "store"] });
      fieldNames = Object.entries(fg).map(([n, f]) => ({ name: n, type: f.type, string: f.string, store: f.store }));
    } catch (e) { fieldNames = [{ error: String(e) }]; }

    const testContexts = [
      { name: "filter_receivable", ctx: { ...ctx, report_options: reportOptions, model: "account.aged.receivable" } },
    ];
    const results = [];
    for (const { name, ctx: c } of testContexts) {
      try {
        // Probamos varios dominios para ver cuál cuadra con Odoo $660,136.26
        const doms = [
          { n: "date_only", d: [["date", "<=", as_of]] },
          { n: "date_full_reconcile", d: [["date", "<=", as_of], ["full_reconcile_id", "=", false]] },
          { n: "date_reconciled", d: [["date", "<=", as_of], ["reconciled", "=", false]] },
        ];
        for (const { n, d } of doms) {
          try {
            const lns = await odoo.searchRead("account.aged.receivable", d,
              ["balance", "partner_id"], { context: c, limit: 30000 });
            const byP = new Map();
            for (const l of lns) {
              const p = l.partner_id ? l.partner_id[0] : 0;
              byP.set(p, (byP.get(p) || 0) + (l.balance || 0));
            }
            const totalNet = Array.from(byP.values()).reduce((s,b) => s+b, 0);
            const onlyPos = Array.from(byP.values()).filter(b => b > 0).reduce((s,b) => s+b, 0);
            results.push({
              domain: n,
              lines: lns.length,
              partners: byP.size,
              sum_balance_lines: lns.reduce((s,l) => s + (l.balance || 0), 0),
              net_by_partner: totalNet,
              positive_partners_only: onlyPos,
            });
          } catch (e) { results.push({ domain: n, error: String(e).slice(0,200) }); }
        }
      } catch (e) { results.push({ ctx: name, error: String(e).slice(0,300) }); }
    }
    attempts.abstract_aged_receivable = { fields: fieldNames.slice(0, 40), results };
  } catch (e) { attempts.abstract_aged_receivable = { error: String(e).slice(0,300) }; }

  // Attempt J: llamar get_html() del reporte con options apropiadas
  try {
    // Odoo Enterprise v15: account.aged.receivable.get_html(options) devuelve HTML del reporte
    const options = {
      date: { date_to: as_of, filter: "custom", mode: "single", string: as_of },
      all_entries: false,
      unfold_all: false,
      unposted_in_period: false,
      partner_ids: null,
      partner_categories: null,
      analytic_accounts: null,
      analytic_tags: null,
      journals: [],
      filter_account_type: "receivable",
      multi_company: [{ id: 12, name: "COPIKON C.A." }],
    };
    try {
      const html = await odoo.execute("account.aged.receivable", "get_html", [[], options], { context: ctx });
      const htmlStr = String(html);
      // El reporte de Odoo tiene una fila "Total" al final con la totalización
      // Buscar la línea de total y sus valores
      // Típicamente: <tr class="o_account_reports_totals ..."> con "Total" en primera celda
      // o <tfoot> con los totales
      
      // Extraer todos los montos del footer/total
      // El formato es "$ 660.136,26" o "$ 660,136.26"
      const totalMatches = [];
      // Buscar todas las ocurrencias de "Total" cerca de montos
      const totalPattern = /Total[^<]{0,50}<[^>]*>[^<]*<[^>]*>\s*\$?\s*([\d,\.]+)/gi;
      let m;
      while ((m = totalPattern.exec(htmlStr)) !== null) {
        totalMatches.push(m[1]);
      }
      
      // Alternativa: extraer las últimas 6-7 celdas del HTML (footer del reporte)
      // Odoo Aged tiene columnas: Partner, Not Due, 1-30, 31-60, 61-90, 91-120, Older, Total
      const lastCells = [];
      const cellPattern = /o_account_report_column_value">\s*\$?\s*([\-\d\.,]+)\s*</g;
      const allCells = [];
      while ((m = cellPattern.exec(htmlStr)) !== null) {
        allCells.push(m[1]);
      }
      
      // El reporte agrupa por partner, cada partner tiene 6 columnas (aging + total)
      // La última fila con class "o_account_reports_totals" tiene los subtotales
      // Buscamos el patrón de la fila de totales
      const totalRowMatch = htmlStr.match(/<tr[^>]*class="[^"]*o_account_reports_totals[^"]*"[^>]*>([\s\S]{0,2000}?)<\/tr>/);
      let totalRowValues = [];
      if (totalRowMatch) {
        const rowHtml = totalRowMatch[1];
        const values = [];
        let vm;
        const vp = /o_account_report_column_value">\s*\$?\s*([\-\d\.,]+)/g;
        while ((vm = vp.exec(rowHtml)) !== null) values.push(vm[1]);
        totalRowValues = values;
      }
      
      attempts.get_html_result = {
        html_length: htmlStr.length,
        total_row_values: totalRowValues,
        total_matches_from_pattern: totalMatches.slice(0, 10),
        all_cells_count: allCells.length,
        last_10_cells: allCells.slice(-10),
        // Buscar todos los montos > 1000
        big_amounts: allCells.filter(a => {
          const n = parseFloat(a.replace(/\./g, '').replace(',', '.'));
          return !isNaN(n) && n > 100000;
        }).slice(0, 20),
      };
    } catch (e) { attempts.get_html_result = { error: String(e).slice(0, 500) }; }
  } catch (e) { attempts.get_html_result = { error: String(e).slice(0, 300) }; }

  // Attempt G: intentar llamar directamente el reporte Aged Receivable de Odoo
  // En Odoo 15 (Community o Enterprise), el reporte se ejecuta vía wizard/model.
  try {
    // Estrategias a probar:
    //   1. account.aged.receivable  (Enterprise v14/v15)
    //   2. account.aged.partner.balance / accounting.report (Community v15)
    //   3. account.report (Enterprise v16+, pero puede estar retro-portado)
    const found = [];
    for (const modelName of [
      "account.aged.receivable",
      "account.aged.payable",
      "account.aged.partner.balance",
      "account.aged.trial.balance",
      "account.report.aged.receivable",
      "account.report.aged.payable",
      "accounting.report",
      "account.common.report",
      "account.common.partner.report",
      "account.report",
      "account.report.general.ledger",
    ]) {
      try {
        const r = await odoo.execute(modelName, "fields_get", [], { attributes: ["string", "type"] });
        found.push({ model: modelName, fields: Object.keys(r).slice(0, 20) });
      } catch (e) {
        // silently skip
      }
    }
    attempts.available_report_models = found;
  } catch (e) { attempts.available_report_models = { error: String(e).slice(0,300) }; }

  res.json({ filters: { company_ids: companyIds, as_of }, attempts });
}));

// GET /api/admin/finanzas/ar-ap/diag/lines — Exporta líneas AR/AP abiertas para reconciliar
// vs el Aged Receivable de Odoo. Query: kind=receivable|payable, as_of, company_id
app.get("/api/admin/finanzas/ar-ap/diag/lines", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const as_of = String(req.query.as_of || todayIso());
  const kind = String(req.query.kind || "receivable");
  const ctx = ctxCompanies(companyIds);

  const dom = [
    ["parent_state", "=", "posted"],
    ["reconciled", "=", false],
    ["date", "<=", as_of],
    ["account_id.user_type_id.type", "=", kind],
  ];
  if (companyIds) dom.push(["company_id", "in", companyIds]);

  const lines = await odoo.searchRead("account.move.line",
    dom,
    ["id", "move_id", "move_name", "partner_id", "account_id", "journal_id",
     "balance", "amount_residual", "debit", "credit",
     "date", "date_maturity", "name", "ref"],
    { context: ctx, limit: 50000, order: "date asc" });

  // Buscar move_type para clasificar
  const moveIds = Array.from(new Set(lines.map(l => l.move_id?.[0]).filter(Boolean)));
  const moves = await odoo.searchRead("account.move",
    [["id", "in", moveIds]],
    ["id", "move_type", "state", "payment_state", "invoice_date"],
    { context: ctx, limit: 50000 });
  const moveInfo = new Map(moves.map(m => [m.id, m]));

  // Agrupar por tipo de asiento y ver la suma
  const groups = {};
  for (const l of lines) {
    const mi = moveInfo.get(l.move_id?.[0]) || {};
    const key = `${mi.move_type || "entry"}_${l.journal_id?.[1] || "?"}`;
    if (!groups[key]) groups[key] = { count: 0, sum_balance: 0, sum_residual: 0 };
    groups[key].count++;
    groups[key].sum_balance += l.balance || 0;
    groups[key].sum_residual += l.amount_residual || 0;
  }

  // Lineas sin partner_id (Odoo Aged excluye estas)
  const noPartner = lines.filter(l => !l.partner_id || !l.partner_id[0]);
  const noPartnerSum = {
    count: noPartner.length,
    sum_balance: noPartner.reduce((s, l) => s + (l.balance || 0), 0),
    sum_residual: noPartner.reduce((s, l) => s + (l.amount_residual || 0), 0),
  };

  // Lineas de tipo "entry" (asientos manuales) vs invoices
  const byType = { invoice: { count: 0, sum_residual: 0 }, entry: { count: 0, sum_residual: 0 }, other: { count: 0, sum_residual: 0 } };
  for (const l of lines) {
    const mi = moveInfo.get(l.move_id?.[0]) || {};
    const t = mi.move_type || "entry";
    const cat = (t === "out_invoice" || t === "out_refund" || t === "in_invoice" || t === "in_refund") ? "invoice"
      : t === "entry" ? "entry" : "other";
    byType[cat].count++;
    byType[cat].sum_residual += l.amount_residual || 0;
  }

  res.json({
    filters: { company_ids: companyIds, as_of, kind },
    total_lines: lines.length,
    total_balance: lines.reduce((s, l) => s + (l.balance || 0), 0),
    total_residual: lines.reduce((s, l) => s + (l.amount_residual || 0), 0),
    lines_without_partner: noPartnerSum,
    by_move_type: byType,
    groups_by_type_journal: groups,
    sample_no_partner: noPartner.slice(0, 20).map(l => ({
      id: l.id, move: l.move_name, journal: l.journal_id?.[1],
      balance: l.balance, residual: l.amount_residual, date: l.date, name: l.name, ref: l.ref,
    })),
  });
}));

// GET /api/admin/finanzas/ar-ap/diag — Diagnóstico: compara 4 fórmulas de CxC/CxP
// para identificar la discrepancia con el Aged Receivable de Odoo.
app.get("/api/admin/finanzas/ar-ap/diag", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const as_of = String(req.query.as_of || todayIso());
  const ctx = ctxCompanies(companyIds);

  const baseDom = [["parent_state", "=", "posted"]];
  if (companyIds) baseDom.push(["company_id", "in", companyIds]);

  const results = {};

  for (const kind of ["receivable", "payable"]) {
    const typeFilter = ["account_id.user_type_id.type", "=", kind];
    const sign = kind === "receivable" ? 1 : -1;

    // F1: gl_balance = sum(balance) hasta as_of (sin filtrar reconciled)
    const glLines = await odoo.searchRead("account.move.line",
      [...baseDom, ["date", "<=", as_of], typeFilter],
      ["balance"], { context: ctx, limit: 50000 });
    const f1 = glLines.reduce((s, l) => s + (l.balance || 0), 0) * sign;

    // F2: sum(amount_residual) de lineas NO reconciliadas con date <= as_of (nuestro nuevo KPI)
    const openLinesDated = await odoo.searchRead("account.move.line",
      [...baseDom, ["reconciled", "=", false], ["date", "<=", as_of], typeFilter],
      ["amount_residual"], { context: ctx, limit: 50000 });
    const f2 = openLinesDated.reduce((s, l) => s + (l.amount_residual || 0), 0) * sign;

    // F3: sum(amount_residual) de lineas NO reconciliadas SIN filtro de fecha (viejo KPI)
    const openLinesAll = await odoo.searchRead("account.move.line",
      [...baseDom, ["reconciled", "=", false], typeFilter],
      ["amount_residual"], { context: ctx, limit: 50000 });
    const f3 = openLinesAll.reduce((s, l) => s + (l.amount_residual || 0), 0) * sign;

    // F4: sum(balance) de lineas NO reconciliadas con date <= as_of (equivalente Aged Odoo con historicos)
    const openLinesBal = await odoo.searchRead("account.move.line",
      [...baseDom, ["reconciled", "=", false], ["date", "<=", as_of], typeFilter],
      ["balance"], { context: ctx, limit: 50000 });
    const f4 = openLinesBal.reduce((s, l) => s + (l.balance || 0), 0) * sign;

    // F6: Aged Receivable v15 EXACT — usa read_group para replicar SQL de Odoo
    const openLinesV15 = await odoo.searchRead("account.move.line",
      [...baseDom, ["full_reconcile_id", "=", false], ["date", "<=", as_of], typeFilter],
      ["amount_residual", "balance"], { context: ctx, limit: 50000 });
    const f6_residual = openLinesV15.reduce((s, l) => s + (l.amount_residual || 0), 0) * sign;
    const f6_balance = openLinesV15.reduce((s, l) => s + (l.balance || 0), 0) * sign;

    // F7: Aged Receivable HISTÓRICO — replica exactamente Odoo Aged Receivable v15
    // Lógica: sum(balance) de TODAS las lineas AR con date<=as_of
    //         MENOS sum(balance) de reconciliaciones (partial_reconcile) con max_date<=as_of
    // Esto reconstruye el saldo al as_of ignorando pagos aplicados posteriormente.
    const allLinesInDate = await odoo.searchRead("account.move.line",
      [...baseDom, ["date", "<=", as_of], typeFilter],
      ["id", "balance", "amount_residual", "full_reconcile_id"],
      { context: ctx, limit: 50000 });
    const f7_all_balance = allLinesInDate.reduce((s, l) => s + (l.balance || 0), 0) * sign;
    const reconciled_count = allLinesInDate.filter(l => l.full_reconcile_id && l.full_reconcile_id[0]).length;
    const unreconciled_count = allLinesInDate.length - reconciled_count;

    // F8: Aged Receivable EXACT — F7 sin reversar reconciliaciones posteriores + amount_residual
    // El truco: para lineas con `date <= as_of` pero reconciliadas después del as_of, Odoo usa balance (no residual)
    // porque amount_residual es el residual actual (después de pagos posteriores).
    // Nosotros no tenemos forma fácil de saber cuándo se reconcilió sin traer account.partial.reconcile.
    // Así que traemos partial.reconcile con debit_move_id o credit_move_id en las lineas AR:
    const arLineIds = allLinesInDate.map(l => l.id);
    let f8_exact = 0;
    if (arLineIds.length > 0) {
      // Traer partial reconcile posteriores al as_of
      const partialsAfter = await odoo.searchRead("account.partial.reconcile",
        [
          "|", ["debit_move_id", "in", arLineIds], ["credit_move_id", "in", arLineIds],
          ["max_date", ">", as_of],
        ],
        ["id", "amount", "debit_amount_currency", "credit_amount_currency", "max_date",
         "debit_move_id", "credit_move_id"],
        { context: ctx, limit: 50000 });
      // Ajustar: para cada partial posterior al as_of, sumar el monto de vuelta al residual de la linea AR
      const arLineIdSet = new Set(arLineIds);
      let reversedAmount = 0;
      for (const p of partialsAfter) {
        const dbId = p.debit_move_id?.[0];
        const crId = p.credit_move_id?.[0];
        // Si la linea AR está del lado debit (factura) y el credito (pago) es posterior, el balance no cambia pero residual sí
        // El pago reduce el residual de la linea AR en `amount`
        if (arLineIdSet.has(dbId) || arLineIdSet.has(crId)) {
          reversedAmount += p.amount || 0;
        }
      }
      const currentResidual = allLinesInDate.reduce((s, l) => s + (l.amount_residual || 0), 0);
      f8_exact = (currentResidual + reversedAmount) * sign;
    }

    // F5: Aged Receivable Odoo exact — agrupa por partner, excluye partners con saldo negativo (neto anticipo)
    const openLinesPartner = await odoo.searchRead("account.move.line",
      [...baseDom, ["reconciled", "=", false], ["date", "<=", as_of], typeFilter],
      ["amount_residual", "partner_id"], { context: ctx, limit: 50000 });
    const partnerSums = new Map();
    for (const l of openLinesPartner) {
      const pid = l.partner_id?.[0] || 0;
      partnerSums.set(pid, (partnerSums.get(pid) || 0) + (l.amount_residual || 0) * sign);
    }
    let f5_positive_only = 0, f5_all = 0;
    let partnersPositive = 0, partnersNegative = 0;
    for (const v of partnerSums.values()) {
      f5_all += v;
      if (v > 0) { f5_positive_only += v; partnersPositive++; }
      else if (v < 0) partnersNegative++;
    }

    results[kind] = {
      f1_gl_balance_asof: f1,
      f2_residual_open_dated: f2,
      f3_residual_open_alltime: f3,
      f4_balance_open_dated: f4,
      f5_partner_positive_only: f5_positive_only,
      f5_partner_all: f5_all,
      partners_positive: partnersPositive,
      partners_negative: partnersNegative,
      lines_open_dated: openLinesDated.length,
      lines_open_all: openLinesAll.length,
      f6_residual_no_fullreconcile: f6_residual,
      f6_balance_no_fullreconcile: f6_balance,
      f7_all_lines_balance: f7_all_balance,
      f7_lines_count: allLinesInDate.length,
      f7_reconciled_count: reconciled_count,
      f7_unreconciled_count: unreconciled_count,
      f8_exact_aged_receivable: f8_exact,
      lines_v15: openLinesV15.length,
    };
  }

  res.json({
    filters: { company_ids: companyIds, as_of },
    legend: {
      f1_gl_balance_asof: "Balance General de Odoo (sum balance en cta AR/AP hasta as_of)",
      f2_residual_open_dated: "KPI actual: sum(amount_residual) de lineas NO reconciliadas con date <= as_of",
      f3_residual_open_alltime: "KPI viejo: sum(amount_residual) NO reconc SIN filtro de fecha",
      f4_balance_open_dated: "Aged Receivable Odoo: sum(balance) NO reconciliadas hasta as_of",
      f5_partner_positive_only: "Aged Receivable exact: sum por partner, solo partners con saldo positivo (excluye partners con anticipo neto)",
      f5_partner_all: "Aged Receivable con anticipos netos: sum por partner incluyendo negativos",
    },
    results,
  });
}));

// GET /api/admin/finanzas/cashflow — Flujo de caja y saldos bancarios
// Query params: company_id, date_from, date_to
app.get("/api/admin/finanzas/cashflow", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const date_from = String(req.query.date_from || firstDayOfMonthIso());
  const date_to = String(req.query.date_to || todayIso());
  const ctx = ctxCompanies(companyIds);

  // Cuentas de banco/caja: internal_type = 'liquidity' (bancos y cajas)
  const accountDomain = [["internal_type", "=", "liquidity"]];
  if (companyIds) accountDomain.push(["company_id", "in", companyIds]);

  const bankAccounts = await odoo.searchRead(
    "account.account",
    accountDomain,
    ["id", "code", "name", "company_id", "currency_id"],
    { context: ctx, order: "code asc", limit: 200 }
  );

  if (bankAccounts.length === 0) {
    return res.json({
      filters: { company_ids: companyIds, date_from, date_to },
      bank_accounts: [], totals: { opening: 0, inflows: 0, outflows: 0, closing: 0, net_change: 0 },
      by_journal: [],
    });
  }

  const bankAccIds = bankAccounts.map(a => a.id);

  // Saldo apertura: suma de balance hasta date_from-1
  const openingDomain = [
    ["parent_state", "=", "posted"],
    ["date", "<", date_from],
    ["account_id", "in", bankAccIds],
  ];
  if (companyIds) openingDomain.push(["company_id", "in", companyIds]);

  // Movimientos del período
  const periodDomain = [
    ["parent_state", "=", "posted"],
    ["date", ">=", date_from],
    ["date", "<=", date_to],
    ["account_id", "in", bankAccIds],
  ];
  if (companyIds) periodDomain.push(["company_id", "in", companyIds]);

  const [openingGroups, byAccountGroups, byJournalGroups] = await Promise.all([
    odoo.readGroup(
      "account.move.line", openingDomain,
      ["balance:sum"], [], { context: ctx, lazy: false }
    ),
    odoo.readGroup(
      "account.move.line", periodDomain,
      ["debit:sum", "credit:sum", "balance:sum", "account_id"],
      ["account_id"],
      { context: ctx, lazy: false, limit: 200 }
    ),
    odoo.readGroup(
      "account.move.line", periodDomain,
      ["debit:sum", "credit:sum", "balance:sum", "journal_id"],
      ["journal_id"],
      { context: ctx, lazy: false, limit: 100 }
    ),
  ]);

  const opening = openingGroups[0]?.balance || 0;

  const movementsByAccount = new Map();
  for (const g of byAccountGroups) {
    movementsByAccount.set(g.account_id?.[0], {
      inflows: g.debit || 0,
      outflows: g.credit || 0,
      net: g.balance || 0,
    });
  }

  // También necesitamos saldo apertura por cuenta
  const openingByAcc = await odoo.readGroup(
    "account.move.line", openingDomain,
    ["balance:sum", "account_id"], ["account_id"],
    { context: ctx, lazy: false, limit: 200 }
  );
  const openingByAccMap = new Map();
  for (const g of openingByAcc) openingByAccMap.set(g.account_id?.[0], g.balance || 0);

  const bankRows = bankAccounts.map(a => {
    const m = movementsByAccount.get(a.id) || { inflows: 0, outflows: 0, net: 0 };
    const op = openingByAccMap.get(a.id) || 0;
    return {
      account_id: a.id,
      code: a.code,
      name: a.name,
      company_id: a.company_id?.[0],
      company_name: a.company_id?.[1],
      currency: a.currency_id?.[1] || null,
      opening_balance: op,
      inflows: m.inflows,
      outflows: m.outflows,
      net_change: m.net,
      closing_balance: op + m.net,
    };
  });

  const totalInflows = bankRows.reduce((s, r) => s + r.inflows, 0);
  const totalOutflows = bankRows.reduce((s, r) => s + r.outflows, 0);
  const totalClosing = bankRows.reduce((s, r) => s + r.closing_balance, 0);
  const totalOpening = bankRows.reduce((s, r) => s + r.opening_balance, 0);

  const byJournal = byJournalGroups.map(g => ({
    journal_id: g.journal_id?.[0],
    journal_name: g.journal_id?.[1],
    inflows: g.debit || 0,
    outflows: g.credit || 0,
    net: g.balance || 0,
  })).sort((a, b) => Math.abs(b.net) - Math.abs(a.net));

  res.json({
    filters: { company_ids: companyIds, date_from, date_to },
    bank_accounts: bankRows,
    by_journal: byJournal,
    totals: {
      opening: totalOpening,
      inflows: totalInflows,
      outflows: totalOutflows,
      net_change: totalInflows - totalOutflows,
      closing: totalClosing,
    },
  });
}));

// ─────────────────────────────────────────────────────────────────────
// GET /api/admin/tesoreria/conciliacion
// Estado de conciliación por banco: contable (account.move.line reconciled)
// + bancaria (account.bank.statement.line is_reconciled) + partidas en tránsito
// Query params: company_id (opcional), as_of (default hoy)
// ─────────────────────────────────────────────────────────────────────
app.get("/api/admin/tesoreria/conciliacion", wrap(async (req, res) => {
  const companyIds = parseCompanyIds(req.query);
  const as_of = String(req.query.as_of || todayIso());
  const ctx = ctxCompanies(companyIds);

  // 1) Cuentas de banco/caja (liquidity + código 111xxx/112xxx que son Caja/Bancos)
  //    Odoo marca como "liquidity" también algunas cuentas de anticipos; filtramos por código.
  const bankAccDomain = [
    ["internal_type", "=", "liquidity"],
    "|", ["code", "=like", "111%"], ["code", "=like", "112%"],
  ];
  if (companyIds) bankAccDomain.push(["company_id", "in", companyIds]);
  const bankAccounts = await odoo.searchRead(
    "account.account",
    bankAccDomain,
    ["id", "code", "name", "company_id", "currency_id"],
    { context: ctx, order: "code asc", limit: 300 }
  );

  // 2) Cuentas 131xxx (Recibos y Pagos pendientes = tránsito)
  const transitDomain = [["code", "=like", "131%"]];
  if (companyIds) transitDomain.push(["company_id", "in", companyIds]);
  const transitAccounts = await odoo.searchRead(
    "account.account",
    transitDomain,
    ["id", "code", "name"],
    { context: ctx, order: "code asc", limit: 200 }
  );
  const transitByCode = {};
  transitAccounts.forEach(a => { transitByCode[a.code] = a; });

  // 3) Journals bancarios (para conciliación bancaria)
  const journalDomain = [["type", "in", ["bank", "cash"]]];
  if (companyIds) journalDomain.push(["company_id", "in", companyIds]);
  const journals = await odoo.searchRead(
    "account.journal",
    journalDomain,
    ["id", "name", "code", "type", "default_account_id", "currency_id", "company_id"],
    { context: ctx, order: "code asc", limit: 200 }
  );

  const bankAccIds = bankAccounts.map(a => a.id);
  const journalIds = journals.map(j => j.id);

  // 4) Líneas contables abiertas por cuenta (reconciled = false, con date <= as_of)
  const openLinesDomain = [
    ["parent_state", "=", "posted"],
    ["date", "<=", as_of],
    ["account_id", "in", bankAccIds],
    ["reconciled", "=", false],
  ];
  if (companyIds) openLinesDomain.push(["company_id", "in", companyIds]);
  const openByAccount = bankAccIds.length ? await odoo.readGroup(
    "account.move.line",
    openLinesDomain,
    ["balance:sum", "amount_residual:sum", "account_id"],
    ["account_id"],
    { context: ctx, lazy: false, limit: 500 }
  ) : [];

  // 5) Líneas contables reconciliadas (informativo - conteo)
  const reconLinesDomain = [
    ["parent_state", "=", "posted"],
    ["date", "<=", as_of],
    ["account_id", "in", bankAccIds],
    ["reconciled", "=", true],
  ];
  if (companyIds) reconLinesDomain.push(["company_id", "in", companyIds]);
  const reconByAccount = bankAccIds.length ? await odoo.readGroup(
    "account.move.line",
    reconLinesDomain,
    ["balance:sum", "account_id"],
    ["account_id"],
    { context: ctx, lazy: false, limit: 500 }
  ) : [];

  // 6) Líneas del extracto bancario pendientes (account.bank.statement.line, is_reconciled=false)
  //    Odoo v15+: es_reconciled indica si la línea del extracto ya fue aplicada a asientos.
  const stmtLineDomain = [
    ["journal_id", "in", journalIds],
    ["date", "<=", as_of],
    ["is_reconciled", "=", false],
  ];
  if (companyIds) stmtLineDomain.push(["company_id", "in", companyIds]);

  let stmtPending = [];
  try {
    stmtPending = journalIds.length ? await odoo.readGroup(
      "account.bank.statement.line",
      stmtLineDomain,
      ["amount:sum", "journal_id"],
      ["journal_id"],
      { context: ctx, lazy: false, limit: 500 }
    ) : [];
  } catch (e) {
    // Si el campo is_reconciled no existe en esta versión, dejar vacío.
    stmtPending = [];
  }

  // 7) Última fecha de conciliación por cuenta (última línea reconciliada)
  let lastReconByAccount = {};
  if (bankAccIds.length) {
    try {
      const lastLines = await odoo.searchRead(
        "account.move.line",
        [
          ["parent_state", "=", "posted"],
          ["account_id", "in", bankAccIds],
          ["reconciled", "=", true],
          ["full_reconcile_id", "!=", false],
        ],
        ["account_id", "date"],
        { context: ctx, order: "date desc", limit: 2000 }
      );
      for (const l of lastLines) {
        const aid = l.account_id?.[0];
        if (!aid) continue;
        if (!lastReconByAccount[aid] || l.date > lastReconByAccount[aid]) {
          lastReconByAccount[aid] = l.date;
        }
      }
    } catch (e) { /* ignore */ }
  }

  // 7b) Partida abierta más antigua por cuenta (primera fecha sin conciliar)
  //     Y separación cobros (debit > 0) vs pagos (credit > 0)
  const oldestOpenByAccount = {};
  const cobrosOpenByAccount = {}; // debit > 0 (entradas al banco)
  const pagosOpenByAccount = {};  // credit > 0 (salidas del banco)
  if (bankAccIds.length) {
    try {
      const oldestLines = await odoo.searchRead(
        "account.move.line",
        [
          ["parent_state", "=", "posted"],
          ["account_id", "in", bankAccIds],
          ["reconciled", "=", false],
          ["date", "<=", as_of],
          ...(companyIds ? [["company_id", "in", companyIds]] : []),
        ],
        ["account_id", "date", "debit", "credit"],
        { context: ctx, order: "date asc", limit: 20000 }
      );
      for (const l of oldestLines) {
        const aid = l.account_id?.[0];
        if (!aid) continue;
        if (!oldestOpenByAccount[aid]) oldestOpenByAccount[aid] = l.date;
        if ((l.debit || 0) > 0) {
          if (!cobrosOpenByAccount[aid]) cobrosOpenByAccount[aid] = { count: 0, amount: 0 };
          cobrosOpenByAccount[aid].count++;
          cobrosOpenByAccount[aid].amount += (l.debit || 0);
        }
        if ((l.credit || 0) > 0) {
          if (!pagosOpenByAccount[aid]) pagosOpenByAccount[aid] = { count: 0, amount: 0 };
          pagosOpenByAccount[aid].count++;
          pagosOpenByAccount[aid].amount += (l.credit || 0);
        }
      }
    } catch (e) { /* ignore */ }
  }

  // 8) Balance total por cuenta (para GL balance)
  const balDomain = [
    ["parent_state", "=", "posted"],
    ["date", "<=", as_of],
    ["account_id", "in", bankAccIds],
  ];
  if (companyIds) balDomain.push(["company_id", "in", companyIds]);
  const balByAccount = bankAccIds.length ? await odoo.readGroup(
    "account.move.line",
    balDomain,
    ["balance:sum", "account_id"],
    ["account_id"],
    { context: ctx, lazy: false, limit: 500 }
  ) : [];

  // Indexar por account_id
  const balMap = {}, openMap = {}, reconMap = {};
  balByAccount.forEach(g => {
    balMap[g.account_id?.[0]] = { balance: g.balance || 0, count: g.__count || 0 };
  });
  openByAccount.forEach(g => {
    openMap[g.account_id?.[0]] = {
      balance: g.balance || 0,
      residual: g.amount_residual || 0,
      count: g.__count || 0,
    };
  });
  reconByAccount.forEach(g => {
    reconMap[g.account_id?.[0]] = { balance: g.balance || 0, count: g.__count || 0 };
  });

  // Indexar pendientes de extracto por journal → default_account_id
  const stmtPendingByJournal = {};
  stmtPending.forEach(g => {
    stmtPendingByJournal[g.journal_id?.[0]] = {
      amount: g.amount || 0,
      count: g.__count || 0,
    };
  });
  const journalByDefaultAccount = {};
  journals.forEach(j => {
    const aid = j.default_account_id?.[0];
    if (aid) journalByDefaultAccount[aid] = j;
  });

  // Ensamblar filas por cuenta bancaria
  const rows = bankAccounts.map(acc => {
    const bal = balMap[acc.id] || { balance: 0, count: 0 };
    const open = openMap[acc.id] || { balance: 0, residual: 0, count: 0 };
    const recon = reconMap[acc.id] || { balance: 0, count: 0 };
    const journal = journalByDefaultAccount[acc.id];
    const stmt = journal ? stmtPendingByJournal[journal.id] : null;

    // Buscar cuenta tránsito con código análogo (ej. 112108 → 131208)
    // Regla observada: 111xxx caja, 112xxx bancos, 131xxx tránsito con últimos 3 dígitos correlativos.
    const codeSuffix = String(acc.code || "").slice(-2);
    let transitAcc = null;
    for (const t of transitAccounts) {
      if (String(t.code || "").endsWith(codeSuffix) && String(t.code || "").startsWith("131")) {
        transitAcc = t;
        break;
      }
    }

    // Determinar estado global
    const openCount = open.count || 0;
    const openAbs = Math.abs(open.balance || 0);
    const stmtCount = stmt?.count || 0;
    const stmtAbs = Math.abs(stmt?.amount || 0);

    let status = "conciliado";
    if (openCount > 0 && openAbs > 1) status = "pendiente";
    if (stmtCount > 0) status = "pendiente";
    if (openCount === 0 && stmtCount === 0) status = "conciliado";
    if (openCount > 100 || stmtCount > 50) status = "crítico";

    // Cálculo de días de atraso
    const asOfDate = new Date(as_of);
    const lastReconDate = lastReconByAccount[acc.id] ? new Date(lastReconByAccount[acc.id]) : null;
    const oldestOpenDate = oldestOpenByAccount[acc.id] ? new Date(oldestOpenByAccount[acc.id]) : null;
    const daysSinceLastRecon = lastReconDate
      ? Math.floor((asOfDate.getTime() - lastReconDate.getTime()) / 86400000) : null;
    const daysOldestOpen = oldestOpenDate
      ? Math.floor((asOfDate.getTime() - oldestOpenDate.getTime()) / 86400000) : null;

    const cobros = cobrosOpenByAccount[acc.id] || { count: 0, amount: 0 };
    const pagos = pagosOpenByAccount[acc.id] || { count: 0, amount: 0 };

    return {
      account_id: acc.id,
      account_code: acc.code,
      account_name: acc.name,
      company_id: acc.company_id?.[0],
      currency: acc.currency_id?.[1] || null,
      gl_balance: bal.balance || 0,
      gl_lines_total: bal.count || 0,
      open_balance: open.balance || 0,
      open_residual: open.residual || 0,
      open_lines: open.count || 0,
      reconciled_lines: recon.count || 0,
      reconciled_balance: recon.balance || 0,
      last_reconciled_date: lastReconByAccount[acc.id] || null,
      oldest_open_date: oldestOpenByAccount[acc.id] || null,
      days_since_last_recon: daysSinceLastRecon,
      days_oldest_open: daysOldestOpen,
      cobros_pendientes_count: cobros.count,
      cobros_pendientes_amount: cobros.amount,
      pagos_pendientes_count: pagos.count,
      pagos_pendientes_amount: pagos.amount,
      journal_id: journal?.id || null,
      journal_name: journal?.name || null,
      stmt_pending_lines: stmt?.count || 0,
      stmt_pending_amount: stmt?.amount || 0,
      transit_account_code: transitAcc?.code || null,
      transit_account_name: transitAcc?.name || null,
      status,
    };
  });

  // Totales globales
  const totals = {
    accounts: rows.length,
    gl_balance: rows.reduce((s, r) => s + r.gl_balance, 0),
    open_lines: rows.reduce((s, r) => s + r.open_lines, 0),
    open_balance: rows.reduce((s, r) => s + r.open_balance, 0),
    reconciled_lines: rows.reduce((s, r) => s + r.reconciled_lines, 0),
    stmt_pending_lines: rows.reduce((s, r) => s + r.stmt_pending_lines, 0),
    stmt_pending_amount: rows.reduce((s, r) => s + r.stmt_pending_amount, 0),
    accounts_pending: rows.filter(r => r.status !== "conciliado").length,
    accounts_conciliadas: rows.filter(r => r.status === "conciliado").length,
    accounts_criticas: rows.filter(r => r.status === "crítico").length,
  };

  // Ordenar por atraso: primero por días de partida más antigua abierta (desc)
  rows.sort((a, b) => (b.days_oldest_open || 0) - (a.days_oldest_open || 0));

  res.json({
    filters: { company_ids: companyIds, as_of },
    totals,
    rows,
    journals: journals.map(j => ({
      id: j.id, code: j.code, name: j.name, type: j.type,
      default_account_id: j.default_account_id?.[0],
    })),
  });
}));

// ───────────────────────────────────────────────────────
// GET /api/admin/tesoreria/conciliacion/detalle/:accountId
// Lista de partidas contables abiertas de UNA cuenta bancaria, separadas
// en cobros (debit > 0) y pagos (credit > 0)
// ───────────────────────────────────────────────────────
app.get("/api/admin/tesoreria/conciliacion/detalle/:accountId", wrap(async (req, res) => {
  const accountId = Number(req.params.accountId);
  if (!Number.isFinite(accountId) || accountId <= 0) {
    return res.status(400).json({ error: "accountId inválido" });
  }
  const companyIds = parseCompanyIds(req.query);
  const as_of = String(req.query.as_of || todayIso());
  const ctx = ctxCompanies(companyIds);
  const limit = Math.min(Number(req.query.limit) || 500, 2000);

  const domain = [
    ["parent_state", "=", "posted"],
    ["account_id", "=", accountId],
    ["reconciled", "=", false],
    ["date", "<=", as_of],
  ];
  if (companyIds) domain.push(["company_id", "in", companyIds]);

  const lines = await odoo.searchRead(
    "account.move.line",
    domain,
    [
      "id", "date", "name", "ref", "debit", "credit", "amount_residual",
      "partner_id", "move_id", "journal_id", "balance",
    ],
    { context: ctx, order: "date asc", limit }
  );

  // Info de la cuenta
  const accs = await odoo.searchRead(
    "account.account", [["id", "=", accountId]],
    ["id", "code", "name", "currency_id"],
    { context: ctx, limit: 1 }
  );
  const account = accs[0] || null;

  // Separar en cobros (debit>0) y pagos (credit>0)
  const cobros = [];
  const pagos = [];
  for (const l of lines) {
    const row = {
      id: l.id,
      date: l.date,
      name: l.name || "",
      ref: l.ref || "",
      partner_id: l.partner_id?.[0] || null,
      partner_name: l.partner_id?.[1] || null,
      move_id: l.move_id?.[0] || null,
      move_name: l.move_id?.[1] || null,
      debit: l.debit || 0,
      credit: l.credit || 0,
      amount_residual: l.amount_residual || 0,
      balance: l.balance || 0,
      journal_name: l.journal_id?.[1] || null,
    };
    if (row.debit > 0) cobros.push(row);
    if (row.credit > 0) pagos.push(row);
  }

  const totalCobros = cobros.reduce((s, r) => s + r.debit, 0);
  const totalPagos = pagos.reduce((s, r) => s + r.credit, 0);

  res.json({
    account,
    filters: { company_ids: companyIds, as_of, limit },
    cobros: {
      count: cobros.length,
      amount: totalCobros,
      lines: cobros,
    },
    pagos: {
      count: pagos.length,
      amount: totalPagos,
      lines: pagos,
    },
    total_lines: lines.length,
  });
}));

const PORT = process.env.PORT || 5050;

// ═══════════════════════════════════════════════════════════════════
// AUTO-MATCH DE CONCILIACIÓN BANCARIA
// Flujo: parse extracto → match contra Odoo → export XLSX Odoo
// ═══════════════════════════════════════════════════════════════════

// ───────── Helpers de parsing ─────────
function parseNumber(s) {
  if (s === null || s === undefined) return null;
  if (typeof s === "number") return s;
  const str = String(s).trim().replace(/[^\d,.\-]/g, "");
  if (!str) return null;
  // Detectar formato: 1.234,56 (VE/EU) vs 1,234.56 (US)
  const lastComma = str.lastIndexOf(",");
  const lastDot = str.lastIndexOf(".");
  let norm;
  if (lastComma > lastDot) {
    // VE/EU: coma es decimal
    norm = str.replace(/\./g, "").replace(",", ".");
  } else {
    // US: punto es decimal
    norm = str.replace(/,/g, "");
  }
  const n = parseFloat(norm);
  return Number.isFinite(n) ? n : null;
}

function parseDate(s) {
  if (!s) return null;
  if (s instanceof Date) return s.toISOString().slice(0, 10);
  const str = String(s).trim();
  // ISO YYYY-MM-DD
  let m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // DD/MM/YYYY o DD-MM-YYYY
  m = str.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})/);
  if (m) {
    let [, d, mo, y] = m;
    if (y.length === 2) y = "20" + y;
    return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  // MM/DD/YYYY (US) — cuando el primer número es > 12 asumimos DD/MM
  return null;
}

// Parsear texto de PDF: heurística basada en líneas con fecha + monto
function parsePdfText(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const rows = [];
  const dateRe = /(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}|\d{4}-\d{2}-\d{2})/;
  const amountRe = /(-?\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{2}))/g;

  for (const line of lines) {
    const dm = line.match(dateRe);
    if (!dm) continue;
    const date = parseDate(dm[1]);
    if (!date) continue;
    // Buscar 1-3 montos en la línea; el último suele ser saldo, penúltimo débito/crédito
    const amounts = [...line.matchAll(amountRe)].map(m => parseNumber(m[1])).filter(n => n !== null);
    if (amounts.length === 0) continue;
    // Descripción: quitar fecha y montos
    let desc = line.replace(dateRe, "").replace(amountRe, "").replace(/\s+/g, " ").trim();
    // Heurística: si hay 2+ montos, el último es saldo, el anterior es el movimiento
    let amount;
    if (amounts.length >= 2) {
      amount = amounts[amounts.length - 2];
    } else {
      amount = amounts[0];
    }
    // Detectar signo por palabras clave
    const upper = desc.toUpperCase();
    let signHint = 0;
    if (/DEBIT|CARGO|RETIRO|COMISION|PAGO|TRANS.*EMIT/i.test(upper)) signHint = -1;
    if (/CREDIT|ABONO|DEPOSITO|TRANS.*RECIB|COBRO/i.test(upper)) signHint = 1;
    if (signHint !== 0 && Math.sign(amount) !== signHint) amount = signHint * Math.abs(amount);
    rows.push({ date, description: desc.slice(0, 200), ref: "", amount });
  }
  return rows;
}

// Parsear XLSX: buscar columnas por nombre
function parseXlsxBuffer(buf) {
  const wb = XLSX.read(buf, { type: "buffer", cellDates: true });
  const rows = [];
  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    const json = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: false });
    if (!json.length) continue;
    // Buscar fila header (contiene "fecha" o "date")
    let headerRow = -1;
    for (let i = 0; i < Math.min(json.length, 20); i++) {
      const cells = json[i].map(c => String(c).toLowerCase());
      if (cells.some(c => /fecha|date/i.test(c))) {
        headerRow = i;
        break;
      }
    }
    if (headerRow < 0) continue;
    const headers = json[headerRow].map(c => String(c).toLowerCase().trim());
    // Localizar índices de columnas por nombre
    const findCol = (patterns) => headers.findIndex(h => patterns.some(p => h.includes(p)));
    const iDate = findCol(["fecha", "date"]);
    const iDesc = findCol(["descripc", "concepto", "descripti", "detalle", "narr"]);
    const iRef = findCol(["ref", "documento", "operaci", "comprobante"]);
    const iDebit = findCol(["debit", "cargo", "salida", "retiro"]);
    const iCredit = findCol(["credit", "abono", "entrada", "deposito"]);
    const iAmount = findCol(["monto", "importe", "amount"]);
    if (iDate < 0) continue;
    for (let i = headerRow + 1; i < json.length; i++) {
      const row = json[i];
      if (!row || !row[iDate]) continue;
      const date = parseDate(row[iDate]);
      if (!date) continue;
      let amount;
      if (iDebit >= 0 || iCredit >= 0) {
        const debit = parseNumber(row[iDebit]) || 0;
        const credit = parseNumber(row[iCredit]) || 0;
        // Débito = salida = negativo; Crédito = entrada = positivo
        amount = credit - debit;
      } else if (iAmount >= 0) {
        amount = parseNumber(row[iAmount]);
      } else {
        continue;
      }
      if (amount === null || amount === 0) continue;
      rows.push({
        date,
        description: iDesc >= 0 ? String(row[iDesc] || "").slice(0, 200) : "",
        ref: iRef >= 0 ? String(row[iRef] || "").slice(0, 60) : "",
        amount,
      });
    }
  }
  return rows;
}

// Parsear CSV
function parseCsvText(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  // Detectar separador
  const sep = (lines[0].match(/;/g) || []).length > (lines[0].match(/,/g) || []).length ? ";" : ",";
  const splitCsv = (l) => {
    const out = [];
    let cur = "", q = false;
    for (const c of l) {
      if (c === '"') q = !q;
      else if (c === sep && !q) { out.push(cur); cur = ""; }
      else cur += c;
    }
    out.push(cur);
    return out.map(s => s.trim().replace(/^"|"$/g, ""));
  };
  const parsed = lines.map(splitCsv);
  // Convertir a formato XLSX-like para reusar el parser
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(parsed);
  XLSX.utils.book_append_sheet(wb, ws, "csv");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  return parseXlsxBuffer(buf);
}

// ───────── POST /api/admin/tesoreria/automatch/parse ─────────
// Body: { filename: string, content_base64: string }
// Detecta formato por extensión y devuelve filas normalizadas
app.post("/api/admin/tesoreria/automatch/parse", wrap(async (req, res) => {
  const { filename, content_base64 } = req.body || {};
  if (!filename || !content_base64) {
    return res.status(400).json({ error: "filename y content_base64 requeridos" });
  }
  const buf = Buffer.from(content_base64, "base64");
  const ext = filename.toLowerCase().split(".").pop();
  let rows = [];
  let parser_used = "";

  try {
    if (ext === "pdf") {
      const pdfParse = _require("pdf-parse");
      const data = await pdfParse(buf);
      rows = parsePdfText(data.text);
      parser_used = "pdf";
    } else if (ext === "xlsx" || ext === "xls") {
      rows = parseXlsxBuffer(buf);
      parser_used = "xlsx";
    } else if (ext === "csv") {
      rows = parseCsvText(buf.toString("utf8"));
      parser_used = "csv";
    } else if (ext === "txt") {
      rows = parsePdfText(buf.toString("utf8"));
      parser_used = "txt";
    } else {
      return res.status(400).json({ error: `Formato .${ext} no soportado. Usa PDF, XLSX, CSV o TXT.` });
    }
  } catch (e) {
    return res.status(500).json({ error: `Error parseando archivo: ${e.message}` });
  }

  // Ordenar por fecha
  rows.sort((a, b) => a.date.localeCompare(b.date));

  // Estadísticas
  const cobros = rows.filter(r => r.amount > 0);
  const pagos = rows.filter(r => r.amount < 0);

  res.json({
    ok: true,
    parser_used,
    filename,
    stats: {
      total_lines: rows.length,
      cobros_count: cobros.length,
      cobros_amount: cobros.reduce((s, r) => s + r.amount, 0),
      pagos_count: pagos.length,
      pagos_amount: Math.abs(pagos.reduce((s, r) => s + r.amount, 0)),
      date_from: rows[0]?.date || null,
      date_to: rows[rows.length - 1]?.date || null,
    },
    rows,
  });
}));

// ───────── POST /api/admin/tesoreria/automatch/match ─────────
// Body: { company_id, account_id, statement_lines: [{date, description, ref, amount}] }
// Devuelve 3 grupos: sure_matches, possible_matches, no_match
app.post("/api/admin/tesoreria/automatch/match", wrap(async (req, res) => {
  const { company_id, account_id, statement_lines } = req.body || {};
  const companyId = Number(company_id);
  const accountId = Number(account_id);
  if (!Number.isFinite(companyId) || !Number.isFinite(accountId)) {
    return res.status(400).json({ error: "company_id y account_id requeridos" });
  }
  if (!Array.isArray(statement_lines) || statement_lines.length === 0) {
    return res.status(400).json({ error: "statement_lines requeridas" });
  }

  // 1) Traer apuntes abiertos de Odoo para esta cuenta
  const odooLines = await odoo.searchRead(
    "account.move.line",
    [
      ["account_id", "=", accountId],
      ["company_id", "=", companyId],
      ["parent_state", "=", "posted"],
      ["reconciled", "=", false],
      ["full_reconcile_id", "=", false],
    ],
    ["id", "date", "name", "ref", "debit", "credit", "move_name", "partner_id", "amount_residual"],
    { limit: 5000, order: "date asc" }
  );

  // Normalizar: crear signed_amount (debit=entrada al banco=positivo; credit=salida=negativo)
  const odooPool = odooLines.map(l => ({
    id: l.id,
    date: l.date,
    signed_amount: (l.debit || 0) - (l.credit || 0),
    debit: l.debit || 0,
    credit: l.credit || 0,
    name: l.name || "",
    ref: l.ref || "",
    move_name: l.move_name || "",
    partner_name: Array.isArray(l.partner_id) ? l.partner_id[1] : "",
    matched: false,
  }));

  // 2) Matching por 3 pasadas
  // Pasada 1: monto exacto (±0.01) + fecha exacta o ±3 días
  // Pasada 2: monto exacto ±0.01 + fecha ±15 días
  // Pasada 3: monto ±1% + fecha ±3 días
  const sure = [];
  const possible = [];
  const noMatch = [];

  const daysBetween = (d1, d2) => {
    const a = new Date(d1), b = new Date(d2);
    return Math.abs((a - b) / (1000 * 60 * 60 * 24));
  };

  const findMatch = (stmt, tolerance) => {
    // tolerance: { amountAbs, amountPct, dayWindow }
    const candidates = [];
    for (const line of odooPool) {
      if (line.matched) continue;
      const amountDiff = Math.abs(line.signed_amount - stmt.amount);
      const amountPct = Math.abs(stmt.amount) > 0 ? amountDiff / Math.abs(stmt.amount) : 1;
      const dayDiff = daysBetween(stmt.date, line.date);
      if (amountDiff <= tolerance.amountAbs && dayDiff <= tolerance.dayWindow) {
        candidates.push({ line, amountDiff, dayDiff, score: dayDiff * 10 + amountDiff });
      } else if (amountPct <= tolerance.amountPct && dayDiff <= tolerance.dayWindow) {
        candidates.push({ line, amountDiff, dayDiff, score: dayDiff * 10 + amountDiff + 5 });
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.score - b.score);
    return candidates[0];
  };

  // Enriquecer statement con id local
  const stmtLines = statement_lines.map((s, i) => ({ ...s, stmt_idx: i }));

  // Pasada 1: matches seguros
  for (const stmt of stmtLines) {
    const m = findMatch(stmt, { amountAbs: 0.01, amountPct: 0, dayWindow: 3 });
    if (m) {
      m.line.matched = true;
      sure.push({
        stmt_idx: stmt.stmt_idx,
        statement: stmt,
        odoo_line: m.line,
        confidence: "sure",
        amount_diff: m.amountDiff,
        day_diff: m.dayDiff,
      });
    }
  }

  // Pasada 2 y 3: para las statements sin match seguro, buscar posibles
  const matchedStmts = new Set(sure.map(s => s.stmt_idx));
  for (const stmt of stmtLines) {
    if (matchedStmts.has(stmt.stmt_idx)) continue;
    // Pasada 2: monto exacto, ventana ±15 días
    let m = findMatch(stmt, { amountAbs: 0.01, amountPct: 0, dayWindow: 15 });
    // Pasada 3: monto ±1%, ventana ±3 días
    if (!m) m = findMatch(stmt, { amountAbs: 0, amountPct: 0.01, dayWindow: 3 });
    if (m) {
      m.line.matched = true;
      possible.push({
        stmt_idx: stmt.stmt_idx,
        statement: stmt,
        odoo_line: m.line,
        confidence: "possible",
        amount_diff: m.amountDiff,
        day_diff: m.dayDiff,
      });
      matchedStmts.add(stmt.stmt_idx);
    }
  }

  // Sin match
  for (const stmt of stmtLines) {
    if (matchedStmts.has(stmt.stmt_idx)) continue;
    noMatch.push({ stmt_idx: stmt.stmt_idx, statement: stmt });
  }

  // Apuntes de Odoo que no matcharon con ningún statement
  const unmatchedOdoo = odooPool.filter(l => !l.matched);

  res.json({
    ok: true,
    account_id: accountId,
    company_id: companyId,
    stats: {
      statement_lines: stmtLines.length,
      odoo_open_lines: odooLines.length,
      sure_matches: sure.length,
      possible_matches: possible.length,
      no_match_statements: noMatch.length,
      unmatched_odoo_lines: unmatchedOdoo.length,
    },
    sure_matches: sure,
    possible_matches: possible,
    no_match_statements: noMatch,
    unmatched_odoo_lines: unmatchedOdoo,
  });
}));

// ───────── POST /api/admin/tesoreria/automatch/export-odoo ─────────
// Body: { account_code, account_name, statement_date, approved_matches: [{statement, odoo_move_name, odoo_line_id}] }
// Devuelve XLSX con formato importable en Odoo
app.post("/api/admin/tesoreria/automatch/export-odoo", wrap(async (req, res) => {
  const { account_code, account_name, statement_date, approved_matches } = req.body || {};
  if (!Array.isArray(approved_matches) || approved_matches.length === 0) {
    return res.status(400).json({ error: "approved_matches requeridas" });
  }

  // Hoja 1: Statement lines para importar
  const stmtRows = [
    ["Fecha", "Referencia externa", "Descripción", "Contraparte", "Monto (USD)", "Apunte Odoo (move_name)", "Odoo line_id", "Confianza"],
    ...approved_matches.map(m => [
      m.statement?.date || "",
      m.statement?.ref || "",
      m.statement?.description || "",
      m.odoo_line?.partner_name || "",
      m.statement?.amount || 0,
      m.odoo_line?.move_name || "",
      m.odoo_line?.id || "",
      m.confidence || "manual",
    ]),
  ];

  // Hoja 2: Resumen
  const cobros = approved_matches.filter(m => (m.statement?.amount || 0) > 0);
  const pagos = approved_matches.filter(m => (m.statement?.amount || 0) < 0);
  const sumCobros = cobros.reduce((s, m) => s + (m.statement?.amount || 0), 0);
  const sumPagos = pagos.reduce((s, m) => s + Math.abs(m.statement?.amount || 0), 0);
  const summaryRows = [
    ["Concepto", "Valor"],
    ["Cuenta bancaria", `${account_code} — ${account_name}`],
    ["Fecha de conciliación", statement_date || new Date().toISOString().slice(0, 10)],
    ["Total movimientos", approved_matches.length],
    ["Cobros (entradas)", cobros.length],
    ["Monto cobros", sumCobros],
    ["Pagos (salidas)", pagos.length],
    ["Monto pagos", sumPagos],
    ["Neto", sumCobros - sumPagos],
    ["Generado", new Date().toISOString()],
  ];

  // Hoja 3: Instrucciones para el contador
  const instrucciones = [
    ["Instrucciones para aplicar en Odoo"],
    [""],
    ["1. Abre Odoo → Contabilidad → Diario contable de la cuenta bancaria"],
    ["2. Localiza cada apunte por su 'move_name' (columna F de la hoja 'Matches')"],
    ["3. Marca cada apunte como conciliado con el movimiento del extracto correspondiente"],
    ["4. Para conciliación masiva: usa el menú Odoo → Contabilidad → Conciliación Bancaria"],
    ["5. Los apuntes con Odoo line_id (columna G) están listos para conciliar 1-a-1"],
    [""],
    ["Confianza: 'sure' = match automático de alta confianza (mismo monto, ≤3 días)"],
    ["Confianza: 'possible' = requiere validación manual"],
    ["Confianza: 'manual' = aprobado manualmente por el usuario"],
    [""],
    [`Cuenta: ${account_code} — ${account_name}`],
    [`Generado: ${new Date().toISOString()}`],
    [`Total: ${approved_matches.length} movimientos`],
  ];

  const wb = XLSX.utils.book_new();
  const wsStmt = XLSX.utils.aoa_to_sheet(stmtRows);
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryRows);
  const wsInstr = XLSX.utils.aoa_to_sheet(instrucciones);
  XLSX.utils.book_append_sheet(wb, wsSummary, "Resumen");
  XLSX.utils.book_append_sheet(wb, wsStmt, "Matches");
  XLSX.utils.book_append_sheet(wb, wsInstr, "Instrucciones");

  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="conciliacion_${account_code}_${(statement_date || "").replace(/-/g, "")}.xlsx"`);
  res.send(buf);
}));


// ============================================================================
// v56 · FLOTA DELIVERY/TAXI (Aliados + Tabulador + Traslados + GPS + Facturación)
// ============================================================================

// Helper: token seguro para portal aliado
function genPortalToken() {
  return randomBytes(32).toString("hex");
}

// Semana ISO helpers (lunes-domingo)
function getWeekStart(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  const day = d.getUTCDay(); // 0 dom, 1 lun
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}
function getWeekEnd(dateStr) {
  const start = new Date(getWeekStart(dateStr) + "T00:00:00Z");
  start.setUTCDate(start.getUTCDate() + 6);
  return start.toISOString().slice(0, 10);
}

// ── PATCH /api/logistica/carriers/:id — extender con RIF/cédula/portal-token ──
app.patch("/api/logistica/carriers/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const carriers = await readCol("logisticaCarriers");
  const idx = carriers.findIndex(c => c.id === id);
  if (idx < 0) return res.status(404).json({ ok: false, error: "aliado no encontrado" });
  const cur = carriers[idx];
  const upd = { ...cur };
  for (const k of ["name", "type", "group", "notes", "rating", "coverage", "contactName", "phone", "email", "rif", "cedula", "legal_name", "address", "bank_info", "is_active"]) {
    if (b[k] !== undefined) upd[k] = b[k];
  }
  if (b.generate_portal_token && !upd.portal_token) upd.portal_token = genPortalToken();
  if (b.revoke_portal_token) upd.portal_token = null;
  upd.updated_at = Date.now();
  carriers[idx] = upd;
  await writeCol("logisticaCarriers", carriers);
  res.json({ ok: true, carrier: upd });
}));

// ── POST /api/logistica/carriers — crear aliado con RIF/cédula ──
app.post("/api/logistica/carriers", wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.name || !String(b.name).trim()) return res.status(400).json({ ok: false, error: "name requerido" });
  const carriers = await readCol("logisticaCarriers");
  const nuevo = {
    id: Date.now(),
    name: String(b.name).trim(),
    type: b.type || "delivery",
    group: b.group || b.type || "delivery",
    notes: b.notes || "",
    rating: Number(b.rating || 0),
    coverage: b.coverage || "",
    contactName: b.contactName || "",
    phone: b.phone || "",
    email: b.email || "",
    rif: b.rif || "",
    cedula: b.cedula || "",
    legal_name: b.legal_name || b.name,
    address: b.address || "",
    bank_info: b.bank_info || "",
    is_active: b.is_active !== false,
    portal_token: b.generate_portal_token ? genPortalToken() : null,
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  carriers.push(nuevo);
  await writeCol("logisticaCarriers", carriers);
  res.json({ ok: true, carrier: nuevo });
}));

// ── DELETE /api/logistica/carriers/:id ──
app.delete("/api/logistica/carriers/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const carriers = await readCol("logisticaCarriers");
  const filtered = carriers.filter(c => c.id !== id);
  await writeCol("logisticaCarriers", filtered);
  res.json({ ok: true });
}));

// ── TABULADOR: rutas fijas ──
// GET /api/logistica/tarifario/routes ── lista de rutas tabuladas globales o por aliado
app.get("/api/logistica/tarifario/routes", wrap(async (_req, res) => {
  const routes = await readCol("logisticaTarifarioRoutes");
  res.json({ ok: true, routes });
}));
app.post("/api/logistica/tarifario/routes", wrap(async (req, res) => {
  const b = req.body || {};
  // Acepta amount o price indistintamente
  const amount = b.amount != null ? Number(b.amount) : (b.price != null ? Number(b.price) : null);
  if (amount == null || isNaN(amount)) return res.status(400).json({ ok: false, error: "amount (o price) requerido" });
  const routes = await readCol("logisticaTarifarioRoutes");
  const nuevo = {
    id: b.id || Date.now(),
    carrier_id: b.carrier_id || null,
    name: b.name || `${b.origin || ""} \u2192 ${b.destination || ""}`.trim(),
    origin: String(b.origin || "").trim(),
    destination: String(b.destination || "").trim(),
    amount,
    price: amount, // compat
    currency: b.currency || "USD",
    est_km: Number(b.est_km || 0),
    notes: b.notes || "",
    is_active: b.is_active !== false,
    created_at: Date.now(),
  };
  routes.push(nuevo);
  await writeCol("logisticaTarifarioRoutes", routes);
  res.json({ ok: true, route: nuevo });
}));
app.patch("/api/logistica/tarifario/routes/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const routes = await readCol("logisticaTarifarioRoutes");
  const idx = routes.findIndex(r => r.id === id);
  if (idx < 0) return res.status(404).json({ ok: false, error: "ruta no encontrada" });
  const merged = { ...routes[idx], ...b, id, updated_at: Date.now() };
  // Mantener amount/price sincronizados
  if (b.amount != null) merged.price = Number(b.amount);
  if (b.price != null && b.amount == null) merged.amount = Number(b.price);
  routes[idx] = merged;
  await writeCol("logisticaTarifarioRoutes", routes);
  res.json({ ok: true, route: routes[idx] });
}));
app.delete("/api/logistica/tarifario/routes/:id", wrap(async (req, res) => {
  const routes = await readCol("logisticaTarifarioRoutes");
  await writeCol("logisticaTarifarioRoutes", routes.filter(r => r.id !== Number(req.params.id)));
  res.json({ ok: true });
}));

// ── TABULADOR: rangos km ──
app.get("/api/logistica/tarifario/km-ranges", wrap(async (_req, res) => {
  const ranges = await readCol("logisticaTarifarioKmRanges");
  res.json({ ok: true, ranges });
}));
app.post("/api/logistica/tarifario/km-ranges", wrap(async (req, res) => {
  const b = req.body || {};
  const km_min = b.km_min != null ? Number(b.km_min) : (b.min_km != null ? Number(b.min_km) : null);
  const km_max = b.km_max != null ? Number(b.km_max) : (b.max_km != null ? Number(b.max_km) : null);
  const amount = b.amount != null ? Number(b.amount) : (b.price != null ? Number(b.price) : null);
  if (km_min == null || km_max == null || amount == null || isNaN(km_min) || isNaN(km_max) || isNaN(amount)) {
    return res.status(400).json({ ok: false, error: "km_min, km_max, amount requeridos" });
  }
  const ranges = await readCol("logisticaTarifarioKmRanges");
  const nuevo = {
    id: b.id || Date.now(),
    carrier_id: b.carrier_id || null,
    label: b.label || `${km_min}-${km_max} km`,
    km_min, km_max, amount,
    min_km: km_min, max_km: km_max, price: amount, // compat
    currency: b.currency || "USD",
    notes: b.notes || "",
    is_active: b.is_active !== false,
    created_at: Date.now(),
  };
  ranges.push(nuevo);
  await writeCol("logisticaTarifarioKmRanges", ranges);
  res.json({ ok: true, range: nuevo });
}));
app.patch("/api/logistica/tarifario/km-ranges/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const ranges = await readCol("logisticaTarifarioKmRanges");
  const idx = ranges.findIndex(r => r.id === id);
  if (idx < 0) return res.status(404).json({ ok: false, error: "rango no encontrado" });
  const merged = { ...ranges[idx], ...b, id, updated_at: Date.now() };
  if (b.amount != null) merged.price = Number(b.amount);
  if (b.km_min != null) merged.min_km = Number(b.km_min);
  if (b.km_max != null) merged.max_km = Number(b.km_max);
  ranges[idx] = merged;
  await writeCol("logisticaTarifarioKmRanges", ranges);
  res.json({ ok: true, range: ranges[idx] });
}));
app.delete("/api/logistica/tarifario/km-ranges/:id", wrap(async (req, res) => {
  const ranges = await readCol("logisticaTarifarioKmRanges");
  await writeCol("logisticaTarifarioKmRanges", ranges.filter(r => r.id !== Number(req.params.id)));
  res.json({ ok: true });
}));

// ── TRASLADOS: CRUD ──
// GET /api/logistica/traslados?carrier_id=&week_start=&status=
app.get("/api/logistica/traslados", wrap(async (req, res) => {
  const traslados = await readCol("logisticaTraslados");
  const carrier_id = req.query.carrier_id ? Number(req.query.carrier_id) : null;
  const week_start = req.query.week_start || null;
  const status = req.query.status || null;
  const filtered = traslados.filter(t => {
    if (carrier_id && t.carrier_id !== carrier_id) return false;
    if (week_start && t.week_start !== week_start) return false;
    if (status && t.status !== status) return false;
    return true;
  }).sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.created_at - a.created_at));
  res.json({ ok: true, count: filtered.length, traslados: filtered });
}));

app.post("/api/logistica/traslados", wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.carrier_id || !b.date) return res.status(400).json({ ok: false, error: "carrier_id, date requeridos" });
  const carriers = await readCol("logisticaCarriers");
  const carrier = carriers.find(c => c.id === Number(b.carrier_id));
  if (!carrier) return res.status(404).json({ ok: false, error: "aliado no encontrado" });

  // Calcular monto según tipo de tarifa
  let amount = Number(b.amount || 0);
  let priceSource = b.price_source || "manual";
  if (b.route_id) {
    const routes = await readCol("logisticaTarifarioRoutes");
    const r = routes.find(x => x.id === Number(b.route_id));
    if (r) { amount = Number(r.price); priceSource = "route"; }
  } else if (b.km != null && !b.amount) {
    const ranges = await readCol("logisticaTarifarioKmRanges");
    const km = Number(b.km);
    const range = ranges.filter(x => (!x.carrier_id || x.carrier_id === Number(b.carrier_id)) && x.is_active !== false)
                        .find(x => km >= Number(x.min_km) && km <= Number(x.max_km));
    if (range) { amount = Number(range.price); priceSource = "km_range"; }
  }

  const nuevo = {
    id: Date.now(),
    carrier_id: Number(b.carrier_id),
    carrier_name: carrier.name,
    date: b.date,
    week_start: getWeekStart(b.date),
    week_end: getWeekEnd(b.date),
    origin: b.origin || "",
    destination: b.destination || "",
    route_id: b.route_id ? Number(b.route_id) : null,
    km: b.km != null ? Number(b.km) : null,
    amount,
    currency: b.currency || "USD",
    price_source: priceSource,
    notes: b.notes || "",
    reference: b.reference || "",
    status: "pending", // pending | in_progress | completed | signed_by_ally | approved | invoiced
    gps_start: null,
    gps_end: null,
    started_at: null,
    completed_at: null,
    signed_by_ally_at: null,
    approved_by_coordinator_at: null,
    approved_by_user: null,
    assigned_by: b.assigned_by || null, // null si el aliado lo cargó, o el nombre de coordinador si Copikon lo asignó
    created_at: Date.now(),
    updated_at: Date.now(),
  };
  const traslados = await readCol("logisticaTraslados");
  traslados.push(nuevo);
  await writeCol("logisticaTraslados", traslados);
  res.json({ ok: true, traslado: nuevo });
}));

app.patch("/api/logistica/traslados/:id", wrap(async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const traslados = await readCol("logisticaTraslados");
  const idx = traslados.findIndex(t => t.id === id);
  if (idx < 0) return res.status(404).json({ ok: false, error: "traslado no encontrado" });
  const cur = traslados[idx];

  // Acciones especiales
  if (b.action === "start_gps") {
    cur.gps_start = { lat: Number(b.lat), lng: Number(b.lng), accuracy: b.accuracy || null, at: Date.now() };
    cur.started_at = Date.now();
    if (cur.status === "pending") cur.status = "in_progress";
  } else if (b.action === "end_gps") {
    cur.gps_end = { lat: Number(b.lat), lng: Number(b.lng), accuracy: b.accuracy || null, at: Date.now() };
    cur.completed_at = Date.now();
    cur.status = "completed";
  } else if (b.action === "sign_ally") {
    cur.signed_by_ally_at = Date.now();
    cur.status = "signed_by_ally";
  } else if (b.action === "approve") {
    cur.approved_by_coordinator_at = Date.now();
    cur.approved_by_user = b.user || null;
    cur.status = "approved";
  } else {
    // Edición normal de campos
    for (const k of ["date", "origin", "destination", "route_id", "km", "amount", "currency", "notes", "reference", "status"]) {
      if (b[k] !== undefined) cur[k] = b[k];
    }
    if (b.date) { cur.week_start = getWeekStart(b.date); cur.week_end = getWeekEnd(b.date); }
  }
  cur.updated_at = Date.now();
  traslados[idx] = cur;
  await writeCol("logisticaTraslados", traslados);
  res.json({ ok: true, traslado: cur });
}));

app.delete("/api/logistica/traslados/:id", wrap(async (req, res) => {
  const traslados = await readCol("logisticaTraslados");
  await writeCol("logisticaTraslados", traslados.filter(t => t.id !== Number(req.params.id)));
  res.json({ ok: true });
}));

// ── RELACIÓN SEMANAL: cierre y aprobación ──
// GET /api/logistica/relacion-semanal?carrier_id=&week_start=
app.get("/api/logistica/relacion-semanal", wrap(async (req, res) => {
  const carrier_id = Number(req.query.carrier_id);
  const week_start = req.query.week_start;
  if (!carrier_id || !week_start) return res.status(400).json({ ok: false, error: "carrier_id y week_start requeridos" });
  const carriers = await readCol("logisticaCarriers");
  const carrier = carriers.find(c => c.id === carrier_id);
  const traslados = await readCol("logisticaTraslados");
  const items = traslados.filter(t => t.carrier_id === carrier_id && t.week_start === week_start);
  const total = items.reduce((s, t) => s + Number(t.amount || 0), 0);
  const count = items.length;
  const signedCount = items.filter(t => ["signed_by_ally", "approved", "invoiced"].includes(t.status)).length;
  const approvedCount = items.filter(t => ["approved", "invoiced"].includes(t.status)).length;
  const relaciones = await readCol("logisticaRelacionesSemanales");
  const relacion = relaciones.find(r => r.carrier_id === carrier_id && r.week_start === week_start) || null;
  res.json({ ok: true, carrier, week_start, week_end: getWeekEnd(week_start), items, count, total, signedCount, approvedCount, relacion });
}));

// POST /api/logistica/relacion-semanal/sign — aliado firma
app.post("/api/logistica/relacion-semanal/sign", wrap(async (req, res) => {
  const { carrier_id, week_start, signed_by } = req.body || {};
  if (!carrier_id || !week_start) return res.status(400).json({ ok: false, error: "carrier_id y week_start requeridos" });
  const relaciones = await readCol("logisticaRelacionesSemanales");
  let idx = relaciones.findIndex(r => r.carrier_id === Number(carrier_id) && r.week_start === week_start);
  const carriers = await readCol("logisticaCarriers");
  const carrier = carriers.find(c => c.id === Number(carrier_id));
  const traslados = await readCol("logisticaTraslados");
  const items = traslados.filter(t => t.carrier_id === Number(carrier_id) && t.week_start === week_start);
  const total = items.reduce((s, t) => s + Number(t.amount || 0), 0);
  const rel = {
    id: idx >= 0 ? relaciones[idx].id : Date.now(),
    carrier_id: Number(carrier_id),
    carrier_name: carrier?.name || "",
    week_start,
    week_end: getWeekEnd(week_start),
    status: "signed_by_ally",
    total_amount: total,
    total_count: items.length,
    signed_by_ally_at: Date.now(),
    signed_by_ally_name: signed_by || carrier?.contactName || "",
    approved_by_coordinator_at: null,
    approved_by_user: null,
    invoiced_at: null,
    invoice_id: null,
    updated_at: Date.now(),
  };
  // Marcar los traslados como firmados por aliado
  for (const t of items) { if (t.status === "completed" || t.status === "pending" || t.status === "in_progress") t.status = "signed_by_ally"; t.signed_by_ally_at = Date.now(); }
  await writeCol("logisticaTraslados", traslados);
  if (idx >= 0) relaciones[idx] = rel; else relaciones.push(rel);
  await writeCol("logisticaRelacionesSemanales", relaciones);

  // Notificar al coordinador logística + CEO
  try {
    const employees = await readCol("employees");
    const notifTargets = employees.filter(e => e.level === "ceo" || e.role === "coord_logistica" || e.role === "coordinador_logistica").map(e => e.id);
    for (const uid of notifTargets) {
      await pushNotification({ userId: uid, title: `Relación semanal firmada por aliado`, message: `${carrier?.name}: ${items.length} traslados, total ${total.toFixed(2)} USD (semana ${week_start})`, type: "info", link: `/cpk-logistica?tab=flota-delivery&carrier=${carrier_id}&week=${week_start}` });
    }
  } catch (e) { console.error("notif sign", e); }
  res.json({ ok: true, relacion: rel });
}));

// POST /api/logistica/relacion-semanal/approve — coordinador aprueba y envía a admin
app.post("/api/logistica/relacion-semanal/approve", wrap(async (req, res) => {
  const { carrier_id, week_start, approved_by } = req.body || {};
  if (!carrier_id || !week_start) return res.status(400).json({ ok: false, error: "carrier_id y week_start requeridos" });
  const relaciones = await readCol("logisticaRelacionesSemanales");
  const idx = relaciones.findIndex(r => r.carrier_id === Number(carrier_id) && r.week_start === week_start);
  if (idx < 0) return res.status(404).json({ ok: false, error: "relación no existe — el aliado debe firmar primero" });
  const rel = relaciones[idx];
  if (rel.status === "invoiced") return res.status(400).json({ ok: false, error: "ya facturada" });

  rel.status = "approved";
  rel.approved_by_coordinator_at = Date.now();
  rel.approved_by_user = approved_by || null;

  const traslados = await readCol("logisticaTraslados");
  const items = traslados.filter(t => t.carrier_id === Number(carrier_id) && t.week_start === week_start);
  for (const t of items) { if (t.status !== "invoiced") { t.status = "approved"; t.approved_by_coordinator_at = Date.now(); t.approved_by_user = approved_by; } }
  await writeCol("logisticaTraslados", traslados);

  // Generar gasto en administración (CxP interno) — lo guardo como bill borrador
  const carriers = await readCol("logisticaCarriers");
  const carrier = carriers.find(c => c.id === Number(carrier_id));
  const bills = await readCol("logisticaBills");
  const bill = {
    id: Date.now(),
    kind: "ap",
    source: "flota-delivery",
    carrier_id: Number(carrier_id),
    carrier_name: carrier?.name || "",
    rif: carrier?.rif || "",
    cedula: carrier?.cedula || "",
    legal_name: carrier?.legal_name || carrier?.name || "",
    week_start: rel.week_start,
    week_end: rel.week_end,
    total_amount: rel.total_amount,
    total_count: rel.total_count,
    currency: "USD",
    status: "draft",
    reference: `RELACION-${carrier_id}-${rel.week_start}`,
    date: new Date().toISOString().slice(0, 10),
    due_date: (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() + 15); return d.toISOString().slice(0, 10); })(),
    relacion_id: rel.id,
    lines: items.map(t => ({ traslado_id: t.id, date: t.date, origin: t.origin, destination: t.destination, km: t.km, amount: t.amount, notes: t.notes })),
    created_by: approved_by || null,
    created_at: Date.now(),
  };
  bills.push(bill);
  await writeCol("logisticaBills", bills);

  rel.invoice_id = bill.id;
  rel.invoiced_at = Date.now();
  rel.status = "invoiced";
  relaciones[idx] = rel;
  await writeCol("logisticaRelacionesSemanales", relaciones);

  for (const t of items) { t.status = "invoiced"; }
  await writeCol("logisticaTraslados", traslados);

  // Notificar administración (coordinador administración + tesorería + CEO)
  try {
    const employees = await readCol("employees");
    const notifTargets = employees.filter(e => e.level === "ceo" || e.role === "coord_admin" || e.role === "coordinador_administracion" || e.role === "tesoreria").map(e => e.id);
    for (const uid of notifTargets) {
      await pushNotification({ userId: uid, title: `Nuevo gasto flota delivery/taxi`, message: `${carrier?.name}: ${bill.total_count} traslados, ${bill.total_amount.toFixed(2)} USD (semana ${rel.week_start} a ${rel.week_end})`, type: "info", link: `/administracion?tab=arap&kind=ap&reference=${bill.reference}` });
    }
  } catch (e) { console.error("notif approve", e); }

  res.json({ ok: true, relacion: rel, bill });
}));

// GET /api/logistica/bills — gastos generados desde flota
app.get("/api/logistica/bills", wrap(async (req, res) => {
  const bills = await readCol("logisticaBills");
  const carrier_id = req.query.carrier_id ? Number(req.query.carrier_id) : null;
  const filtered = carrier_id ? bills.filter(b => b.carrier_id === carrier_id) : bills;
  res.json({ ok: true, count: filtered.length, bills: filtered.sort((a, b) => b.created_at - a.created_at) });
}));

// ── PORTAL ALIADO: acceso sin login vía token ──
// GET /api/portal/aliado/:token — datos del aliado + traslados de la semana actual
app.get("/api/portal/aliado/:token", wrap(async (req, res) => {
  const token = req.params.token;
  if (!token) return res.status(400).json({ ok: false, error: "token requerido" });
  const carriers = await readCol("logisticaCarriers");
  const carrier = carriers.find(c => c.portal_token === token);
  if (!carrier) return res.status(404).json({ ok: false, error: "token inválido" });

  const today = new Date().toISOString().slice(0, 10);
  const week_start = getWeekStart(today);
  const week_end = getWeekEnd(today);
  const traslados = await readCol("logisticaTraslados");
  const items = traslados.filter(t => t.carrier_id === carrier.id && t.week_start === week_start).sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  const routes = await readCol("logisticaTarifarioRoutes");
  const availableRoutes = routes.filter(r => !r.carrier_id || r.carrier_id === carrier.id).filter(r => r.is_active !== false);
  const ranges = await readCol("logisticaTarifarioKmRanges");
  const availableRanges = ranges.filter(r => !r.carrier_id || r.carrier_id === carrier.id).filter(r => r.is_active !== false);
  const relaciones = await readCol("logisticaRelacionesSemanales");
  const relacion = relaciones.find(r => r.carrier_id === carrier.id && r.week_start === week_start) || null;
  const total = items.reduce((s, t) => s + Number(t.amount || 0), 0);
  const publicCarrier = { id: carrier.id, name: carrier.name, type: carrier.type, contactName: carrier.contactName, rif: carrier.rif, cedula: carrier.cedula };
  res.json({ ok: true, carrier: publicCarrier, week_start, week_end, today, traslados: items, total, count: items.length, routes: availableRoutes, ranges: availableRanges, relacion });
}));

// POST /api/portal/aliado/:token/traslado — aliado crea traslado propio
app.post("/api/portal/aliado/:token/traslado", wrap(async (req, res) => {
  const token = req.params.token;
  const carriers = await readCol("logisticaCarriers");
  const carrier = carriers.find(c => c.portal_token === token);
  if (!carrier) return res.status(404).json({ ok: false, error: "token inválido" });
  req.body = { ...req.body, carrier_id: carrier.id, assigned_by: null };
  // reutiliza el endpoint principal creando manualmente
  const b = req.body;
  if (!b.date) b.date = new Date().toISOString().slice(0, 10);

  let amount = Number(b.amount || 0);
  let priceSource = "manual";
  if (b.route_id) {
    const routes = await readCol("logisticaTarifarioRoutes");
    const r = routes.find(x => x.id === Number(b.route_id));
    if (r) { amount = Number(r.price); priceSource = "route"; }
  } else if (b.km != null && !b.amount) {
    const ranges = await readCol("logisticaTarifarioKmRanges");
    const km = Number(b.km);
    const range = ranges.filter(x => (!x.carrier_id || x.carrier_id === carrier.id) && x.is_active !== false)
                        .find(x => km >= Number(x.min_km) && km <= Number(x.max_km));
    if (range) { amount = Number(range.price); priceSource = "km_range"; }
  }

  const nuevo = {
    id: Date.now(),
    carrier_id: carrier.id,
    carrier_name: carrier.name,
    date: b.date,
    week_start: getWeekStart(b.date),
    week_end: getWeekEnd(b.date),
    origin: b.origin || "",
    destination: b.destination || "",
    route_id: b.route_id ? Number(b.route_id) : null,
    km: b.km != null ? Number(b.km) : null,
    amount,
    currency: b.currency || "USD",
    price_source: priceSource,
    notes: b.notes || "",
    reference: b.reference || "",
    status: "pending",
    gps_start: null,
    gps_end: null,
    started_at: null,
    completed_at: null,
    signed_by_ally_at: null,
    approved_by_coordinator_at: null,
    approved_by_user: null,
    assigned_by: null,
    created_at: Date.now(),
    updated_at: Date.now(),
    created_via: "portal_aliado",
  };
  const traslados = await readCol("logisticaTraslados");
  traslados.push(nuevo);
  await writeCol("logisticaTraslados", traslados);
  res.json({ ok: true, traslado: nuevo });
}));

// POST /api/portal/aliado/:token/traslado/:id/gps — registrar inicio/fin GPS
app.post("/api/portal/aliado/:token/traslado/:id/gps", wrap(async (req, res) => {
  const token = req.params.token;
  const carriers = await readCol("logisticaCarriers");
  const carrier = carriers.find(c => c.portal_token === token);
  if (!carrier) return res.status(404).json({ ok: false, error: "token inválido" });
  const id = Number(req.params.id);
  const b = req.body || {};
  const traslados = await readCol("logisticaTraslados");
  const idx = traslados.findIndex(t => t.id === id && t.carrier_id === carrier.id);
  if (idx < 0) return res.status(404).json({ ok: false, error: "traslado no encontrado o no pertenece al aliado" });
  const cur = traslados[idx];
  if (b.moment === "start") {
    cur.gps_start = { lat: Number(b.lat), lng: Number(b.lng), accuracy: b.accuracy || null, at: Date.now() };
    cur.started_at = Date.now();
    if (cur.status === "pending") cur.status = "in_progress";
  } else if (b.moment === "end") {
    cur.gps_end = { lat: Number(b.lat), lng: Number(b.lng), accuracy: b.accuracy || null, at: Date.now() };
    cur.completed_at = Date.now();
    cur.status = "completed";
  } else {
    return res.status(400).json({ ok: false, error: "moment debe ser 'start' o 'end'" });
  }
  cur.updated_at = Date.now();
  traslados[idx] = cur;
  await writeCol("logisticaTraslados", traslados);
  res.json({ ok: true, traslado: cur });
}));

// POST /api/portal/aliado/:token/sign-week — aliado firma la semana actual
app.post("/api/portal/aliado/:token/sign-week", wrap(async (req, res) => {
  const token = req.params.token;
  const carriers = await readCol("logisticaCarriers");
  const carrier = carriers.find(c => c.portal_token === token);
  if (!carrier) return res.status(404).json({ ok: false, error: "token inválido" });
  const { week_start, signed_by } = req.body || {};
  const ws = week_start || getWeekStart(new Date().toISOString().slice(0, 10));
  // Reutilizar lógica sign
  req.body = { carrier_id: carrier.id, week_start: ws, signed_by: signed_by || carrier.contactName || carrier.name };
  // Ejecutar handler inline
  const relaciones = await readCol("logisticaRelacionesSemanales");
  let idx = relaciones.findIndex(r => r.carrier_id === carrier.id && r.week_start === ws);
  const traslados = await readCol("logisticaTraslados");
  const items = traslados.filter(t => t.carrier_id === carrier.id && t.week_start === ws);
  const total = items.reduce((s, t) => s + Number(t.amount || 0), 0);
  const rel = {
    id: idx >= 0 ? relaciones[idx].id : Date.now(),
    carrier_id: carrier.id,
    carrier_name: carrier.name,
    week_start: ws,
    week_end: getWeekEnd(ws),
    status: "signed_by_ally",
    total_amount: total,
    total_count: items.length,
    signed_by_ally_at: Date.now(),
    signed_by_ally_name: req.body.signed_by,
    approved_by_coordinator_at: null,
    approved_by_user: null,
    invoiced_at: null,
    invoice_id: null,
    updated_at: Date.now(),
  };
  for (const t of items) { if (["pending", "in_progress", "completed"].includes(t.status)) { t.status = "signed_by_ally"; t.signed_by_ally_at = Date.now(); } }
  await writeCol("logisticaTraslados", traslados);
  if (idx >= 0) relaciones[idx] = rel; else relaciones.push(rel);
  await writeCol("logisticaRelacionesSemanales", relaciones);
  // notif
  try {
    const employees = await readCol("employees");
    const notifTargets = employees.filter(e => e.level === "ceo" || e.role === "coord_logistica" || e.role === "coordinador_logistica").map(e => e.id);
    for (const uid of notifTargets) {
      await pushNotification({ userId: uid, title: `Relación semanal firmada por aliado`, message: `${carrier.name}: ${items.length} traslados, total ${total.toFixed(2)} USD (semana ${ws})`, type: "info", link: `/cpk-logistica?tab=flota-delivery&carrier=${carrier.id}&week=${ws}` });
    }
  } catch (e) { console.error(e); }
  res.json({ ok: true, relacion: rel });
}));

// GET /api/logistica/gps/live — últimas posiciones de traslados en curso
app.get("/api/logistica/gps/live", wrap(async (_req, res) => {
  const traslados = await readCol("logisticaTraslados");
  const carriers = await readCol("logisticaCarriers");
  const cMap = new Map(carriers.map(c => [c.id, c]));
  const active = traslados.filter(t => t.gps_start && (!t.gps_end || t.status === "in_progress"));
  const points = active.map(t => ({
    id: t.id,
    carrier_id: t.carrier_id,
    carrier_name: t.carrier_name,
    carrier_type: cMap.get(t.carrier_id)?.type || "",
    date: t.date,
    origin: t.origin,
    destination: t.destination,
    status: t.status,
    started_at: t.started_at,
    gps_start: t.gps_start,
    gps_end: t.gps_end,
  }));
  res.json({ ok: true, count: points.length, points });
}));

// ============================================================
// LISTA DE PRECIOS BAIFA — endpoint público para website
// ============================================================
// Devuelve sólo los items marcados como published=true, ordenados por sortOrder/kvaNumeric.
// Se pensó para ser consumido desde el sitio web público de BAIFA.
app.get("/api/public/baifa/price-list", wrap(async (_req, res) => {
  try {
    res.set("Cache-Control", "no-store"); // Catálogo comercial vigente, sin persistir precios públicos antiguos.
    const items = await readCol("generatorsPriceListItems");
    const settings = (await readSingleton("generatorsPriceListSettings")) || {};
    const published = (Array.isArray(items) ? items : [])
      .filter((it) => it && it.published === true)
      .map((it) => ({
        id: it.id,
        kva: it.kva || "",
        kvaNumeric: Number(it.kvaNumeric) || 0,
        phases: it.phases || "",
        model: it.model || "",
        description: it.description || "",
        dimensions: it.dimensions || "",
        weight: it.weight || "",
        engine: it.engine || "",
        generator: it.generator || "",
        fuelConsumption: it.fuelConsumption || "",
        tankLiters: it.tankLiters || "",
        voltage: it.voltage || "",
        atsAmp: it.atsAmp || "",
        priceExpress: Number(it.priceExpress) || 0,
        priceDirect: Number(it.priceDirect) || 0,
        // Precio Embajador reservado a las rutas autenticadas de Generators.
        currency: it.currency || "USD",
        stockImmediate: Number(it.stockImmediate) || 0,
        stockTransit: Number(it.stockTransit) || 0,
        stockProduction: Number(it.stockProduction) || 0,
        arrivalDate: it.arrivalDate || null,
        availability: {
          immediate: Number(it.stockImmediate) || 0,
          maritime: Number(it.stockTransit) || 0,
          production: Number(it.stockProduction) || 0,
          nextArrival: it.arrivalDate || null,
        },
        available: (Number(it.stockImmediate) || 0) > 0,
        imageUrl: it.imageUrl || null,
        sortOrder: Number(it.sortOrder) || 0,
        updatedAt: it.updatedAt || null,
      }))
      .sort((a, b) => {
        if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
        return a.kvaNumeric - b.kvaNumeric;
      });
    res.json({
      ok: true,
      brand: "BAIFA",
      distributor: {
        name: settings.distributorName || "Copikon Generators",
        phone: settings.contactPhone || "",
        email: settings.contactEmail || "",
        website: settings.website || "",
        address: settings.address || "",
      },
      validFrom: settings.validFrom || null,
      validUntil: settings.validUntil || null,
      listDate: settings.listDate || "2026-08-14",
      notes: settings.notes || "",
      count: published.length,
      items: published,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[public price-list] error:", err);
    res.status(500).json({ ok: false, error: String(err && err.message || err) });
  }
}));

// Settings de la lista de precios BAIFA (singleton)
app.get("/api/generators/price-list-settings", wrap(async (_req, res) => {
  const settings = (await readSingleton("generatorsPriceListSettings")) || {};
  res.json(settings);
}));
app.put("/api/generators/price-list-settings", wrap(async (req, res) => {
  const body = req.body || {};
  if (Object.hasOwn(body, "listDate") && (
    typeof body.listDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.listDate)
    || Number.isNaN(Date.parse(body.listDate))
    || new Date(body.listDate).toISOString().slice(0, 10) !== body.listDate
  )) return res.status(400).json({ ok: false, message: "Seleccione una fecha válida para la lista." });
  const current = (await readSingleton("generatorsPriceListSettings")) || {};
  const settings = { ...current, ...body };
  await writeSingleton("generatorsPriceListSettings", settings);
  res.json({ ...settings, ok: true });
}));

// Endpoint para importar los items del Excel de referencia (una sola vez, o resetear)
app.post("/api/generators/price-list-items/reset", wrap(async (req, res) => {
  try {
    const seed = Array.isArray(req.body?.items) ? req.body.items : [];
    await writeCol("generatorsPriceListItems", seed);
    res.json({ ok: true, count: seed.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err && err.message || err) });
  }
}));

// ─────────────────────────────────────────────────────────────────────────────
// ATC (Atención al Cliente Corporativo) — ChatBot + Tickets + Escalamiento
// Storage keys en kv: atcSessions, atcTickets
// ─────────────────────────────────────────────────────────────────────────────

// Mapa de unidades de negocio → info del bot
const ATC_UNITS = {
  copikon: {
    key: "copikon",
    name: "Copikon Venezuela",
    greeting: "Bienvenido a Copikon Venezuela. Somos su aliado tecnológico integral.",
    tagline: "Distribución de tecnología, cómputo, seguridad y equipos industriales.",
  },
  generators: {
    key: "generators",
    name: "Copikon Generators",
    greeting: "Bienvenido a Copikon Generators. Somos especialistas en plantas eléctricas Baifa.",
    tagline: "Venta, instalación, mantenimiento y alquiler de generadores.",
  },
  logan: {
    key: "logan",
    name: "Logan Unlimited",
    greeting: "Bienvenido a Logan Unlimited. Somos su solución en tecnología visual y CCTV.",
    tagline: "Pantallas LED, CCTV Dahua y proyectos audiovisuales.",
  },
  unplus: {
    key: "unplus",
    name: "Unplus+",
    greeting: "Bienvenido a Unplus+.",
    tagline: "Unidad de negocio Copikon.",
  },
  cpk: {
    key: "cpk",
    name: "CPK Logística",
    greeting: "Bienvenido a CPK Logística. Movemos su carga a nivel nacional.",
    tagline: "Logística nacional, flota interna y aliados de entrega.",
  },
  cargo2bc: {
    key: "cargo2bc",
    name: "2BC Cargo",
    greeting: "Bienvenido a 2BC Cargo. Especialistas en carga internacional.",
    tagline: "Importaciones y logística internacional.",
  },
  copikonusa: {
    key: "copikonusa",
    name: "Copikon USA",
    greeting: "Welcome to Copikon USA / Bienvenido a Copikon USA.",
    tagline: "E-commerce y compras internacionales.",
  },
};

// Menú guío de opciones inicial por unidad
function buildAtcMenu(unitKey) {
  const unit = ATC_UNITS[unitKey];
  if (!unit) return null;
  return {
    unit,
    options: [
      { id: "catalog", label: "Consultar catálogo y precios", icon: "package" },
      { id: "order_status", label: "Estatus de mi cotización o pedido", icon: "clipboard-list" },
      { id: "schedule", label: "Programar visita técnica o cotización", icon: "calendar" },
      { id: "preventa", label: "Información pre-venta", icon: "info" },
      { id: "human", label: "Hablar con un asesor humano", icon: "headphones" },
    ],
  };
}

// POST /api/atc/session/start — crea o retoma una sesión de chat
app.post("/api/atc/session/start", wrap(async (req, res) => {
  const { unitKey, customerName = null, customerPhone = null, customerEmail = null } = req.body || {};
  if (!unitKey || !ATC_UNITS[unitKey]) {
    return res.status(400).json({ ok: false, error: "unitKey requerido y válido" });
  }
  const sessions = await readCol("atcSessions");
  const nextId = sessions.reduce((m, it) => Math.max(m, Number(it?.id) || 0), 0) + 1;
  const now = Date.now();
  const menu = buildAtcMenu(unitKey);
  const session = {
    id: nextId,
    unitKey,
    unitName: menu.unit.name,
    customerName,
    customerPhone,
    customerEmail,
    status: "active",
    createdAt: now,
    updatedAt: now,
    messages: [
      {
        role: "bot",
        at: now,
        text: menu.unit.greeting + " " + menu.unit.tagline + " ¿En qué puedo ayudarle hoy?",
        options: menu.options,
      },
    ],
  };
  sessions.push(session);
  const trimmed = sessions.length > 500 ? sessions.slice(-500) : sessions;
  await writeCol("atcSessions", trimmed);
  res.json({ ok: true, session });
}));

// GET /api/atc/sessions — lista de sesiones (bandeja para agentes)
app.get("/api/atc/sessions", wrap(async (req, res) => {
  const sessions = await readCol("atcSessions");
  const unitKey = req.query.unitKey || null;
  const status = req.query.status || null;
  let filtered = sessions;
  if (unitKey) filtered = filtered.filter(s => s.unitKey === unitKey);
  if (status) filtered = filtered.filter(s => s.status === status);
  res.json({ ok: true, count: filtered.length, sessions: filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)) });
}));

// GET /api/atc/session/:id — detalle de una sesión
app.get("/api/atc/session/:id", wrap(async (req, res) => {
  const sessions = await readCol("atcSessions");
  const session = sessions.find(s => Number(s.id) === Number(req.params.id));
  if (!session) return res.status(404).json({ ok: false, error: "sesión no encontrada" });
  res.json({ ok: true, session });
}));

// Simple respondedor de menú guío (SIN IA por ahora)
function resolveAtcAction(unitKey, actionId, payload = {}) {
  const unit = ATC_UNITS[unitKey];
  if (!unit) return { text: "Unidad no válida.", options: [] };

  switch (actionId) {
    case "catalog":
      return {
        text: `Perfecto. Para consultar catálogo y precios de ${unit.name}, indíqueme qué producto busca. Puede escribir un nombre, marca o SKU. Ejemplo: "planta eléctrica 20 kva", "cámara Dahua", "pantalla LED".`,
        expects: "catalog_query",
        options: [
          { id: "back", label: "← Volver al menú" },
          { id: "human", label: "Hablar con asesor" },
        ],
      };
    case "order_status":
      return {
        text: `Para consultar su cotización o pedido en ${unit.name}, indíqueme el número de cotización, número de pedido, RIF o cédula.`,
        expects: "order_query",
        options: [
          { id: "back", label: "← Volver al menú" },
          { id: "human", label: "Hablar con asesor" },
        ],
      };
    case "schedule":
      return {
        text: `Con gusto le agendamos una visita técnica o cotización de ${unit.name}. Por favor comparta:\n\n1. Su nombre completo\n2. Empresa (si aplica)\n3. Teléfono de contacto\n4. Ciudad / zona\n5. Breve descripción de lo que necesita`,
        expects: "schedule_data",
        options: [
          { id: "back", label: "← Volver al menú" },
          { id: "human", label: "Hablar con asesor" },
        ],
      };
    case "preventa":
      return {
        text: `${unit.name}: ${unit.tagline}\n\n¿Qué le gustaría saber? Puede preguntar sobre productos, servicios, garantías, formas de pago o cobertura geográfica.`,
        expects: "preventa_query",
        options: [
          { id: "back", label: "← Volver al menú" },
          { id: "human", label: "Hablar con asesor" },
        ],
      };
    case "human":
      return {
        text: `Le vamos a conectar con un asesor humano de ${unit.name}. Antes de escalar, comparta por favor su nombre y una breve descripción de lo que necesita.`,
        expects: "escalation_data",
        options: [
          { id: "back", label: "← Volver al menú" },
        ],
      };
    case "back":
      return {
        text: `¿En qué más puedo ayudarle en ${unit.name}?`,
        options: buildAtcMenu(unitKey).options,
      };
    default:
      return {
        text: `No entendí esa opción. Elija una de las siguientes:`,
        options: buildAtcMenu(unitKey).options,
      };
  }
}

// POST /api/atc/session/:id/message — cliente envía mensaje o elige opción
app.post("/api/atc/session/:id/message", wrap(async (req, res) => {
  const sessions = await readCol("atcSessions");
  const idx = sessions.findIndex(s => Number(s.id) === Number(req.params.id));
  if (idx < 0) return res.status(404).json({ ok: false, error: "sesión no encontrada" });

  const session = sessions[idx];
  const { text = "", actionId = null, payload = {} } = req.body || {};
  const now = Date.now();

  // Guardar mensaje del cliente
  const userMsg = {
    role: "user",
    at: now,
    text: text || (actionId ? `[opción] ${actionId}` : ""),
    actionId,
    payload,
  };
  session.messages.push(userMsg);

  // Determinar respuesta
  let botResponse;
  if (actionId) {
    botResponse = resolveAtcAction(session.unitKey, actionId, payload);
  } else {
    // Texto libre — responder con fallback (por ahora, sin IA)
    // Ver qué esperaba el bot
    const lastBotMsg = [...session.messages].reverse().find(m => m.role === "bot");
    const expects = lastBotMsg?.expects;
    botResponse = handleFreeText(session.unitKey, text, expects, session);
  }

  const botMsg = {
    role: "bot",
    at: Date.now(),
    text: botResponse.text,
    options: botResponse.options || [],
    expects: botResponse.expects,
    data: botResponse.data,
  };
  session.messages.push(botMsg);
  session.updatedAt = Date.now();

  // Si se escaló, crear ticket y marcar sesión
  if (botResponse.escalated) {
    session.status = "escalated";
    session.ticketId = botResponse.ticketId;
  }

  sessions[idx] = session;
  await writeCol("atcSessions", sessions);

  res.json({ ok: true, session, botMsg });
}));

// Handler de texto libre (SIN IA — fallback simple con búsqueda en catálogo)
function handleFreeText(unitKey, text, expects, session) {
  const unit = ATC_UNITS[unitKey];
  const q = String(text || "").trim();

  if (!q) {
    return {
      text: "No recibí ningún mensaje. ¿En qué puedo ayudarle?",
      options: buildAtcMenu(unitKey).options,
    };
  }

  // Caso escalamiento: si el bot pidió datos para pasar a humano
  if (expects === "escalation_data") {
    return { text: "En un momento cree su ticket. Presione 'Escalar a asesor' abajo para confirmar.", options: [
      { id: "confirm_escalation", label: "✓ Escalar a asesor" },
      { id: "back", label: "← Volver al menú" },
    ]};
  }

  // Caso preventa / catálogo / búsqueda: por ahora damos una respuesta genérica
  // (cuando conectemos la IA responderá aquí con contexto real)
  return {
    text: `Recibí su mensaje: "${q}".\n\nEsta versión del bot atiende con menú guiado. En breve activaremos la búsqueda inteligente con IA. Mientras tanto, ¿desea que le escale con un asesor humano de ${unit.name}?`,
    options: [
      { id: "human", label: "Sí, hablar con asesor" },
      { id: "back", label: "Volver al menú" },
    ],
  };
}

// POST /api/atc/session/:id/escalate — crear ticket y notificar asesor
app.post("/api/atc/session/:id/escalate", wrap(async (req, res) => {
  const sessions = await readCol("atcSessions");
  const idx = sessions.findIndex(s => Number(s.id) === Number(req.params.id));
  if (idx < 0) return res.status(404).json({ ok: false, error: "sesión no encontrada" });
  const session = sessions[idx];

  const { subject = "Solicitud de asesor", details = "" } = req.body || {};

  // Crear ticket
  const tickets = await readCol("atcTickets");
  const nextTicketId = tickets.reduce((m, it) => Math.max(m, Number(it?.id) || 0), 0) + 1;
  const now = Date.now();
  const ticket = {
    id: nextTicketId,
    sessionId: session.id,
    unitKey: session.unitKey,
    unitName: session.unitName,
    subject,
    details: details || (session.messages.slice(-6).map(m => `[${m.role}] ${m.text}`).join("\n")),
    customerName: session.customerName,
    customerPhone: session.customerPhone,
    customerEmail: session.customerEmail,
    status: "open",
    priority: "normal",
    assignedTo: null,
    createdAt: now,
    updatedAt: now,
  };
  tickets.push(ticket);
  await writeCol("atcTickets", tickets);

  // Marcar sesión como escalada
  session.status = "escalated";
  session.ticketId = ticket.id;
  session.messages.push({
    role: "system",
    at: now,
    text: `✓ Ticket #${ticket.id} creado. Un asesor de ${session.unitName} se pondrá en contacto pronto.`,
  });
  session.updatedAt = now;
  sessions[idx] = session;
  await writeCol("atcSessions", sessions);

  // Notificar a coordinadores de la unidad (CEO + gerentes)
  try {
    const employees = await readCol("employees");
    const targets = employees.filter(e => e && (e.level === "ceo" || e.level === "manager"));
    for (const t of targets) {
      await pushNotification({
        userId: t.id,
        title: `Nuevo ticket ATC #${ticket.id} – ${session.unitName}`,
        message: `${session.customerName || "Cliente"}: ${subject}`,
        type: "info",
        link: `/comercializacion?tab=atc&ticket=${ticket.id}`,
      });
    }
  } catch (e) { console.error("[atc] notif error", e); }

  res.json({ ok: true, ticket, session });
}));

// GET /api/atc/tickets — bandeja de tickets
app.get("/api/atc/tickets", wrap(async (req, res) => {
  const tickets = await readCol("atcTickets");
  const unitKey = req.query.unitKey || null;
  const status = req.query.status || null;
  let filtered = tickets;
  if (unitKey) filtered = filtered.filter(t => t.unitKey === unitKey);
  if (status) filtered = filtered.filter(t => t.status === status);
  res.json({ ok: true, count: filtered.length, tickets: filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)) });
}));

// PATCH /api/atc/tickets/:id — actualizar estado / asignación
app.patch("/api/atc/tickets/:id", wrap(async (req, res) => {
  const tickets = await readCol("atcTickets");
  const idx = tickets.findIndex(t => Number(t.id) === Number(req.params.id));
  if (idx < 0) return res.status(404).json({ ok: false, error: "ticket no encontrado" });
  const t = tickets[idx];
  const { status, priority, assignedTo, resolution } = req.body || {};
  if (status) t.status = status;
  if (priority) t.priority = priority;
  if (assignedTo !== undefined) t.assignedTo = assignedTo;
  if (resolution) t.resolution = resolution;
  t.updatedAt = Date.now();
  tickets[idx] = t;
  await writeCol("atcTickets", tickets);
  res.json({ ok: true, ticket: t });
}));

// GET /api/atc/units — lista de unidades para el widget
app.get("/api/atc/units", wrap(async (_req, res) => {
  res.json({ ok: true, units: Object.values(ATC_UNITS) });
}));

// ─── Módulo Playbooks Comerciales ─────────────────────────────────────
registerPlaybooksRoutes(app, pool, wrap);
registerPricelistsRoutes(app, pool, wrap);
registerPreventaRoutes(app, pool, wrap);
registerShipmentsRoutes(app, pool, wrap);

(async () => {
  try {
    await ensureSchema();
    // One-way credential migration; keeps every user and their existing password
    // valid, while removing plaintext from both credential collections.
    for (const key of ["employees", "salesPartners"]) {
      const users = await readCol(key);
      const protectedUsers = await protectCredentials(users);
      if (JSON.stringify(users) !== JSON.stringify(protectedUsers)) await writeCol(key, protectedUsers);
    }
    console.log("[copikon-server] schema ready");
  } catch (e) {
    console.error("[copikon-server] schema init failed:", e);
    process.exit(1);
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[copikon-server] listening on http://0.0.0.0:${PORT}`);
    soldPark.start();
    applyApprovedWelcomesOnce(pool,odoo).then(()=>verifyWelcomeRelease(pool)).then(ok=>{releaseCheck=ok?"verified":"review"}).catch(()=>{releaseCheck="review";console.error("[posventa] No se completó la verificación de la carga puntual de bienvenidas.")});
    let lastDay="", busy=false;
    setInterval(async()=>{
      const now=new Date(), day=now.toISOString().slice(0,10);
      if(busy||now.getUTCHours()<12||lastDay===day)return;
      busy=true;try{await lockedGeneralScan(true);lastDay=day;}catch{console.error("[collections] daily alert scan pending");}finally{busy=false;}
    },30000).unref();
  });
})();
