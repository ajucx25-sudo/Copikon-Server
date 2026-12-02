// Read-only allocation for a single verified purchase line. Inputs are in the
// same product UoM; the caller must establish company, product and document links.
// Never infer the payment status, physical stock or a purchase link from a SKU.
export function allocateInventoryPurchase({state,ordered,received,billedNet}) {
  if (["draft","sent","to approve","cancel"].includes(state)) return {included:false};
  if (!["purchase","done"].includes(state) ||
      ![ordered,received,billedNet].every(n=>typeof n==="number"&&Number.isFinite(n)&&n>=0) ||
      received>ordered || billedNet>ordered) return {included:true,transit:null,production:null};
  const transit=Math.max(0,billedNet-received);
  // A locked/closed PO does not establish that its unbilled balance is still
  // being made. Preserve verified billed-not-received, flag ambiguous remainder.
  const remaining=Math.max(0,ordered-Math.max(billedNet,received));
  return {included:true,transit,production:state==="done"&&remaining>0?null:remaining};
}
