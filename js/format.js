/* Formatting helpers. All addresses are BigInt — never Number. */
import { pick } from './i18n.js';

const HEX2 = new Array(256);
for (let i = 0; i < 256; i++) HEX2[i] = i.toString(16).toUpperCase().padStart(2, '0');

export { HEX2 };

/** 64-bit safe address → "10000C3B0" (uppercase, min 8 digits). */
export function addrText(v, pad = 8) {
  if (v == null || (typeof v === 'number' && !Number.isFinite(v))) {
    return '0'.repeat(Math.max(0, Number(pad) || 0));
  }
  const n = typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v)));
  let s = (n < 0n ? -n : n).toString(16).toUpperCase();
  if (s.length < pad) s = s.padStart(pad, '0');
  return (n < 0n ? '-' : '') + s;
}

// #10273: never present neighbouring NUL-separated or malformed strings
// as one quotation. Preserve the stored evidence and only change its display.
export function evidenceExcerpt(value, max, word = '') {
  const parts = String(value ?? '').split(/[\x00-\x1f\x7f-\x9f\u2028\u2029\ufffd]+/u).filter(s => s.trim());
  const key = String(word ?? '').trim().toLowerCase();
  const part = (key && parts.find(s => s.toLowerCase().includes(key))) || parts[0] || '';
  // REG-SCORE-EXCERPT (tests/evidence-strings.test.mjs): in XscoreYYY
  // there is no trustworthy record boundary. Show an explicitly partial match
  // without claiming it is a standalone string. Keep named words like highScore.
  // PR #10307: uniform-case labels such as HIGHSCOREBOARD carry no
  // evidence of a join. Leave them readable in full.
  // REG-SCORE-EXCERPT: a non-word byte or digit elsewhere in the
  // record must not prevent narrowing an embedded mixed-case fragment.
  const token = /^[a-z]{4,}$/.test(key) && part.match(/[A-Za-z]+/g)?.find(t => t.toLowerCase().includes(key));
  if (token && /[a-z]/.test(token) && /[A-Z]/.test(token) && key.length + 2 <= max) {
    const at = part.toLowerCase().indexOf(key);
    const end = at + key.length;
    if (at > 0 && end < part.length && /[A-Za-z]/.test(part[at - 1]) && /[A-Za-z]/.test(part[end])
        && !/[a-z][A-Z]/.test(part.slice(at - 1, at + 1))) {
      return '…' + part.slice(at, end) + '…';
    }
  }
  return clipAround(part, max, word);
}

/** REG-MATCH-VISIBLE (tests/ui/investigation-candidate-presentation.test.mjs):
 * `Function::LF::LayerEventCard141::visit…clearUpperLevel…` was cut at 36
 * characters for a question about the level, so the row showed an unrelated
 * type name as its evidence. Keep the matched word inside the visible part. */
export function clipAround(value, max, word = '') {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const key = String(word ?? '').toLowerCase(), at = key ? s.toLowerCase().indexOf(key) : -1;
  if (at < 0 || at + key.length < max) return s.slice(0, max - 1) + '…';
  const room = max - 2, end = Math.min(s.length, Math.max(at + key.length, at + Math.ceil((room + key.length) / 2)));
  let from = Math.max(0, end - room);
  // REG-EVIDENCE-CUT (tests/evidence-strings.test.mjs): `setVisible('gacha…`
  // became "…Visible('gacha…". Start at a word when one begins before the match.
  for (let i = from; from && i <= at; ++i) {
    if (/[^\p{L}\p{N}]$/u.test(s.slice(0, i)) && /^[\p{L}\p{N}]/u.test(s.slice(i, i + 2))) { from = i; break; }
  }
  return '…' + s.slice(from, end) + (end < s.length ? '…' : '');
}

/** "0x10000C3B0" */
export function addrHex(v, pad = 8) {
  return v < 0n ? '-0x' + addrText(-v, pad) : '0x' + addrText(v, pad);
}

/** "F6 57 BD A9" or "F657BDA9" */
export function bytesHex(u8, off, len, spaced = true) {
  if (!u8 || typeof u8.length !== 'number') return '';
  const start = Math.max(0, Math.trunc(Number(off) || 0));
  const count = Math.max(0, Math.trunc(Number(len) || 0));
  const end = Math.min(u8.length, start + count);
  let s = '';
  for (let i = start; i < end; i++) {
    if (spaced && i > start) s += ' ';
    s += HEX2[(Number(u8[i]) || 0) & 0xff];
  }
  return s;
}

/** Printable ASCII rendering for hex mode. */
export function bytesAscii(u8, off, len) {
  if (!u8 || typeof u8.length !== 'number') return '';
  const start = Math.max(0, Math.trunc(Number(off) || 0));
  const count = Math.max(0, Math.trunc(Number(len) || 0));
  const end = Math.min(u8.length, start + count);
  let s = '';
  for (let i = start; i < end; i++) {
    const c = u8[i];
    s += (c >= 0x20 && c < 0x7f) ? String.fromCharCode(c) : '.';
  }
  return s;
}

