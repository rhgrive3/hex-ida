// @ts-check
// Shared validation of ABI descriptors. Register and stack placement stay with each profile.
export function record(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }

export function positiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function nonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function safeEnd(offset, bytes) {
  const end = offset + bytes;
  return Number.isSafeInteger(end) && end > offset ? end : null;
}

export function isPowerOfTwoAlignment(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return false;
  const big = BigInt(value);
  return (big & (big - 1n)) === 0n;
}

export function align(value, alignment) {
  return Math.ceil(value / alignment) * alignment;
}

export function callPrototypeOf(instruction, options) {
  let prototype = instruction?.callPrototype ?? null;
  if (!prototype) {
    try { prototype = options?.callPrototypeFor?.(instruction?.callTarget ?? null, instruction) ?? null; }
    catch { prototype = null; }
  }
  return prototype;
}

export function parameterList(prototype) {
  const list = prototype && (prototype.args || prototype.parameters || prototype.params || prototype.arguments);
  return Array.isArray(list) ? list : null;
}

export function descriptorBoolean(parameter, key) {
  const owners = [parameter];
  if (record(parameter?.layout)) owners.push(parameter.layout);
  if (record(parameter?.returnAggregate)) owners.push(parameter.returnAggregate);
  if (record(parameter?.returnAggregate?.layout)) owners.push(parameter.returnAggregate.layout);
  const values = owners.filter((owner) => Object.hasOwn(owner, key)).map((owner) => owner[key]);
  if (!values.length) return { present:false, value:false };
  if (values.some((value) => typeof value !== 'boolean')) return { present:true, value:null };
  return { present:true, value:values.every((value) => value === values[0]) ? values[0] : null };
}
