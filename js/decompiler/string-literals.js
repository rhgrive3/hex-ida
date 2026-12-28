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

import { wasmReadElfDisplayStrings } from '../core/hex-engine-bridge.js';

export const MAX_STRING_BYTES = 256;
const MIN_ADDRESS = 0x100n;
const MAX_LITERALS = 512;
const MAX_LOOKUP_PARSE_CACHE = 512;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const HAS_LETTER_DIGIT_PCT_RE = /[\p{L}\p{N}%]/u;
const LITERAL_ADDR_RE = /\b(?:0[xX]|global_|unk_)([0-9A-Fa-f]{3,16})[uUlL]*\b/g;
const C_ESCAPE_NEEDED_RE = /[\\"\x00-\x1f\x7f]/;
const C_ESCAPE_GLOBAL_RE = /[\\"\x00-\x1f\x7f]/g;
const HEX_DIGIT_RE = /[0-9a-fA-F]/;
const C_ESCAPE_MAP = {
  '\\': '\\\\',
  '"': '\\"',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
  '\x07': '\\a',
  '\b': '\\b',
  '\f': '\\f',
  '\v': '\\v',
};
const GLOBAL_PREFIX_RE = /^&?\s*(?:global|unk)_/;
const INT_SUFFIX_RE = /[uUlL]+$/;

/** WeakMap cache from regions array -> pre-parsed read-only region index (GC-safe, zero leak). */
const REGION_INDEX_CACHE = new WeakMap();
// The source file proves these bytes only. Preserve this distinction
// when old pseudo-C is displayed without the native AST annotations.
const ELF_ADDRESS_MAPS = new WeakSet();

/** Decodes a NUL-terminated printable string, or null when the bytes are not text. */
export function decodeCString(bytes, maxLen = MAX_STRING_BYTES) {
  if (!(bytes instanceof Uint8Array)) return null;
  const end = Math.min(bytes.length, maxLen);
  let nul = -1;
  let hasNonAscii = false;
  let hasAsciiWordOrPct = false;
  for (let i = 0; i < end; i++) {
    const b = bytes[i];
    if (b === 0) {
      nul = i;
      break;
    }
    if (b < 0x20) {
      if (b !== 0x09 && b !== 0x0a && b !== 0x0d) return null;
      continue;
    }
    if (b === 0x7f) return null;
    if (b >= 0x80) {
      hasNonAscii = true;
    } else if (
      !hasAsciiWordOrPct &&
      ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) || b === 0x25)
    ) {
      hasAsciiWordOrPct = true;
    }
  }
  if (nul <= 0) return null;
  // Fast reject pure-ASCII strings that have no letter, digit, or '%'.
  if (!hasNonAscii && !hasAsciiWordOrPct) return null;
  const body = bytes.subarray(0, nul);
  let text;
  try {
    text = UTF8_DECODER.decode(body);
  } catch {
    return null;
  }
  // A real string has at least one letter, digit or format directive.
  if (!hasAsciiWordOrPct && !HAS_LETTER_DIGIT_PCT_RE.test(text)) return null;
  return text;
}

/** C source spelling of a string value. */
export function cStringLiteral(text) {
  const s = String(text);
  if (!C_ESCAPE_NEEDED_RE.test(s)) return `"${s}"`;
  return `"${s.replace(C_ESCAPE_GLOBAL_RE, (ch, offset) => {
    const mapped = C_ESCAPE_MAP[ch];
    if (mapped !== undefined) return mapped;
    const esc = `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
    const next = s[offset + 1];
    return next !== undefined && HEX_DIGIT_RE.test(next) ? `${esc}""` : esc;
  })}"`;
}

/** Hex literals in decompiled lines that could be data addresses. */
export function literalAddresses(lines, uses = null) {
  const found = new Set();
  if (!Array.isArray(lines) || lines.length === 0) return [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const text = typeof line === 'string' ? line : String(line?.text ?? '');
    if (text.length < 5) continue;
    if (!text.includes('0x') && !text.includes('0X') && !text.includes('global_') && !text.includes('unk_')) continue;
    LITERAL_ADDR_RE.lastIndex = 0;
    let m;
    while ((m = LITERAL_ADDR_RE.exec(text)) !== null) {
      let v;
      try { v = BigInt('0x' + m[1]); } catch { continue; }
      if (v >= MIN_ADDRESS) {
        if (found.size === MAX_LITERALS && !found.has(v)) {
          uses?.clear(); // Later uses are unknown after truncation.
          return Array.from(found);
        }
        found.add(v);
        if (uses) {
          // Send distinct marked occurrences to the native resolver:
          // 1 marks the address, 2 separates occurrences, 0 ends a group.
          let sites = uses.get(v);
          if (!sites) uses.set(v, sites = new Set());
          if (sites.size <= 64) {
            const valid = text.length <= 256 && !text.includes('\0') && !text.includes('\x01') && !text.includes('\x02');
            sites.add(valid ? text.slice(0, m.index) + '\x01' + text.slice(m.index + m[0].length) : '');
          }
        }
        if (!uses && found.size === MAX_LITERALS) return Array.from(found);
      }
    }
  }
  return Array.from(found);
}