/** 24.7 MB */
export function sizeText(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '0' + pick(' バイト', ' bytes');
  if (v < 1024) return v + pick(' バイト', ' bytes');
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1, x = v;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return (x < 10 ? x.toFixed(2) : x < 100 ? x.toFixed(1) : Math.round(x)) + ' ' + units[i];
}

/**
 * Accepts "10000C448", "0x10000C448", "0X…", with separators/whitespace.
 * Decimal requires an explicit "d" suffix or "#" prefix (rare, but avoids
 * ambiguity). Returns BigInt or null.
 */
export function parseAddress(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim().replace(/[\s_,]/g, '');
  if (!s) return null;
  let neg = false;
  if (s[0] === '+') s = s.slice(1);
  else if (s[0] === '-') { neg = true; s = s.slice(1); }
  let v;
  try {
    if (/^#\d+$/.test(s)) v = BigInt(s.slice(1));
    else if (/^\d+d$/i.test(s)) v = BigInt(s.slice(0, -1));
    else if (/^0x[0-9a-f]+$/i.test(s)) v = BigInt(s);
    else if (/^[0-9a-f]+$/i.test(s)) v = BigInt('0x' + s);
    else return null;
  } catch { return null; }
  if (v < 0n) return null;
  return neg ? -v : v;
}

function toBigIntAddr(val) {
  if (typeof val === 'bigint') return val >= 0n ? val : null;
  if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) return BigInt(val);
  if (typeof val === 'string') {
    const v = parseAddress(val);
    return v != null && v >= 0n ? v : null;
  }
  return null;
}

function parseOffsetTerm(text) {
  const s = String(text || '').trim().replace(/[\s_,]/g, '');
  if (!s) return null;
  try {
    if (/^0x[0-9a-f]+$/i.test(s)) return BigInt(s);
    if (/^#\d+$/.test(s)) return BigInt(s.slice(1));
    if (/^\d+d?$/i.test(s)) return BigInt(s.replace(/d$/i, ''));
  } catch { return null; }
  return null;
}

/**
 * Parse address arithmetic expressions such as "0x100040+0x10", "0x100040-16",
 * "main+0x10", or "sub_100040+8". Plain addresses delegate to parseAddress().
 */
export function parseAddressExpr(raw, resolveSymbol) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (!/^0x/i.test(s) && typeof resolveSymbol === 'function' && /[+-]/.test(s)) {
    try {
      const exactSym = toBigIntAddr(resolveSymbol(s));
      if (exactSym != null) return exactSym;
    } catch { /* fall through */ }
  }
  const expr = /^(.+?)\s*([+-])\s*([^+-]+)$/.exec(s);
  if (expr) {
    const baseRaw = expr[1].trim();
    const op = expr[2];
    const offset = parseOffsetTerm(expr[3]);
    if (baseRaw && offset != null) {
      let base = null;
      if (!/^0x/i.test(baseRaw) && typeof resolveSymbol === 'function') {
        try { base = toBigIntAddr(resolveSymbol(baseRaw)); } catch { base = null; }
      }
      if (base == null) {
        const parsedBase = parseAddress(baseRaw);
        if (parsedBase != null && parsedBase >= 0n) base = parsedBase;
      }
      if (base == null) {
        const subHit = /^sub_([0-9a-f]+)$/i.exec(baseRaw);
        if (subHit) {
          try { base = BigInt('0x' + subHit[1]); } catch { base = null; }
        }
      }
      if (base != null) {
        const result = op === '+' ? base + offset : base - offset;
        return result >= 0n ? result : null;
      }
    }
  }
  const plain = parseAddress(s);
  if (plain != null) return plain >= 0n ? plain : null;
  if (typeof resolveSymbol === 'function') {
    try { return toBigIntAddr(resolveSymbol(s)); } catch { return null; }
  }
  return null;
}

/**
 * Parse a hex byte pattern: "48 65 6C", "4865??6C", "0x48,0x65".
 * Returns {bytes: Uint8Array, mask: Uint8Array} or null.
 * "?" matches any nibble.
 */
export function parseHexPattern(text) {
  if (typeof text !== 'string') return null;
  // A prefix is syntax only at the beginning of a token.  Removing every
  // occurrence first would turn malformed input such as `10x2` into `12`.
  const s = text.replace(/(^|[\s,_-])0x(?=[0-9a-f?])/gi, '$1').replace(/[\s,_-]/g, '');
  if (!s.length || s.length % 2 !== 0) return null;
  if (!/^[0-9a-f?]+$/i.test(s)) return null;
  const n = s.length / 2;
  const bytes = new Uint8Array(n), mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const hi = s[i * 2], lo = s[i * 2 + 1];
    const m = (hi === '?' ? 0x00 : 0xf0) | (lo === '?' ? 0x00 : 0x0f);
    const b = ((hi === '?' ? 0 : parseInt(hi, 16)) << 4) | (lo === '?' ? 0 : parseInt(lo, 16));
    mask[i] = m;
    bytes[i] = b & m;
  }
  return { bytes, mask };
}

