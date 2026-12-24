import { websRunRdWasm, websRunLivenessAdjWasm } from './ida-stages-wasm-bridge.js';
import { hasMessageSend } from './ida-style-lex.js';
import { splitWebsWasm } from './ida-webs-wasm-bridge.js';
/**
 * IDA-style view: one variable per value.
 *
 * A machine register is reused for unrelated values (`x0` holds a pointer, then
 * a count, then a return value). Hex-Rays gives each separate value its own
 * variable. This pass does the same on structured records (and label/goto CFGs):
 * it computes which assignments reach each read (reaching definitions), joins
 * assignments that reach a common read, coalesces non-interfering register-to-
 * register copies of identical type, and gives every resulting group ("web")
 * its own name. Reads and writes keep their order and their values, so the
 * meaning does not change.
 *
 * Only plain locals are split or coalesced: never one whose address is taken,
 * that is written inside an expression, or that appears where this pass cannot
 * see the control flow (general switch, for, unknown labels).
 */

const IDENT_RE = /(?<![0-9A-Za-z_.])(?<!->)[A-Za-z_][A-Za-z0-9_]*/g;
const SCALAR_DECL_RE = /^((?:(?:unsigned|signed|const)\s+)*(?:uint(?:8|16|32|64|128)(?:_t)?|int(?:8|16|32|64|128)(?:_t)?|__int(?:8|16|32|64|128)|_DWORD|_QWORD|_WORD|_BYTE|_OWORD|float|double|size_t|uintptr_t|intptr_t|bool|_Bool|long\s+long|int|long|short|char)(?:\s*\*+)?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*([^;]+))?;$/;
const ARRAY_DECL_RE = /^(?:(?:unsigned|signed|const|static|volatile)\s+)*(?:uint(?:8|16|32|64|128)(?:_t)?|int(?:8|16|32|64|128)(?:_t)?|__int(?:8|16|32|64|128)|_DWORD|_QWORD|_WORD|_BYTE|_OWORD|float|double|size_t|uintptr_t|intptr_t|bool|_Bool|long\s+long|int|long|short|char)(?:\s*\*+)?\s+[A-Za-z_][A-Za-z0-9_]*\s*\[[^\]]*\]\s*(?:=\s*[^;]+)?;$/;
const CPP_SCOPED_DECL_RE = /^(?:(?:unsigned|signed|const|static|volatile)\s+)*(?:uint(?:8|16|32|64|128)(?:_t)?|int(?:8|16|32|64|128)(?:_t)?|__int(?:8|16|32|64|128)|_DWORD|_QWORD|_WORD|_BYTE|_OWORD|float|double|size_t|uintptr_t|intptr_t|bool|_Bool|long\s+long|int|long|short|char)(?:\s*\*+)?\s+(?:[A-Za-z_][A-Za-z0-9_]*::)+[A-Za-z_][A-Za-z0-9_]*\s*(?:=\s*[^;]+)?;$/;
const PLAIN_COPY_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*);$/;
const U32_COPY_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\((?:uint32_t|uint32|unsigned\s+int)\)\s*\(?([A-Za-z_][A-Za-z0-9_]*)\)?;$/;
const CAST_COPY_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\(([^()]+)\)\s*\(?([A-Za-z_][A-Za-z0-9_]*)\)?;$/;
const LABEL_STMT_RE = /^([A-Za-z_][A-Za-z0-9_]*):$/;
const GOTO_STMT_RE = /^goto\s+([A-Za-z_][A-Za-z0-9_]*);$/;
const IF_GOTO_RE = /^if\s*\(.+\)\s+goto\s+([A-Za-z_][A-Za-z0-9_]*);$/;
const IF_BREAK_RE = /^if\s*\(.+\)\s+break;$/;
const IF_CONT_RE = /^if\s*\(.+\)\s+continue;$/;
const IF_RET_RE = /^if\s*\(.+\)\s+return\b/;
const SWITCH_HEAD_RE = /^switch\s*\((.*)\)\s*\{$/;
const CASE_GOTO_RE = /^case\s+(?:-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|'[^']+')\s*:\s*goto\s+([A-Za-z_][A-Za-z0-9_]*);$/;
const CASE_RET_RE = /^case\s+(?:-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|'[^']+')\s*:\s*return\b/;
const CASE_BREAK_RE = /^case\s+(?:-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|'[^']+')\s*:\s*break;$/;
const DEFAULT_GOTO_RE = /^default\s*:\s*goto\s+([A-Za-z_][A-Za-z0-9_]*);$/;
const DEFAULT_RET_RE = /^default\s*:\s*return\b/;
const DEFAULT_BREAK_RE = /^default\s*:\s*break;$/;
const STACK_LOCAL_RE = /^local_(?:sp|frame)_([0-9A-Fa-f]+)_*$/;
const PURE_SIMD_CALL_RE = /^v(?:add|sub|mul|mla|mls|and|orr|eor|bic|orn|neg|abs|min|max|ceq|cgt|cge|clt|cle|tst|shl|shr|ext|dup|zip|uzp|trn|rev|cnt|clz|cls|rbit|bsl|bit|bif|mov|get|set|combine|copy|cvt|recpe|rsqrte|sqrt|div|fma|fms|ld|st)[a-z0-9_]*$/i;
const ASM_STMT_RE = /^__asm\b/;
const MAX_HIDDEN_ENTRY_EDGES = 200000;
const CALL_NAME_RE = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const CALL_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'return', 'sizeof']);
const U32_OR_NARROW_U_RE = /^(?:uint32_t|uint32|unsigned int|_DWORD|uint16_t|uint16|unsigned short|_WORD|uint8_t|uint8|unsigned char|_BYTE)$/;
const LOW32_CAST_BEFORE_RE = /\(\s*(?:uint32_t|int32_t|uint32|int32|unsigned\s+int|int|uint16_t|int16_t|uint16|int16|uint8_t|int8_t|uint8|int8)\s*\)\s*$/;
const UINTPTR_CAST_BEFORE_RE = /\(\s*uintptr_t\s*\)\s*$/;
const PTR_PARAM_INIT_RE = /^\(?\s*\(\s*(?:uint64|uint64_t|unsigned\s+__int64)\s*\)\s*\(\s*uintptr_t\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)?$/;
const EXPLICIT_INT_CAST_BEFORE_RE = /\(\s*(?:(?:unsigned|signed)\s+)?(?:uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|__int(?:8|16|32|64)|uintptr_t|intptr_t|size_t|int|short|char|long(?:\s+long)?)\s*\)\s*$/;
const C_NON_VAR_IDENTS = new Set(['true', 'false', 'NULL', 'nullptr', 'sizeof', 'return', 'if', 'else', 'while', 'do', 'for', 'switch', 'case', 'default', 'break', 'continue', 'goto']);
const NARROW_INT_TYPES = new Set(['u32', 'i32', 'u16', 'i16', 'u8', 'i8', 'bool']);
const INT_WIDTH = new Map([['u64', 64], ['i64', 64], ['u32', 32], ['i32', 32], ['u16', 16], ['i16', 16], ['u8', 8], ['i8', 8]]);
const PLAIN_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FOR_HEAD_RE = /^for\s*\((.*)\)\s*\{$/;
const FOR_DECL_INIT_RE = /^(?:unsigned|signed|const|uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|__int(?:8|16|32|64)|_DWORD|_QWORD|int|long|short|char|size_t|uintptr_t|intptr_t)\b/;
const MAX_CFG_NODES = 4000;

function splitForHeader(inner) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ';' && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts.length === 3 ? parts : null;
}

class Bail extends Error {}
const bail = () => { throw new Bail(); };

export function splitWebs(recs, opts) {
  const wasmRes = splitWebsWasm(recs, opts);
  if (wasmRes !== undefined) return wasmRes;
  const { candidates, bodyIndent, nameTaken, isDecl = null } = opts;
  try {
    return run(recs, candidates, bodyIndent, nameTaken, isDecl);
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}

const identsIn = (code) => {
  const out = [];
  IDENT_RE.lastIndex = 0;
  let m;
  while ((m = IDENT_RE.exec(code)) !== null) out.push({ name: m[0], at: m.index });
  return out;
};

const normType = (t) => t.trim().replace(/\s+/g, ' ').replace(/\s*\*\s*/g, ' *');

const CANON_TYPES = new Map([
  ['uint64', 'u64'], ['uint64_t', 'u64'], ['unsigned __int64', 'u64'], ['unsigned long long', 'u64'], ['_QWORD', 'u64'], ['uintptr_t', 'u64'], ['size_t', 'u64'],
  ['int64', 'i64'], ['int64_t', 'i64'], ['__int64', 'i64'], ['signed __int64', 'i64'], ['long long', 'i64'], ['signed long long', 'i64'], ['intptr_t', 'i64'],
  ['uint32', 'u32'], ['uint32_t', 'u32'], ['unsigned int', 'u32'], ['unsigned __int32', 'u32'], ['_DWORD', 'u32'],
  ['int32', 'i32'], ['int32_t', 'i32'], ['int', 'i32'], ['signed int', 'i32'], ['__int32', 'i32'],
  ['uint16', 'u16'], ['uint16_t', 'u16'], ['unsigned short', 'u16'], ['unsigned __int16', 'u16'], ['_WORD', 'u16'],
  ['int16', 'i16'], ['int16_t', 'i16'], ['short', 'i16'], ['signed short', 'i16'], ['__int16', 'i16'],
  ['uint8', 'u8'], ['uint8_t', 'u8'], ['unsigned char', 'u8'], ['unsigned __int8', 'u8'], ['_BYTE', 'u8'],
  ['int8', 'i8'], ['int8_t', 'i8'], ['signed char', 'i8'], ['__int8', 'i8'],
  ['uint128', 'u128'], ['uint128_t', 'u128'], ['unsigned __int128', 'u128'], ['_OWORD', 'u128'],
  ['int128', 'i128'], ['int128_t', 'i128'], ['__int128', 'i128'],
  ['bool', 'bool'], ['_Bool', 'bool'],
]);

function canonType(t) {
  if (!t) return '';
  const n = normType(t);
  return CANON_TYPES.get(n) ?? n;
}

function hasGeneralCall(rhs) {
  if (hasMessageSend(rhs)) return true; // REG-IDA-MESSAGE-SEND-IS-CALL
  CALL_NAME_RE.lastIndex = 0;
  let m;
  while ((m = CALL_NAME_RE.exec(rhs)) !== null) {
    const fn = m[1];
    if (CALL_KEYWORDS.has(fn) || PURE_SIMD_CALL_RE.test(fn)) continue;
    return true;
  }
  return false;
}

const opaqueWriteCache = new Map();
const nonAssignOpaqueCache = new Map();

function opaqueWriteRe(v) {
  let re = opaqueWriteCache.get(v);
  if (!re) {
    re = new RegExp(String.raw`(?<![0-9A-Za-z_.>*)])(?<!\*\s)${v}\s*(?:<<|>>|[-+*/%&|^])?=(?!=)|(?:\+\+|--)\s*${v}\b|(?<![0-9A-Za-z_.>])${v}\s*(?:\+\+|--)|(?<!&)&(?!&)[\s(]*${v}\b(?!\s*[&=])`);
    if (opaqueWriteCache.size > 4096) opaqueWriteCache.clear();
    opaqueWriteCache.set(v, re);
  }
  return re;
}

function nonAssignOpaqueRe(v) {
  let re = nonAssignOpaqueCache.get(v);
  if (!re) {
    re = new RegExp(String.raw`(?:\+\+|--)\s*${v}\b|(?<![0-9A-Za-z_.>])${v}\s*(?:\+\+|--)|(?<!&)&(?!&)[\s(]*${v}\b(?!\s*[&=])`);
    if (nonAssignOpaqueCache.size > 4096) nonAssignOpaqueCache.clear();
    nonAssignOpaqueCache.set(v, re);
  }
  return re;
}

function isClosedParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') { depth--; if (depth === 0) return i === s.length - 1; }
  }
  return false;
}