function toBig(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) return null;
    try { return BigInt(v); } catch { return null; }
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

function getRegionIndex(regions) {
  if (!Array.isArray(regions) || regions.length === 0) return null;
  const cached = REGION_INDEX_CACHE.get(regions);
  if (cached && cached.length === regions.length) return cached;

  const entries = [];
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i];
    if (!r || (r.exec && r.cstrings !== true) || r.write || r.zerofill || r.truncated) continue;
    const start = toBig(r.vmAddr ?? r.addr ?? r.vaddr);
    const size = toBig(r.size);
    const off = toBig(r.fileOffset ?? r.offset);
    if (start == null || size == null || off == null || size <= 0n || off < 0n) continue;
    entries.push({ start, end: start + size, size, off });
  }

  let sorted = entries;
  let overlapping = false;
  if (entries.length > 1) {
    sorted = entries.slice().sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start < sorted[i - 1].end) {
        overlapping = true;
        break;
      }
    }
  }

  const idx = { length: regions.length, entries, sorted, overlapping };
  REGION_INDEX_CACHE.set(regions, idx);
  return idx;
}

/** Read-only, non-executable, file-backed region holding `addr`, if any. */
export function stringRegionFor(regions, addr) {
  const target = toBig(addr);
  if (target == null) return null;
  const idx = getRegionIndex(regions);
  if (!idx || idx.entries.length === 0) return null;

  if (!idx.overlapping) {
    const sorted = idx.sorted;
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const e = sorted[mid];
      if (target < e.start) {
        hi = mid - 1;
      } else if (target >= e.end) {
        lo = mid + 1;
      } else {
        return { start: e.start, size: e.size, off: e.off };
      }
    }
    return null;
  }

  // Fallback preserving first-match semantics when regions overlap.
  const entries = idx.entries;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (target >= e.start && target < e.end) return { start: e.start, size: e.size, off: e.off };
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
  const addrs = literalAddresses(lines);
  if (addrs.length === 0) return out;
  const maxBytesBig = BigInt(MAX_STRING_BYTES);
  const isUint8 = file instanceof Uint8Array;
  const canSlice = !isUint8 && typeof file.slice === 'function';

  for (let i = 0; i < addrs.length; i++) {
    if (signal?.aborted) break;
    const addr = addrs[i];
    const reg = stringRegionFor(regions, addr);
    if (!reg) continue;
    const from = Number(reg.off + (addr - reg.start));
    if (!Number.isSafeInteger(from) || from < 0) continue;
    const regionLeft = reg.start + reg.size - addr;
    const len = Number(regionLeft < maxBytesBig ? regionLeft : maxBytesBig);
    let bytes = null;
    try {
      if (isUint8) bytes = file.subarray(from, from + len);
      else if (canSlice) bytes = new Uint8Array(await file.slice(from, from + len).arrayBuffer());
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
  const parseCache = new Map();
  const lookup = (addr) => {
    if (typeof addr === 'bigint') return map.get(addr) ?? null;
    let v;
    if (typeof addr === 'string') {
      if (parseCache.has(addr)) {
        v = parseCache.get(addr);
      } else {
        const cleaned = addr.trim().replace(GLOBAL_PREFIX_RE, '0x').replace(INT_SUFFIX_RE, '');
        v = toBig(cleaned);
        if (parseCache.size >= MAX_LOOKUP_PARSE_CACHE) parseCache.clear();
        parseCache.set(addr, v);
      }
    } else {
      v = toBig(addr);
    }
    return v == null ? null : map.get(v) ?? null;
  };
  if (ELF_ADDRESS_MAPS.has(map)) lookup.addressEvidenceOnly = true;
  return lookup;
}

/** Reads strings for the app's open file (product and legacy decompiler views). */
export async function loadStringLiteralsForApp(app, lines, options = {}) {
  const file = app?.backend?.file ?? app?.store?.get?.('file') ?? null;
  const regions = app?.store?.get?.('regions') ?? null;
  if (!file || !Array.isArray(regions)) return new Map();
  try {
    // REG-ELF-DISPLAY-STRINGS (tests/decompiler/global-data-display.test.mjs).
    // Player.hp = 100 starts with 'd', NUL. A second raw-region guess in
    // Clean View would override the native display pass's rejection.
    const format = app?.backend?.formatId ?? app?.store?.get?.('fileInfo')?.formatId;
    const arch = app?.store?.get?.('architecture') ?? app?.backend?.platformInfo?.capability?.architecture;
    if (format === 'elf' && (!arch || arch === 'arm64')) {
      const cancelled = () => options.signal?.aborted || app?.patches?.size;
      const uses = new Map();
      const addresses = literalAddresses(lines, uses);
      const strings = await wasmReadElfDisplayStrings(file, addresses, cancelled, uses);
      if (!strings) return new Map();
      ELF_ADDRESS_MAPS.add(strings);
      return strings;
    }
    return await loadStringLiterals(file, regions, lines, options);
  } catch {
    return new Map();
  }
}
