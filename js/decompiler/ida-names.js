import { namesScanHexFlagsWasm, namesIsSafePtrHexWasm } from './ida-stages-wasm-bridge.js';
/**
 * IDA-style view: names, string literals and factual annotations.
 *
 * Pure, deterministic, display-only pass over structured line records
 * (`{ src, indent, code, lits, cmt, blank, kind, removed }`).
 *
 *  1. String literals (`options.stringAt`): turns `(const char *)0x...` and
 *     pointer-context call arguments into C string literals (never touching
 *     size or integer arguments such as `malloc(0x320)`), and attaches
 *     `// "text"` comments to remaining pointer-context string addresses and
 *     `&global_XXXX` references.
 *  2. Binary symbol annotations (`options.symbolAt`): annotates raw-address
 *     calls, `sub_XXXX` references, and known `global_XXXX` / raw-address
 *     dereferences with real symbols from the binary. Never invents names.
 *  3. Constant readability comments: adds comment-only notes for printable
 *     ASCII hex comparisons / switch cases (`== 0x20` -> `// ' '`) and
 *     standard integer limit / sign-bit masks (`0x7FFFFFFF` -> `// INT32_MAX`).
 *  4. Register & stack comment normalization: unifies register and stack-slot
 *     comments into `// x8` and `// [sp+0x1C]`.
 *  5. Local variable numbering compaction: compacts declared `vN` local gaps
 *     (e.g. `v2, v4` after dead-var elimination -> `v1, v2`) without colliding
 *     with any reserved/undeclared `vK` identifiers or member/scope accesses.
 *  6. Mixed signature parameter normalization: when a function signature mixes
 *     DWARF/Clean-View `arg0..arg7` with `a1..a8`, normalizes `argK -> a{K+1}`
 *     consistently across signature and body without inventing domain names.
 *
 * Returns a new record array when at least one record changed, or `null` when
 * nothing changed or the input shape is not recognised.
 *
 * INV-005 compliant: ZERO imports from `js/targets/architecture/`.
 */

import { cStringLiteral } from './string-literals.js';
import { knownCallSignature, normalizeExternalSymbol } from './call-prototypes.js';
import { tidyExpressions } from './ida-expr.js';
import { polishLayout } from './ida-layout.js';

const KEYWORDS = new Set([
  'if', 'else', 'while', 'for', 'do', 'return', 'goto', 'switch', 'case',
  'default', 'break', 'continue', 'sizeof', '_Alignas',
]);

const TYPE_WORDS = new Set([
  'uint8', 'uint8_t', 'int8', 'int8_t', 'uint16', 'uint16_t', 'int16', 'int16_t',
  'uint32', 'uint32_t', 'int32', 'int32_t', 'uint64', 'uint64_t', 'int64', 'int64_t',
  'uint128', 'int128', 'uintptr_t', 'intptr_t', 'size_t', 'ssize_t', 'ptrdiff_t',
  '_BYTE', '_WORD', '_DWORD', '_QWORD', '_OWORD', '__int8', '__int16', '__int32',
  '__int64', '__int128', 'void', 'char', 'short', 'int', 'long', 'unsigned', 'signed',
  'float', 'double', 'bool', '_Bool', 'const', 'volatile', 'struct', 'union', 'enum',
  'id', 'SEL', 'Class', 'BOOL', 'vector128', 'FILE',
]);

const PURE_NON_PTR_CALLS = new Set([
  '__hex_u32_to_f32', '__hex_u64_to_f64', '__hex_f32_to_u32', '__hex_f64_to_u64',
  'bit_extract', 'sizeof',
]);

const LIMIT_CONSTANTS = new Map([
  [0x7FFFFFFFn, 'INT32_MAX'],
  [0x80000000n, 'INT32_MIN'],
  [0xFFFFFFFFn, 'UINT32_MAX'],
  [0x7FFFFFFFFFFFFFFFn, 'INT64_MAX'],
  [0x8000000000000000n, 'INT64_MIN'],
  [0xFFFFFFFFFFFFFFFFn, 'UINT64_MAX'],
]);

const EXTRA_PARAM_TYPES = new Map([
  ['printf_chk', ['int', 'ptr']],
  ['fprintf_chk', ['ptr', 'int', 'ptr']],
  ['sprintf_chk', ['ptr', 'int', 'size', 'ptr']],
  ['snprintf_chk', ['ptr', 'size', 'int', 'size', 'ptr']],
  ['vprintf_chk', ['int', 'ptr', 'ptr']],
  ['vfprintf_chk', ['ptr', 'int', 'ptr', 'ptr']],
  ['vsprintf_chk', ['ptr', 'int', 'size', 'ptr', 'ptr']],
  ['vsnprintf_chk', ['ptr', 'size', 'int', 'size', 'ptr', 'ptr']],
  ['memcpy_chk', ['ptr', 'ptr', 'size', 'size']],
  ['memmove_chk', ['ptr', 'ptr', 'size', 'size']],
  ['memset_chk', ['ptr', 'int', 'size', 'size']],
  ['strcpy_chk', ['ptr', 'ptr', 'size']],
  ['strncpy_chk', ['ptr', 'ptr', 'size', 'size']],
  ['strcat_chk', ['ptr', 'ptr', 'size']],
  ['strncat_chk', ['ptr', 'ptr', 'size', 'size']],
]);

const BITMASK_CONSTANTS = new Map([
  [0x80000000n, 'sign bit'],
  [0x8000000000000000n, 'sign bit'],
  [0x7FFFFFFFn, 'clear sign bit'],
  [0x7FFFFFFFFFFFFFFFn, 'clear sign bit'],
]);

// Bitmask flags returned by `scanHexFlags`.
const HEX_ANY = 1;
const HEX_2_PRINTABLE = 2;
const HEX_3_PLUS = 4;
const HEX_LIMIT_CAND = 8;
const HEX_16_ASCII = 16;

// Pre-compiled module-level RegExps (linear-time, no per-line compilation).
const HEX_STRICT_RE = /^0[xX][0-9A-Fa-f]+$/;
const HEX_CLEAN_PREFIX_RE = /^(?:&\s*global_|global_|sub_)/i;
const HEX_SUFFIX_RE = /[uUlL]+$/;
const NEWLINE_RE = /[\r\n]/;
const CMT_PREFIX_RE = /^\/\/\s*/;
const CMT_SEP_RE = /\s*;\s*/;
const REG_TOK_RE = /^(?:reg(?:ister)?\s*[:=]\s*)?([xwqdsbh]\d{1,2}|fp|lr)$/i;
const SP_HEX_TOK_RE = /^\[?\s*(sp|fp|frame)\s*([+-])\s*0[xX]([0-9A-Fa-f]+)\s*\]?$/i;
const SP_DEC_TOK_RE = /^\[?\s*(sp|fp|frame)\s*([+-])\s*(\d+)\s*\]?$/i;
const LOC_SP_TOK_RE = /^local_(?:sp|frame)_([0-9A-Fa-f]+)_*$/i;
const BARE_SP_TOK_RE = /^\[\s*(sp|fp)\s*\]$/i;
const HELPER_PAGE_CMT_RE = /^\/\/\s*helper functions shown on their own pages:\s*/;

