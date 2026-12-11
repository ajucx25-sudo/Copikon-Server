import {createHash} from "node:crypto";
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
// Attestations of reviewed originals, not editable order/status overrides. The
// bindings contain no supplier prices or identifiable order lines in source.
export const reviewed=[{scope:"4fc1be5bef5eb5d7d59265b3b5abf73c72238f14c73b6996a0ef6da9aad9ea7b",line:"538e5b3591768144b6f31624ce182b30156359b46ff2f1dae2a2955f1f0bd445",file:"ddca6dc114fdd278e780bc1a1df728d2c848a556"}];
const ref=s=>String(s||"").toUpperCase().match(/\bBFCI[A-Z0-9]+\b/)?.[0],id=v=>v?.[0];
export function applyCommercialEvidence(data,result,files,production,proofs=reviewed){
 for(const o of data.orders){const code=ref(o.partner_ref);if(!code)continue;
 const docs=data.moves.filter(m=>ref(m.ref)===code&&m.move_type==="in_invoice");if(docs.length!==1)continue;
 const m=docs[0],c=o.currency_id?.[1],proof=proofs.find(p=>p.scope===hash([id(o.company_id),id(o.partner_id),o.id,o.name,m.id,m.name,code,c]));if(!proof||m.currency_id?.[1]!==c)continue;
 const lines=data.po.filter(l=>id(l.order_id)===o.id),target=lines.filter(l=>proof.line===hash([/^\[([^\]]+)\]/.exec(l.product_id?.[1]||"")?.[1],l.product_qty,l.price_total,o.amount_total,m.amount_total]));
 if(target.length!==1)continue;
 const l=target[0],q=l.product_qty-l.qty_received;if(!Number.isFinite(q)||q<=0||q>l.product_qty)continue;
 const related=data.bills.filter(b=>id(b.product_id)===id(l.product_id)&&(id(b.purchase_line_id)===l.id||id(b.move_id)===m.id||(!id(b.purchase_line_id)&&data.moves.some(x=>x.id===id(b.move_id)&&(ref(x.ref)===code||String(x.invoice_origin||"").split(/[,;]/).map(s=>s.trim()).includes(o.name))))));
 if(l.qty_invoiced!==0||related.length)continue; // Native invoice flow takes precedence.
 const review=o.name+" · "+l.product_id[1];
 if(production){const r=result.rows.find(x=>x.orderId===o.id);if(r){r.lines=r.lines.filter(x=>x.id!==l.id);r.value=r.lines.reduce((a,x)=>a+x.value,0);if(!r.lines.length)result.rows=result.rows.filter(x=>x!==r)}}
 if(!files.some(f=>f.checksum===proof.file&&f.mimetype==="application/pdf"&&(f.res_model==="purchase.order"&&f.res_id===o.id||f.res_model==="account.move"&&f.res_id===m.id||f.orderLinks?.includes(o.id)))||result.review.some(x=>x===review||x===m.name)||data.moves.some(x=>id(x.reversed_entry_id)===m.id)||o.amount_total!==m.amount_total+l.price_total){if(!result.review.includes(review))result.review.push(review);(result.heldLines??=[]).push({orderId:o.id,id:l.id});continue}
 if(production)continue;
 let r=result.rows.find(x=>x.orderId===o.id&&x.invoiceId===m.id);if(!r){r={order:o.name,orderId:o.id,invoiceId:m.id,invoice:m.name,currency:c,invoiceTotal:m.amount_total,value:0,lines:[]};result.rows.push(r)}
 const value=l.price_total*q/l.product_qty;r.lines.push({id:l.id,product:l.product_id[1],unit:l.product_uom[1],qty:q,value,basis:"supplier-original"});r.value+=value;r.postedTotal=m.amount_total;r.invoiceTotal=o.amount_total;r.commercialRef=code;
 }return result;
}
