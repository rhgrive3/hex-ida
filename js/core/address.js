// @ts-check
// Program addresses accept decimal or hexadecimal strings only.
/** @param {unknown} addr */
export function toBigIntAddress(addr) {
  if (typeof addr === 'string') {
    const text = addr.trim();
    return /^(?:\d+|0[xX][0-9a-fA-F]+)$/.test(text) ? parseNonNegative(text) : null;
  }
  return toNonNegativeBigInt(addr);
}

// Analysis inputs also allow BigInt's binary, octal and signed literal forms.
/** @param {unknown} value */
export function toNonNegativeBigInt(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? parseNonNegative(text) : null;
}

/** @param {string} text */
function parseNonNegative(text) {
  try {
    const value = BigInt(text);
    return value >= 0n ? value : null;
  } catch {
    return null;
  }
}

// Lookup keys may include symbolic names. They do not establish address validity.
/** @param {unknown} va */
export function toVaKey(va) {
  if (typeof va === 'bigint') return `0x${va.toString(16)}`;
  if (typeof va === 'number' && Number.isFinite(va)) return `0x${BigInt(Math.trunc(va)).toString(16)}`;
  if (typeof va === 'string') {
    const trimmed = va.trim();
    if (/^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(trimmed)) {
      return `0x${BigInt(trimmed).toString(16)}`;
    }
    return trimmed.toLowerCase();
  }
  return String(va);
}

// #5196 Query targets accept prefixed function IDs and nested address records.
// Reject negative values after resolving any of those representations.
/** @returns {bigint | null} */
export function queryAddress(value) {
  if (value && typeof value === 'object') {
    return queryAddress(value.address ?? value.startAddress ?? value.startAddr ?? value.start ?? value.functionId ?? value.id);
  }
  if (typeof value === 'string') {
    const text = value.trim().replace(/^(?:fn|function):/i, '');
    return text ? parseNonNegative(text) : null;
  }
  return toNonNegativeBigInt(value);
}

// Manual recovery records permit signed offsets and truncate numeric inputs.
// Invalid inputs throw rather than becoming an absent address.
/** @param {unknown} v */
export function toBigIntVa(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (typeof v === 'string') return BigInt(v.trim());
  throw new TypeError(`Invalid VA: ${v}`);
}