const CALL_HEAD_RE = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const HEX_TOKEN_RE = /\b0[xX][0-9A-Fa-f]+[uUlL]*\b/g;
const CALL_ARG_ADDR_RE = /^\s*(?:\((?:(?:const\s+)?(?:char|void|unsigned\s+__int8|uint8_t|_BYTE)\s*\*|unsigned\s+__int64|__int64|uintptr_t|intptr_t|uint64_t|uint64)\)\s*){0,2}(?:(&?\s*global_[0-9A-Fa-f]+|0[xX][0-9A-Fa-f]{3,}[uUlL]*)|\(\s*(&?\s*global_[0-9A-Fa-f]+|0[xX][0-9A-Fa-f]{3,}[uUlL]*)\s*\))\s*$/;
const CALL_ARG_IDENT_RE = /^\s*(?:\((?:(?:const\s+)?(?:char|void|unsigned\s+__int8|uint8_t|_BYTE)\s*\*|unsigned\s+__int64|__int64|uintptr_t|intptr_t|uint64_t|uint64)\)\s*){0,2}([A-Za-z_][A-Za-z0-9_]*)\s*$/;
const STR_VAR_ASSIGN_RE = /^(?:(?:const\s+)?(?:(?:char|void|unsigned\s+__int8|uint8_t|_BYTE)\s*\*\s*|(?:unsigned\s+__int64|__int64|uintptr_t|intptr_t|uint64_t|uint64)\s+))?([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+?)\s*;$/;
const SIMPLE_ASSIGN_LHS_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:[+\-*/%&|^]|<<|>>)?=(?!=)/;
const CTRL_HEAD_RE = /^(?:else|while|for|do|switch|case|default|goto)\b/;
const LABEL_LINE_RE = /^[A-Za-z_][A-Za-z0-9_]*\s*:$/;
const HEUR_LIT_ONLY_RE = /^__hexlit(\d+)__$/;
const CHAR_CAST_RE = /\((?:const\s+)?char\s*\*\)\s*(?:\((?:uintptr_t|intptr_t|unsigned\s+__int64|__int64|uint64_t|uint64)\)\s*)?(?:(0[xX][0-9A-Fa-f]+[uUlL]*|&?\s*global_[0-9A-Fa-f]+)\b|\(\s*(0[xX][0-9A-Fa-f]+[uUlL]*|&?\s*global_[0-9A-Fa-f]+)\s*\))/g;
const REMAINING_ADDR_RE = /&\s*(global_[0-9A-Fa-f]+)\b|\b(0[xX][0-9A-Fa-f]{3,}[uUlL]*)\b/g;
const SUB_REF_RE = /\b(sub_([0-9A-Fa-f]+))\b/g;
const FN_PTR_CALL_RE = /\(\s*\*?\s*\([^()]*\(\s*\*[^()]*\)\s*\([^()]*\)\s*\)\s*(0[xX][0-9A-Fa-f]{3,16}[uUlL]*)\s*\)\s*\(/g;
const GLOBAL_REF_RE = /\b(global_([0-9A-Fa-f]+))\b/g;
const RAW_DEREF_RE = /\*\s*\(\s*[^()]*\*\s*\)\s*(0[xX][0-9A-Fa-f]{3,16}[uUlL]*)\b/g;
const CASE_HEX2_RE = /^case\s+(0[xX][0-9A-Fa-f]{2}[uUlL]*)\s*:/;
const CMP_HEX2_RE = /(?:==|!=|<=|>=|(?<!<)<(?![<=])|(?<!>)>(?![>=]))\s*(0[xX][0-9A-Fa-f]{2}[uUlL]*)\b|\b(0[xX][0-9A-Fa-f]{2}[uUlL]*)\s*(?:==|!=|<=|>=|(?<!<)<(?![<=])|(?<!>)>(?![>=]))/g;
const CMP_HEX16_RE = /(?:==|!=|\^)\s*(0[xX][0-9A-Fa-f]{14,16}[uUlL]*)\b|\b(0[xX][0-9A-Fa-f]{14,16}[uUlL]*)\s*(?:==|!=|\^)/g;
const OR_FOLD_HEX_RE = /\b(0[xX][0-9A-Fa-f]{8,16}[uUlL]*)\s*\|\s*(0[xX][0-9A-Fa-f]{8,16}[uUlL]*)\b/g;
const BITMASK_HEX_RE = /(?<![&|])([&|^])(?![&|=])\s*(0[xX][0-9A-Fa-f]{8,16}[uUlL]*)\b/g;
const LIMIT_HEX_RE = /(?:==|!=|<=|>=|<|>|=(?!=)|\breturn)\s*(0[xX][0-9A-Fa-f]{8,16}[uUlL]*)\b/g;
const DECL_TYPE_PREFIX_RE = /^(?:(?:const|volatile|unsigned|signed|struct|union|enum)\s+)*([A-Za-z_][A-Za-z0-9_]*)(?:\s+(?:const|volatile|int|long|short|char|double|__int8|__int16|__int32|__int64|__int128))*\s*/;
const DECL_LEAD_QUAL_RE = /^(?:\*+|const\b|volatile\b|restrict\b|\s+)+/;
const DECL_IDENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:$|\[|=)/;
const DECL_FN_PTR_IDENT_RE = /^\(\s*\*+\s*(?:(?:const|volatile|restrict)\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\)\s*\(/;
const V_LOCAL_RE = /^v([1-9]\d*)$/;
const RAW_REG_LOCAL_RE = /^(?:[xw](?:[0-9]|[12][0-9]|30)|q(?:[0-9]|[12][0-9]|3[01])|sp|fp|lr|xzr|wzr)$/;
const ARG_PARAM_RE = /^arg([0-7])$/;
const A_PARAM_RE = /^a([1-8])$/;
const PARAM_TAIL_IDENT_RE = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)*$/;
const PARAM_FN_PTR_IDENT_RE = /\(\s*\*+\s*(?:(?:const|volatile|restrict)\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\)\s*\([^()]*\)\s*$/;
const STORAGE_SKIP_RE = /^(?:static|extern|typedef|register)\b/;
const FIRST_TOK_SEP_RE = /[\s*]/;
const IF_HEAD_RE = /^if\b/;

class Bail extends Error {}
const bail = () => { throw new Bail(); };

function isIdentCharCode(c) {
  return (c >= 48 && c <= 57) // 0-9
    || (c >= 65 && c <= 90)   // A-Z
    || (c >= 97 && c <= 122)  // a-z
    || c === 95;              // _
}

function isHexDigitCode(c) {
  return (c >= 48 && c <= 57) // 0-9
    || (c >= 65 && c <= 70)   // A-F
    || (c >= 97 && c <= 102); // a-f
}

function isSpaceCode(c) {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function firstNonSpaceIndex(s) {
  let i = 0;
  const len = s.length;
  while (i < len && isSpaceCode(s.charCodeAt(i))) i++;
  return i;
}

function startsWithLineComment(s) {
  const i = firstNonSpaceIndex(s);
  return i + 1 < s.length && s.charCodeAt(i) === 47 /* / */ && s.charCodeAt(i + 1) === 47 /* / */;
}

function hasWordPrefix(code, prefix) {
  let pos = code.indexOf(prefix);
  while (pos !== -1) {
    if (pos === 0 || !isIdentCharCode(code.charCodeAt(pos - 1))) return true;
    pos = code.indexOf(prefix, pos + prefix.length);
  }
  return false;
}

/**
 * Classifies hex literals (`0x...` / `0X...`) in `code` in a single O(L) pass
 * with zero allocations so downstream regexes only run when a matching width exists.
 */
function scanHexFlags(code) {
  const wasmFlags = namesScanHexFlagsWasm(code);
  if (wasmFlags !== null) return wasmFlags;
  let pos = code.indexOf('0x');
  let upperPos = code.indexOf('0X');
  if (pos === -1 && upperPos === -1) return 0;

  let flags = 0;
  const len = code.length;
  while (pos !== -1 || upperPos !== -1) {
    let idx;
    if (pos !== -1 && (upperPos === -1 || pos < upperPos)) {
      idx = pos;
      pos = code.indexOf('0x', idx + 2);
    } else {
      idx = upperPos;
      upperPos = code.indexOf('0X', idx + 2);
    }
    if (idx > 0 && isIdentCharCode(code.charCodeAt(idx - 1))) continue;
    let j = idx + 2;
    while (j < len && isHexDigitCode(code.charCodeAt(j))) j++;
    const digits = j - (idx + 2);
    if (digits === 0) continue;
    flags |= HEX_ANY;
    if (digits === 2) {
      const hi = code.charCodeAt(idx + 2);
      // Printable ASCII is 0x20..0x7E: high nibble in '2'..'7' (and not 0x7F).
      if (hi >= 50 /* '2' */ && hi <= 55 /* '7' */) {
        const lo = code.charCodeAt(idx + 3);
        if (!(hi === 55 && (lo === 70 /* 'F' */ || lo === 102 /* 'f' */))) {
          flags |= HEX_2_PRINTABLE;
        }
      }
    } else if (digits >= 3) {
      flags |= HEX_3_PLUS;
      // 12..16-digit hex constants can match 7/8-byte or OR-folded ASCII memcmp chunks.
      if (digits >= 12 && digits <= 16) flags |= HEX_16_ASCII;
      // Only 8- or 16-digit 7F..F / 80..0 / FF..F can match LIMIT_CONSTANTS or BITMASK_CONSTANTS.
      if (digits === 8 || digits === 16) {
        const d0 = code.charCodeAt(idx + 2);
        const dLast = code.charCodeAt(j - 1);
        if ((d0 === 56 /* '8' */ && dLast === 48 /* '0' */)
            || ((d0 === 55 /* '7' */ || d0 === 70 /* 'F' */ || d0 === 102 /* 'f' */)
                && (dLast === 70 /* 'F' */ || dLast === 102 /* 'f' */))) {
          flags |= HEX_LIMIT_CAND;
        }
      }
    }
    if (flags === 31) break;
  }
  return flags;
}

function containsIdentToken(code, token) {
  const len = token.length;
  if (len === 0) return false;
  let pos = code.indexOf(token);
  while (pos !== -1) {
    const leftOk = pos === 0 || !isIdentCharCode(code.charCodeAt(pos - 1));
    const rightPos = pos + len;
    const rightOk = rightPos === code.length || !isIdentCharCode(code.charCodeAt(rightPos));
    if (leftOk && rightOk) return true;
    pos = code.indexOf(token, pos + 1);
  }
  return false;
}

/** Index of the `)` matching the `(` at `open`, or -1. */
function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 40 /* ( */) depth++;
    else if (c === 41 /* ) */) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits `s[start..end)` on `sepCode` at paren/bracket/brace depth 0, returning `{ text, start, end }` spans. */
function splitTopSpansRange(s, start, end, sepCode) {
  const out = [];
  let depth = 0;
  let last = start;
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c === 40 /* ( */ || c === 91 /* [ */ || c === 123 /* { */) depth++;
    else if (c === 41 /* ) */ || c === 93 /* ] */ || c === 125 /* } */) depth--;
    else if (c === sepCode && depth === 0) {
      out.push({ text: s.slice(last, i), start: last, end: i });
      last = i + 1;
    }
  }
  out.push({ text: s.slice(last, end), start: last, end });
  return out;
}

function parseHexBigInt(raw) {
  if (typeof raw !== 'string') return null;
  const rawLen = raw.length;
  if (rawLen < 3) return null;
  let cleaned = (isSpaceCode(raw.charCodeAt(0)) || isSpaceCode(raw.charCodeAt(rawLen - 1))) ? raw.trim() : raw;
  if (cleaned.length < 3) return null;
  if (cleaned.charCodeAt(0) !== 48 /* 0 */) {
    cleaned = cleaned.replace(HEX_CLEAN_PREFIX_RE, '0x');
  }
  const last = cleaned.charCodeAt(cleaned.length - 1);
  if (last === 117 || last === 85 || last === 108 || last === 76) {
    cleaned = cleaned.replace(HEX_SUFFIX_RE, '');
  }
  if (!HEX_STRICT_RE.test(cleaned)) return null;
  try {
    return BigInt(cleaned);
  } catch {
    return null;
  }
}

function lookupString(stringAt, raw) {
  if (typeof stringAt !== 'function' || raw == null) return null;
  try {
    const text = stringAt(raw);
    return typeof text === 'string' && text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes `options.symbolAt` (function, Map, or plain object dictionary)
 * into a safe `(addr: bigint) => string | null` lookup.
 */
function makeSymbolLookup(symbolAt) {
  if (!symbolAt) return null;
  const sanitize = (val) => {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed || NEWLINE_RE.test(trimmed)) return null;
    return trimmed;
  };
  if (typeof symbolAt === 'function') {
    return (addr) => {
      try {
        const res = symbolAt(addr);
        if (res != null) return sanitize(res);
        if (typeof addr === 'bigint' && addr <= BigInt(Number.MAX_SAFE_INTEGER)) {
          return sanitize(symbolAt(Number(addr)));
        }
      } catch {
        return null;
      }
      return null;
    };
  }
  if (symbolAt instanceof Map) {
    return (addr) => {
      if (typeof addr !== 'bigint') return null;
      const num = addr <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(addr) : null;
      const hexLower = '0x' + addr.toString(16);
      const hexUpper = '0x' + addr.toString(16).toUpperCase();
      const cand = symbolAt.get(addr)
        ?? (num != null ? symbolAt.get(num) : undefined)
        ?? symbolAt.get(hexLower)
        ?? symbolAt.get(hexUpper)
        ?? symbolAt.get(addr.toString(10));
      return sanitize(cand);
    };
  }
  if (typeof symbolAt === 'object') {
    return (addr) => {
      if (typeof addr !== 'bigint') return null;
      const dec = addr.toString(10);
      const hexLower = '0x' + addr.toString(16);
      const hexUpper = '0x' + addr.toString(16).toUpperCase();
      const cand = Object.hasOwn(symbolAt, dec) ? symbolAt[dec]
        : Object.hasOwn(symbolAt, hexLower) ? symbolAt[hexLower]
          : Object.hasOwn(symbolAt, hexUpper) ? symbolAt[hexUpper]
            : null;
      return sanitize(cand);
    };
  }
  return null;
}

/** Resolves parameter types for libc and fortified `*_chk` calls. */
function callParamTypes(name) {
  const known = knownCallSignature(name);
  if (known && Array.isArray(known.paramTypes)) return known.paramTypes;
  const norm = known ? known.name : normalizeExternalSymbol(name);
  return EXTRA_PARAM_TYPES.get(norm) ?? null;
}

/** Formats an ASCII printable byte (0x20..0x7E) as a C char literal. */
function asciiCharLiteral(byte) {
  if (byte < 0x20 || byte > 0x7E) return null;
  if (byte === 0x27) return "'\\''";
  if (byte === 0x5C) return "'\\\\'";
  return `'${String.fromCharCode(byte)}'`;
}

/**
 * Decodes an 8-byte (16 hex digit) little-endian constant into a C string literal
 * when every byte is printable ASCII (0x20..0x7E) and at least 4 bytes are letters
 * (e.g. GCC O2 inlined 8-byte `memcmp` chunks like `"BinBench"`).
 */
function decodeLittleEndianAsciiBigInt(val, byteCount) {
  let out = '';
  let letters = 0;
  let cur = val;
  for (let i = 0; i < byteCount; i++) {
    const byte = Number(cur & 0xFFn);
    cur >>= 8n;
    if (byte < 0x20 || byte > 0x7E) return null;
    if ((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122)) letters++;
    out += String.fromCharCode(byte);
  }
  if (cur !== 0n || letters < 4) return null;
  return cStringLiteral(out);
}

function decodeLittleEndianAscii8(raw) {
  let end = raw.length;
  while (end > 2) {
    const c = raw.charCodeAt(end - 1);
    if (c === 117 || c === 85 || c === 108 || c === 76) end--;
    else break;
  }
  const digits = end - 2;
  if (digits !== 16 && digits !== 14) return null;
  let out = '';
  let letters = 0;
  for (let i = end - 2; i >= 2; i -= 2) {
    const byte = parseInt(raw.slice(i, i + 2), 16);
    if (byte < 0x20 || byte > 0x7E) return null;
    if ((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122)) letters++;
    out += String.fromCharCode(byte);
  }
  if (letters < 4) return null;
  return cStringLiteral(out);
}

/**
 * Checks if any variable in `strVars` is mutated or address-taken inside the
 * `{ ... }` block starting at `openIdx`, removing mutated variables while
 * preserving loop-invariant string-pointer bindings across `do { ... }`.
 */
function pruneMutatedStrVarsInBlock(recs, openIdx, strVars) {
  let depth = 0;
  let closed = false;
  for (let k = openIdx; k < recs.length; k++) {
    const rk = recs[k];
    if (!rk || rk.blank || rk.removed) continue;
    const ck = rk.code;
    for (let j = 0; j < ck.length; j++) {
      const ch = ck.charCodeAt(j);
      if (ch === 123 /* { */) depth++;
      else if (ch === 125 /* } */) depth--;
    }
    if (k > openIdx && strVars.size > 0) {
      const ts = ck.trimStart();
      const lm = SIMPLE_ASSIGN_LHS_RE.exec(ts);
      if (lm) strVars.delete(lm[1]);
      if (ck.indexOf('&') !== -1 || ck.indexOf('++') !== -1 || ck.indexOf('--') !== -1) {
        for (const v of strVars.keys()) {
          if (ck.indexOf(`&${v}`) !== -1 || ck.indexOf(`${v}++`) !== -1 || ck.indexOf(`${v}--`) !== -1
              || ck.indexOf(`++${v}`) !== -1 || ck.indexOf(`--${v}`) !== -1) {
            strVars.delete(v);
          }
        }
      }
    }
    if (depth <= 0) {
      closed = depth === 0;
      break;
    }
  }
  if (!closed) strVars.clear();
}

/** Appends a factual note to an existing `// ...` comment without duplicating it. */
function appendComment(cmt, note) {
  if (!note) return cmt;
  if (!cmt) return `// ${note}`;
  if (cmt.indexOf(note) === -1) return `${cmt}; ${note}`;
  const body = cmt.replace(CMT_PREFIX_RE, '');
  const parts = body.split(CMT_SEP_RE);
  if (parts.includes(note)) return cmt;
  return `${cmt}; ${note}`;
}

function normalizeSingleRegStackToken(token) {
  // Register token: `X8`, `reg: w0`, `register: fp`
  const reg = REG_TOK_RE.exec(token);
  if (reg) return reg[1].toLowerCase();

  // Stack / frame offset in hex: `[sp + 0x1c]`, `sp+0x001c`, `[frame+0x10]`, `[fp-0x8]`
  const spHex = SP_HEX_TOK_RE.exec(token);
  if (spHex) {
    const base = spHex[1].toLowerCase() === 'frame' ? 'sp' : spHex[1].toLowerCase();
    const hex = BigInt('0x' + spHex[3]).toString(16).toUpperCase();
    return `[${base}${spHex[2]}0x${hex}]`;
  }

  // Stack / frame offset in decimal: `[sp+16]`, `[fp - 8]`
  const spDec = SP_DEC_TOK_RE.exec(token);
  if (spDec) {
    const base = spDec[1].toLowerCase() === 'frame' ? 'sp' : spDec[1].toLowerCase();
    const hex = BigInt(spDec[3]).toString(16).toUpperCase();
    return `[${base}${spDec[2]}0x${hex}]`;
  }

  // Legacy local_sp_XX / local_frame_XX token
  const locSp = LOC_SP_TOK_RE.exec(token);
  if (locSp) {
    const hex = BigInt('0x' + locSp[1]).toString(16).toUpperCase();
    return `[sp+0x${hex}]`;
  }

  // Bare bracketed `[sp]` or `[fp]`
  const bareSp = BARE_SP_TOK_RE.exec(token);
  if (bareSp) return `[${bareSp[1].toLowerCase()}+0x0]`;

  return null;
}

/** Normalizes register and stack-slot comments into `// x8`, `// [sp+0x1C]`, or comma-separated multi-slot forms. */
function normalizeRegStackComment(cmt) {
  if (!cmt || cmt.length > 160 || cmt.charCodeAt(0) !== 47 || cmt.charCodeAt(1) !== 47) return cmt;
  if (cmt.indexOf('"') !== -1 || cmt.indexOf(';') !== -1) return cmt;

  const body = cmt.slice(2).trim();
  if (!body) return cmt;

  if (body.indexOf(',') === -1) {
    const norm = normalizeSingleRegStackToken(body);
    return norm ? `// ${norm}` : cmt;
  }

  const rawParts = body.split(',');
  const normParts = new Array(rawParts.length);
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i].trim();
    if (!part) return cmt;
    const norm = normalizeSingleRegStackToken(part);
    if (!norm) return cmt;
    normParts[i] = norm;
  }
  const rebuilt = `// ${normParts.join(', ')}`;
  return rebuilt === cmt ? cmt : rebuilt;
}

