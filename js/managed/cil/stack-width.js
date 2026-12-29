export const CIL_FLOAT_BITS = Object.freeze({ r4: 32, r8: 64 });

export function cilStackValueWidth(value) {
  const bits = value?.bits;
  return typeof bits === 'number' && Number.isSafeInteger(bits) && bits > 0 ? bits : null;
}

// ECMA-335 §III.3:1.5: plain `ceq`/`cgt`/`clt` compare the values currently on
// the stack, and `cgt`/`clt` are SIGNED unless the instruction is spelled `.un`.
// A managed reference (`ldnull`, `newobj`, a pointer field) and a floating value
// have different ordering semantics, so integral operand authority may only come
// from a push that states it: the int32/int64 evaluation-stack categories, or an
// integer literal. Anything else stays unresolved instead of minting a signed
// comparison the image never proved (#8785).
export function cilStackValueIsIntegral(value) {
  if (cilStackValueWidth(value) == null) return false;
  if (value.isNull === true || value.stringToken != null || value.stringRef != null) return false;
  if (value.pointee != null || value.typeToken != null || value.valueType != null || value.referenceKind != null) return false;
  if (value.floating === true || value.type?.kind === 'float') return false;
  if (value.stackType != null) return value.stackType === 'int32' || value.stackType === 'int64';
  return value.constant != null && (typeof value.constant === 'bigint' || Number.isSafeInteger(Number(value.constant)));
}