/** Control-flow mnemonics get a distinct color, like Hopper/IDA. */
const FLOW = new Set([
  // ARM64 control-flow
  'b', 'bl', 'blr', 'br', 'ret', 'cbz', 'cbnz', 'tbz', 'tbnz',
  'braa', 'brab', 'braaz', 'brabz', 'blraa', 'blrab', 'blraaz', 'blrabz',
  'retaa', 'retab', 'svc', 'brk', 'hlt', 'eret', 'eretaa', 'eretab', 'bti',
  // x86_64 control-flow
  'jmp', 'call', 'retn', 'retf',
  'je', 'jne', 'jz', 'jnz', 'ja', 'jae', 'jb', 'jbe', 'jna', 'jnae', 'jnb', 'jnbe',
  'jg', 'jge', 'jl', 'jle', 'jng', 'jnge', 'jnl', 'jnle',
  'jo', 'jno', 'js', 'jns', 'jp', 'jnp', 'jpe', 'jpo',
  'jcxz', 'jecxz', 'jrcxz',
]);

const ARM64_CONDITIONAL_BRANCH = /^b\.(?:eq|ne|cs|hs|cc|lo|mi|pl|vs|vc|hi|ls|ge|lt|gt|le|al|nv)$/;

export function mnemonicClass(mn) {
  if (!mn || typeof mn !== 'string') return '';
  const m = mn.toLowerCase();
  if (m.charCodeAt(0) === 46) return 'data';           // ".byte" from SKIPDATA
  if (FLOW.has(m)) return 'flow';
  if (ARM64_CONDITIONAL_BRANCH.test(m)) return 'flow';
  if (m.charCodeAt(0) === 106 /* j */ && /^j(?:mp|[a-z]{1,4})$/.test(m)) return 'flow';
  return '';
}

/** Common ARM64 and x86-64 mnemonics that are also plausible on their own. */
const MNEMONICS = new Set([
  // ARM64
  'ret', 'retaa', 'retab', 'nop', 'bl', 'blr', 'br', 'b', 'cbz', 'cbnz', 'tbz', 'tbnz', 'svc', 'brk', 'udf',
  'mov', 'movz', 'movk', 'movn', 'ldr', 'ldrb', 'ldrh', 'ldrsw', 'ldur', 'ldp', 'str', 'strb', 'strh', 'stur', 'stp',
  'adrp', 'adr', 'add', 'adds', 'sub', 'subs', 'cmp', 'cmn', 'tst', 'and', 'ands', 'orr', 'eor', 'lsl', 'lsr', 'asr',
  'mul', 'madd', 'msub', 'sdiv', 'udiv', 'csel', 'cset', 'csinc', 'ubfx', 'sbfx', 'bfi', 'paciasp', 'autiasp', 'bti',
  // x86-64
  'call', 'jmp', 'je', 'jne', 'jz', 'jnz', 'push', 'pop', 'lea', 'xor', 'test', 'syscall', 'int3', 'leave', 'endbr64',
]);

export function isCommonMnemonic(lowercase) {
  return MNEMONICS.has(lowercase);
}

// #10273 (audit-9993-search-continuation): accept both "bl name" in
// the listing and "bl 0x1234 ; name" in a copied result. Bare labels are
// for instruction search only. Keep addresses, registers and flow mnemonics
// on the ordinary decoder path, including when the symbol index is absent.
export function instructionLabelQuery(text) {
  const q = String(text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const prefix = /^(bl|b) /.exec(q);
  let label = prefix ? q.slice(prefix[0].length) : q;
  const annotation = /^(?:#?0x([0-9a-f]{1,16}) *)?; */.exec(label);
  if (annotation) label = label.slice(annotation[0].length);
  // #10273 (audit-9993-search-continuation): a copied demangled result
  // carries both spellings after any optional numeric target.
  const parts = label.split(';');
  if (parts.length > 2 || parts.some(part => !part.trim() || /[\x00-\x1f]/.test(part))) return null;
  label = parts[0].trim();
  const rawLabel = parts[1]?.trim();
  if (!annotation && !prefix) {
    // Standalone instructions should not rebuild the index or match
    // unrelated names such as "address" when searching for "add".
    if (isCommonMnemonic(label) || FLOW.has(label) || ARM64_CONDITIONAL_BRANCH.test(label)) return null;
    if (/^(?:[xwqvsdhb]\d+|[xw]zr|sp|fp|lr|pc|s\d+_.*)$/i.test(label)) return null;
    if (!/^[-+]\[/.test(label) && !/^[\p{L}_$][\p{L}\p{N}_$.:@]*$/u.test(label)) return null;
  } else if (!annotation && !/^(?:[\p{L}_$]|[-+]\[)/u.test(label)) return null;
  return {
    mnemonic:prefix?.[1] ?? null, label, rawLabel,
    target:annotation?.[1] ? BigInt('0x' + annotation[1]) : null,
    // #10273 (audit-9993-search-continuation): fragments of system
    // registers such as tpidr_el0 are also decoded operands.
    includeDecoder:!prefix && !annotation && !rawLabel &&
      (/^[a-z][a-z0-9.]*$/.test(label) || /^[a-z0-9]*_(?:e(?:l[0-3]?)?)?$/.test(label)),
  };
}