/** True when a bare hex literal at `[start, end)` sits in a safe pointer context. O(1). */
function isSafePointerHexContext(code, start, end) {
  const wasmOk = namesIsSafePtrHexWasm(code, start, end);
  if (wasmOk !== null) return wasmOk;
  let li = start - 1;
  while (li >= 0 && isSpaceCode(code.charCodeAt(li))) li--;
  let ri = end;
  while (ri < code.length && isSpaceCode(code.charCodeAt(ri))) ri++;

  // Require a clean delimiter on the right (and reject arithmetic/bitwise/shift/subscript/ordering ops).
  if (ri < code.length) {
    const rc = code.charCodeAt(ri);
    const rightDelim = rc === 59 /* ; */ || rc === 44 /* , */ || rc === 41 /* ) */
      || rc === 58 /* : */ || rc === 63 /* ? */;
    if (!rightDelim) {
      const rc2 = ri + 1 < code.length ? code.charCodeAt(ri + 1) : 0;
      if (!((rc === 61 /* = */ || rc === 33 /* ! */) && rc2 === 61 /* = */)) {
        return false;
      }
    }
  }

  // Require a clear pointer-compatible boundary on the left.
  if (li < 0) return true;
  const lc = code.charCodeAt(li);
  if (lc === 40 /* ( */ || lc === 41 /* ) */ || lc === 44 /* , */
      || lc === 63 /* ? */ || lc === 58 /* : */) {
    return true;
  }
  if (lc === 61 /* = */) {
    if (li === 0) return true;
    const prev = code.charCodeAt(li - 1);
    if (prev === 61 /* = */ || prev === 33 /* ! */) return true;
    if (prev === 43 || prev === 45 || prev === 42 || prev === 47 || prev === 37
        || prev === 38 || prev === 124 || prev === 94 || prev === 60 || prev === 62) {
      return false;
    }
    return true;
  }
  if (lc === 110 /* n */ && li >= 5
      && code.charCodeAt(li - 1) === 114 /* r */
      && code.charCodeAt(li - 2) === 117 /* u */
      && code.charCodeAt(li - 3) === 116 /* t */
      && code.charCodeAt(li - 4) === 101 /* e */
      && code.charCodeAt(li - 5) === 114 /* r */
      && (li === 5 || !isIdentCharCode(code.charCodeAt(li - 6)))) {
    return true;
  }
  return false;
}

function insideAnySpan(pos, spans) {
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    if (pos >= s.start && pos < s.end) return true;
  }
  return false;
}

