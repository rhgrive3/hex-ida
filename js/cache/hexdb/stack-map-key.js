/**
 * Shared stack-slot map key parsing helper for HEX-DB session persistence
 * and export/import interoperability.
 *
 * Parses keys of the form `<va>` or `<va>:(sp|fp)(:<signed-dec-or-hex-offset>)?`.
 * Signed hex offsets such as `-0x10` are parsed explicitly because JS `Number('-0x10')` is `NaN`.
 */

export const STACK_MAP_KEY_RE = /^((?:0x[0-9a-f]+|\d+))(?::(sp|fp)(?::(-?(?:0x[0-9a-f]+|\d+)))?)?$/i;

export function parseSignedIntOrHex(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^-0x[0-9a-f]+$/i.test(s)) {
    const n = -Number(s.slice(1));
    return Number.isSafeInteger(n) ? n : null;
  }
  if (/^(?:0x[0-9a-f]+|-?\d+)$/i.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

export function applyStackMapKey(k, v) {
  const m = STACK_MAP_KEY_RE.exec(k);
  if (!m) return v;
  const out = { ...v };
  if ((out.funcVa == null || String(out.funcVa).trim() === '') && (out.fnVa == null || String(out.fnVa).trim() === '')) {
    out.funcVa = m[1];
  }
  if (out.fpRel === undefined && m[2]) {
    out.fpRel = m[2].toLowerCase() === 'fp';
  }
  if (out.spOffset == null && out.offset == null && m[3] != null) {
    const parsedOff = parseSignedIntOrHex(m[3]);
    if (parsedOff !== null) out.spOffset = parsedOff;
  }
  return out;
}
