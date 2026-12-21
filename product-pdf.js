import {PDFDocument} from "pdf-lib";
import {randomUUID} from "node:crypto";
const bad=message=>{throw Object.assign(Error(message),{status:400})};
export async function validateSheet(raw){
  if(typeof raw!=="string"||raw.length>13981016)bad("Adjunta un PDF de hasta 10 MB.");
  const b=Buffer.from(raw,"base64");
  if(b.length>10485760||b.toString("base64")!==raw||b.toString("ascii",0,5)!=="%PDF-"||!b.subarray(-1024).includes("%%EOF"))bad("El archivo no es un PDF válido de hasta 10 MB.");
  try{
    const pdf=await PDFDocument.load(b,{updateMetadata:false});
    if(!pdf.getPageCount()||pdf.isEncrypted)throw Error();
  }catch{bad("Usa un PDF legible y sin contraseña.");}
}
export function sheetVersion(p){
  if(typeof p?.sheetPdfVersion==="string"&&/^[a-f0-9-]{36}$/.test(p.sheetPdfVersion))return p.sheetPdfVersion;
  return typeof p?.datasheetUrl==="string"?p.datasheetUrl.match(/^\/api\/product-media\/(pm-[\w-]+)\/download$/)?.[1]:undefined;
}
export async function storeSheet(c,sku,p,dataBase64){
  const version=randomUUID();
  await c.query("INSERT INTO kv (key,value,updated_at) VALUES ($1,$2::jsonb,$3) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=EXCLUDED.updated_at",
    ["generator-sheet:"+sku,JSON.stringify({version,dataBase64}),Date.now()]);
  p.sheetPdfVersion=version;
}
export async function sendSheet(pool,res,sku,version,requested){
  if(!version||version!==requested)return res.sendStatus(404);
  const legacy=version.startsWith("pm-");
  const {rows}=await pool.query("SELECT value FROM kv WHERE key=$1",[legacy?"product-media:"+version:"generator-sheet:"+sku]);
  const data=rows[0]?.value;
  if(!data||(legacy?data.kind!=="datasheet":data.version!==version))return res.sendStatus(404);
  const b=Buffer.from(data.dataBase64,"base64");
  if(!b.subarray(0,5).equals(Buffer.from("%PDF-")))return res.sendStatus(415);
  res.set({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff","Content-Disposition":'inline; filename="Ficha-'+sku.replace(/[^\w.-]/g,"_")+'.pdf"'});
  return res.type("application/pdf").send(b);
}