/** Collects non-pointer call argument spans in `code` in a single O(L) scan. */
function collectNonPtrSpans(code) {
  const spans = [];
  if (code.indexOf('(') === -1) return spans;
  CALL_HEAD_RE.lastIndex = 0;
  let m;
  while ((m = CALL_HEAD_RE.exec(code)) !== null) {
    const name = m[1];
    if (KEYWORDS.has(name) || TYPE_WORDS.has(name)) continue;
    const isPureNonPtr = PURE_NON_PTR_CALLS.has(name);
    const paramTypes = isPureNonPtr ? null : callParamTypes(name);
    if (!isPureNonPtr && !paramTypes) continue;
    const open = m.index + m[0].length - 1;
    const close = matchParen(code, open);
    if (close < 0) continue;
    const argSpans = splitTopSpansRange(code, open + 1, close, 44 /* , */);
    for (let argIdx = 0; argIdx < argSpans.length; argIdx++) {
      if (isPureNonPtr || (argIdx < paramTypes.length && paramTypes[argIdx] && paramTypes[argIdx] !== 'ptr')) {
        spans.push({ start: argSpans[argIdx].start, end: argSpans[argIdx].end });
      }
    }
  }
  return spans;
}

function commentHasNote(cmt, note) {
  if (!cmt || !note || cmt.indexOf(note) === -1) return false;
  const body = cmt.replace(CMT_PREFIX_RE, '');
  return body.split(CMT_SEP_RE).includes(note);
}

function isPreludeBufferLine(code) {
  return code.length > 200 && code.charCodeAt(0) === 115 /* s */
    && code.startsWith('static _Alignas(') && code.indexOf('__hex_global_') !== -1
    && code.indexOf('= { 0x') !== -1;
}

/** True when identifier at `start` is preceded by `.`, `->`, or `::`. O(1). */
function isMemberOrScopeAccess(code, start) {
  let p = start - 1;
  while (p >= 0 && isSpaceCode(code.charCodeAt(p))) p--;
  if (p < 0) return false;
  const pc = code.charCodeAt(p);
  if (pc === 46 /* . */) return true;
  if (pc === 62 /* > */ && p > 0 && code.charCodeAt(p - 1) === 45 /* - */) return true;
  if (pc === 58 /* : */ && p > 0 && code.charCodeAt(p - 1) === 58 /* : */) return true;
  return false;
}

/**
 * Extracts declared local variable names from a single- or multi-declarator
 * C local declaration statement, or returns null if `code` is not a local decl.
 */
function extractDeclaredLocals(code, isDeclKind) {
  const trimmed = code.trim();
  const len = trimmed.length;
  if (len < 4 || trimmed.charCodeAt(len - 1) !== 59 /* ; */) return null;
  const fc = trimmed.charCodeAt(0);
  if (fc === 123 /* { */ || fc === 125 /* } */ || fc === 42 /* * */
      || fc === 40 /* ( */ || fc === 47 /* / */ || fc === 35 /* # */) {
    return null;
  }
  if (STORAGE_SKIP_RE.test(trimmed)) return null;

  const pm = DECL_TYPE_PREFIX_RE.exec(trimmed);
  if (!pm) return null;
  const firstTokenEnd = trimmed.search(FIRST_TOK_SEP_RE);
  const firstWord = firstTokenEnd > 0 ? trimmed.slice(0, firstTokenEnd) : pm[1];
  if (KEYWORDS.has(firstWord)) return null;
  if (!isDeclKind && !TYPE_WORDS.has(firstWord) && !TYPE_WORDS.has(pm[1])) return null;

  const restStart = pm[0].length;
  const restEnd = len - 1; // drop trailing ';'
  if (restStart >= restEnd) return null;

  const spans = splitTopSpansRange(trimmed, restStart, restEnd, 44 /* , */);
  const names = [];
  for (let i = 0; i < spans.length; i++) {
    const part = spans[i].text.trim().replace(DECL_LEAD_QUAL_RE, '');
    const im = DECL_IDENT_RE.exec(part) ?? (part.charCodeAt(0) === 40 /* ( */ ? DECL_FN_PTR_IDENT_RE.exec(part) : null);
    if (!im) return null;
    if (KEYWORDS.has(im[1]) || TYPE_WORDS.has(im[1])) return null;
    names.push(im[1]);
  }
  return names.length > 0 ? names : null;
}

/** Finds matching `(` for `)` at `close` by scanning backwards. O(L). */
function matchParenBackward(s, close) {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const c = s.charCodeAt(i);
    if (c === 41 /* ) */) depth++;
    else if (c === 40 /* ( */) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Finds the function signature record index in `recs`, if one is present
 * (either explicitly marked `kind === 'sig'` or immediately preceding the
 * opening `{` of the function body).
 */
/**
 * Validates record shapes AND locates the function signature record index in a single O(N) pass.
 */
function validateAndFindSignatureIndex(recs) {
  let sigIdx = -1;
  let openIdx = -1;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (!r || typeof r !== 'object') bail();
    if (r.blank || r.removed) continue;
    if (typeof r.code !== 'string') bail();
    if (r.lits != null && !Array.isArray(r.lits)) bail();
    if (r.cmt != null && typeof r.cmt !== 'string') bail();
    if (sigIdx < 0 && r.kind === 'sig') {
      sigIdx = i;
    } else if (sigIdx < 0 && openIdx < 0 && r.code.trim() === '{') {
      openIdx = i;
    }
  }
  if (sigIdx >= 0) return sigIdx;
  if (openIdx <= 0) return -1;
  for (let i = openIdx - 1; i >= 0; i--) {
    const r = recs[i];
    if (!r || r.blank || r.removed) continue;
    const t = r.code.trim();
    if (!t || t.startsWith('//')) continue;
    if (t.endsWith(';') || !t.endsWith(')')) return -1;
    if (CTRL_HEAD_RE.test(t) || IF_HEAD_RE.test(t)) return -1;
    return i;
  }
  return -1;
}

/**
 * Inspects the function signature for mixed `arg0..arg7` + `a1..a8` parameters
 * without scanning the body (the body scan is fused with local vN compaction).
 */
function parseMixedArgSignature(recs, sigIdx) {
  if (sigIdx < 0) return null;
  const sigCode = recs[sigIdx].code;
  const trimmedEnd = sigCode.trimEnd();
  if (!trimmedEnd.endsWith(')')) return null;
  const close = trimmedEnd.length - 1;
  const open = matchParenBackward(sigCode, close);
  if (open < 0) return null;

  const paramSpans = splitTopSpansRange(sigCode, open + 1, close, 44 /* , */);
  const argParams = [];
  let hasAParam = false;
  for (let i = 0; i < paramSpans.length; i++) {
    const text = paramSpans[i].text.trim();
    if (!text || text === 'void' || text === '...') continue;
    const pm = PARAM_TAIL_IDENT_RE.exec(text) ?? PARAM_FN_PTR_IDENT_RE.exec(text);
    if (!pm) continue;
    const name = pm[1];
    if (TYPE_WORDS.has(name) || KEYWORDS.has(name)) continue;
    const am = ARG_PARAM_RE.exec(name);
    if (am) {
      argParams.push({ name, idx: Number(am[1]) });
    } else if (A_PARAM_RE.test(name)) {
      hasAParam = true;
    }
  }
  if (argParams.length === 0 || !hasAParam) return null;

  const usedA = new Set();
  const sigParamsSlice = sigCode.slice(open + 1, close);
  if (sigParamsSlice.indexOf('a') !== -1) {
    collectIdentMatches(sigParamsSlice, 97 /* a */, (tok) => {
      if (A_PARAM_RE.test(tok)) usedA.add(tok);
    });
  }
  return { sigIdx, paramOpen: open, paramClose: close, argParams, usedA };
}

/**
 * Compacts declared `v1, v2, ...` local variable numbering when dead-var
 * elimination left gaps, preserving relative order and never colliding with
 * any undeclared/reserved `vK` identifier in `recs`. O(N).
 */
/**
 * Single-pass O(L) identifier scanner for tokens starting with `leadCharCode`
 * that skips string/char literals, `//` line comments, and `.` / `->` / `::` member/scope accesses.
 */
function collectIdentMatches(code, leadCharCode, onToken) {
  const len = code.length;
  let i = 0;
  while (i < len) {
    const c = code.charCodeAt(i);
    if (c === 34 /* " */ || c === 39 /* ' */) {
      const quote = c;
      i++;
      while (i < len) {
        const ch = code.charCodeAt(i);
        if (ch === 92 /* \ */) {
          i += 2;
          continue;
        }
        i++;
        if (ch === quote) break;
      }
      continue;
    }
    if (c === 47 /* / */ && i + 1 < len && code.charCodeAt(i + 1) === 47 /* / */) {
      break;
    }
    if (c === 47 /* / */ && i + 1 < len && code.charCodeAt(i + 1) === 42 /* * */) {
      i += 2;
      while (i + 1 < len && !(code.charCodeAt(i) === 42 /* * */ && code.charCodeAt(i + 1) === 47 /* / */)) i++;
      i = i + 1 < len ? i + 2 : len;
      continue;
    }
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      const start = i;
      i++;
      while (i < len && isIdentCharCode(code.charCodeAt(i))) i++;
      if (c === leadCharCode && !isMemberOrScopeAccess(code, start)) {
        onToken(code.slice(start, i));
      }
      continue;
    }
    i++;
  }
}

/**
 * Annotates `// helper functions shown on their own pages: sub_XXXX, ...` lines
 * inline with real binary symbols from `lookupSym` without creating duplicate `//` comments.
 */
function annotateHelperPageComment(code, lookupSym) {
  if (!lookupSym || !HELPER_PAGE_CMT_RE.test(code) || !hasWordPrefix(code, 'sub_')) return code;
  SUB_REF_RE.lastIndex = 0;
  let out = '';
  let last = 0;
  let m;
  while ((m = SUB_REF_RE.exec(code)) !== null) {
    const full = m[1];
    const sym = lookupSym(BigInt('0x' + m[2]));
    if (!sym || sym === full || containsIdentToken(code, sym)) continue;
    const end = m.index + m[0].length;
    out += code.slice(last, end) + ` (${sym})`;
    last = end;
  }
  return last === 0 ? code : out + code.slice(last);
}

