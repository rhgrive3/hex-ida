// @ts-check

/** @param {unknown} value */
export function memoryInteger(value) {
  if (value == null) return null;
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
    const text = String(value).trim();
    if (!/^[+-]?(?:0x[0-9a-f]+|[0-9]+)$/i.test(text)) return null;
    const negative = text.startsWith('-');
    const body = negative || text.startsWith('+') ? text.slice(1) : text;
    const magnitude = BigInt(body);
    return negative ? -magnitude : magnitude;
  } catch {
    return null;
  }
}
