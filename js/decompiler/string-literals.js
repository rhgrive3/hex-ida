/**
 * String literals for decompiler presentation.
 *
 * The decompiler prints a string argument as its address
 * (`printf((const char *)0x3B8ULL, ...)`). This module turns such addresses
 * back into the C string they point at, using only bytes that are really in
 * the binary: a read-only, non-executable section and a NUL terminator within
 * the limit. Anything else stays an address.
 *
 * Pure helpers (`decodeCString`, `cStringLiteral`, `literalAddresses`) plus one
 * async loader that reads only the few bytes it needs from the opened file.
 *
 * INV-005 compliant: ZERO imports from `js/targets/architecture/`.
 */

export const MAX_STRING_BYTES = 256;
const MIN_ADDRESS = 0x100n;
const MAX_LITERALS = 512;

/** Decodes a NUL-terminated printable string, or null when the bytes are not text. */
export function decodeCString(bytes, maxLen = MAX_STRING_BYTES) {
  if (!(bytes instanceof Uint8Array)) return null;
  const end = Math.min(bytes.length, maxLen);
  let nul = -1;
  for (let i = 0; i < end; i++) if (bytes[i] === 0) { nul = i; break; }
  if (nul <= 0) return null;
  const body = bytes.subarray(0, nul);
  for (const b of body) {
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (b < 0x20 || b === 0x7f) return null;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return null;
  }
  // A real string has at least one letter, digit or format directive.
  if (!/[\p{L}\p{N}%]/u.test(text)) return null;
  return text;
}

/** C source spelling of a string value. */
export function cStringLiteral(text) {
  let out = '"';
  for (const ch of String(text)) {
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else out += ch;
  }
  return out + '"';
}

/** Hex literals in decompiled lines that could be data addresses. */
export function literalAddresses(lines) {
  const found = new Set();
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = typeof line === 'string' ? line : String(line?.text ?? '');
    for (const m of text.matchAll(/\b(?:0[xX]|global_)([0-9A-Fa-f]{3,16})(?:[uU]?[lL]{0,2})\b/g)) {
      let v;
      try { v = BigInt('0x' + m[1]); } catch { continue; }
      if (v >= MIN_ADDRESS) found.add(v);
      if (found.size >= MAX_LITERALS) return [...found];
    }
  }
  return [...found];
}

function toBig(v) {
  try { return typeof v === 'bigint' ? v : BigInt(v); } catch { return null; }
}

/** Read-only, non-executable, file-backed region holding `addr`, if any. */
export function stringRegionFor(regions, addr) {
  for (const r of Array.isArray(regions) ? regions : []) {
    if (!r || r.exec || r.write || r.zerofill || r.truncated) continue;
    const start = toBig(r.vmAddr ?? r.addr ?? r.vaddr);
    const size = toBig(r.size);
    const off = toBig(r.fileOffset ?? r.offset);
    if (start == null || size == null || off == null || size <= 0n) continue;
    if (addr >= start && addr < start + size) return { start, size, off };
  }
  return null;
}

/**
 * Reads the strings that the given lines point at.
 * @param {{ slice(a:number,b:number): { arrayBuffer(): Promise<ArrayBuffer> } } | Uint8Array} file
 * @param {Array} regions app regions (`vmAddr`, `size`, `fileOffset`, `exec`, `write`)
 * @returns {Promise<Map<bigint,string>>}
 */
export async function loadStringLiterals(file, regions, lines, { signal } = {}) {
  const out = new Map();
  if (!file) return out;
  for (const addr of literalAddresses(lines)) {
    if (signal?.aborted) break;
    const reg = stringRegionFor(regions, addr);
    if (!reg) continue;
    const from = reg.off + (addr - reg.start);
    const regionLeft = reg.start + reg.size - addr;
    const len = Number(regionLeft < BigInt(MAX_STRING_BYTES) ? regionLeft : BigInt(MAX_STRING_BYTES));
    let bytes = null;
    try {
      if (file instanceof Uint8Array) bytes = file.subarray(Number(from), Number(from) + len);
      else if (typeof file.slice === 'function') bytes = new Uint8Array(await file.slice(Number(from), Number(from) + len).arrayBuffer());
    } catch {
      bytes = null;
    }
    const text = decodeCString(bytes, len);
    if (text != null) out.set(addr, text);
  }
  return out;
}

/** Sync lookup function over a loaded map (accepts bigint, number or literal text). */
export function stringLookup(map) {
  if (!(map instanceof Map) || map.size === 0) return null;
  return (addr) => {
    const v = typeof addr === 'string'
      ? toBig(addr.replace(/^&?\s*global_/, '0x').replace(/[uUlL]+$/, ''))
      : toBig(addr);
    return v == null ? null : map.get(v) ?? null;
  };
}

/** Reads strings for the app's open file (product and legacy decompiler views). */
export async function loadStringLiteralsForApp(app, lines, options = {}) {
  const file = app?.backend?.file ?? app?.store?.get?.('file') ?? null;
  const regions = app?.store?.get?.('regions') ?? null;
  if (!file || !Array.isArray(regions)) return new Map();
  try {
    return await loadStringLiterals(file, regions, lines, options);
  } catch {
    return new Map();
  }
}