function extractSignatureParamNames(recs, sigIdx) {
  const names = new Set();
  if (sigIdx < 0 || !recs[sigIdx]?.code) return names;
  const sigCode = recs[sigIdx].code;
  const trimmedEnd = sigCode.trimEnd();
  let scanSlice = '';
  const close = trimmedEnd.endsWith('{')
    ? trimmedEnd.slice(0, -1).trimEnd().length - 1
    : trimmedEnd.length - 1;
  if (close >= 0 && sigCode.charCodeAt(close) === 41 /* ) */) {
    const open = matchParenBackward(sigCode, close);
    if (open >= 0) scanSlice = sigCode.slice(open + 1, close);
  }
  if (!scanSlice) return names;
  const spans = splitTopSpansRange(scanSlice, 0, scanSlice.length, 44 /* , */);
  for (let i = 0; i < spans.length; i++) {
    const part = spans[i].text.trim();
    if (!part || part === 'void' || part === '...') continue;
    const fnPtr = /\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/.exec(part);
    if (fnPtr) { names.add(fnPtr[1]); continue; }
    const noArr = part.replace(/(?:\s*\[[^\]]*\])+\s*$/, '').trim();
    const tail = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(noArr);
    if (tail && tail[1] !== 'void') names.add(tail[1]);
  }
  return names;
}

function buildIdentifierRenamePlans(recs, startIdx, sigIdx) {
  const argSig = parseMixedArgSignature(recs, sigIdx);
  const usedA = argSig ? argSig.usedA : null;
  const sigParamNames = extractSignatureParamNames(recs, sigIdx);
  const declaredVNums = new Set();
  const allVNums = new Set();
  const addVToken = (tok) => {
    const vm = V_LOCAL_RE.exec(tok);
    if (vm) allVNums.add(Number(vm[1]));
  };
  const addAToken = usedA
    ? (tok) => {
      if (A_PARAM_RE.test(tok)) usedA.add(tok);
    }
    : null;

  if (sigIdx >= 0) {
    const sigCode = recs[sigIdx].code;
    if (sigCode.indexOf('v') !== -1) {
      const trimmedEnd = sigCode.trimEnd();
      let scanSlice = sigCode;
      if (trimmedEnd.endsWith(')')) {
        const close = trimmedEnd.length - 1;
        const open = matchParenBackward(sigCode, close);
        if (open >= 0) scanSlice = sigCode.slice(open + 1, close);
      }
      if (scanSlice.indexOf('v') !== -1) {
        collectIdentMatches(scanSlice, 118 /* v */, addVToken);
      }
    }
  }

  for (let i = startIdx; i < recs.length; i++) {
    const r = recs[i];
    if (!r || r.blank || r.removed) continue;
    const code = r.code;
    if (isPreludeBufferLine(code)) continue;
    const hasV = code.indexOf('v') !== -1;
    const hasA = usedA !== null && code.indexOf('a') !== -1;
    if (!hasV && !hasA) continue;
    if (startsWithLineComment(code)) continue;
    if (hasV) {
      const declNames = extractDeclaredLocals(code, r.kind === 'decl');
      if (declNames) {
        for (let j = 0; j < declNames.length; j++) {
          if (sigParamNames.has(declNames[j])) continue;
          const vm = V_LOCAL_RE.exec(declNames[j]);
          if (vm) declaredVNums.add(Number(vm[1]));
        }
      }
      collectIdentMatches(code, 118 /* v */, addVToken);
    }
    if (hasA) {
      collectIdentMatches(code, 97 /* a */, addAToken);
    }
  }

  let argPlan = null;
  if (argSig) {
    const argRenameMap = new Map();
    for (let i = 0; i < argSig.argParams.length; i++) {
      const { name, idx } = argSig.argParams[i];
      const target = `a${idx + 1}`;
      if (usedA.has(target)) continue;
      argRenameMap.set(name, target);
      usedA.add(target);
    }
    if (argRenameMap.size > 0) {
      argPlan = { sigIdx: argSig.sigIdx, paramOpen: argSig.paramOpen, paramClose: argSig.paramClose, renameMap: argRenameMap };
    }
  }

  let localRenameMap = null;
  if (declaredVNums.size > 0) {
    const sorted = [...declaredVNums].sort((a, b) => a - b);
    if (sorted[sorted.length - 1] !== sorted.length) {
      const reserved = new Set();
      for (const n of allVNums) {
        if (!declaredVNums.has(n)) reserved.add(n);
      }
      const renameMap = new Map();
      let nextSlot = 1;
      for (let i = 0; i < sorted.length; i++) {
        while (reserved.has(nextSlot)) nextSlot++;
        const orig = sorted[i];
        if (orig !== nextSlot) {
          renameMap.set(`v${orig}`, `v${nextSlot}`);
        }
        nextSlot++;
      }
      if (renameMap.size > 0) localRenameMap = renameMap;
    }
  }

  let bodyRenameMap = localRenameMap;
  if (argPlan) {
    if (localRenameMap) {
      bodyRenameMap = new Map(localRenameMap);
      for (const [k, v] of argPlan.renameMap) bodyRenameMap.set(k, v);
    } else {
      bodyRenameMap = argPlan.renameMap;
    }
  }
  return { argPlan, bodyRenameMap };
}

/**
 * Single-pass O(L) identifier renamer that skips string/char literals,
 * line comments, and `.` / `->` / `::` member/scope accesses.
 */
function collectAllIdents(code, outSet) {
  const len = code.length;
  let i = 0;
  while (i < len) {
    const c = code.charCodeAt(i);
    if (c === 34 /* " */ || c === 39 /* ' */) {
      const quote = c;
      i++;
      while (i < len) {
        const ch = code.charCodeAt(i);
        if (ch === 92 /* \ */) { i += 2; continue; }
        i++;
        if (ch === quote) break;
      }
      continue;
    }
    if (c === 47 /* / */ && i + 1 < len && code.charCodeAt(i + 1) === 47 /* / */) break;
    if (c === 47 /* / */ && i + 1 < len && code.charCodeAt(i + 1) === 42 /* * */) {
      i += 2;
      while (i + 1 < len && !(code.charCodeAt(i) === 42 /* * */ && code.charCodeAt(i + 1) === 47 /* / */)) i++;
      i = i + 1 < len ? i + 2 : len;
      continue;
    }
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      const start = i;
      i++;
      while (i < len && isIdentCharCode(code.charCodeAt(i))) i++;
      if (!isMemberOrScopeAccess(code, start)) {
        outSet.add(code.slice(start, i));
      }
      continue;
    }
    i++;
  }
}

/**
 * Renames declared local variables that still hold raw register names
 * (`sp`, `x0..x30`, `w0..w30`, `q0..q31`, `fp`, `lr`, `xzr`, `wzr`) into
 * clean collision-free local names (`stack_ptr` / `local_N`) without touching
 * `v1..vN`, parameters, globals, struct fields, strings, or comments.
 */
function buildRegisterLocalRenameMap(recs, startIdx, sigIdx) {
  const sigParamNames = extractSignatureParamNames(recs, sigIdx);
  const declaredRegs = [];
  const declaredRegSet = new Set();
  for (let i = startIdx; i < recs.length; i++) {
    const r = recs[i];
    if (!r || r.blank || r.removed) continue;
    const code = r.code;
    if (isPreludeBufferLine(code) || code.trimStart().startsWith('//')) continue;
    const declNames = extractDeclaredLocals(code, r.kind === 'decl');
    if (!declNames) continue;
    for (let j = 0; j < declNames.length; j++) {
      const name = declNames[j];
      if (sigParamNames.has(name)) continue;
      if (RAW_REG_LOCAL_RE.test(name) && !declaredRegSet.has(name)) {
        declaredRegSet.add(name);
        declaredRegs.push(name);
      }
    }
  }
  if (declaredRegs.length === 0) return null;

  const usedIdents = new Set();
  if (sigIdx >= 0) collectAllIdents(recs[sigIdx].code, usedIdents);
  for (let i = startIdx; i < recs.length; i++) {
    const r = recs[i];
    if (!r || r.blank || r.removed) continue;
    const code = r.code;
    if (isPreludeBufferLine(code) || code.trimStart().startsWith('//')) continue;
    collectAllIdents(code, usedIdents);
  }

  const renameMap = new Map();
  let nextLocal = 1;
  for (let i = 0; i < declaredRegs.length; i++) {
    const reg = declaredRegs[i];
    let target;
    if (reg === 'sp') {
      target = 'stack_ptr';
      let k = 1;
      while (usedIdents.has(target)) target = `stack_ptr_${k++}`;
    } else {
      do { target = `local_${nextLocal++}`; } while (usedIdents.has(target));
    }
    renameMap.set(reg, target);
    usedIdents.add(target);
  }
  return renameMap.size > 0 ? renameMap : null;
}

function replaceIdentifiers(code, renameMap, firstCharCodes = null) {
  let out = '';
  let last = 0;
  const len = code.length;
  let i = 0;
  while (i < len) {
    const c = code.charCodeAt(i);
    if (c === 34 /* " */ || c === 39 /* ' */) {
      const quote = c;
      i++;
      while (i < len) {
        const ch = code.charCodeAt(i);
        if (ch === 92 /* \ */) {
          i += 2;
          continue;
        }
        i++;
        if (ch === quote) break;
      }
      continue;
    }
    if (c === 47 /* / */ && i + 1 < len && code.charCodeAt(i + 1) === 47 /* / */) {
      break;
    }
    if (c === 47 /* / */ && i + 1 < len && code.charCodeAt(i + 1) === 42 /* * */) {
      i += 2;
      while (i + 1 < len && !(code.charCodeAt(i) === 42 /* * */ && code.charCodeAt(i + 1) === 47 /* / */)) i++;
      i = i + 1 < len ? i + 2 : len;
      continue;
    }
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      const start = i;
      i++;
      while (i < len && isIdentCharCode(code.charCodeAt(i))) i++;
      if (!firstCharCodes || firstCharCodes.has(c)) {
        const tok = code.slice(start, i);
        const repl = renameMap.get(tok);
        if (repl !== undefined && !isMemberOrScopeAccess(code, start)) {
          out += code.slice(last, start) + repl;
          last = i;
        }
      }
      continue;
    }
    i++;
  }
  return last === 0 ? code : out + code.slice(last);
}

