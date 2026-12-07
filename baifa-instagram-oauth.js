import {randomBytes,createHash,createCipheriv} from "node:crypto";
const root="https://copikon-server-y5v5.onrender.com",base="/integrations/instagram/baifa";
export const callback=base+"/callback", redirectUri=root+callback;
const configId="1165513013139045",cookie="__Host-baifa-ig-browser",graph="https://graph.facebook.com/v27.0";
export const oauthSchema=`CREATE TABLE IF NOT EXISTS baifa_ig_oauth_grant (
 account_id text PRIMARY KEY, config_id text NOT NULL, encrypted_token text NOT NULL,
 expires_at timestamptz, authorized_at timestamptz NOT NULL DEFAULT now())`;
const nonce=()=>randomBytes(32).toString("base64url"),hash=s=>createHash("sha256").update(s).digest("hex");
const valid=s=>typeof s==="string"&&/^[A-Za-z0-9_-]{43}$/.test(s);
const opts={secure:true,httpOnly:true,sameSite:"lax",path:"/"};
function seal(value,key,account){
 const iv=randomBytes(12),c=createCipheriv("aes-256-gcm",Buffer.from(key,"hex"),iv);
 c.setAAD(Buffer.from(configId+":"+account));
 const encrypted=Buffer.concat([c.update(value,"utf8"),c.final()]);
 return [iv,c.getAuthTag(),encrypted].map(b=>b.toString("base64url")).join(".");
}
export function registerIgOAuth(app,{pool,authenticate,env=process.env,call=fetch,now=Date.now}){
 // Short-lived only: server restart or instance change fails closed; restart from Copikon.
 const entries=new Map();
 function issue(kind,data,ttl){const n=nonce();for(const [k,v] of entries)if(v.until<=now())entries.delete(k);
  if(entries.size>=128)throw Error();entries.set(hash(n),{kind,...data,until:now()+ttl});return n;}
 function take(kind,n,browser){if(!valid(n))return null;const k=hash(n),v=entries.get(k);
  if(!v||v.kind!==kind||v.until<=now()||(kind==="state"&&(!valid(browser)||hash(browser)!==v.binding)))return null;entries.delete(k);return v;}
 const ready=()=>/^\d{1,32}$/.test(env.BAIFA_IG_APP_ID||"")&&/^\d{1,40}$/.test(env.BAIFA_IG_ACCOUNT_ID||"")&&!!env.BAIFA_IG_APP_SECRET&&/^[0-9a-f]{64}$/i.test(env.BAIFA_IG_TOKEN_KEY||"");
 const guard=(req,res,next)=>{res.set({"Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; frame-ancestors 'none'"});next();};
 app.post("/api/generators/baifa-instagram/oauth/start",guard,async(req,res)=>{
  try{const u=await authenticate(req);if(!u)return res.sendStatus(401);
   if(u.level!=="ceo"||u.isPartner||u.isExternal||u.isExternalProvider||u.providerId!=null)return res.sendStatus(403);
   if(!ready())return res.status(503).json({message:"Falta la configuración segura de Instagram en el servidor."});
   return res.json({url:root+base+"/authorize?ticket="+issue("ticket",{},60000)});
  }catch{return res.sendStatus(503);}
 });
 app.get(base+"/authorize",guard,(req,res)=>{
  if(req.method!=="GET"||!take("ticket",req.query.ticket))return res.status(400).send("Inicia la autorización desde Copikon.");
  try{if(!ready())return res.sendStatus(503);const browser=nonce(),state=issue("state",{binding:hash(browser)},600000);
   res.cookie(cookie,browser,{...opts,maxAge:600000});
   const url=new URL("https://www.facebook.com/dialog/oauth");url.search=new URLSearchParams({client_id:env.BAIFA_IG_APP_ID,config_id:configId,redirect_uri:redirectUri,response_type:"code",display:"popup",prompt:"login",state}).toString();
   return res.redirect(303,url.href);
  }catch{return res.sendStatus(503);}
 });
 app.get(callback,guard,async(req,res)=>{
  const q=req.query;res.type("text/plain");
  if(!Object.keys(q).length)return res.send("Retorno de Instagram de Copikon BAIFA disponible. Esta visita no autoriza ni conecta una cuenta.");
  const browser=(req.headers.cookie||"").split(/;\s*/).find(x=>x.startsWith(cookie+"="))?.slice(cookie.length+1);
  if(req.method!=="GET"||!take("state",q.state,browser))return res.status(400).send("Autorización no iniciada en este navegador, vencida o ya utilizada.");
  res.clearCookie(cookie,opts);
  if(q.error)return res.status(400).send("Autorización cancelada o rechazada. No se conectó ninguna cuenta.");
  if(typeof q.code!=="string"||!q.code||q.code.length>4096)return res.status(400).send("Falta un código de autorización válido.");
  try{if(!ready())return res.sendStatus(503);
   async function read(url,options={}){const r=await call(url,{...options,redirect:"error",signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error();return r.json();}
   const params=new URLSearchParams({client_id:env.BAIFA_IG_APP_ID,client_secret:env.BAIFA_IG_APP_SECRET,redirect_uri:redirectUri,code:q.code});
   const t=await read(graph+"/oauth/access_token",{method:"POST",body:params});if(typeof t.access_token!=="string"||!t.access_token||t.access_token.length>16384)throw Error();
   const auth={headers:{Authorization:"Bearer "+t.access_token}};
   const assets=await read(graph+"/me/assigned_instagram_accounts?fields=id&limit=2",auth);
   const account=assets.data?.[0]?.id;
   if(assets.data?.length!==1||assets.paging?.next||account!==env.BAIFA_IG_ACCOUNT_ID)return res.status(403).send("Autoriza únicamente la cuenta de BAIFA.");
   const ig=await read(graph+"/"+account+"?fields=id,username",auth);
   if(ig.id!==account||ig.username?.toLowerCase()!=="baifapower.ve")return res.status(403).send("La cuenta autorizada no es la de BAIFA.");
   const expires=Number(t.expires_in)>0?new Date(now()+Number(t.expires_in)*1000):null;
   await pool.query(`INSERT INTO baifa_ig_oauth_grant(account_id,config_id,encrypted_token,expires_at) VALUES($1,$2,$3,$4)
    ON CONFLICT(account_id) DO UPDATE SET config_id=excluded.config_id,encrypted_token=excluded.encrypted_token,expires_at=excluded.expires_at,authorized_at=now()`,
    [account,configId,seal(t.access_token,env.BAIFA_IG_TOKEN_KEY,account),expires]);
   return res.send("Cuenta @baifapower.ve autorizada en Copikon. La recepción de mensajes se verifica por separado.");
  }catch{return res.status(502).send("No se pudo completar o guardar la autorización. Inicia de nuevo desde Copikon.");}
 });
}
