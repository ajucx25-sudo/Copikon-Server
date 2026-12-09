import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { isClientMutation, isClientResource } from "./client-edit-access.js";
import { isPricelistClientMutation } from "./client-collection-transactions.js";
import { isEquipmentMutation, isPosventaEquipmentPath } from "./equipment-edit-access.js";
import { isBaifaSyncPath } from "./baifa-client-sync.js";
import {isEquipmentResource, isEquipmentDocumentResource} from "./equipment-reference-access.js";
import {isInventoryPath} from "./generators-inventory.js";
import {isLocationContactPath} from "./posventa-location-contact.js";

const hash = value => createHash("sha256").update(String(value)).digest("hex");
const derive = promisify(scrypt);
const PASSWORD_RE = /^\$copikon-scrypt\$([a-f0-9]{32})\$([a-f0-9]{128})$/;
export async function hashPassword(password) {
  if (typeof password !== "string" || !password || PASSWORD_RE.test(password)) return password;
  const salt = randomBytes(16).toString("hex");
  const digest = await derive(password, salt, 64);
  return `$copikon-scrypt$${salt}$${digest.toString("hex")}`;
}
export async function verifyPassword(password, stored) {
  if (typeof password !== "string" || !password || typeof stored !== "string" || !stored) return false;
  const match = stored.match(PASSWORD_RE);
  if (!match) return false; // Startup migrates legacy passwords before accepting traffic.
  const actual = await derive(password, match[1], 64);
  return timingSafeEqual(actual, Buffer.from(match[2], "hex"));
}
export async function protectCredentials(users) {
  const protectedUsers = [];
  for (const user of users) {
    protectedUsers.push(user?.password ? { ...user, password: await hashPassword(user.password) } : user);
  }
  return protectedUsers;
}
export const credentialDigest = user => hash(user.password ?? "");
export function safeUser(user) {
  if (!user) return user;
  const { password, passwordHash, ...safe } = user;
  return safe;
}
export function permissionList(value) {
  if (Array.isArray(value)) return value;
  try { const parsed = JSON.parse(value || "[]"); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}
export const isAdministrator = user => user?.level === "ceo" || user?.username === "admin";
export function canAccessPath(user, path, method) {
  if(/^\/api\/generators\/posventa\/equipment\/welcomes(?:\/|$)/i.test(path)){
    const allowed=!!user&&!user.isPartner&&!user.isExternal&&!user.isExternalProvider&&user.providerId==null&&!["partner_externo","tecnico_externo"].includes(user.level)&&(isAdministrator(user)||permissionList(user.moduleAccess).includes("generators-posventa")||user.level==="coordinador");
    return allowed&&(method==="GET"&&/\/welcomes\/?$/i.test(path)||method==="POST"&&/\/welcomes\/[0-9a-f]{64}\/(claim|release|done)\/?$/i.test(path));
  }
  if(isLocationContactPath(path))return method==="PATCH" && !!user && !user.isPartner && user.level!=="partner_externo" &&
    (isAdministrator(user)||user.level==="coordinador"||permissionList(user.moduleAccess).includes("generators-posventa"));
  if(path==="/api/generators/inventory/product-sheet"&&method==="PATCH")return !!user&&!user.isPartner&&user.level!=="partner_externo"&&isAdministrator(user);
  if ((/^\/api\/generators\/seller-catalog\/?$/.test(path)||isInventoryPath(path)) &&
      (!user||user.isExternal||user.isExternalProvider||user.providerId!=null||user.level==="tecnico_externo")) return false;
  if (/^\/api\/generators\/seller-catalog\/?$/.test(path)) return !!user && ["GET","HEAD"].includes(method) &&
    !user.isPartner && user.level!=="partner_externo" && (isAdministrator(user) ||
    permissionList(user.moduleAccess).some(m=>["generators-inventario","generators-ventas"].includes(m)));
  if (isInventoryPath(path)) {
    if (/^\/api\/generators\/inventory\/product-flow\/?$/i.test(path) && permissionList(user?.moduleAccess).includes("generators-compras"))
      return ["GET","HEAD"].includes(method) && !user.isPartner && user.level !== "partner_externo";
    return ["GET","HEAD"].includes(method) && !user?.isPartner && user?.level !== "partner_externo" &&
      (isAdministrator(user) || permissionList(user?.moduleAccess).includes("generators-inventario"));
  }
  if ((isEquipmentResource(path) && ["GET","HEAD"].includes(method)) || isEquipmentDocumentResource(path)) {
    return !user?.isPartner && user?.level !== "partner_externo" &&
      (isAdministrator(user) || user?.level === "coordinador" || permissionList(user?.moduleAccess).some(m =>
        ["generators-ventas","generators-tecnico","generators-mantenimiento","generators-posventa","generators-alquiler"].includes(m)));
  }
  if (isBaifaSyncPath(path)) {
    return !user?.isPartner && user?.level !== "partner_externo" && isAdministrator(user);
  }
  if (isClientResource(path) && ["GET","POST"].includes(method)) {
    if (user?.isPartner || user?.level === "partner_externo") return false;
    return isAdministrator(user) || user?.level === "coordinador" || permissionList(user?.moduleAccess).some(m =>
      ["generators-ventas","generators-tecnico","generators-mantenimiento","generators-posventa","generators-alquiler"].includes(m));
  }
  if (/^\/api\/erp\/client-equipment(?:\/|$)/i.test(path) && method === "POST") {
    return canAccessPath(user,path,"PATCH");
  }
  if (isPosventaEquipmentPath(path)) {
    if (/\/sync-from-clients\/?$/i.test(path) && (method!=="POST"||!user||user.isExternal||user.isExternalProvider||user.providerId!=null||user.level==="tecnico_externo"))return false;
    return !user?.isPartner && user?.level !== "partner_externo" && (isAdministrator(user) || user?.level === "coordinador");
  }
  if (isEquipmentMutation(path, method)) {
    // Existing technical/sales maintenance workflows retain their module access;
    // the focused Posventa editor above is restricted to management.
    return !user?.isPartner && user?.level !== "partner_externo" &&
      (isAdministrator(user) || user?.level === "coordinador" || permissionList(user?.moduleAccess).some(m =>
        ["generators-tecnico","generators-mantenimiento","generators-ventas","generators-alquiler","generators-posventa"].includes(m)));
  }
  if (isClientMutation(path, method) || isPricelistClientMutation(path, method)) {
    if (user?.isPartner || user?.level === "partner_externo") return false;
    return isAdministrator(user) || user?.level === "coordinador";
  }
  if (/^\/api\/erp\/pre-leads(?:\/|$)/.test(path)) {
    if (user?.isPartner || user?.level === "partner_externo") return false;
    return isAdministrator(user) || permissionList(user?.moduleAccess).some(m => ["generators-ventas", "generators-tecnico"].includes(m));
  }
  if (isAdministrator(user)) return true;
  const modules = permissionList(user?.moduleAccess);
  if (/^\/api\/(?:admin\/(?:users|sales-partners|providers|technical-providers)|sync)(?:\/|$)/.test(path)) return false;
  if (/^\/api\/sales-partners(?:\/|$)/.test(path)) return method === "GET" && !user.isPartner;
  if (/^\/api\/employees(?:\/|$)/.test(path)) {
    return method === "GET" && !user.isPartner;
  }
  if (/^\/api\/logistica(?:\/|$)/.test(path)) return modules.some(m => m.startsWith("logistica-"));
  if (/^\/api\/generators\/price-list-/.test(path)) return modules.includes("generators-ventas");
  return true; // Other routes retain their own existing object/role policy.
}

export function createSessions(pool, readCol, buildPartnerUser) {
  async function issue(user, partner = false) {
    const token = `srv-${partner ? "p" : ""}${user.id}-${randomBytes(32).toString("hex")}`;
    await pool.query(
      "INSERT INTO secure_sessions (token_hash, subject, credential_digest, expires_at) VALUES ($1,$2,$3,$4)",
      [hash(token), `${partner ? "p" : "e"}:${user.id}`, credentialDigest(user), Date.now() + 12 * 60 * 60 * 1000],
    );
    return token;
  }
  async function authenticate(req) {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!/^srv-(?:p)?\d+-[a-f0-9]{64}$/.test(token)) return null;
    const result = await pool.query("SELECT subject, credential_digest, expires_at FROM secure_sessions WHERE token_hash=$1", [hash(token)]);
    const session = result.rows[0];
    if (!session || Number(session.expires_at) <= Date.now()) return null;
    const [kind, id] = session.subject.split(":");
    const users = await readCol(kind === "p" ? "salesPartners" : "employees");
    const user = users.find(u => String(u.id) === id);
    if (!user || ["inactive", "disabled", "inactivo"].includes(user.status) ||
        user.canLogin === false || user.canLogin === 0 || user.canLogin === "false" ||
        credentialDigest(user) !== session.credential_digest) return null;
    return kind === "p" ? buildPartnerUser(user) : safeUser(user);
  }
  async function revoke(req) {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    await pool.query("DELETE FROM secure_sessions WHERE token_hash=$1", [hash(token)]);
  }
  return { issue, authenticate, revoke };
}