/**
 * Applies string literalization/annotation, real binary symbol annotation,
 * readable hex/char constant comments, and register/stack comment normalization.
 *
 * @param {Array<{src?:any, indent:number, code:string, lits:string[], cmt:string, blank?:boolean, kind?:string|null, removed?:boolean}>} recs
 * @param {{ stringAt?: (addr: string | bigint | number) => string | null, symbolAt?: ((addr: bigint | number) => string | null) | Map<any, string> | Record<string, string> }} [options]
 * @returns {Array<object> | null}
 */
export function annotateNames(recs, options = {}) {
  try {
    return run(recs, options);
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}

function run(recs, options) {
  if (!Array.isArray(recs) || recs.length === 0) return null;
  const opts = options && typeof options === 'object' ? options : {};
  // REG-ELF-DISPLAY-STRINGS: the Clean View argument pass has already
  // annotated these addresses. Do not reinterpret its retained operands.
  const stringAt = typeof opts.stringAt === 'function' && !opts.stringAt.addressEvidenceOnly ? opts.stringAt : null;
  const symbolAt = makeSymbolLookup(opts.symbolAt);

  // Per-invocation memoization for string and symbol lookups.
  const stringCache = stringAt ? new Map() : null;
  const lookupStr = stringAt
    ? (raw) => {
      if (stringCache.has(raw)) return stringCache.get(raw);
      const val = lookupString(stringAt, raw);
      stringCache.set(raw, val);
      return val;
    }
    : null;

  const symbolCache = symbolAt ? new Map() : null;
  const lookupSym = symbolAt
    ? (addr) => {
      if (symbolCache.has(addr)) return symbolCache.get(addr);
      const val = symbolAt(addr);
      symbolCache.set(addr, val);
      return val;
    }
    : null;

  const hasLookups = lookupStr !== null || lookupSym !== null;

  // Single-pass validation + signature lookup, followed by single-pass identifier pre-scan.
  const sigIdx = validateAndFindSignatureIndex(recs);
  const bodyStartIdx = sigIdx >= 0 ? sigIdx + 1 : 0;
  const { argPlan, bodyRenameMap: baseBodyRenameMap } = buildIdentifierRenamePlans(recs, bodyStartIdx, sigIdx);
  const regRenameMap = buildRegisterLocalRenameMap(recs, bodyStartIdx, sigIdx);
  let bodyRenameMap = baseBodyRenameMap;
  if (regRenameMap) {
    bodyRenameMap = bodyRenameMap ? new Map(bodyRenameMap) : new Map();
    for (const [k, v] of regRenameMap) if (!bodyRenameMap.has(k)) bodyRenameMap.set(k, v);
  }
  let bodyRenameFirstChars = null;
  if (bodyRenameMap && bodyRenameMap.size > 0) {
    bodyRenameFirstChars = new Set();
    for (const k of bodyRenameMap.keys()) bodyRenameFirstChars.add(k.charCodeAt(0));
  }

  let out = null;
  const writeChanged = (idx, nextRec) => {
    if (out === null) {
      out = recs.slice();
    }
    out[idx] = nextRec;
  };
  // Straight-line basic-block map from local/param name -> quoted C string literal.
  let strVars = null;

  for (let idx = 0; idx < recs.length; idx++) {
    const r = recs[idx];
    if (r.blank || r.removed) {
      continue;
    }

    let code = r.code;
    let lits = Array.isArray(r.lits) ? r.lits : [];
    let cmt = typeof r.cmt === 'string' ? r.cmt : '';
    const origCode = code;
    const origLits = lits;
    const origCmt = cmt;

    const isPreludeBuf = isPreludeBufferLine(code);

    // Apply mixed signature param normalization and/or local vN compaction.
    if (!isPreludeBuf) {
      if (argPlan && idx === argPlan.sigIdx) {
        const inner = code.slice(argPlan.paramOpen + 1, argPlan.paramClose);
        const nextInner = replaceIdentifiers(inner, argPlan.renameMap);
        if (nextInner !== inner) {
          code = code.slice(0, argPlan.paramOpen + 1) + nextInner + code.slice(argPlan.paramClose);
        }
      } else if (bodyRenameMap && idx >= bodyStartIdx) {
        const t = code.trimStart();
        if (!t.startsWith('//') && !STORAGE_SKIP_RE.test(t)) {
          code = replaceIdentifiers(code, bodyRenameMap, bodyRenameFirstChars);
        }
      }
    }

    // 4. Normalize existing register / stack-slot comments.
    if (cmt) {
      cmt = normalizeRegStackComment(cmt);
    }

    // Standalone comment lines: only annotate helper-page `sub_XXXX` listings inline, never attach duplicate `//`.
    if (!isPreludeBuf && startsWithLineComment(code)) {
      if (lookupSym) {
        code = annotateHelperPageComment(code, lookupSym);
      }
      if (code !== origCode || cmt !== origCmt) {
        writeChanged(idx, { ...r, code, lits, cmt });
      }
      continue;
    }

    // Fast path: skip compiler prelude byte-array buffers and lines with no hex/`global_`/`sub_` tokens
    // unless a tracked straight-line string-pointer variable or string literal assignment is active.
    const hasTrackedStrVars = strVars !== null && strVars.size > 0;
    const hasExistingLit = lits.length > 0 && code.indexOf('__hexlit') !== -1;
    const hasInteresting = hasLookups
      ? (code.indexOf('0x') !== -1 || code.indexOf('0X') !== -1 || code.indexOf('global_') !== -1 || code.indexOf('sub_') !== -1)
      : (code.indexOf('0x') !== -1 || code.indexOf('0X') !== -1);
    if (isPreludeBuf || (!hasInteresting && !hasTrackedStrVars && !hasExistingLit)) {
      if (code !== origCode || cmt !== origCmt) {
        writeChanged(idx, { ...r, code, lits, cmt });
      }
      continue;
    }

    let isBlockBoundary = false;
    if (hasTrackedStrVars) {
      const t0 = code.trimStart();
      const fc = t0.length > 0 ? t0.charCodeAt(0) : 0;
      const isDoHead = t0 === 'do' || t0 === 'do {';
      if (isDoHead) {
        let openIdx = t0 === 'do {' ? idx : -1;
        if (openIdx < 0) {
          for (let n = idx + 1; n < recs.length; n++) {
            const rn = recs[n];
            if (!rn || rn.blank || rn.removed) continue;
            if (rn.code.trim() === '{') openIdx = n;
            break;
          }
        }
        if (openIdx >= 0) {
          pruneMutatedStrVarsInBlock(recs, openIdx, strVars);
        } else {
          strVars.clear();
        }
        isBlockBoundary = true;
      } else if (fc === 123 /* { */ && t0 === '{') {
        // Opening `{` immediately after `do` already pruned strVars above; keep surviving invariant vars.
        let prevNonBlank = null;
        for (let p = idx - 1; p >= 0; p--) {
          const rp = recs[p];
          if (!rp || rp.blank || rp.removed) continue;
          prevNonBlank = rp.code.trim();
          break;
        }
        isBlockBoundary = true;
        if (prevNonBlank !== 'do') strVars.clear();
      } else {
        isBlockBoundary = fc === 123 /* { */ || fc === 125 /* } */
          || CTRL_HEAD_RE.test(t0) || LABEL_LINE_RE.test(t0);
        if (isBlockBoundary) strVars.clear();
      }
    }

    const hexFlags = scanHexFlags(code);
    const hasHex3Plus = (hexFlags & HEX_3_PLUS) !== 0;
    const hasGlobal = hasLookups && hasWordPrefix(code, 'global_');
    let annotatedAddresses = null;

    // 1. String literalization for pointer-context call args, explicit `(const char *)` casts, and comments.
    if (lookupStr && (hexFlags !== 0 || hasGlobal)) {
      const nonPtrSpans = [];
      let notText = null;
      let materializedStrings = null;

      if ((hasHex3Plus || hasGlobal) && code.indexOf('(') !== -1) {
        CALL_HEAD_RE.lastIndex = 0;
        let m;
        while ((m = CALL_HEAD_RE.exec(code)) !== null) {
          const name = m[1];
          if (KEYWORDS.has(name) || TYPE_WORDS.has(name)) continue;
          const open = m.index + m[0].length - 1;
          const close = matchParen(code, open);
          if (close < 0) continue;

          const isPureNonPtr = PURE_NON_PTR_CALLS.has(name);
          const paramTypes = isPureNonPtr ? null : callParamTypes(name);
          const argSpans = splitTopSpansRange(code, open + 1, close, 44 /* , */);

          let touched = false;
          const nextArgs = new Array(argSpans.length);
          for (let argIdx = 0; argIdx < argSpans.length; argIdx++) {
            const arg = argSpans[argIdx];
            const isNonPtr = isPureNonPtr
              || (paramTypes && argIdx < paramTypes.length && paramTypes[argIdx] && paramTypes[argIdx] !== 'ptr');
            if (isNonPtr) {
              nonPtrSpans.push({ start: arg.start, end: arg.end });
              if (!notText) notText = new Set();
              notText.add(arg.text.trim());
              if (arg.text.indexOf('0x') !== -1 || arg.text.indexOf('0X') !== -1) {
                HEX_TOKEN_RE.lastIndex = 0;
                let hm;
                while ((hm = HEX_TOKEN_RE.exec(arg.text)) !== null) notText.add(hm[0]);
              }
              nextArgs[argIdx] = arg.text;
              continue;
            }
            if (arg.text.indexOf('0x') === -1 && arg.text.indexOf('0X') === -1 && arg.text.indexOf('global_') === -1) {
              nextArgs[argIdx] = arg.text;
              continue;
            }
            const am = CALL_ARG_ADDR_RE.exec(arg.text);
            if (!am) {
              nextArgs[argIdx] = arg.text;
              continue;
            }
            const text = lookupStr(am[1] ?? am[2]);
            if (text == null) {
              nextArgs[argIdx] = arg.text;
              continue;
            }
            touched = true;
            const quoted = cStringLiteral(text);
            if (!materializedStrings) materializedStrings = new Set();
            materializedStrings.add(quoted);
            if (lits === origLits) lits = lits.slice();
            lits.push(quoted);
            const leadSpace = arg.text.length > 0 && isSpaceCode(arg.text.charCodeAt(0)) ? ' ' : '';
            nextArgs[argIdx] = `${leadSpace}__hexlit${lits.length - 1}__`;
          }

          if (touched) {
            code = code.slice(0, open + 1) + nextArgs.join(',') + code.slice(close);
            CALL_HEAD_RE.lastIndex = open + 1;
          }
        }
      }

      if (code.indexOf('char') !== -1) {
        CHAR_CAST_RE.lastIndex = 0;
        code = code.replace(CHAR_CAST_RE, (all, lit1, lit2) => {
          const lit = lit1 ?? lit2;
          const text = lookupStr(lit);
          if (text == null) return all;
          const quoted = cStringLiteral(text);
          if (!materializedStrings) materializedStrings = new Set();
          materializedStrings.add(quoted);
          if (lits === origLits) lits = lits.slice();
          lits.push(quoted);
          return `__hexlit${lits.length - 1}__`;
        });
      }

      // Drop any now-redundant `"text"` note from `cmt` if that exact string was materialized in code.
      if (materializedStrings && materializedStrings.size > 0 && cmt) {
        const parts = cmt.replace(CMT_PREFIX_RE, '').split(CMT_SEP_RE);
        const kept = parts.filter((p) => p && !materializedStrings.has(p.trim()));
        if (kept.length !== parts.length) {
          cmt = kept.length > 0 ? `// ${kept.join('; ')}` : '';
        }
      }

      // Remaining `&global_XXXX` or safe pointer-context hex addresses get `// "text"`.
      if (hasHex3Plus || hasGlobal) {
        let curNonPtrSpans = code === origCode ? nonPtrSpans : null;
        REMAINING_ADDR_RE.lastIndex = 0;
        let m;
        while ((m = REMAINING_ADDR_RE.exec(code)) !== null) {
          const isGlobalAddr = m[1] != null;
          const raw = isGlobalAddr ? m[1] : m[2];
          const pos = m.index;
          const end = pos + m[0].length;
          if (!isGlobalAddr) {
            if (notText && notText.has(raw)) continue;
            if (curNonPtrSpans === null) curNonPtrSpans = collectNonPtrSpans(code);
            if (insideAnySpan(pos, curNonPtrSpans)) continue;
            if (!isSafePointerHexContext(code, pos, end)) continue;
          }
          const text = lookupStr(raw);
          if (text == null) continue;
          const quoted = cStringLiteral(text);
          if (lits.includes(quoted) || cmt.includes(quoted)) continue;
          cmt = appendComment(cmt, quoted);
          const addrVal = parseHexBigInt(raw);
          if (addrVal != null) {
            if (!annotatedAddresses) annotatedAddresses = new Set();
            annotatedAddresses.add(addrVal);
          }
          break;
        }
      }
    }

    // 1b. Straight-line string-pointer variable tracking: annotate pointer-context calls
    // using a local/param that was just bound to a resolved string literal in this block.
    const mayBindStrVar = code.indexOf('=') !== -1 && (hasExistingLit || lits !== origLits || annotatedAddresses !== null || (cmt.length > 0 && cmt.indexOf('"') !== -1));
    if (!isBlockBoundary && ((strVars !== null && strVars.size > 0) || mayBindStrVar)) {
      const trimmedStart = code.trimStart();
      // Check pointer-context call uses of currently tracked string-pointer variables.
      if (strVars && strVars.size > 0 && !cmt && code.indexOf('(') !== -1) {
        CALL_HEAD_RE.lastIndex = 0;
        let cm;
        let foundStrVar = null;
        while ((cm = CALL_HEAD_RE.exec(code)) !== null && !foundStrVar) {
          const name = cm[1];
          if (KEYWORDS.has(name) || TYPE_WORDS.has(name) || PURE_NON_PTR_CALLS.has(name)) continue;
          const open = cm.index + cm[0].length - 1;
          const close = matchParen(code, open);
          if (close < 0) continue;
          const paramTypes = callParamTypes(name);
          const argSpans = splitTopSpansRange(code, open + 1, close, 44 /* , */);
          for (let argIdx = 0; argIdx < argSpans.length; argIdx++) {
            if (paramTypes && argIdx < paramTypes.length && paramTypes[argIdx] && paramTypes[argIdx] !== 'ptr') {
              continue;
            }
            const idMatch = CALL_ARG_IDENT_RE.exec(argSpans[argIdx].text);
            if (idMatch && strVars.has(idMatch[1])) {
              foundStrVar = strVars.get(idMatch[1]);
              break;
            }
          }
        }
        if (foundStrVar && !lits.includes(foundStrVar)) {
          cmt = appendComment(cmt, foundStrVar);
        }
      }

      // Update tracked string-pointer variables for assignments / invalidations on this line.
      if (trimmedStart.startsWith('if') && (trimmedStart.length === 2 || !isIdentCharCode(trimmedStart.charCodeAt(2)))) {
        if (strVars && strVars.size > 0) strVars.clear();
      } else if (trimmedStart.startsWith('return') && (trimmedStart.length === 6 || !isIdentCharCode(trimmedStart.charCodeAt(6)))) {
        if (strVars && strVars.size > 0) strVars.clear();
      } else {
        const assignMatch = STR_VAR_ASSIGN_RE.exec(trimmedStart);
        if (assignMatch) {
          const lhs = assignMatch[1];
          const rhs = assignMatch[2].trim();
          let boundQuoted = null;
          const litOnly = HEUR_LIT_ONLY_RE.exec(rhs);
          if (litOnly) {
            const li = Number(litOnly[1]);
            if (li >= 0 && li < lits.length && typeof lits[li] === 'string' && lits[li].startsWith('"')) {
              boundQuoted = lits[li];
            }
          } else if (lookupStr) {
            const rhsAddr = CALL_ARG_ADDR_RE.exec(rhs);
            if (rhsAddr) {
              const t = lookupStr(rhsAddr[1] ?? rhsAddr[2]);
              if (t != null) boundQuoted = cStringLiteral(t);
            }
          }
          if (boundQuoted) {
            if (!strVars) strVars = new Map();
            strVars.set(lhs, boundQuoted);
          } else if (strVars) {
            strVars.delete(lhs);
          }
        } else if (strVars && strVars.size > 0) {
          const simpleLhs = SIMPLE_ASSIGN_LHS_RE.exec(trimmedStart);
          if (simpleLhs) strVars.delete(simpleLhs[1]);
          if (code.indexOf('&') !== -1 || code.indexOf('++') !== -1 || code.indexOf('--') !== -1) {
            for (const v of strVars.keys()) {
              if (code.indexOf(`&${v}`) !== -1 || code.indexOf(`${v}++`) !== -1 || code.indexOf(`${v}--`) !== -1
                  || code.indexOf(`++${v}`) !== -1 || code.indexOf(`--${v}`) !== -1) {
                strVars.delete(v);
              }
            }
          }
        }
      }
    }

    // 2. Real binary symbol annotations (`options.symbolAt`) — comment-only, never invented.
    if (lookupSym) {
      const hasSub = hasWordPrefix(code, 'sub_');
      const hasStar = hasHex3Plus && code.indexOf('*') !== -1;
      if (hasSub || hasGlobal || hasStar) {
        const symNotes = [];
        const addSym = (addr, existingToken) => {
          if (addr == null) return;
          const sym = lookupSym(addr);
          if (!sym || sym === existingToken) return;
          if (containsIdentToken(code, sym)) return;
          if (symNotes.includes(sym) || commentHasNote(cmt, sym)) return;
          symNotes.push(sym);
          if (!annotatedAddresses) annotatedAddresses = new Set();
          annotatedAddresses.add(addr);
        };

        // `sub_XXXX` calls or references
        if (hasSub) {
          SUB_REF_RE.lastIndex = 0;
          let m;
          while ((m = SUB_REF_RE.exec(code)) !== null) {
            addSym(BigInt('0x' + m[2]), m[1]);
          }
        }

        // Raw function-pointer calls: `((void (*)(void))0x1040)(...)` or `(*(int (*)(int))0x1040)(...)`
        if (hasStar && code.indexOf('(') !== -1) {
          FN_PTR_CALL_RE.lastIndex = 0;
          let m;
          while ((m = FN_PTR_CALL_RE.exec(code)) !== null) {
            addSym(parseHexBigInt(m[1]), null);
          }
        }

        // Known `global_XXXX` references
        if (hasGlobal) {
          GLOBAL_REF_RE.lastIndex = 0;
          let m;
          while ((m = GLOBAL_REF_RE.exec(code)) !== null) {
            addSym(BigInt('0x' + m[2]), m[1]);
          }
        }

        // Direct raw-address memory dereference: `*(T *)0x130A0`
        if (hasStar) {
          RAW_DEREF_RE.lastIndex = 0;
          let m;
          while ((m = RAW_DEREF_RE.exec(code)) !== null) {
            addSym(parseHexBigInt(m[1]), null);
          }
        }

        const limit = symNotes.length < 2 ? symNotes.length : 2;
        for (let si = 0; si < limit; si++) {
          cmt = appendComment(cmt, symNotes[si]);
        }
      }
    }

    // 3. Readable hex / character constant annotations (comment-only, only when no comment yet).
    if (!cmt && (hexFlags & HEX_2_PRINTABLE) !== 0) {
      let charNote1 = null;
      let charNote2 = null;
      let charOverflow = false;
      const pushChar = (raw) => {
        const byte = parseInt(raw.slice(2, 4), 16);
        if (byte < 0x20 || byte > 0x7E) return;
        const lit = asciiCharLiteral(byte);
        if (!lit || lit === charNote1 || lit === charNote2) return;
        if (charNote1 === null) charNote1 = lit;
        else if (charNote2 === null) charNote2 = lit;
        else charOverflow = true;
      };

      // `switch` case with 2-digit hex printable ASCII: `case 0x20:`
      if (code.charCodeAt(0) === 99 /* c */) {
        const caseMatch = CASE_HEX2_RE.exec(code);
        if (caseMatch) pushChar(caseMatch[1]);
      } else if (code.indexOf('==') !== -1 || code.indexOf('!=') !== -1
                 || code.indexOf('<') !== -1 || code.indexOf('>') !== -1) {
        // Comparisons with 2-digit hex printable ASCII: `== 0x20`, `>= 0x30`, `0x41 == x`
        CMP_HEX2_RE.lastIndex = 0;
        let m;
        while ((m = CMP_HEX2_RE.exec(code)) !== null) {
          pushChar(m[1] ?? m[2]);
          if (charOverflow) break;
        }
      }

      if (charNote1 !== null && !charOverflow) {
        cmt = charNote2 !== null ? `// ${charNote1}, ${charNote2}` : `// ${charNote1}`;
      }
    }

    if (!cmt && (hexFlags & HEX_LIMIT_CAND) !== 0) {
      // Standard integer limit & sign-bit mask annotations (comment-only).
      let constNote = null;
      if (code.indexOf('&') !== -1 || code.indexOf('|') !== -1 || code.indexOf('^') !== -1) {
        BITMASK_HEX_RE.lastIndex = 0;
        let m;
        while ((m = BITMASK_HEX_RE.exec(code)) !== null) {
          const v = parseHexBigInt(m[2]);
          if (v != null && (!annotatedAddresses || !annotatedAddresses.has(v)) && BITMASK_CONSTANTS.has(v)) {
            const op = m[1];
            if (op !== '&' && (v === 0x7FFFFFFFn || v === 0x7FFFFFFFFFFFFFFFn)) {
              constNote = v === 0x7FFFFFFFn ? 'INT32_MAX' : 'INT64_MAX';
            } else {
              constNote = BITMASK_CONSTANTS.get(v);
            }
            break;
          }
        }
      }
      if (!constNote) {
        LIMIT_HEX_RE.lastIndex = 0;
        let m;
        while ((m = LIMIT_HEX_RE.exec(code)) !== null) {
          const v = parseHexBigInt(m[1]);
          if (v != null && (!annotatedAddresses || !annotatedAddresses.has(v)) && LIMIT_CONSTANTS.has(v)) {
            constNote = LIMIT_CONSTANTS.get(v);
            break;
          }
        }
      }
      if (constNote) {
        cmt = `// ${constNote}`;
      }
    }

    if (!cmt && (hexFlags & HEX_16_ASCII) !== 0
        && (code.indexOf('==') !== -1 || code.indexOf('!=') !== -1 || code.indexOf('^') !== -1)) {
      const decodedHits = [];
      if (code.indexOf('|') !== -1 && code.indexOf('^') !== -1) {
        OR_FOLD_HEX_RE.lastIndex = 0;
        let m;
        while ((m = OR_FOLD_HEX_RE.exec(code)) !== null) {
          const va = parseHexBigInt(m[1]);
          const vb = parseHexBigInt(m[2]);
          if (va == null || vb == null || (va & vb) !== 0n) continue;
          const comb = va | vb;
          if (comb <= 0xFFFFFFFFFFFFn || comb > 0xFFFFFFFFFFFFFFFFn) continue;
          if (annotatedAddresses && annotatedAddresses.has(comb)) continue;
          const decoded = decodeLittleEndianAsciiBigInt(comb, 8);
          if (decoded) decodedHits.push({ pos: m.index, text: decoded });
        }
      }
      CMP_HEX16_RE.lastIndex = 0;
      let m;
      while ((m = CMP_HEX16_RE.exec(code)) !== null) {
        const raw = m[1] ?? m[2];
        const v = parseHexBigInt(raw);
        if (v != null && annotatedAddresses && annotatedAddresses.has(v)) continue;
        const decoded = decodeLittleEndianAscii8(raw);
        if (decoded) decodedHits.push({ pos: m.index, text: decoded });
      }
      if (decodedHits.length > 0) {
        decodedHits.sort((a, b) => a.pos - b.pos);
        const unique = [];
        for (let di = 0; di < decodedHits.length && unique.length < 3; di++) {
          if (!unique.includes(decodedHits[di].text)) unique.push(decodedHits[di].text);
        }
        cmt = `// ${unique.join(', ')}`;
      }
    }

    if (code !== origCode || lits !== origLits || cmt !== origCmt) {
      writeChanged(idx, { ...r, code, lits, cmt });
    }
  }

  let anyChanged = out !== null;
  if (!out && opts.reexecutable === true && recs.length > 0 && recs.length <= 1200) {
    out = recs.slice();
  }
  if (!out) return null;
  // Semantic naming for reexecutable output: give loop counters (i/j/k),
  // accumulators (sum/acc), return values (res/ret), and secondary v2..v31 temps
  // clean C names that do not collide with ARM64 NEON register names v0..v31.
  if (opts.reexecutable === true && out.length > 0 && out.length <= 1200) {
    const usedIds = new Set(KEYWORDS);
    for (const tw of TYPE_WORDS) usedIds.add(tw);
    for (const r of out) {
      if (!r || r.blank || !r.code) continue;
      for (const m of r.code.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) usedIds.add(m[1]);
    }
    const declaredV = [];
    const seenV = new Set();
    for (let idx = bodyStartIdx; idx < out.length; idx++) {
      const r = out[idx];
      if (!r || r.blank || !r.code) continue;
      const localNames = extractDeclaredLocals(r.code, r.kind === 'decl');
      if (!localNames) continue;
      for (const name of localNames) {
        if (/^v(?:[1-9]|[12][0-9]|3[01])$/.test(name) && !seenV.has(name)) {
          seenV.add(name);
          declaredV.push(name);
        }
      }
    }
    if (declaredV.length >= 3) {
      const allCode = out.filter((r) => r && !r.blank && r.code).map((r) => r.code).join('\n');
      const alloc = (candidates, prefix) => {
        for (const c of candidates) {
          if (!usedIds.has(c)) { usedIds.add(c); return c; }
        }
        let idx = 1;
        while (usedIds.has(`${prefix}${idx}`)) idx++;
        const chosen = `${prefix}${idx}`;
        usedIds.add(chosen);
        return chosen;
      };
      const semRename = new Map();
      for (const name of declaredV) {
        const num = Number(name.slice(1));
        const esc = name;
        const isLoop = new RegExp(`\\bfor\\s*\\(\\s*${esc}\\b|(?:\\+\\+|--)\\s*${esc}\\b|\\b${esc}\\s*(?:\\+\\+|--)`).test(allCode);
        if (num === 1 || (num === 2 && isLoop)) continue;
        const isAcc = new RegExp(`\\b${esc}\\s*(?:\\+=|-=|\\*=|\\|=|&=|\\^=)`).test(allCode);
        const isRet = new RegExp(`\\breturn\\s+(?:\\([^()]+\\)\\s*)*${esc}\\s*;`).test(allCode);
        if (isLoop) {
          semRename.set(name, alloc(['i', 'j', 'k', 'idx', 'cnt'], 'idx'));
        } else if (isAcc) {
          semRename.set(name, alloc(['sum', 'acc', 'total'], 'acc'));
        } else if (isRet) {
          semRename.set(name, alloc(['res', 'ret', 'ans'], 'res'));
        } else {
          semRename.set(name, alloc([], 't'));
        }
      }
      if (semRename.size > 0) {
        for (let idx = bodyStartIdx; idx < out.length; idx++) {
          const r = out[idx];
          if (!r || r.blank || !r.code) continue;
          const t = r.code.trim();
          if (t.startsWith('//') || STORAGE_SKIP_RE.test(t)) continue;
          const nextCode = replaceIdentifiers(r.code, semRename);
          if (nextCode !== r.code) {
            out[idx] = { ...r, code: nextCode };
            anyChanged = true;
          }
        }
      }
    }
  }

  const workLimit = Number.isFinite(opts.workBudget) ? opts.workBudget : 400000;
  let budgetWork = 0;
  const overBudget = typeof opts.overBudget === 'function'
    ? opts.overBudget
    : () => {
        budgetWork += out.length;
        return budgetWork > workLimit;
      };
  if (opts.reexecutable === true && out.length > 0 && !overBudget()) {
    const work = out.map((r) => (r ? { ...r, lits: Array.isArray(r.lits) ? r.lits.slice() : [] } : r));
    const hasSig = sigIdx >= 0;
    const bodySlice = hasSig ? work.slice(sigIdx + 1) : work;
    const declRecs = [];
    let minBodyIndent = Infinity;
    for (let i = 0; i < bodySlice.length; i++) {
      const r = bodySlice[i];
      if (!r || r.blank || r.removed) continue;
      if (Number.isInteger(r.indent) && r.indent < minBodyIndent) minBodyIndent = r.indent;
    }
    const bodyIndent = Number.isFinite(minBodyIndent) ? minBodyIndent : 1;
    for (let i = 0; i < bodySlice.length; i++) {
      const r = bodySlice[i];
      if (!r || r.blank || r.removed) continue;
      if ((r.kind === 'decl' || (r.indent ?? 0) === bodyIndent) && extractDeclaredLocals(r.code, r.kind === 'decl')) {
        declRecs.push(r);
      }
    }
    if (declRecs.length > 0 || bodySlice.length > 0) {
      const tidyCount = tidyExpressions({
        recs: bodySlice,
        declRecs,
        params: new Map(),
        ret: '__unknown__',
        sigRec: hasSig ? work[sigIdx] : null,
        globalTypes: opts.globalTypes ?? null,
        reexecutable: true,
      });
      if (tidyCount > 0) anyChanged = true;
    }
    let finalOut = work;
    if (hasSig) {
      const laid = polishLayout(work, {
        alignComments: false,
        elideBraces: true,
        maxVarsPerLine: 6,
        reexecutable: true,
      });
      if (laid) {
        finalOut = laid;
        anyChanged = true;
      }
    } else if (bodyIndent >= 1 && !work.some((r) => !r.blank && /^(?:#|typedef\b)/.test((r.code || '').trim()))) {
      const synthSig = { src: null, indent: bodyIndent - 1, code: 'void __hex_fn(void)', lits: [], cmt: '', kind: 'sig', blank: false };
      const synthOpen = { src: null, indent: bodyIndent - 1, code: '{', lits: [], cmt: '', kind: null, blank: false };
      const synthClose = { src: null, indent: bodyIndent - 1, code: '}', lits: [], cmt: '', kind: null, blank: false };
      const laid = polishLayout([synthSig, synthOpen, ...work, synthClose], {
        alignComments: false,
        elideBraces: true,
        maxVarsPerLine: 6,
        bodyIndent,
        reexecutable: true,
      });
      if (laid && laid.length >= 3) {
        finalOut = laid.slice(2, -1);
        anyChanged = true;
      }
    }
    return anyChanged ? finalOut : null;
  }

  return anyChanged ? out : null;
}
