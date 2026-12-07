import test from "node:test";import assert from "node:assert/strict";import express from "express";
import {redirectUri,callback,registerIgOAuth} from "./baifa-instagram-oauth.js";import {randomBytes} from "node:crypto";
test("BAIFA: inicio exclusivo, retorno ligado al navegador, activo único, grant cifrado y sin replay",async()=>{
 let user=null,clock=1000,name="baifapower.ve",calls=0,assets=[{id:"123"}];const writes=[];
 const env={BAIFA_IG_APP_ID:"1234567",BAIFA_IG_ACCOUNT_ID:"123",BAIFA_IG_APP_SECRET:"unit-test",BAIFA_IG_TOKEN_KEY:randomBytes(32).toString("hex")};
 const app=express();registerIgOAuth(app,{env,authenticate:async()=>user,now:()=>clock,pool:{query:async(...a)=>writes.push(a)},call:async(url,options)=>{
  const u=new URL(url);assert.equal(u.origin,"https://graph.facebook.com");calls++;
  if(u.pathname.endsWith("/access_token")){assert.equal(options.method,"POST");assert(!u.search);assert.equal(options.body.get("redirect_uri"),redirectUri);return Response.json({access_token:"test-access-token-only",expires_in:123});}
  assert.equal(options.headers.Authorization,"Bearer test-access-token-only");return Response.json(u.pathname.endsWith("/assigned_instagram_accounts")?{data:assets}:{id:"123",username:name});
 }});
 const s=app.listen(0,"127.0.0.1");await new Promise(r=>s.once("listening",r));const root="http://127.0.0.1:"+s.address().port;
 const get=(p,o={})=>fetch(root+p,{redirect:"manual",...o});const start=()=>get("/api/generators/baifa-instagram/oauth/start",{method:"POST"});
 async function authorize(){const t=new URL((await (await start()).json()).url),r=await get(t.pathname+t.search);assert.equal(r.status,303);assert.equal((await get(t.pathname+t.search)).status,400);
  const u=new URL(r.headers.get("location"));assert.equal(u.hostname,"www.facebook.com");assert.equal(u.searchParams.get("redirect_uri"),redirectUri);const c=r.headers.get("set-cookie");assert.match(c,/HttpOnly/);assert.match(c,/Secure/);return {p:callback+"?code=test-code&state="+u.searchParams.get("state"),headers:{cookie:c.split(";")[0]}};}
 try{assert.equal((await get(callback)).status,200);assert.equal((await get(callback+"?code=test-code")).status,400);
  assert.equal((await start()).status,401);user={level:"ceo",isExternal:true};assert.equal((await start()).status,403);user={level:"coordinador",username:"admin"};assert.equal((await start()).status,403);user={level:"ceo"};
  const bad=await authorize();assert.equal((await get(bad.p)).status,400);assert.equal(calls,0);name="otro";
  assert.equal((await get(bad.p,{headers:bad.headers})).status,403);assert.equal(writes.length,0);name="baifapower.ve";
  const multi=await authorize();assets.push({id:"124"});assert.equal((await get(multi.p,{headers:multi.headers})).status,403);assets.pop();
  const deny=await authorize();assert.equal((await get(deny.p+"&error=access_denied",{headers:deny.headers})).status,400);
  const old=await authorize();clock+=600001;assert.equal((await get(old.p,{headers:old.headers})).status,400);
  const ok=await authorize();const r=await get(ok.p,{headers:ok.headers});assert.equal(r.status,200);assert.equal(r.headers.get("referrer-policy"),"no-referrer");assert(!(await r.text()).includes("test-access"));assert.equal(writes.length,1);assert(!JSON.stringify(writes).includes("test-access"));assert.equal(writes[0][1][0],"123");assert.equal((await get(ok.p,{headers:ok.headers})).status,400);
  delete env.BAIFA_IG_TOKEN_KEY;assert.equal((await start()).status,503);
 }finally{s.closeAllConnections();s.close();}
});
