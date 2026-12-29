// @ts-check
const UTF8_ENCODER = new TextEncoder();

/** @param {string} value */
export function encodedByteLength(value) { return UTF8_ENCODER.encode(value).byteLength; }

// Include the quotes. Stop as soon as the encoded JSON string exceeds the budget.
/** @param {string} value */
export function jsonStringByteLength(value, limit = Number.MAX_SAFE_INTEGER) {
  let total = 2;
  /** @param {number} amount */
  const add = (amount) => {
    if (total > limit - amount) return false;
    total += amount;
    return true;
  };
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      if (!add(2)) return limit + 1;
      continue;
    }
    if (code <= 0x1f) {
      const escapedLength = code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
      if (!add(escapedLength)) return limit + 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (!add(4)) return limit + 1;
        index += 1;
        continue;
      }
      if (!add(6)) return limit + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (!add(6)) return limit + 1;
      continue;
    }
    if (!add(code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3)) return limit + 1;
  }
  return total;
}
