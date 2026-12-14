// Used in both the server and the quote editor. Product metadata comes from the catalog.
export function kvaBand(products) {
  if(!products.length)return null;
  const bands=products.map(p=>{
    const text=String(p.kva??"").trim()||String(p.kvaNumeric??"").trim()||String(p.name||"");
    const normalized=text.replace(/(\d)[.,](\d{3})(?=\s*kva\b)/gi,"$1$2");
    const ratings=[...normalized.matchAll(/(\d+(?:[.,]\d+)?)\s*kva\b/gi)];
    const standby=ratings.length===2&&/1250\s*kva\s*standby\s*\/\s*1125\s*kva\s*prime/i.test(normalized);
    const values=standby?[1250]:/^\d+(?:[.,]\d+)?$/.test(text)?[Number(text.replace(",","."))]:
      ratings.map(m=>Number(m[1].replace(",",".")));
    if(new Set(values).size!==1||/[\d]\s*[-/]\s*\d+\s*kva/i.test(text))return 0;
    const n=values[0];return n>=20&&n<=100?50:n>=125&&n<=375?40:n>=435?30:0;
  });
  return bands[0]&&bands.every(b=>b===bands[0])?{pct:bands[0],count:countForBand(bands[0]),annualRate:rateForBand(bands[0])}:null;
}
export function countForBand(pct){return ({50:3,40:4,30:5})[Number(pct)]??null;}
export function rateForBand(pct){return ({50:36,40:24,30:12})[Number(pct)]??null;}
export function downCents(totalCents,pct){return Math.round(totalCents*Math.round(Number(pct)*100)/10000);}
const standardServices=new Set(["Instalación eléctrica","Base de concreto","Tanque diésel","Transporte","Izaje"]);
export function quotedBand(items,products,rows){
  const models=[];
  for(const i of items){
    if(i.productId==null&&i.serviceItem===true&&standardServices.has(i.concepto))continue;
    const norm=v=>String(v??"").trim().replace(/\s+/g," ").replace(/\s+\)/g,")").toUpperCase();
    if(i.productId==null)return null;
    const found=products.filter(p=>String(p.id)===String(i.productId));
    if(found.length!==1)return null;
    const local=found[0],code=norm(local.code||local.sku);
    if(!code||products.filter(p=>norm(p.code||p.sku)===code).length!==1)return null;
    const matched=rows.filter(row=>norm(row.code)===code);
    if(matched.length>1)return null;
    const remote=norm(matched[0]?.financeName),name=norm(local.name);
    const concept=norm(i.concepto);
    const corresponds=t=>t&&concept===norm(t+" ("+code+")");
    if(!corresponds(name)&&!corresponds(remote))return null;
    const generator=t=>/generador|grupo electr[oó]geno|genset/i.test(t)&&!/^(?:REPUESTO|SERVICIO|FILTRO|ACCESORIO|MANTENIMIENTO)\b/i.test(t);
    const baifa=generator(name)&&/\bBAIFA\b/i.test(name+" "+norm(local.brand));
    const official=remote&&(/^TRPE/i.test(code)||(generator(remote)&&/\bBAIFA\b/i.test(remote+" "+norm(local.brand))));
    if(!official&&!baifa)return null;
    const localBand=kvaBand([{name}]),remoteBand=kvaBand([{name:remote}]);
    if(remote&&/\d\s*kva\b/i.test(remote)&&!remoteBand)return null;
    if(name&&/\d\s*kva\b/i.test(name)&&!localBand)return null;
    if(remoteBand&&localBand&&localBand.pct!==remoteBand.pct)return null;
    if(!remoteBand&&!baifa)return null;
    models.push({name:remoteBand?remote:name});
  }
  return kvaBand(models);
}