function isU32Rhs(rhs) {
  const s = rhs.trim();
  const castParen = /^\((?:uint32_t|uint32|unsigned\s+int|uint16_t|uint16|uint8_t|uint8|_DWORD|_WORD|_BYTE)\)\s*\(/.exec(s);
  if (castParen) return isClosedParen(s, castParen[0].length - 1);
  const castCall = /^\((?:uint32_t|uint32|unsigned\s+int|uint16_t|uint16|uint8_t|uint8|_DWORD|_WORD|_BYTE)\)\s*[A-Za-z_][A-Za-z0-9_]*\(/.exec(s);
  if (castCall) return isClosedParen(s, castCall[0].length - 1);
  if (/^\((?:uint32_t|uint32|unsigned\s+int|uint16_t|uint16|uint8_t|uint8|_DWORD|_WORD|_BYTE)\)\s*(?:[A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+[uUlL]*|\d+[uUlL]*)$/.test(s)) return true;
  const derefParen = /^\*\((?:uint32_t|uint32|unsigned\s+int|uint16_t|uint16|uint8_t|uint8|_DWORD|_WORD|_BYTE)\s*\*\)\s*\(/.exec(s);
  if (derefParen) return isClosedParen(s, derefParen[0].length - 1);
  if (/^\*\((?:uint32_t|uint32|unsigned\s+int|uint16_t|uint16|uint8_t|uint8|_DWORD|_WORD|_BYTE)\s*\*\)\s*[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return true;
  if (/^(?:0[xX][0-9A-Fa-f]+|\d+)[uU]?[lL]{0,2}$/.test(s)) {
    try {
      const val = BigInt(s.replace(/[uUlL]+$/, ''));
      return val >= 0n && val <= 0xFFFFFFFFn;
    } catch { return false; }
  }
  const maskM = /^(?:\([^)]+\)|[A-Za-z_][A-Za-z0-9_]*)\s*&\s*(0[xX][0-9A-Fa-f]+|\d+)[uU]?[lL]{0,2}$/.exec(s);
  if (maskM) {
    try {
      const val = BigInt(maskM[1]);
      return val >= 0n && val <= 0xFFFFFFFFn;
    } catch { return false; }
  }
  // Ternary `(cond ? tExpr : fExpr)` where both branches are provably u32
  let inner = s;
  while (inner.startsWith('(') && isClosedParen(inner, 0)) inner = inner.slice(1, -1).trim();
  let depth = 0, qIdx = -1, cIdx = -1, multiQ = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0) {
      if (ch === '?') {
        if (qIdx >= 0) { multiQ = true; break; }
        qIdx = i;
      } else if (ch === ':' && qIdx >= 0 && cIdx < 0) {
        cIdx = i;
      }
    }
  }
  if (!multiQ && qIdx > 0 && cIdx > qIdx) {
    return isU32Rhs(inner.slice(qIdx + 1, cIdx)) && isU32Rhs(inner.slice(cIdx + 1));
  }
  return false;
}

function isUseWrappedByCast(code, at, len, castBeforeRe, maxWidth = null) {
  let start = at;
  let end = at + len;
  while (start > 0 && end < code.length) {
    let ls = start - 1;
    while (ls >= 0 && code[ls] === ' ') ls--;
    let re = end;
    while (re < code.length && code[re] === ' ') re++;
    if (ls >= 0 && code[ls] === '(' && re < code.length && code[re] === ')') {
      start = ls;
      end = re + 1;
    } else break;
  }
  const before = code.slice(0, start);
  if (maxWidth == null) {
    if (!castBeforeRe.test(before)) return false;
  } else {
    const cast = castBeforeRe.exec(before);
    const width = cast && INT_WIDTH.get(canonType(cast[0].trim().slice(1, -1)));
    if (!width || width > maxWidth) return false;
  }
  const after = code.slice(end).trimStart();
  if (/^(?:\.|->|\[|\(|\+\+|--)/.test(after)) return false;
  return true;
}

function isU32RingWrappedUse(code, at) {
  const m = /^[A-Za-z_][A-Za-z0-9_]*\s*=(?!=)\s*\((?:uint32_t|uint32|unsigned\s+int)\)\s*\(/.exec(code);
  if (!m) return false;
  const openIdx = m[0].length - 1;
  const semiIdx = code.lastIndexOf(';');
  if (semiIdx <= openIdx) return false;
  const rhs = code.slice(code.indexOf('=') + 1, semiIdx).trim();
  const relOpen = rhs.indexOf('(');
  const castEnd = rhs.indexOf(')', relOpen);
  if (castEnd < 0) return false;
  const exprOpen = rhs.indexOf('(', castEnd + 1);
  if (exprOpen < 0 || !isClosedParen(rhs, exprOpen)) return false;
  if (at <= openIdx || at >= semiIdx) return false;
  const inner = rhs.slice(exprOpen + 1, -1);
  if (/[\/%?~>]|(?<!<)<(?!<)/.test(inner) || hasGeneralCall(inner)) return false;
  // Reject shifts >= 32 or non-constant shifts
  const shRe = /<<\s*([^\s)&|^+,;]+)/g;
  let sm;
  while ((sm = shRe.exec(inner)) !== null) {
    if (!/^\d+[uUlL]*$/.test(sm[1]) || Number(sm[1].replace(/[uUlL]+$/, '')) >= 32) return false;
  }
  return true;
}


function hasWidenOpAfterCloseParen(afterText) {
  let depth = 0;
  for (let i = 0; i < afterText.length; i++) {
    const c = afterText[i];
    if (c === '(') depth++;
    else if (c === ')') {
      if (depth === 0) {
        const rest = afterText.slice(i + 1).trimStart();
        if (/^(?:<<|[+\-*/])/.test(rest)) return true;
      } else depth--;
    } else if (depth === 0 && (c === ';' || c === ',')) break;
  }
  return false;
}

function isLow32MaskedUse(code, at, len) {
  let start = at;
  let end = at + len;
  while (start > 0 && end < code.length) {
    let ls = start - 1;
    while (ls >= 0 && code[ls] === ' ') ls--;
    let re = end;
    while (re < code.length && code[re] === ' ') re++;
    if (ls >= 0 && code[ls] === '(' && re < code.length && code[re] === ')') {
      start = ls;
      end = re + 1;
    } else break;
  }
  const before = code.slice(0, start).trimEnd();
  if (before !== '' && !/[(,=?:!&|^]\s*$/.test(before)) return false;
  const after = code.slice(end).trimStart();
  const m1 = /^&\s*(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*(?:\s*[)&|^?:,;]|$)/.exec(after);
  if (m1) {
    if (hasWidenOpAfterCloseParen(after)) return false;
    try {
      const mask = BigInt(m1[1]);
      return mask >= 0n && mask <= 0xFFFFFFFFn;
    } catch { return false; }
  }
  if (/\(\s*$/.test(before)) {
    const m2 = /^>>\s*(\d+)[uUlL]*\s*\)\s*&\s*(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*(?:\s*[)&|^?:,;]|$)/.exec(after);
    if (m2) {
      const afterM2 = after.slice(m2[0].length - (m2[0].endsWith(')') ? 1 : 0));
      if (hasWidenOpAfterCloseParen(afterM2)) return false;
      const k = Number(m2[1]);
      if (k < 0 || k >= 32) return false;
      try {
        const mask = BigInt(m2[2]);
        return mask >= 0n && (mask << BigInt(k)) <= 0xFFFFFFFFn;
      } catch { return false; }
    }
  }
  return false;
}

function isNarrowStoreRhsUse(code, at, len) {
  const before = code.slice(0, at);
  const after = code.slice(at + len).trim();
  if (after !== ';') return false;
  return /^\*\(\s*(?:(?:unsigned|signed)\s+)?(?:uint(?:8|16|32)(?:_t)?|int(?:8|16|32)(?:_t)?|__int(?:8|16|32)|_DWORD|_WORD|_BYTE|int|short|char)\s*\*\)\s*[^=]+=(?!=)\s*(?:\(\s*[^()]+\)\s*)?$/.test(before);
}

function isUseSafeAsU32(code, at, len) {
  if (isUseWrappedByCast(code, at, len, EXPLICIT_INT_CAST_BEFORE_RE)) return true;
  if (isNarrowStoreRhsUse(code, at, len)) return true;
  // Safe right-shift of a zero-extended u32 value by 0..31 bits: `((v >> 31) & 1)`
  const before = code.slice(0, at).trimEnd();
  const after = code.slice(at + len).trimStart();
  const shM = /^>>\s*(\d+)[uUlL]*(?:\s*[)&|^,;]|$)/.exec(after);
  if (shM && Number(shM[1]) < 32 && (before === '' || /[(=,&|^?:!]\s*$/.test(before)) && !hasWidenOpAfterCloseParen(after)) return true;
  // Non-negative 32-bit constant comparison (`v == 0`, `v < 10`, `v <= 3u`) is identical for u32 and zero-extended u64
  if (before === '' || /[(?&|!]\s*$/.test(before)) {
    const cmpM = /^(?:[!=]=|[<>]=?)\s*(0[xX][0-9A-Fa-f]+|\d+)([uU]?)([lL]{0,2})(?:\s*[)&|?:,;]|$)/.exec(after);
    if (cmpM && !cmpM[3]) {
      try {
        const val = BigInt(cmpM[1]);
        const max = cmpM[2] ? 0xFFFFFFFFn : 0x7FFFFFFFn;
        if (val >= 0n && val <= max) return true;
      } catch { /* ignore */ }
    }
    // Truthiness test (`if (v)`, `if (!v)`, `a && v`) and `switch (v)` are identical for u32 and zero-extended u64
    if (/^(?:\)|&&|\|\|)/.test(after) && /(?:\b(?:if|while|switch)\s*\(|&&|\|\|)\s*!?$/.test(before)) return true;
  }
  // Mod-2^32 ring arithmetic directly inside `dst = (uint32_t)(...)` or low-32 bitmask
  if (isU32RingWrappedUse(code, at) || isLow32MaskedUse(code, at, len)) return true;
  return false;
}

function extractParamInitIdent(expr) {
  let s = expr.trim();
  for (let guard = 0; guard < 8; guard++) {
    if (s.startsWith('(') && isClosedParen(s, 0)) {
      s = s.slice(1, -1).trim();
      continue;
    }
    const cm = /^\(\s*(?:(?:unsigned|signed|const|struct)\s+)*(?:uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|__int(?:8|16|32|64)|uintptr_t|intptr_t|size_t|void|int|long(?:\s+long)?|short|char)(?:\s*\*+)?\s*\)\s*(.+)$/.exec(s);
    if (cm) {
      s = cm[1].trim();
      continue;
    }
    break;
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !C_NON_VAR_IDENTS.has(s) && !s.startsWith('global_') && !s.startsWith('__')) {
    return s;
  }
  return null;
}

function isPureDeadDef(n) {
  if (n.kind !== 'stmt' || n.defs.length !== 1) return false;
  if (n.defKind !== 'plain' && n.defKind !== 'update') return false;
  // Only eliminate dead self-updates (e.g. dead flag-setting `x8 -= 3;` / `x8 = (uint32_t)(x8 - 5);`)
  // so dead spill/canary copy chains stay intact for downstream DCE.
  if (n.defKind === 'plain' && !n.uses.some((u) => u.name === n.defs[0])) return false;
  if (n.defKind === 'update' && /[\/%]=\s*/.test(n.r.code)) return false;
  const rhs = n.rhs;
  if (!rhs) return n.defKind === 'update';
  if (hasGeneralCall(rhs)) return false;
  if (/[\/%]/.test(rhs)) return false;
  if (/->|\[/.test(rhs)) return false;
  if (/\(\s*[^)]*\*\s*\)/.test(rhs) || /(?:^|[(,=?:!&|^~+\-*/%<>])\s*\*/.test(rhs)) return false;
  if (/(?:<<|>>|[-+*/%&|^])?=(?!=)|\+\+|--/.test(rhs)) return false;
  if (/\b(?:volatile|asm)\b/.test(rhs)) return false;
  return true;
}

/**
 * Edges into code that no visible jump reaches: the cases of an unresolved
 * `br xN` and exception landing pads.
 *
 * REG-IDA-HIDDEN-ENTRY-CALLS: in `x19 = a1; ... __asm("br x9"); goto L;
 * x0 = x19; goto M;` the read of x19 is entered from `br x9`. Without an edge
 * it had no reaching definition, so the write was renamed and the read was
 * left on a name that nothing sets. With no `br`, any statement may be the
 * entry (the unwinder enters at a call), so every reached node gets the edge.
 */
function linkHiddenEntries(nodes, orphans, entry) {
  if (!orphans.length) return;
  const seen = new Uint8Array(nodes.length);
  const reach = (from) => {
    const work = [from];
    seen[from.id] = 1;
    while (work.length) {
      for (const s of work.pop().succ) if (!seen[s.id]) { seen[s.id] = 1; work.push(s); }
    }
  };
  reach(entry);
  const sources = nodes.filter((n) => seen[n.id] && n.r && ASM_STMT_RE.test(n.r.code));
  if (!sources.length) for (const n of nodes) if (seen[n.id] && n.r) sources.push(n);
  for (const o of orphans) {
    if (seen[o.id]) continue;
    if (sources.length * orphans.length > MAX_HIDDEN_ENTRY_EDGES) bail();
    for (const s of sources) s.succ.push(o);
    reach(o);
  }
}

function run(recs, candidates, bodyIndent, nameTaken, isDeclRec) {
  const rs = recs.filter((r) => !r.blank && !r.removed);
  if (!rs.length) return null;

  // declarations sit at the top; statements follow
  const declOnly = (r) => r.indent === bodyIndent && ((isDeclRec ? isDeclRec(r) : r.kind === 'decl') || SCALAR_DECL_RE.test(r.code) || ARRAY_DECL_RE.test(r.code) || CPP_SCOPED_DECL_RE.test(r.code));
  const first = rs.findIndex((r) => !declOnly(r));
  const declEnd = first < 0 ? rs.length : first;

  const splitVars = new Set(candidates);
  const declType = new Map();
  const declCanon = new Map();
  const declRecOf = new Map();
  const declIsParamInit = new Set();
  const declParamInit = new Map();
  const declPtrParamInit = new Map();
  const paramNames = new Set();
  const tracked = new Set(candidates);
  for (let i = 0; i < declEnd; i++) {
    const r = rs[i];
    const m = SCALAR_DECL_RE.exec(r.code);
    if (!m) continue;
    const [, rawType, name, initExpr] = m;
    if (name.startsWith('__')) continue;
    const nt = normType(rawType);
    const ct = canonType(nt);
    declType.set(name, nt);
    declCanon.set(name, ct);
    declRecOf.set(name, r);
    if (initExpr) {
      const trimmedInit = initExpr.trim();
      const pid = extractParamInitIdent(trimmedInit);
      if (pid && !declType.has(pid)) {
        declIsParamInit.add(name);
        paramNames.add(pid);
        if (PLAIN_IDENT_RE.test(trimmedInit) && INT_WIDTH.has(ct) && !/^(?:a[1-8]|arg\d+|sp|fp|lr)$/.test(pid)) {
          declParamInit.set(name, pid);
        } else if (ct === 'u64' && PTR_PARAM_INIT_RE.test(trimmedInit) && !/^(?:a[1-8]|arg\d+|sp|fp|lr)$/.test(pid)) {
          declPtrParamInit.set(name, pid);
        }
      }
    }
    tracked.add(name);
  }
  if (!tracked.size) return null;

  // If any declaration initializer takes the address of or writes a tracked var, exclude it.
  for (let i = 0; i < declEnd; i++) {
    const eq = rs[i].code.indexOf('=');
    if (eq < 0) continue;
    const init = rs[i].code.slice(eq + 1).replace(/&&/g, '  ');
    const seen = new Set();
    for (const { name } of identsIn(init)) seen.add(name);
    for (const v of seen) {
      if (!tracked.has(v)) continue;
      if (opaqueWriteRe(v).test(init)) {
        tracked.delete(v);
        splitVars.delete(v);
      }
    }
  }
  if (!tracked.size) return null;

  /* nodes: one per statement record; each with defs, uses, successors */
  const nodes = [];
  const mk = (r, kind) => {
    const n = {
      id: nodes.length, r, kind, succ: [],
      defs: [], uses: [], defAt: -1,
      defKind: null, rhs: null,
      copySrc: null, copyU32: false, copyIdentCast: false, copyExternSrc: null,
      copyLow32Only: false,
    };
    nodes.push(n);
    return n;
  };
  const EXIT = mk(null, 'exit');
  const ENTRY = mk(null, 'entry');

  let hasAnyCallOrStore = false;
  const externWrites = new Set();

  const seenTracked = new Set();
  const seenExtern = new Set();

  // classify a record's reads and writes
  const classify = (n) => {
    const code = n.r.code;
    const hasEq = code.indexOf('=') >= 0;
    const hasIncDec = code.indexOf('++') >= 0 || code.indexOf('--') >= 0;
    let defName = null;
    let rhsStart = 0;
    let rhsStr = '';
    if (hasEq) {
      const asg = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(code);
      if (asg && tracked.has(asg[1])) {
        defName = asg[1];
        rhsStart = code.indexOf('=') + 1;
        rhsStr = asg[2];
        n.defKind = 'plain';
        n.rhs = rhsStr;
        n.defAt = code.indexOf(defName);
        const cm = PLAIN_COPY_RE.exec(code);
        if (cm && cm[1] !== cm[2]) {
          if (tracked.has(cm[2])) n.copySrc = cm[2];
          else if (!C_NON_VAR_IDENTS.has(cm[2]) && !cm[2].startsWith('global_') && !cm[2].startsWith('__')) {
            n.copyExternSrc = cm[2];
          }
        } else {
          const um = U32_COPY_RE.exec(code);
          if (um) {
            if (um[1] === um[2]) {
              if (tracked.has(um[2])) n.copyU32 = true;
            } else if (tracked.has(um[2])) {
              n.copySrc = um[2];
              n.copyU32 = true;
            } else if (!C_NON_VAR_IDENTS.has(um[2]) && !um[2].startsWith('global_') && !um[2].startsWith('__')) {
              n.copyExternSrc = um[2];
              n.copyU32 = true;
            }
          } else {
            const castM = CAST_COPY_RE.exec(code);
            if (castM && castM[1] !== castM[3] && tracked.has(castM[3])) {
              const cDst = declCanon.get(castM[1]);
              const cSrc = declCanon.get(castM[3]);
              const cCast = canonType(castM[2]);
              if (cDst && cSrc && cDst === cSrc && cCast === cDst) {
                n.copySrc = castM[3];
                n.copyIdentCast = true;
              } else if (cDst === 'i32' && cSrc === 'u64' && (cCast === 'i32' || cCast === 'u32')) {
                n.copySrc = castM[3];
                n.copyU32 = true;
              } else if (INT_WIDTH.has(cDst) && INT_WIDTH.has(cSrc) && INT_WIDTH.get(cDst) < INT_WIDTH.get(cSrc) && cCast === cDst) {
                n.copySrc = castM[3];
                n.copyLow32Only = true;
              }
            }
          }
        }
      } else {
        const comp = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:[-+*/%&|^]|<<|>>)=\s*(.+);$/.exec(code);
        if (comp && tracked.has(comp[1])) {
          defName = comp[1];
          rhsStr = comp[2];
          n.defKind = 'update';
          n.rhs = rhsStr;
          n.defAt = code.indexOf(defName);
        } else if (code.startsWith('{') && code.endsWith('}')) {
          const bm = /^(\{[\s\S]*;\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(__[A-Za-z0-9_]+);\s*\}$/.exec(code);
          if (bm && tracked.has(bm[2])) {
            defName = bm[2];
            rhsStr = bm[1];
            n.defKind = 'block';
            n.defAt = bm[1].length;
          }
        }
      }
    } else if (hasIncDec) {
      const inc = /^(?:(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*(?:\+\+|--));$/.exec(code);
      if (inc && tracked.has(inc[1] || inc[2])) {
        defName = inc[1] || inc[2];
        n.defKind = 'update';
        n.defAt = code.indexOf(defName);
      }
    }

    seenTracked.clear();
    seenExtern.clear();
    IDENT_RE.lastIndex = 0;
    let im;
    while ((im = IDENT_RE.exec(code)) !== null) {
      const name = im[0];
      const at = im.index;
      if (tracked.has(name)) {
        seenTracked.add(name);
        if (defName === name && n.defKind === 'plain' && at < rhsStart) continue;
        if (defName === name && (n.defKind === 'update' || n.defKind === 'block') && at === n.defAt) continue;
        n.uses.push({ name, at, vi: -1 });
      } else if (!C_NON_VAR_IDENTS.has(name) && !name.startsWith('__')) {
        seenExtern.add(name);
      }
    }
    if (defName) n.defs.push(defName);
    if (n.defKind === 'update') n.uses.push({ name: defName, at: -1, update: true, vi: -1 });

    if (!hasAnyCallOrStore && (hasGeneralCall(code) || (!defName && code.charCodeAt(0) === 42))) {
      hasAnyCallOrStore = true;
    }

    if (hasEq || hasIncDec || code.indexOf('&') >= 0) {
      const codeNoAnd = code.indexOf('&&') >= 0 ? code.replace(/&&/g, '  ') : code;
      const rhsNoAnd = rhsStr ? (rhsStr.indexOf('&&') >= 0 ? rhsStr.replace(/&&/g, '  ') : rhsStr) : '';
      const memStore = !defName && codeNoAnd.charCodeAt(0) === 42 ? /^([^=]+?)\s*(?:<<|>>|[-+*/%&|^])?=(?!=)\s*(.+);$/.exec(codeNoAnd) : null;
      for (const v of seenTracked) {
        const re = opaqueWriteRe(v);
        let hit = false;
        if (v === defName) hit = !!(rhsNoAnd && re.test(rhsNoAnd));
        else if (memStore) hit = nonAssignOpaqueRe(v).test(memStore[1]) || re.test(memStore[2]);
        else hit = re.test(codeNoAnd);
        if (hit) {
          tracked.delete(v);
          splitVars.delete(v);
        }
      }
      for (const v of seenExtern) {
        if (externWrites.has(v)) continue;
        if (opaqueWriteRe(v).test(codeNoAnd)) externWrites.add(v);
      }
    }
  };

  const classifyFor = (n, initStr, condStr, stepStr) => {
    const code = n.r.code;
    seenTracked.clear();
    seenExtern.clear();
    IDENT_RE.lastIndex = 0;
    let im;
    while ((im = IDENT_RE.exec(code)) !== null) {
      const name = im[0];
      const at = im.index;
      if (tracked.has(name)) {
        seenTracked.add(name);
        n.uses.push({ name, at, vi: -1 });
      } else if (!C_NON_VAR_IDENTS.has(name) && !name.startsWith('__')) {
        seenExtern.add(name);
      }
    }
    if (!hasAnyCallOrStore && hasGeneralCall(code)) hasAnyCallOrStore = true;
    const initNoAnd = initStr.indexOf('&&') >= 0 ? initStr.replace(/&&/g, '  ') : initStr;
    const condNoAnd = condStr.indexOf('&&') >= 0 ? condStr.replace(/&&/g, '  ') : condStr;
    const stepNoAnd = stepStr.indexOf('&&') >= 0 ? stepStr.replace(/&&/g, '  ') : stepStr;
    const writtenInLoop = [];
    for (const v of seenTracked) {
      const re = opaqueWriteRe(v);
      const addrRe = new RegExp(String.raw`(?<!&)&(?!&)[\s(]*${v}\b(?!\s*[&=])`);
      if (addrRe.test(initNoAnd) || addrRe.test(condNoAnd) || addrRe.test(stepNoAnd) || re.test(condNoAnd)) {
        tracked.delete(v);
        splitVars.delete(v);
        continue;
      }
      if (re.test(initNoAnd) || re.test(stepNoAnd)) {
        writtenInLoop.push(v);
        splitVars.delete(v);
      }
    }
    if (writtenInLoop.length === 1) {
      const lv = writtenInLoop[0];
      n.defs.push(lv);
      n.defKind = 'update';
      n.defAt = -1;
      n.uses.push({ name: lv, at: -1, update: true, vi: -1 });
    } else if (writtenInLoop.length > 1) {
      for (const v of writtenInLoop) {
        tracked.delete(v);
        splitVars.delete(v);
      }
    }
    const codeNoAnd = code.indexOf('&&') >= 0 ? code.replace(/&&/g, '  ') : code;
    for (const v of seenExtern) {
      if (externWrites.has(v)) continue;
      if (opaqueWriteRe(v).test(codeNoAnd)) externWrites.add(v);
    }
  };

  /* structure -> edges. `build(from, to)` wires records [from, to) at one level; returns entry and the open ends */
  const loops = [];
  const labelNode = new Map();
  const gotos = [];
  const orphans = []; // first node of each run after a jump or return
  const nRs = rs.length;
  const isLabel = new Uint8Array(nRs);
  const blockEnd = new Int32Array(nRs);
  blockEnd.fill(nRs);
  const blockStack = [];
  for (let bi = 0; bi < nRs; bi++) {
    if (LABEL_STMT_RE.test(rs[bi].code)) {
      isLabel[bi] = 1;
      continue;
    }
    const ind = rs[bi].indent;
    while (blockStack.length > 0 && rs[blockStack[blockStack.length - 1]].indent >= ind) {
      blockEnd[blockStack.pop()] = bi;
    }
    blockStack.push(bi);
  }
  const build = (from, to, level) => {
    let entry = null;
    let open = [];
    const link = (n) => {
      if (!entry) entry = n;
      else if (!open.length) orphans.push(n);
      for (const o of open) o.succ.push(n);
      open = [];
    };
    let k = from;
    while (k < to) {
      if (nodes.length > MAX_CFG_NODES) bail();
      const r = rs[k];
      const code = r.code;
      const lm = LABEL_STMT_RE.exec(code);
      if (lm && r.indent <= level) {
        if (labelNode.has(lm[1])) bail();
        const n = mk(r, 'label');
        labelNode.set(lm[1], n);
        link(n);
        open = [n];
        k++;
        continue;
      }
      if (r.indent !== level) bail();
      const gm = GOTO_STMT_RE.exec(code);
      if (gm) {
        const n = mk(r, 'goto');
        link(n);
        gotos.push({ node: n, target: gm[1] });
        open = [];
        k++;
        continue;
      }
      // Jump-table switch: `switch (expr) { case N: goto L; ... default: return/goto/break; }`
      if (SWITCH_HEAD_RE.test(code)) {
        const e = Math.min(to, blockEnd[k]);
        const closer = rs[e];
        if (!closer || closer.indent !== level || closer.code !== '}' || e === k + 1) bail();
        const head = mk(r, 'cond');
        classify(head);
        link(head);
        let hasDefault = false;
        let fallsThrough = false;
        for (let ci = k + 1; ci < e; ci++) {
          const cr = rs[ci];
          if (cr.indent !== level + 1) bail();
          const cgm = CASE_GOTO_RE.exec(cr.code);
          if (cgm) { gotos.push({ node: head, target: cgm[1] }); continue; }
          if (CASE_RET_RE.test(cr.code)) {
            const rn = mk(cr, 'stmt');
            classify(rn);
            head.succ.push(rn);
            rn.succ.push(EXIT);
            continue;
          }
          if (CASE_BREAK_RE.test(cr.code)) { fallsThrough = true; continue; }
          const dgm = DEFAULT_GOTO_RE.exec(cr.code);
          if (dgm) { hasDefault = true; gotos.push({ node: head, target: dgm[1] }); continue; }
          if (DEFAULT_RET_RE.test(cr.code)) {
            hasDefault = true;
            const rn = mk(cr, 'stmt');
            classify(rn);
            head.succ.push(rn);
            rn.succ.push(EXIT);
            continue;
          }
          if (DEFAULT_BREAK_RE.test(cr.code)) { hasDefault = true; fallsThrough = true; continue; }
          bail();
        }
        open = (!hasDefault || fallsThrough) ? [head] : [];
        k = e + 1;
        continue;
      }
      const ifm = /^if\s*\((.*)\)\s*\{$/.test(code);
      const whm = /^while\s*\((.*)\)\s*\{$/.test(code);
      if (ifm) {
        const head = mk(r, 'cond');
        classify(head);
        link(head);
        const ends = [];
        let cur = head;
        let j = k + 1;
        for (;;) {
          const e = Math.min(to, blockEnd[j - 1]);
          const part = build(j, e, level + 1);
          if (part.entry) cur.succ.push(part.entry); else ends.push(cur);
          ends.push(...part.open);
          const closer = rs[e];
          if (!closer || closer.indent !== level) bail();
          if (closer.code === '}') { k = e + 1; break; }
          if (/^\}\s*else\s*\{$/.test(closer.code)) {
            const f = Math.min(to, blockEnd[e]);
            const ep = build(e + 1, f, level + 1);
            if (ep.entry) cur.succ.push(ep.entry); else ends.push(cur);
            ends.push(...ep.open);
            if (rs[f]?.code !== '}' || rs[f].indent !== level) bail();
            cur = null;
            k = f + 1;
            break;
          }
          if (/^\}\s*else\s+if\s*\((.*)\)\s*\{$/.test(closer.code)) {
            const h2 = mk(closer, 'cond');
            classify(h2);
            cur.succ.push(h2);
            cur = h2;
            j = e + 1;
            continue;
          }
          bail();
        }
        if (cur) ends.push(cur);
        open = [...new Set(ends)];
        continue;
      }
      const form = FOR_HEAD_RE.exec(code);
      if (form) {
        const e = Math.min(to, blockEnd[k]);
        const closer = rs[e];
        if (!closer || closer.indent !== level || closer.code !== '}' || e === k + 1) bail();
        const parts = splitForHeader(form[1]);
        if (!parts || FOR_DECL_INIT_RE.test(parts[0].trim())) bail();
        const test = mk(r, 'for');
        classifyFor(test, parts[0], parts[1], parts[2]);
        const loop = { test, breaks: [], continues: [] };
        loops.push(loop);
        const body = build(k + 1, e, level + 1);
        loops.pop();
        link(test);
        test.succ.push(body.entry ?? test);
        for (const o of body.open) o.succ.push(test);
        for (const c of loop.continues) c.succ.push(test);
        const condT = parts[1].trim();
        open = (!condT || condT === '1') ? [...loop.breaks] : [test, ...loop.breaks];
        k = e + 1;
        continue;
      }
      if (whm || code === 'do {') {
        const e = Math.min(to, blockEnd[k]);
        const closer = rs[e];
        if (!closer || closer.indent !== level) bail();
        const isDo = code === 'do {';
        if (isDo && !/^\}\s*while\s*\((.*)\);$/.test(closer.code)) bail();
        if (!isDo && closer.code !== '}') bail();
        const test = mk(isDo ? closer : r, 'cond');
        classify(test);
        const loop = { test, breaks: [], continues: [] };
        loops.push(loop);
        const body = build(k + 1, e, level + 1);
        loops.pop();
        if (isDo) {
          const start = body.entry ?? test;
          link(start);
          for (const o of body.open) o.succ.push(test);
          for (const c of loop.continues) c.succ.push(test);
          test.succ.push(start);
          open = [test, ...loop.breaks];
        } else {
          link(test);
          test.succ.push(body.entry ?? test);
          for (const o of body.open) o.succ.push(test);
          for (const c of loop.continues) c.succ.push(test);
          open = /^while\s*\(\s*1\s*\)/.test(code) ? [...loop.breaks] : [test, ...loop.breaks];
        }
        k = e + 1;
        continue;
      }
      if (/\{$/.test(code) || /^\}/.test(code) || /^case\b|^default\s*:/.test(code)) bail();
      const n = mk(r, 'stmt');
      classify(n);
      link(n);
      const ifGoto = IF_GOTO_RE.exec(code);
      if (ifGoto) { gotos.push({ node: n, target: ifGoto[1] }); open = [n]; }
      else if (IF_BREAK_RE.test(code)) { const l = loops[loops.length - 1]; if (!l) bail(); l.breaks.push(n); open = [n]; }
      else if (IF_CONT_RE.test(code)) { const l = loops[loops.length - 1]; if (!l) bail(); l.continues.push(n); open = [n]; }
      else if (IF_RET_RE.test(code)) { n.succ.push(EXIT); open = [n]; }
      else if (/^return\b/.test(code)) { n.succ.push(EXIT); open = []; }
      else if (code === 'break;') { const l = loops[loops.length - 1]; if (!l) bail(); l.breaks.push(n); open = []; }
      else if (code === 'continue;') { const l = loops[loops.length - 1]; if (!l) bail(); l.continues.push(n); open = []; }
      else open = [n];
      k++;
    }
    return { entry, open };
  };

  const top = build(declEnd, rs.length, bodyIndent);
  for (const { node, target } of gotos) {
    const t = labelNode.get(target);
    if (!t) bail();
    node.succ.push(t);
  }
  ENTRY.succ.push(top.entry ?? EXIT);
  for (const o of top.open) o.succ.push(EXIT);
  linkHiddenEntries(nodes, orphans, ENTRY);
  if (!tracked.size) return null;

  // Strip defs/uses of any variable removed from `tracked` after earlier statements were classified.
  for (const n of nodes) {
    if (n.defs.length) n.defs = n.defs.filter((v) => tracked.has(v));
    if (n.uses.length) n.uses = n.uses.filter((u) => tracked.has(u.name));
    if (n.copySrc && !tracked.has(n.copySrc)) { n.copySrc = null; n.copyU32 = false; n.copyIdentCast = false; }
    if (!n.defs.length) { n.defKind = null; n.copySrc = null; n.copyU32 = false; n.copyIdentCast = false; n.copyExternSrc = null; }
  }

  // Compute RPO (Reverse Post-Order) of reachable nodes from ENTRY
  const N = nodes.length;
  const visited = new Uint8Array(N);
  const po = [];
  const stack = [[ENTRY.id, 0]];
  visited[ENTRY.id] = 1;
  while (stack.length) {
    const topItem = stack[stack.length - 1];
    const u = nodes[topItem[0]];
    if (topItem[1] < u.succ.length) {
      const s = u.succ[topItem[1]++];
      if (!visited[s.id]) {
        visited[s.id] = 1;
        stack.push([s.id, 0]);
      }
    } else {
      stack.pop();
      po.push(u);
    }
  }
  const rpoNoEntry = [];
  const preds = Array.from({ length: N }, () => []);
  for (let i = po.length - 1; i >= 0; i--) {
    const n = po[i];
    if (n !== ENTRY) rpoNoEntry.push(n);
    const succs = n.succ;
    for (let si = 0; si < succs.length; si++) {
      const s = succs[si];
      if (visited[s.id]) preds[s.id].push(n);
    }
  }

  /* bitset reaching definitions: def IDs 0..V-1 are E:v; V..D-1 are statement defs */
  const varList = [...tracked];
  const V = varList.length;
  const varIdx = new Map();
  for (let i = 0; i < V; i++) varIdx.set(varList[i], i);

  const defVar = [];
  const defNode = [];
  for (let i = 0; i < V; i++) { defVar.push(i); defNode.push(-1); }
  const nodeDefId = new Int32Array(N).fill(-1);
  for (let i = 0; i < N; i++) {
    const n = nodes[i];
    if (n.defs.length === 1) {
      const vi = varIdx.get(n.defs[0]);
      const d = defVar.length;
      defVar.push(vi);
      defNode.push(n.id);
      nodeDefId[n.id] = d;
    }
    for (let ui = 0; ui < n.uses.length; ui++) {
      n.uses[ui].vi = varIdx.get(n.uses[ui].name);
    }
  }
  const D = defVar.length;
  const W = (D + 31) >>> 5;
  const varMask = new Uint32Array(V * W);
  for (let d = 0; d < D; d++) {
    varMask[defVar[d] * W + (d >>> 5)] |= (1 << (d & 31));
  }

  const IN = new Uint32Array(N * W);
  const OUT = new Uint32Array(N * W);
  const rdDirty = new Uint8Array(N);
  const entryOutOff = ENTRY.id * W;
  const runRD = () => {
    const wasmRc = websRunRdWasm({
      N, V, W, entryId: ENTRY.id, rpoNoEntry, preds, nodes, nodeDefId, defVar, varMask, IN, OUT,
    });
    if (wasmRc !== null) {
      if (wasmRc === 1) bail();
      return;
    }
    IN.fill(0);
    OUT.fill(0);
    rdDirty.fill(1);
    for (let i = 0; i < V; i++) OUT[entryOutOff + (i >>> 5)] |= (1 << (i & 31));
    let rdChanged = true;
    for (let guard = 0; rdChanged && guard < 250; guard++) {
      rdChanged = false;
      for (let idx = 0; idx < rpoNoEntry.length; idx++) {
        const n = rpoNoEntry[idx];
        const id = n.id;
        if (!rdDirty[id]) continue;
        rdDirty[id] = 0;
        const inOff = id * W;
        const outOff = id * W;
        const ps = preds[id];
        const plen = ps.length;
        if (plen === 1) {
          const pOff = ps[0].id * W;
          for (let w = 0; w < W; w++) IN[inOff + w] = OUT[pOff + w];
        } else if (plen === 2) {
          const p0 = ps[0].id * W;
          const p1 = ps[1].id * W;
          for (let w = 0; w < W; w++) IN[inOff + w] = (OUT[p0 + w] | OUT[p1 + w]) >>> 0;
        } else {
          for (let w = 0; w < W; w++) IN[inOff + w] = 0;
          for (let pi = 0; pi < plen; pi++) {
            const pOff = ps[pi].id * W;
            for (let w = 0; w < W; w++) IN[inOff + w] |= OUT[pOff + w];
          }
        }
        let nodeChanged = false;
        const d = nodeDefId[id];
        if (d >= 0) {
          const vi = defVar[d];
          const mOff = vi * W;
          const dw = d >>> 5;
          const dm = 1 << (d & 31);
          for (let w = 0; w < W; w++) {
            let val = (IN[inOff + w] & ~varMask[mOff + w]) >>> 0;
            if (w === dw) val = (val | dm) >>> 0;
            if (OUT[outOff + w] !== val) { OUT[outOff + w] = val; nodeChanged = true; }
          }
        } else {
          for (let w = 0; w < W; w++) {
            const val = IN[inOff + w];
            if (OUT[outOff + w] !== val) { OUT[outOff + w] = val; nodeChanged = true; }
          }
        }
        if (nodeChanged) {
          rdChanged = true;
          const succs = n.succ;
          for (let si = 0; si < succs.length; si++) rdDirty[succs[si].id] = 1;
        }
      }
    }
    if (rdChanged) bail();
  };

  const removedNode = new Uint8Array(N);
  runRD();
  // Eliminate dead pure writes (e.g. dead flag-setting `x8 -= 3;` or unused copies)
  // before web construction so they never create false interference or phantom splits.
  const usedDef = new Uint8Array(D);
  for (let dceRound = 0; dceRound < 4; dceRound++) {
    usedDef.fill(0);
    for (let idx = 0; idx < rpoNoEntry.length; idx++) {
      const n = rpoNoEntry[idx];
      if (removedNode[n.id]) continue;
      const inOff = n.id * W;
      for (let ui = 0; ui < n.uses.length; ui++) {
        const vi = n.uses[ui].vi;
        const mOff = vi * W;
        for (let w = 0; w < W; w++) {
          let bits = IN[inOff + w] & varMask[mOff + w];
          while (bits) {
            const lsb = bits & -bits;
            usedDef[(w << 5) + 31 - Math.clz32(lsb)] = 1;
            bits ^= lsb;
          }
        }
      }
    }
    let removedAny = false;
    for (let idx = 0; idx < rpoNoEntry.length; idx++) {
      const n = rpoNoEntry[idx];
      if (removedNode[n.id]) continue;
      const d = nodeDefId[n.id];
      if (d < 0 || usedDef[d]) continue;
      if (!isPureDeadDef(n)) continue;
      removedNode[n.id] = 1;
      nodeDefId[n.id] = -1;
      n.defs = [];
      n.uses = [];
      n.defKind = null;
      n.rhs = null;
      n.copySrc = null;
      n.copyU32 = false;
      n.copyIdentCast = false;
      n.copyExternSrc = null;
      n.copyLow32Only = false;
      removedAny = true;
    }
    if (!removedAny) break;
    runRD();
  }

  // Fixed-point provably-u32 definition analysis (values guaranteed in [0, 0xFFFFFFFF])
  const defU32 = new Uint8Array(D);
  const allReachingU32 = (nid, srcName) => {
    if (!srcName || !varIdx.has(srcName)) return false;
    const vi = varIdx.get(srcName);
    const inOff = nid * W;
    const mOff = vi * W;
    let any = false;
    for (let w = 0; w < W; w++) {
      let bits = IN[inOff + w] & varMask[mOff + w];
      while (bits) {
        any = true;
        const lsb = bits & -bits;
        const d = (w << 5) + 31 - Math.clz32(lsb);
        if (!defU32[d]) return false;
        bits ^= lsb;
      }
    }
    return any;
  };
  for (let d = 0; d < D; d++) {
    const nid = defNode[d];
    if (nid < 0) {
      if (U32_OR_NARROW_U_RE.test(declType.get(varList[defVar[d]]) ?? '')) defU32[d] = 1;
      continue;
    }
    const m = nodes[nid];
    if (!m || removedNode[nid]) continue;
    if (m.defKind === 'block' && m.rhs && /\buint32_t\s+__cr\b/.test(m.rhs)) {
      defU32[d] = 1;
    } else if (m.defKind === 'plain') {
      if (m.rhs && isU32Rhs(m.rhs)) defU32[d] = 1;
      else if (m.copyU32 && declCanon.get(m.defs[0]) !== 'i32') defU32[d] = 1;
      else if (m.copySrc && !m.copyLow32Only && U32_OR_NARROW_U_RE.test(declType.get(m.copySrc) ?? '')) defU32[d] = 1;
    }
  }
  for (let pass = 0; pass < 8; pass++) {
    let u32Changed = false;
    for (let d = V; d < D; d++) {
      if (defU32[d]) continue;
      const nid = defNode[d];
      const m = nodes[nid];
      if (!m || removedNode[nid] || m.defKind !== 'plain' || !m.copySrc || m.copyU32 || m.copyLow32Only) continue;
      const dt = declCanon.get(m.defs[0]);
      if (dt !== 'u64' && dt !== 'u32' && dt !== 'u16' && dt !== 'u8') continue;
      if (allReachingU32(nid, m.copySrc)) {
        defU32[d] = 1;
        u32Changed = true;
      }
    }
    if (!u32Changed) break;
  }
  // Verify whether each `(uint32_t)(src)` copy is provably value-preserving from src defs,
  // and eliminate provably-redundant self-copies (`v = v;`, `v = (uint32_t)(v);`) before web construction
  // so they never inflate defCount or block single-def u32/u64 coalescing.
  let removedSelfCopy = false;
  for (const n of nodes) {
    if (removedNode[n.id]) continue;
    if (n.copyU32) {
      const srcName = n.copySrc ?? (n.defs.length === 1 ? n.defs[0] : null);
      if (!allReachingU32(n.id, srcName)) {
        n.copyLow32Only = true;
      }
    }
    if (n.kind === 'stmt' && n.defKind === 'plain' && n.defs.length === 1 && !n.copySrc && !n.copyExternSrc) {
      const pm = PLAIN_COPY_RE.exec(n.r.code);
      const um = n.copyU32 && !n.copyLow32Only ? U32_COPY_RE.exec(n.r.code) : null;
      const cm = n.copyIdentCast ? CAST_COPY_RE.exec(n.r.code) : null;
      const redundantSelf = (pm && pm[1] === pm[2])
        || (um && um[1] === um[2])
        || (cm && cm[1] === cm[3]);
      if (redundantSelf) {
        removedNode[n.id] = 1;
        nodeDefId[n.id] = -1;
        n.defs = [];
        n.uses = [];
        n.defKind = null;
        n.rhs = null;
        n.copySrc = null;
        n.copyU32 = false;
        n.copyIdentCast = false;
        n.copyExternSrc = null;
        n.copyLow32Only = false;
        removedSelfCopy = true;
      }
    }
  }
  if (removedSelfCopy) runRD();

  /* webs: union of defs that reach one read (Int32Array DSU over 0..D-1) */
  const parent = new Int32Array(D);
  for (let i = 0; i < D; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const entryRead = new Uint8Array(V);
  const defReachedUse = new Uint8Array(D);
  for (const n of nodes) {
    const inOff = n.id * W;
    for (const u of n.uses) {
      const vi = u.vi;
      const mOff = vi * W;
      let firstDef = -1;
      for (let w = 0; w < W; w++) {
        let bits = IN[inOff + w] & varMask[mOff + w];
        while (bits) {
          const lsb = bits & -bits;
          const d = (w << 5) + 31 - Math.clz32(lsb);
          defReachedUse[d] = 1;
          if (d < V) entryRead[vi] = 1;
          if (firstDef < 0) firstDef = d;
          else union(firstDef, d);
          bits ^= lsb;
        }
      }
      if (firstDef < 0) {
        firstDef = vi;
        entryRead[vi] = 1;
      }
      u.defId = firstDef;
      if (u.update && nodeDefId[n.id] >= 0) union(firstDef, nodeDefId[n.id]);
    }
  }

  // Keep non-entry in-place self-updates (`v = expr(v)` without general calls) in the same web
  // Skip 0-use dead defs so dead flag-setting updates don't interfere with live copies of `v`.
  for (const n of nodes) {
    if (n.defKind !== 'plain' || n.defs.length !== 1) continue;
    const defId = nodeDefId[n.id];
    if (defId < 0 || !defReachedUse[defId]) continue;
    const v = n.defs[0];
    if (!splitVars.has(v)) continue;
    const selfUse = n.uses.find((u) => u.name === v);
    if (!selfUse) continue;
    const vi = varIdx.get(v);
    const inOff = n.id * W;
    const mOff = vi * W;
    const entryBit = (IN[inOff + (vi >>> 5)] & (1 << (vi & 31))) !== 0;
    if (entryBit) continue;
    let hasReach = false;
    for (let w = 0; w < W; w++) if (IN[inOff + w] & varMask[mOff + w]) { hasReach = true; break; }
    if (!hasReach) continue;
    if (n.rhs && hasGeneralCall(n.rhs)) continue;
    if (n.rhs && /^\*\(\s*(?:(?:unsigned|signed)\s+)?(?:uint(?:8|16|32)(?:_t)?|int(?:8|16|32)(?:_t)?|__int(?:8|16|32)|_DWORD|_WORD|_BYTE|int|short|char|float)\s*\*\)/.test(n.rhs.trim())) continue;
    union(selfUse.defId, nodeDefId[n.id]);
  }

  // Non-candidate tracked locals cannot be split into multiple declarations
  for (let vi = 0; vi < V; vi++) {
    if (splitVars.has(varList[vi])) continue;
    let firstDef = entryRead[vi] ? vi : -1;
    for (let d = V; d < D; d++) {
      if (defVar[d] !== vi) continue;
      if (firstDef < 0) firstDef = d;
      else union(firstDef, d);
    }
  }

  // Merge 0-use (dead) defs of the same variable into one web so multiple
  // ignored-return calls (`x0 = foo(); x0 = bar();`) do not spawn extra decls.
  const webHasUse = new Uint8Array(D);
  for (const n of nodes) {
    for (const u of n.uses) webHasUse[find(u.defId)] = 1;
  }
  const deadWebByVar = new Int32Array(V).fill(-1);
  for (let d = V; d < D; d++) {
    const r = find(d);
    if (webHasUse[r]) continue;
    const vi = defVar[d];
    if (deadWebByVar[vi] < 0) deadWebByVar[vi] = d;
    else union(deadWebByVar[vi], d);
  }

  /* Dense web IDs + bitset Chaitin-Briggs copy coalescing */
  const rootToWeb = new Int32Array(D).fill(-1);
  const webToRoot = [];
  const getWebId = (d) => {
    const r = find(d);
    let wid = rootToWeb[r];
    if (wid < 0) { wid = webToRoot.length; rootToWeb[r] = wid; webToRoot.push(r); }
    return wid;
  };
  for (let vi = 0; vi < V; vi++) if (entryRead[vi]) getWebId(vi);
  for (let d = V; d < D; d++) getWebId(d);

  const K = webToRoot.length;
  const Ww = (K + 31) >>> 5;
  const wParent = new Int32Array(K);
  for (let i = 0; i < K; i++) wParent[i] = i;
  const wFind = (x) => {
    while (wParent[x] !== x) { wParent[x] = wParent[wParent[x]]; x = wParent[x]; }
    return x;
  };

  const wEntry = new Uint8Array(K);
  const wHasHighBits = new Uint8Array(K);
  const wParamEntry = new Uint8Array(K);
  const wDefCount = new Int32Array(K);
  const wIsCand = new Uint8Array(K);
  const wIsStackSlot = new Uint8Array(K);
  const wCanonType = new Array(K).fill('');
  const webDefNodes = Array.from({ length: K }, () => []);
  for (let vi = 0; vi < V; vi++) {
    if (!entryRead[vi]) continue;
    const wid = getWebId(vi);
    wEntry[wid] = 1;
    if (declIsParamInit.has(varList[vi])) wParamEntry[wid] = 1;
    if (splitVars.has(varList[vi])) wIsCand[wid] = 1;
    if (!wCanonType[wid]) wCanonType[wid] = declCanon.get(varList[vi]) ?? '';
  }
  for (let d = V; d < D; d++) {
    const wid = getWebId(d);
    wDefCount[wid]++;
    if (defNode[d] >= 0) webDefNodes[wid].push(nodes[defNode[d]]);
    const v = varList[defVar[d]];
    if (splitVars.has(v)) wIsCand[wid] = 1;
    if (STACK_LOCAL_RE.test(v)) wIsStackSlot[wid] = 1;
    if (!wCanonType[wid]) wCanonType[wid] = declCanon.get(v) ?? '';
  }

  // Pre-collect uses per initial web for fast demand-driven low-32 / u32-safe checks
  const webUses = Array.from({ length: K }, () => []);
  for (const n of nodes) {
    for (const u of n.uses) {
      if (u.at >= 0) webUses[getWebId(u.defId)].push({ n, u });
    }
  }
  const allUsesMatchCast = (wid, castRe, maxWidth) => {
    const uses = webUses[wid];
    if (!uses.length) return false;
    for (let i = 0; i < uses.length; i++) {
      const { n, u } = uses[i];
      if (removedNode[n.id]) continue;
      if (!isUseWrappedByCast(n.r.code, u.at, u.name.length, castRe, maxWidth)) return false;
    }
    return true;
  };
  const allUsesLow32Only = (wid) => {
    const uses = webUses[wid];
    if (!uses.length) return false;
    for (let i = 0; i < uses.length; i++) {
      const { n, u } = uses[i];
      if (removedNode[n.id]) continue;
      if (isUseWrappedByCast(n.r.code, u.at, u.name.length, LOW32_CAST_BEFORE_RE)) continue;
      if (isU32RingWrappedUse(n.r.code, u.at)) continue;
      if (isLow32MaskedUse(n.r.code, u.at, u.name.length)) continue;
      if (isNarrowStoreRhsUse(n.r.code, u.at, u.name.length)) continue;
      if (n.kind === 'stmt' && n.defKind === 'plain' && n.copySrc === u.name && NARROW_INT_TYPES.has(declCanon.get(n.defs[0]))) continue;
      return false;
    }
    return true;
  };
  const isPlainU32OrU64CopyUse = (n, u) => {
    if (n.kind !== 'stmt' || n.defKind !== 'plain' || n.copySrc !== u.name || n.copyU32) return false;
    const dt = declCanon.get(n.defs[0]);
    return dt === 'u64' || NARROW_INT_TYPES.has(dt);
  };
  const allUsesSafeAsU32 = (wid, skipNode = null) => {
    const uses = webUses[wid];
    let checked = 0;
    for (let i = 0; i < uses.length; i++) {
      const { n, u } = uses[i];
      if (n === skipNode || removedNode[n.id]) continue;
      checked++;
      if (isPlainU32OrU64CopyUse(n, u)) continue;
      if (!isUseSafeAsU32(n.r.code, u.at, u.name.length)) return false;
    }
    return skipNode ? true : checked > 0;
  };
  const allOtherDefsAreU32 = (wid, skipNode = null) => {
    const defs = webDefNodes[wid];
    for (let i = 0; i < defs.length; i++) {
      const dn = defs[i];
      if (dn === skipNode || removedNode[dn.id]) continue;
      if (dn.defKind === 'block' && dn.rhs && /\buint32_t\s+__cr\b/.test(dn.rhs)) continue;
      if (dn.defKind !== 'plain' || !dn.rhs) return false;
      if (isU32Rhs(dn.rhs)) continue;
      if (dn.copySrc && !dn.copyU32) {
        const su = dn.uses.find((u) => u.name === dn.copySrc);
        if (su) {
          const sW = wFind(rootToWeb[find(su.defId)]);
          if (wCanonType[sW] === 'u32' && !wHasHighBits[sW]) continue;
        }
      }
      return false;
    }
    return true;
  };
  const allOtherDefsArePureSelfStep = (wid, skipCopy) => {
    const defs = webDefNodes[wid];
    for (let i = 0; i < defs.length; i++) {
      const dn = defs[i];
      if (dn === skipCopy || removedNode[dn.id]) continue;
      if (dn.defKind === 'update') {
        if (dn.rhs && (hasGeneralCall(dn.rhs) || /\*\s*\(/.test(dn.rhs))) return false;
        continue;
      }
      if (dn.defKind !== 'plain' || !dn.rhs) return false;
      if (hasGeneralCall(dn.rhs) || /\*\s*\(/.test(dn.rhs)) return false;
      if (!dn.uses.some((u) => wFind(rootToWeb[find(u.defId)]) === wid)) return false;
    }
    return true;
  };

  const copyNodes = [];
  for (const n of rpoNoEntry) {
    if (n.kind === 'stmt' && n.defKind === 'plain' && n.copySrc && n.defs[0] !== n.copySrc) {
      copyNodes.push(n);
    }
  }

  // Bitset liveness + incremental interference graph coalescing
  if (copyNodes.length && K > 0) {
    const liveIn = new Uint32Array(N * Ww);
    const liveOut = new Uint32Array(N * Ww);
    const liveDirty = new Uint8Array(N);
    const tmpIn = new Uint32Array(Ww);
    const adj = new Uint32Array(K * Ww);
    const roundMerged = new Uint8Array(K);
    const nodeDefW = new Int32Array(N);
    const nodeUseWs = Array.from({ length: N }, () => []);

    const interferesDirectly = (skipNode, wA, wB) => {
      if (roundMerged[wA] || roundMerged[wB]) return true;
      const aWord = wA >>> 5;
      const aMask = 1 << (wA & 31);
      const bWord = wB >>> 5;
      const bMask = 1 << (wB & 31);
      const defsA = webDefNodes[wA];
      for (let i = 0; i < defsA.length; i++) {
        const m = defsA[i];
        if (m === skipNode || removedNode[m.id] || !visited[m.id]) continue;
        if (liveOut[m.id * Ww + bWord] & bMask) return true;
        if (m.kind === 'for' && nodeUseWs[m.id].includes(wB)) return true;
      }
      const defsB = webDefNodes[wB];
      for (let i = 0; i < defsB.length; i++) {
        const m = defsB[i];
        if (m === skipNode || removedNode[m.id] || !visited[m.id]) continue;
        if (liveOut[m.id * Ww + aWord] & aMask) return true;
        if (m.kind === 'for' && nodeUseWs[m.id].includes(wA)) return true;
      }
      return false;
    };

    for (let round = 0; round < 8; round++) {
      let remainingCopies = 0;
      for (let i = 0; i < copyNodes.length; i++) if (!removedNode[copyNodes[i].id]) remainingCopies++;
      if (!remainingCopies) break;

      nodeDefW.fill(-1);
      for (let idx = 0; idx < rpoNoEntry.length; idx++) {
        const n = rpoNoEntry[idx];
        const id = n.id;
        const uws = nodeUseWs[id];
        uws.length = 0;
        if (removedNode[id]) continue;
        const d = nodeDefId[id];
        if (d >= 0) nodeDefW[id] = wFind(rootToWeb[find(d)]);
        for (let ui = 0; ui < n.uses.length; ui++) {
          const uw = wFind(rootToWeb[find(n.uses[ui].defId)]);
          if (!uws.includes(uw)) uws.push(uw);
        }
      }

      // Backward bitset liveness in post-order (po) with dirty-node worklist
      const nodeSkipSrc = new Int32Array(N).fill(-1);
      for (let idx = 0; idx < rpoNoEntry.length; idx++) {
        const n = rpoNoEntry[idx];
        if (removedNode[n.id]) continue;
        const d = nodeDefW[n.id];
        if (d < 0) continue;
        if (n.kind === 'stmt' && n.defKind === 'plain' && n.copySrc && !n.copyLow32Only) {
          const su = n.uses.find((u) => u.name === n.copySrc);
          if (su) {
            const sW = wFind(rootToWeb[find(su.defId)]);
            if (wCanonType[d] && wCanonType[d] === wCanonType[sW]) nodeSkipSrc[n.id] = sW;
          }
        }
      }
      const wasmLiveRc = websRunLivenessAdjWasm({
        N, K, Ww, po, rpoNoEntry, preds, nodes, removedNode, nodeDefW, nodeSkipSrc, nodeUseWs,
        liveIn, liveOut, adj,
      });
      if (wasmLiveRc === 1) break;
      if (wasmLiveRc === null) {
      liveIn.fill(0);
      liveOut.fill(0);
      liveDirty.fill(1);
      let lChanged = true;
      for (let guard = 0; lChanged && guard < 250; guard++) {
        lChanged = false;
        for (let idx = 0; idx < po.length; idx++) {
          const n = po[idx];
          const id = n.id;
          if (!liveDirty[id]) continue;
          liveDirty[id] = 0;
          const outOff = id * Ww;
          const inOff = id * Ww;
          const succs = n.succ;
          const slen = succs.length;
          if (slen === 0) {
            for (let w = 0; w < Ww; w++) {
              liveOut[outOff + w] = 0;
              tmpIn[w] = 0;
            }
          } else if (slen === 1) {
            const s0 = succs[0].id * Ww;
            for (let w = 0; w < Ww; w++) {
              const v = liveIn[s0 + w];
              liveOut[outOff + w] = v;
              tmpIn[w] = v;
            }
          } else if (slen === 2) {
            const s0 = succs[0].id * Ww;
            const s1 = succs[1].id * Ww;
            for (let w = 0; w < Ww; w++) {
              const v = (liveIn[s0 + w] | liveIn[s1 + w]) >>> 0;
              liveOut[outOff + w] = v;
              tmpIn[w] = v;
            }
          } else {
            for (let w = 0; w < Ww; w++) tmpIn[w] = 0;
            for (let si = 0; si < slen; si++) {
              const sOff = succs[si].id * Ww;
              for (let w = 0; w < Ww; w++) tmpIn[w] |= liveIn[sOff + w];
            }
            for (let w = 0; w < Ww; w++) liveOut[outOff + w] = tmpIn[w];
          }
          const dw = nodeDefW[id];
          if (dw >= 0) tmpIn[dw >>> 5] &= ~(1 << (dw & 31));
          const uws = nodeUseWs[id];
          for (let ui = 0; ui < uws.length; ui++) {
            const uw = uws[ui];
            tmpIn[uw >>> 5] |= (1 << (uw & 31));
          }
          let inChanged = false;
          for (let w = 0; w < Ww; w++) {
            const val = tmpIn[w];
            if (liveIn[inOff + w] !== val) {
              liveIn[inOff + w] = val;
              inChanged = true;
            }
          }
          if (inChanged) {
            lChanged = true;
            const ps = preds[id];
            for (let pi = 0; pi < ps.length; pi++) liveDirty[ps[pi].id] = 1;
          }
        }
      }
      if (lChanged) break;

      // Build interference matrix `adj`
      adj.fill(0);
      for (let idx = 0; idx < rpoNoEntry.length; idx++) {
        const n = rpoNoEntry[idx];
        if (removedNode[n.id]) continue;
        const d = nodeDefW[n.id];
        if (d < 0) continue;
        let skipSrc = -1;
        if (n.kind === 'stmt' && n.defKind === 'plain' && n.copySrc && !n.copyLow32Only) {
          const su = n.uses.find((u) => u.name === n.copySrc);
          if (su) {
            const sW = wFind(rootToWeb[find(su.defId)]);
            if (wCanonType[d] && wCanonType[d] === wCanonType[sW]) skipSrc = sW;
          }
        }
        const outOff = n.id * Ww;
        const dOff = d * Ww;
        const dWord = d >>> 5;
        const dMask = 1 << (d & 31);
        for (let w = 0; w < Ww; w++) {
          let bits = liveOut[outOff + w];
          while (bits) {
            const lsb = bits & -bits;
            const u = (w << 5) + 31 - Math.clz32(lsb);
            if (u !== d && u !== skipSrc) {
              adj[dOff + w] |= lsb;
              adj[u * Ww + dWord] |= dMask;
            }
            bits ^= lsb;
          }
        }
        if (n.kind === 'for') {
          const uws = nodeUseWs[n.id];
          for (let ui = 0; ui < uws.length; ui++) {
            const u = uws[ui];
            if (u !== d) {
              adj[dOff + (u >>> 5)] |= (1 << (u & 31));
              adj[u * Ww + dWord] |= dMask;
            }
          }
        }
      }

      }

      // Single-pass coalescing over copy nodes using incremental interference updates
      roundMerged.fill(0);
      let coalesced = false;
      for (let ci = 0; ci < copyNodes.length; ci++) {
        const n = copyNodes[ci];
        if (removedNode[n.id]) continue;
        const su = n.uses.find((u) => u.name === n.copySrc);
        if (!su) continue;
        const wDst = wFind(rootToWeb[find(nodeDefId[n.id])]);
        const wSrc = wFind(rootToWeb[find(su.defId)]);
        const low32Only = !!(n.copyLow32Only || (n.copyU32 && wHasHighBits[wSrc]));
        if (wDst === wSrc) {
          if (!low32Only || allUsesLow32Only(wDst)) {
            if (low32Only) wHasHighBits[wDst] = 1;
            removedNode[n.id] = 1;
            wDefCount[wDst]--;
            coalesced = true;
          }
          continue;
        }
        const tDst = wCanonType[wDst];
        const tSrc = wCanonType[wSrc];
        if (!tDst || !tSrc) continue;
        if (wEntry[wDst]) continue;
        if (wIsStackSlot[wDst] && wIsStackSlot[wSrc] && wDefCount[wDst] > 1) continue;
        if (wEntry[wSrc] && wDefCount[wDst] > 1) {
          // Allow coalescing into an entry-live parameter web only when every subsequent write to wDst
          // is a pure in-place arithmetic/stepping update (interference graph guarantees wSrc is dead
          // before any modification of wDst) and types match without low32 truncation.
          if (!wParamEntry[wSrc] || tDst !== tSrc || low32Only || !allOtherDefsArePureSelfStep(wDst, n)) continue;
        }

        let forceKeepSrc = false;
        let forceKeepDst = false;
        let truncatingCopy = low32Only;
        if (tDst === tSrc) {
          if (low32Only) {
            if (wDefCount[wDst] !== 1 || !allUsesLow32Only(wDst)) continue;
            if (interferesDirectly(n, wDst, wSrc)) continue;
            forceKeepSrc = true;
          } else {
            if ((adj[wDst * Ww + (wSrc >>> 5)] & (1 << (wSrc & 31))) !== 0) continue;
          }
        } else if (tDst === 'u64' && tSrc === 'u32' && !wHasHighBits[wSrc]) {
          // Zero-extending copy `u64_dst = u32_src;` / `u64_dst = (uint32_t)u32_src;`:
          // safe when every use of wDst is safe as u32. For multi-def wDst, only coalesce
          // read-modify-write chains that write back to wSrc (`x = slot; x = (uint32_t)(x + 1); slot = (uint32_t)x;`)
          // so temporary expressions stay in registers for downstream return/ternary folding.
          if (!allUsesSafeAsU32(wDst)) continue;
          if (wDefCount[wDst] > 1) {
            if (wEntry[wSrc] || !allOtherDefsAreU32(wDst, n)) continue;
            const writesBack = webUses[wDst].some(({ n: un, u }) => {
              if (removedNode[un.id] || un.copySrc !== u.name) return false;
              const ud = nodeDefId[un.id];
              return ud >= 0 && wFind(rootToWeb[find(ud)]) === wSrc;
            });
            if (!writesBack) continue;
          }
          if (interferesDirectly(n, wDst, wSrc)) continue;
          forceKeepSrc = true;
        } else if (tDst === 'u32' && tSrc === 'u64') {
          if (n.copyU32 && !low32Only && !wEntry[wSrc] && !wHasHighBits[wSrc]
              && allOtherDefsAreU32(wSrc, null) && allUsesSafeAsU32(wSrc, n)
              && !interferesDirectly(n, wDst, wSrc)) {
            // Provably-u32 `u32_dst = (uint32_t)u64_src;`: keep the narrower u32 type
            // for both single-def and multi-def destinations so u64 temps disappear.
            truncatingCopy = false;
            forceKeepDst = true;
          } else if (wDefCount[wDst] === 1) {
            // Single-def copy `u32_dst = (uint32_t)u64_src;` / `u32_dst = u64_src;`:
            // if u64_src is provably u32 (!copyLow32Only && copyU32), any u32-safe use is preserved;
            // otherwise every use of wDst must be wrapped in a <=32-bit cast.
            const u32SafeOk = n.copyU32 && !low32Only
              ? allUsesSafeAsU32(wDst)
              : allUsesLow32Only(wDst);
            if (!u32SafeOk) continue;
            if (interferesDirectly(n, wDst, wSrc)) continue;
            if (!(n.copyU32 && !low32Only)) truncatingCopy = true;
            forceKeepSrc = true;
          } else {
            continue;
          }
        } else if (tDst === 'i32' && tSrc === 'u64') {
          if (wDefCount[wDst] !== 1 || !allUsesLow32Only(wDst)) continue;
          if (interferesDirectly(n, wDst, wSrc)) continue;
          truncatingCopy = true;
          forceKeepSrc = true;
        } else {
          continue;
        }

        let keep, drop;
        if (forceKeepDst) {
          keep = wDst;
          drop = wSrc;
        } else if (forceKeepSrc || wEntry[wSrc] || wIsCand[wSrc] || !wIsCand[wDst]) {
          keep = wSrc;
          drop = wDst;
        } else {
          keep = wDst;
          drop = wSrc;
        }
        wParent[drop] = keep;
        roundMerged[keep] = 1;
        roundMerged[drop] = 1;
        union(webToRoot[keep], webToRoot[drop]);
        wEntry[keep] |= wEntry[drop];
        wHasHighBits[keep] |= wHasHighBits[drop] | (truncatingCopy ? 1 : 0);
        wParamEntry[keep] |= wParamEntry[drop];
        wIsCand[keep] |= wIsCand[drop];
        wIsStackSlot[keep] |= wIsStackSlot[drop];
        wDefCount[keep] += wDefCount[drop] - 1;
        if (webDefNodes[drop].length) {
          const kd = webDefNodes[keep];
          for (let di = 0; di < webDefNodes[drop].length; di++) kd.push(webDefNodes[drop][di]);
          webDefNodes[drop].length = 0;
        }
        if (webUses[drop].length) {
          const ku = webUses[keep];
          for (let ui = 0; ui < webUses[drop].length; ui++) ku.push(webUses[drop][ui]);
          webUses[drop].length = 0;
        }
        const kOff = keep * Ww;
        const dOff = drop * Ww;
        const kw = keep >>> 5;
        const km = 1 << (keep & 31);
        for (let w = 0; w < Ww; w++) {
          let bits = adj[dOff + w];
          if (!bits) continue;
          adj[kOff + w] |= bits;
          while (bits) {
            const lsb = bits & -bits;
            const nb = (w << 5) + 31 - Math.clz32(lsb);
            adj[nb * Ww + kw] |= km;
            bits ^= lsb;
          }
        }
        removedNode[n.id] = 1;
        coalesced = true;
      }
      if (!coalesced) break;
    }
  }

  // Safe read-only parameter copy folding for `v = (uint32)param;` / `v = param;`
  const externAlias = new Map();
  for (const n of rpoNoEntry) {
    if (removedNode[n.id] || n.kind !== 'stmt' || n.defKind !== 'plain' || !n.copyExternSrc) continue;
    const ext = n.copyExternSrc;
    if (externWrites.has(ext)) continue;
    const isKnownParam = /^(?:a[1-8]|arg\d+)$/.test(ext) || paramNames.has(ext);
    if (hasAnyCallOrStore && !isKnownParam) continue;
    const d = nodeDefId[n.id];
    if (d < 0) continue;
    const wid = wFind(rootToWeb[find(d)]);
    if (wEntry[wid] || wDefCount[wid] !== 1) continue;
    const tDst = declType.get(n.defs[0]) ?? '';
    if (tDst.includes('*')) continue;
    // A wider use still observes the assignment's truncation. For example,
    // uint8_t v = a1; return (uint16_t)v; cannot become (uint16_t)a1.
    const width = INT_WIDTH.get(declCanon.get(n.defs[0])) ?? 64;
    const usesOk = n.copyU32 && width >= 32
      ? allUsesLow32Only(wid)
      : allUsesMatchCast(wid, EXPLICIT_INT_CAST_BEFORE_RE, width < 64 ? width : null);
    if (!usesOk) continue;
    externAlias.set(find(d), ext);
    removedNode[n.id] = 1;
    wDefCount[wid]--;
  }

  // Forward read-only parameter-init register copies (`uint32_t w0 = x; int v = w0;` -> `int v = x;`)
  // when width(dst) <= width(src) so integer truncation/reinterpretation is preserved identically.
  const stripCastCopyNodes = new Uint8Array(N);
  for (const [reg, param] of declParamInit) {
    if (!varIdx.has(reg) || externWrites.has(param) || declType.has(param)) continue;
    const vi = varIdx.get(reg);
    if (!entryRead[vi]) continue;
    const root = find(vi);
    if (externAlias.has(root)) continue;
    const wid = rootToWeb[root] >= 0 ? wFind(rootToWeb[root]) : -1;
    if (wid < 0 || !wEntry[wid] || wDefCount[wid] !== 0) continue;
    const tSrc = declCanon.get(reg) ?? '';
    const srcW = INT_WIDTH.get(tSrc);
    if (!srcW) continue;
    const uses = webUses[wid];
    let liveUseCount = 0;
    let allForwardable = true;
    const toStrip = [];
    for (let i = 0; i < uses.length; i++) {
      const { n, u } = uses[i];
      if (removedNode[n.id]) continue;
      liveUseCount++;
      if (n.kind !== 'stmt' || n.defKind !== 'plain' || n.copySrc !== u.name || n.defs.length !== 1) {
        if (srcW >= 32 && isUseWrappedByCast(n.r.code, u.at, u.name.length, LOW32_CAST_BEFORE_RE) && (isNarrowStoreRhsUse(n.r.code, u.at, u.name.length) || /^[A-Za-z_][A-Za-z0-9_]*\s*\[[^\]]+\]\s*=(?!=)/.test(n.r.code))) continue;
        allForwardable = false;
        break;
      }
      const tDst = declCanon.get(n.defs[0]) ?? '';
      const dstW = INT_WIDTH.get(tDst);
      if (!dstW || dstW > srcW || tDst === tSrc) {
        allForwardable = false;
        break;
      }
      if (n.copyU32 && dstW <= 32 && !/^(?:a[1-8]|arg\d+)$/.test(param)) toStrip.push(n.id);
    }
    if (liveUseCount > 0 && allForwardable) {
      externAlias.set(root, param);
      for (let i = 0; i < toStrip.length; i++) stripCastCopyNodes[toStrip[i]] = 1;
    }
  }

  // Forward read-only pointer-parameter init registers (`uint64 x0 = ((uint64)(uintptr_t)flag);`)
  // when every live use is pointer-arithmetic-safe (`(uintptr_t)x0`, `x0 == 0`, or bare call arg).
  for (const [reg, param] of declPtrParamInit) {
    if (!varIdx.has(reg) || externWrites.has(param) || declType.has(param)) continue;
    const vi = varIdx.get(reg);
    if (!entryRead[vi]) continue;
    const root = find(vi);
    if (externAlias.has(root)) continue;
    const wid = rootToWeb[root] >= 0 ? wFind(rootToWeb[root]) : -1;
    if (wid < 0 || !wEntry[wid] || wDefCount[wid] !== 0) continue;
    const uses = webUses[wid];
    let liveUseCount = 0;
    let derefUses = 0;
    let allSafe = true;
    for (let i = 0; i < uses.length; i++) {
      const { n, u } = uses[i];
      if (removedNode[n.id]) continue;
      liveUseCount++;
      const code = n.r.code;
      if (isUseWrappedByCast(code, u.at, u.name.length, UINTPTR_CAST_BEFORE_RE)) {
        if (/\*\(\s*[^()]*\*\s*\)\s*(?:\(\s*)*\(\s*uintptr_t\s*\)\s*\(?$/.test(code.slice(0, u.at))) {
          derefUses++;
        }
        continue;
      }
      const before = code.slice(0, u.at).trimEnd();
      const after = code.slice(u.at + u.name.length).trimStart();
      if ((before === '' || /[(?&|!]\s*$/.test(before)) && /^[!=]=\s*0[uUlL]*(?:\s*[)&|?:,;]|$)/.test(after)) continue;
      if (/^[,)]/.test(after) && /[A-Za-z0-9_]\s*\([^;]*$/.test(before) && /[(,]$/.test(before)) continue;
      allSafe = false;
      break;
    }
    if (liveUseCount > 0 && allSafe && derefUses <= 1) {
      externAlias.set(root, param);
    }
  }

  /* names: assign one name per active web, ordered by first appearance */
  const webDefs = new Map();
  const ensureWeb = (root) => {
    let w = webDefs.get(root);
    if (!w) {
      const targetType = rootToWeb[root] >= 0 ? wCanonType[wFind(rootToWeb[root])] : '';
      w = {
        root, targetType, defs: [], firstNodeId: Infinity,
        entryBase: null, typedCandBase: null, typedAnyBase: null, candBase: null, anyBase: null,
      };
      webDefs.set(root, w);
    }
    return w;
  };
  const recordBase = (w, v) => {
    const matchesType = !w.targetType || declCanon.get(v) === w.targetType;
    if (matchesType) {
      if (splitVars.has(v) && !w.typedCandBase) w.typedCandBase = v;
      if (!w.typedAnyBase) w.typedAnyBase = v;
    }
    if (splitVars.has(v) && !w.candBase) w.candBase = v;
    if (!w.anyBase) w.anyBase = v;
  };
  for (let vi = 0; vi < V; vi++) {
    if (!entryRead[vi]) continue;
    const v = varList[vi];
    const root = find(vi);
    if (externAlias.has(root)) continue;
    const w = ensureWeb(root);
    w.firstNodeId = -1;
    if (!w.entryBase) w.entryBase = v;
    recordBase(w, v);
  }
  for (const n of nodes) {
    if (removedNode[n.id]) continue;
    const d = nodeDefId[n.id];
    if (d >= 0) {
      const v = n.defs[0];
      const root = find(d);
      if (!externAlias.has(root)) {
        const w = ensureWeb(root);
        w.defs.push(d);
        if (n.id < w.firstNodeId) w.firstNodeId = n.id;
        recordBase(w, v);
      }
    }
    for (const u of n.uses) {
      const root = find(u.defId);
      if (externAlias.has(root)) continue;
      const w = ensureWeb(root);
      if (n.id < w.firstNodeId) w.firstNodeId = n.id;
      recordBase(w, u.name);
    }
  }

  // Group active webs by their owner base variable
  const byBase = new Map();
  for (const w of webDefs.values()) {
    const owner = w.entryBase ?? w.typedCandBase ?? w.typedAnyBase ?? w.candBase ?? w.anyBase;
    if (!owner) continue;
    w.owner = owner;
    if (!byBase.has(owner)) byBase.set(owner, []);
    byBase.get(owner).push(w);
  }

  const webName = new Map();
  for (const [root, ext] of externAlias) webName.set(root, ext);
  const newDecls = [];
  const noEntry = new Set();
  for (const [base, webs] of byBase) {
    webs.sort((a, b) => a.firstNodeId - b.firstNodeId);
    if (!splitVars.has(base)) {
      for (const w of webs) webName.set(w.root, base);
      if (!entryRead[varIdx.get(base)]) noEntry.add(base);
      continue;
    }
    const baseEntryAliased = declPtrParamInit.has(base) && varIdx.has(base) && externAlias.has(find(varIdx.get(base)));
    if (webs.length === 1 && !baseEntryAliased) {
      webName.set(webs[0].root, base);
      if (!webs[0].entryBase) noEntry.add(base);
      continue;
    }
    const primary = baseEntryAliased ? null : (webs.find((w) => w.entryBase === base) ?? webs[0]);
    if (primary) {
      webName.set(primary.root, base);
      if (!primary.entryBase) noEntry.add(base);
    } else {
      noEntry.add(base);
    }
    let k = 2;
    const addedForBase = [];
    for (const w of webs) {
      if (w === primary) continue;
      let name;
      do { name = `${base}_${k++}`; } while (nameTaken(name));
      webName.set(w.root, name);
      noEntry.add(name);
      addedForBase.push({ base, name });
    }
    for (let i = addedForBase.length - 1; i >= 0; i--) newDecls.push(addedForBase[i]);
    const sm = STACK_LOCAL_RE.exec(base);
    if (sm) {
      const drec = declRecOf.get(base);
      if (drec && !drec.cmt) drec.cmt = `// [sp+0x${sm[1].toUpperCase()}]`;
    }
  }
  for (let vi = 0; vi < V; vi++) {
    const v = varList[vi];
    if ((!entryRead[vi] || externAlias.has(find(vi))) && !byBase.has(v)) noEntry.add(v);
  }

  /* rewrite */
  for (const n of nodes) {
    if (!n.r) continue;
    if (removedNode[n.id]) {
      n.r.removed = true;
      continue;
    }
    const edits = [];
    for (const u of n.uses) {
      if (u.at < 0) continue;
      const to = webName.get(find(u.defId)) ?? u.name;
      if (to !== u.name) edits.push({ at: u.at, from: u.name, to });
    }
    const d = nodeDefId[n.id];
    if (d >= 0 && n.defAt >= 0) {
      const v = n.defs[0];
      const to = webName.get(find(d)) ?? v;
      if (to !== v && !edits.some((e) => e.at === n.defAt)) {
        edits.push({ at: n.defAt, from: v, to });
      }
    }
    if (edits.length) {
      edits.sort((a, b) => b.at - a.at);
      let code = n.r.code;
      for (const e of edits) code = code.slice(0, e.at) + e.to + code.slice(e.at + e.from.length);
      if (stripCastCopyNodes[n.id]) {
        const cm = CAST_COPY_RE.exec(code);
        if (cm) code = `${cm[1]} = ${cm[3]};`;
      }
      n.r.code = code;
    }
    if (n.kind === 'stmt' && n.defKind === 'plain') {
      const pm = PLAIN_COPY_RE.exec(n.r.code);
      if (pm && pm[1] === pm[2]) {
        n.r.removed = true;
        continue;
      }
      const um = U32_COPY_RE.exec(n.r.code);
      if (um && um[1] === um[2] && n.copyU32 && !n.copyLow32Only) {
        const wHasHB = d >= 0 && rootToWeb[find(d)] >= 0 && wHasHighBits[wFind(rootToWeb[find(d)])];
        if (!wHasHB) {
          n.r.removed = true;
          continue;
        }
      }
      const cm = CAST_COPY_RE.exec(n.r.code);
      if (cm && cm[1] === cm[3]) {
        const base = n.defs[0];
        const ct = base ? declCanon.get(base) : '';
        if (ct && canonType(cm[2]) === ct) {
          n.r.removed = true;
          continue;
        }
      }
    }
  }
  return { added: newDecls, noEntry };
}
