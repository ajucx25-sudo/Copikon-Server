import express from "express";
import {createHmac,timingSafeEqual} from "node:crypto";
import {manageLeads} from "./lead-access.js";
const hook="/integrations/instagram/baifa/events";
export const schemaIG=`CREATE TABLE IF NOT EXISTS baifa_ig_inquiries (
 account_id text NOT NULL, sender_id text NOT NULL, mid text NOT NULL, at_ms bigint NOT NULL,
 excerpt text NOT NULL, kva numeric, city text, PRIMARY KEY(account_id,sender_id));
 CREATE TABLE IF NOT EXISTS baifa_ig_removed (account_id text NOT NULL, mid text NOT NULL, removed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(account_id,mid))`;
const retention=90*86400000;
export function expireIG(pool){return pool.query("DELETE FROM baifa_ig_inquiries WHERE at_ms < $1",[Date.now()-retention]).then(()=>pool.query("DELETE FROM baifa_ig_removed WHERE removed_at < now() - interval '90 days'"));}
const norm=s=>s.normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
export function classify(text){
 if(typeof text!=="string")return null;
 const t=norm(text.slice(0,2000));
 if(/\b(?:vendo|vendemos|ofrecemos|alquil\w*|repar\w*|repuest\w*|mantenimiento|colaboracion|publicidad|empleo)\b/.test(t)||/\bno (?:necesito|quiero|busco|me interesa)\b/.test(t))return null;
 if(!/\b(?:precio[s]?|cotiz\w*|presupuesto|disponib\w*|cuanto (?:cuesta|sale)|busco|necesit\w*|comprar|interesad[oa])\b/.test(t))return null;
 const power=t.replace(/(\d)[ \u00a0](?=\d{3}\b)/g,"$1"),matches=[...power.matchAll(/(\d+(?:[.,]\d+)*)(?:\s*(?:[-–—]|a|hasta|y)\s*(\d+(?:[.,]\d+)*))?\s*k\s*v\s*a\b/g)];
 const vals=matches.flatMap(m=>[m[1],m[2]].filter(Boolean).map(v=>Number(/^\d{1,3}(?:[.,]\d{3})+$/.test(v)?v.replace(/[.,]/g,""):v.replace(",","."))));
 if(vals.length&&!vals.some(v=>v>=20&&v<=2500)&&!(vals.length>1&&Math.min(...vals)<20&&Math.max(...vals)>2500))return null;
 const n=vals.length===1?vals[0]:null;
 if(!vals.length&&!/\b(?:planta electrica|generador(?:a|es)?|grupo electrogeno)\b/.test(t))return null;
 const city=t.match(/\b(barquisimeto|maracaibo|caracas|maracay|valencia|acarigua|barinas|maturin|puerto ordaz|barcelona|merida|san cristobal)\b/)?.[0]??null;
 return {excerpt:text.trim().slice(0,360),kva:n,city};
}
export function inquiries(body,account){
 const result=[];if(body?.object!=="instagram"||!Array.isArray(body.entry))return result;
 for(const entry of body.entry){if(entry?.id!==account||!Array.isArray(entry.messaging))continue;
 for(const e of entry.messaging){const m=e?.message,who=e?.sender?.id;
 if(e?.recipient?.id!==account||who===account||!(/^\d{1,40}$/).test(who??"")||m?.is_echo||typeof m?.mid!=="string"||!m.mid||m.mid.length>512||!Number.isSafeInteger(e.timestamp)||e.timestamp<=0)continue;
 if(m.is_deleted){result.push({removed:true,mid:m.mid,sender:who});continue;}
 if(e.timestamp<Date.now()-retention||e.timestamp>Date.now()+300000)continue;
 const row=classify(m.text);if(row)result.push({...row,sender:who,mid:m.mid,ts:e.timestamp});}}
 return result;
}
export function registerIG(app,{pool,authenticate,env=process.env}){
 const enabled=()=>!!(env.BAIFA_IG_ACCOUNT_ID&&env.BAIFA_IG_APP_SECRET&&env.BAIFA_IG_VERIFY_TOKEN);
 app.get(hook,(req,res)=>{if(!enabled())return res.sendStatus(404);
 const q=req.query;return q["hub.mode"]==="subscribe"&&q["hub.verify_token"]===env.BAIFA_IG_VERIFY_TOKEN&&typeof q["hub.challenge"]==="string"?res.type("text").send(q["hub.challenge"]):res.sendStatus(403);});
 app.post(hook,express.raw({type:"application/json",limit:"256kb",inflate:false}),async(req,res)=>{
 if(!enabled())return res.sendStatus(404);const sig=req.get("x-hub-signature-256")||"";
 if(!Buffer.isBuffer(req.body)||!/^sha256=[0-9a-f]{64}$/.test(sig)||!timingSafeEqual(createHmac("sha256",env.BAIFA_IG_APP_SECRET).update(req.body).digest(),Buffer.from(sig.slice(7),"hex")))return res.sendStatus(403);
 let body;try{body=JSON.parse(req.body.toString("utf8"));}catch{return res.sendStatus(400);}
 try{for(const r of inquiries(body,env.BAIFA_IG_ACCOUNT_ID)){if(r.removed){await pool.query(`WITH tomb AS (INSERT INTO baifa_ig_removed(account_id,mid) VALUES ($1,$2) ON CONFLICT DO NOTHING) DELETE FROM baifa_ig_inquiries WHERE account_id=$1 AND mid=$2`,[env.BAIFA_IG_ACCOUNT_ID,r.mid]);continue;}
 await pool.query(`INSERT INTO baifa_ig_inquiries(account_id,sender_id,mid,at_ms,excerpt,kva,city) SELECT $1,$2,$3,$4,$5,$6,$7 WHERE NOT EXISTS (SELECT 1 FROM baifa_ig_removed WHERE account_id=$1 AND mid=$3)
 ON CONFLICT(account_id,sender_id) DO UPDATE SET mid=excluded.mid,at_ms=excluded.at_ms,excerpt=excluded.excerpt,kva=excluded.kva,city=excluded.city WHERE baifa_ig_inquiries.at_ms<excluded.at_ms`,
 [env.BAIFA_IG_ACCOUNT_ID,r.sender,r.mid,r.ts,r.excerpt,r.kva,r.city]);}return res.sendStatus(200);}catch{return res.sendStatus(503);}
 });
 app.get("/api/generators/baifa-instagram/inquiries",async(req,res)=>{res.set("Cache-Control","private, no-store");
 try{const u=await authenticate(req);if(!u)return res.sendStatus(401);if(u.isExternal||u.isExternalProvider||u.providerId!=null||!manageLeads(u))return res.sendStatus(403);
 if(!enabled())return res.json({configured:false,rows:[]});
 const {rows}=await pool.query("SELECT right(sender_id,6) AS sender_id,at_ms,excerpt,kva,city FROM baifa_ig_inquiries i WHERE account_id=$1 AND at_ms >= $2 AND NOT EXISTS (SELECT 1 FROM baifa_ig_removed d WHERE d.account_id=i.account_id AND d.mid=i.mid) ORDER BY at_ms DESC LIMIT 100",[env.BAIFA_IG_ACCOUNT_ID,Date.now()-retention]);
 return res.json({configured:true,rows});}catch{return res.sendStatus(503);}
 });
}
