// Only expose an unambiguous commercial invoice number, never free-form references.
export function supplierInvoice(move){
 if(move?.move_type!=="in_invoice"||move.state!=="posted"||move.company_id?.[0]!==12||move.partner_id?.[0]!==202455||typeof move.ref!=="string")return null;
 const ref=move.ref.toUpperCase();
 const codes=new Set([...ref.matchAll(/\bBFCI[A-Z0-9]*\d[A-Z0-9]*(?:[-/][A-Z0-9]+)*\b/g)].map(m=>m[0]));
 for(const m of ref.matchAll(/\b(?:COMMERCIAL\s+)?INVOICE\s*(?:NO\.?|NUMBER|N[°º])?\s*[:#.-]*\s*([A-Z0-9]+(?:[-/][A-Z0-9]+)*)/g)){
  if(/\d/.test(m[1])&&!/^PI/.test(m[1]))codes.add(m[1]);
 }
 const [code]=codes;
 return codes.size===1&&code.length<=64&&code!==move.name?code:null;
}
