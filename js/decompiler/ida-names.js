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
 *
 * Returns a new record array when at least one record changed, or `null` when
 * nothing changed or the input shape is not recognised.
 *
 * INV-005 compliant: ZERO imports from `js/targets/architecture/`.
 */

import { cStringLiteral } from './string-literals.js';
import { knownCallSignature } from './call-prototypes.js';

const KEYWORDS = new Set([
  'if', 'else', 'while', 'for', 'do', 'return', 'goto', 'switch', 'case',
  'default', 'break', 'continue', 'sizeof',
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

const BITMASK_CONSTANTS = new Map([
  [0x80000000n, 'sign bit'],
  [0x8000000000000000n, 'sign bit'],
  [0x7FFFFFFFn, 'INT32_MAX'],
  [0x7FFFFFFFFFFFFFFFn, 'INT64_MAX'],
]);

class Bail extends Error {}
const bail = () => { throw new Bail(); };

/** Index of the `)` matching the `(` at `open`, or -1. */
function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits `s` on `sep` at paren/bracket/brace depth 0, returning `{ text, start, end }` spans. */
function splitTopSpans(s, sep, baseOffset = 0) {
  const out = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === sep && depth === 0) {
      out.push({ text: s.slice(last, i), start: baseOffset + last, end: baseOffset + i });
      last = i + 1;
    }
  }
  out.push({ text: s.slice(last), start: baseOffset + last, end: baseOffset + s.length });
  return out;
}

function parseHexBigInt(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^&\s*global_/i, '0x').replace(/^(?:global_|sub_)/i, '0x').replace(/[uUlL]+$/, '');
  if (!/^0[xX][0-9A-Fa-f]+$/.test(cleaned)) return null;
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
    if (!trimmed || /[\r\n]/.test(trimmed)) return null;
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

/** Formats an ASCII printable byte (0x20..0x7E) as a C char literal. */
function asciiCharLiteral(byte) {
  if (byte < 0x20 || byte > 0x7E) return null;
  if (byte === 0x27) return "'\\''";
  if (byte === 0x5C) return "'\\\\'";
  return `'${String.fromCharCode(byte)}'`;
}

/** Appends a factual note to an existing `// ...` comment without duplicating it. */
function appendComment(cmt, note) {
  if (!note) return cmt;
  if (!cmt) return `// ${note}`;
  const body = cmt.replace(/^\/\/\s*/, '');
  const parts = body.split(/\s*;\s*/);
  if (parts.includes(note)) return cmt;
  return `${cmt}; ${note}`;
}

/** Normalizes register and stack-slot comments into `// x8` or `// [sp+0x1C]`. */
function normalizeRegStackComment(cmt) {
  if (!cmt || !cmt.startsWith('//')) return cmt;
  // Register comment: `//   X8  `, `//reg: w0`, `// register: fp`
  const reg = /^\/\/\s*(?:reg(?:ister)?\s*[:=]\s*)?([xwqdsbh]\d{1,2}|fp|lr)\s*$/i.exec(cmt);
  if (reg) return `// ${reg[1].toLowerCase()}`;

  // Stack / frame offset in hex: `// [sp + 0x1c]`, `// sp+0x001c`, `// [frame+0x10]`, `// [fp-0x8]`
  const spHex = /^\/\/\s*\[?\s*(sp|fp|frame)\s*([+-])\s*0[xX]([0-9A-Fa-f]+)\s*\]?\s*$/i.exec(cmt);
  if (spHex) {
    const base = spHex[1].toLowerCase() === 'frame' ? 'sp' : spHex[1].toLowerCase();
    const hex = BigInt('0x' + spHex[3]).toString(16).toUpperCase();
    return `// [${base}${spHex[2]}0x${hex}]`;
  }

  // Stack / frame offset in decimal: `// [sp+16]`, `// [fp - 8]`
  const spDec = /^\/\/\s*\[?\s*(sp|fp|frame)\s*([+-])\s*(\d+)\s*\]?\s*$/i.exec(cmt);
  if (spDec) {
    const base = spDec[1].toLowerCase() === 'frame' ? 'sp' : spDec[1].toLowerCase();
    const hex = BigInt(spDec[3]).toString(16).toUpperCase();
    return `// [${base}${spDec[2]}0x${hex}]`;
  }

  // Legacy local_sp_XX / local_frame_XX comment
  const locSp = /^\/\/\s*local_(?:sp|frame)_([0-9A-Fa-f]+)_*\s*$/i.exec(cmt);
  if (locSp) {
    const hex = BigInt('0x' + locSp[1]).toString(16).toUpperCase();
    return `// [sp+0x${hex}]`;
  }

  // Bare bracketed `[sp]` or `[fp]`
  const bareSp = /^\/\/\s*\[\s*(sp|fp)\s*\]\s*$/i.exec(cmt);
  if (bareSp) return `// [${bareSp[1].toLowerCase()}+0x0]`;

  return cmt;
}

/** True when a bare hex literal at `[start, end)` sits in a safe pointer context. */
function isSafePointerHexContext(code, start, end) {
  const before = code.slice(0, start).trimEnd();
  const after = code.slice(end).trimStart();

  // Reject arithmetic, bitwise, shift, subscript, or ordering-comparison contexts.
  if (/(?:<<|>>|[+\-*/%&|^<>]|\[)$/.test(before) && !/(?:==|!=)$/.test(before)) {
    if (!/(?:^|[^+\-*/%&|^<>!=])=$/.test(before)) return false;
  }
  if (/^(?:<<|>>|[+\-*/%&|^[\]]|<(?!=)|>(?!=)|<=|>=)/.test(after)) return false;

  // Require a clear pointer-compatible boundary on the left.
  const leftOk = !before
    || /(?:^|[^+\-*/%&|^<>!=])=$/.test(before)
    || /(?:==|!=)$/.test(before)
    || /[(),?:]$/.test(before)
    || /\breturn$/.test(before);
  if (!leftOk) return false;

  // Require a clean delimiter on the right.
  const rightOk = !after
    || /^[;,):?]/.test(after)
    || /^(?:==|!=|&&|\|\|)/.test(after);
  return rightOk;
}

function insideAnySpan(pos, spans) {
  for (const s of spans) {
    if (pos >= s.start && pos < s.end) return true;
  }
  return false;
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
  const stringAt = typeof opts.stringAt === 'function' ? opts.stringAt : null;
  const symbolAt = makeSymbolLookup(opts.symbolAt);

  // Validate record shapes before producing any output.
  for (const r of recs) {
    if (!r || typeof r !== 'object') bail();
    if (!r.blank && !r.removed) {
      if (typeof r.code !== 'string') bail();
      if (r.lits != null && !Array.isArray(r.lits)) bail();
      if (r.cmt != null && typeof r.cmt !== 'string') bail();
    }
  }

  let anyChanged = false;
  const out = new Array(recs.length);

  for (let idx = 0; idx < recs.length; idx++) {
    const r = recs[idx];
    if (r.blank || r.removed) {
      out[idx] = r;
      continue;
    }

    let code = r.code;
    let lits = Array.isArray(r.lits) ? r.lits : [];
    let cmt = typeof r.cmt === 'string' ? r.cmt : '';
    const origCode = code;
    const origLits = lits;
    const origCmt = cmt;

    // 4. Normalize existing register / stack-slot comments.
    if (cmt) {
      cmt = normalizeRegStackComment(cmt);
    }

    // Track non-pointer argument spans and literals (e.g. `malloc(0x320)`).
    const nonPtrSpans = [];
    const notText = new Set();
    const materializedStrings = new Set();

    // Inspect all calls for non-pointer parameters and string pointer arguments.
    for (let k = 0; k < code.length; k++) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*\s*\(/.exec(code.slice(k));
      if (!m || (k > 0 && /[A-Za-z0-9_]/.test(code[k - 1]))) continue;
      const name = m[0].replace(/\s*\($/, '');
      if (KEYWORDS.has(name) || TYPE_WORDS.has(name)) continue;
      const open = k + m[0].length - 1;
      const close = matchParen(code, open);
      if (close < 0) continue;

      const known = knownCallSignature(name);
      const paramTypes = known && Array.isArray(known.paramTypes) ? known.paramTypes : null;
      const isPureNonPtr = PURE_NON_PTR_CALLS.has(name);
      const argSpans = splitTopSpans(code.slice(open + 1, close), ',', open + 1);

      let touched = false;
      const nextArgs = argSpans.map((arg, argIdx) => {
        const isNonPtr = isPureNonPtr
          || (paramTypes && argIdx < paramTypes.length && paramTypes[argIdx] && paramTypes[argIdx] !== 'ptr');
        if (isNonPtr) {
          nonPtrSpans.push({ start: arg.start, end: arg.end });
          notText.add(arg.text.trim());
          for (const hm of arg.text.matchAll(/\b0[xX][0-9A-Fa-f]+[uUlL]*\b/g)) notText.add(hm[0]);
          return arg.text;
        }
        if (!stringAt) return arg.text;
        const am = /^\s*(?:\((?:(?:const\s+)?char\s*\*|(?:const\s+)?void\s*\*|unsigned\s+__int64|uintptr_t|uint64_t|uint64)\)\s*)?(&\s*global_[0-9A-Fa-f]+|0[xX][0-9A-Fa-f]{3,}[uUlL]*)\s*$/.exec(arg.text);
        if (!am) return arg.text;
        const text = lookupString(stringAt, am[1]);
        if (text == null) return arg.text;
        touched = true;
        const quoted = cStringLiteral(text);
        materializedStrings.add(quoted);
        lits = [...lits, quoted];
        return `${/^\s/.test(arg.text) ? ' ' : ''}__hexlit${lits.length - 1}__`;
      });

      if (touched) {
        code = code.slice(0, open + 1) + nextArgs.join(',') + code.slice(close);
      }
    }

    // 1. String literalization for explicit `(const char *)` casts and comment annotations.
    const annotatedAddresses = new Set();
    if (stringAt) {
      code = code.replace(
        /\((?:const\s+)?char\s*\*\)\s*(?:\((?:uintptr_t|unsigned\s+__int64|uint64_t|uint64)\)\s*)?(0[xX][0-9A-Fa-f]+[uUlL]*|&\s*global_[0-9A-Fa-f]+)\b/g,
        (all, lit) => {
          const text = lookupString(stringAt, lit);
          if (text == null) return all;
          const quoted = cStringLiteral(text);
          materializedStrings.add(quoted);
          lits = [...lits, quoted];
          return `__hexlit${lits.length - 1}__`;
        },
      );

      // Drop a now-redundant trailing `// "text"` comment if that exact string was materialized in code.
      if (materializedStrings.size > 0 && cmt) {
        const body = cmt.replace(/^\/\/\s*/, '').trim();
        if (materializedStrings.has(body)) cmt = '';
      }

      // Recompute non-pointer call argument spans if `code` changed length.
      const curNonPtrSpans = code === origCode ? nonPtrSpans : [];
      if (code !== origCode) {
        for (let k = 0; k < code.length; k++) {
          const m = /^[A-Za-z_][A-Za-z0-9_]*\s*\(/.exec(code.slice(k));
          if (!m || (k > 0 && /[A-Za-z0-9_]/.test(code[k - 1]))) continue;
          const name = m[0].replace(/\s*\($/, '');
          if (KEYWORDS.has(name) || TYPE_WORDS.has(name)) continue;
          const open = k + m[0].length - 1;
          const close = matchParen(code, open);
          if (close < 0) continue;
          const known = knownCallSignature(name);
          const paramTypes = known && Array.isArray(known.paramTypes) ? known.paramTypes : null;
          const isPureNonPtr = PURE_NON_PTR_CALLS.has(name);
          const argSpans = splitTopSpans(code.slice(open + 1, close), ',', open + 1);
          argSpans.forEach((arg, argIdx) => {
            if (isPureNonPtr || (paramTypes && argIdx < paramTypes.length && paramTypes[argIdx] && paramTypes[argIdx] !== 'ptr')) {
              curNonPtrSpans.push({ start: arg.start, end: arg.end });
            }
          });
        }
      }

      // Remaining `&global_XXXX` or safe pointer-context hex addresses get `// "text"`.
      for (const m of code.matchAll(/&\s*(global_[0-9A-Fa-f]+)\b|\b(0[xX][0-9A-Fa-f]{3,}[uUlL]*)\b/g)) {
        const isGlobalAddr = m[1] != null;
        const raw = isGlobalAddr ? m[1] : m[2];
        const pos = m.index;
        const end = pos + m[0].length;
        if (!isGlobalAddr) {
          if (insideAnySpan(pos, curNonPtrSpans) || notText.has(raw)) continue;
          if (!isSafePointerHexContext(code, pos, end)) continue;
        }
        const text = lookupString(stringAt, raw);
        if (text == null) continue;
        const quoted = cStringLiteral(text);
        if (lits.includes(quoted) || cmt.includes(quoted)) continue;
        cmt = appendComment(cmt, quoted);
        const addrVal = parseHexBigInt(raw);
        if (addrVal != null) annotatedAddresses.add(addrVal);
        break;
      }
    }

    // 2. Real binary symbol annotations (`options.symbolAt`) — comment-only, never invented.
    if (symbolAt) {
      const symNotes = [];
      const addSym = (addr, existingToken) => {
        if (addr == null) return;
        const sym = symbolAt(addr);
        if (!sym || sym === existingToken) return;
        const escaped = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(code)) return;
        if (symNotes.includes(sym) || cmt.includes(sym)) return;
        symNotes.push(sym);
        annotatedAddresses.add(addr);
      };

      // `sub_XXXX` calls or references
      for (const m of code.matchAll(/\b(sub_([0-9A-Fa-f]+))\b/g)) {
        addSym(parseHexBigInt('0x' + m[2]), m[1]);
      }

      // Raw function-pointer calls: `((void (*)(void))0x1040)(...)` or `(*(int (*)(int))0x1040)(...)`
      for (const m of code.matchAll(/\(\s*\*?\s*\([^()]*\(\s*\*[^()]*\)\s*\([^()]*\)\s*\)\s*(0[xX][0-9A-Fa-f]{3,16}[uUlL]*)\s*\)\s*\(/g)) {
        addSym(parseHexBigInt(m[1]), null);
      }

      // Known `global_XXXX` references
      for (const m of code.matchAll(/\b(global_([0-9A-Fa-f]+))\b/g)) {
        addSym(parseHexBigInt('0x' + m[2]), m[1]);
      }

      // Direct raw-address memory dereference: `*(T *)0x130A0`
      for (const m of code.matchAll(/\*\s*\(\s*[^()]*\*\s*\)\s*(0[xX][0-9A-Fa-f]{3,16}[uUlL]*)\b/g)) {
        addSym(parseHexBigInt(m[1]), null);
      }

      for (const sym of symNotes.slice(0, 2)) {
        cmt = appendComment(cmt, sym);
      }
    }

    // 3. Readable hex / character constant annotations (comment-only, only when no comment yet).
    if (!cmt) {
      const charNotes = [];
      const pushChar = (raw) => {
        const v = parseHexBigInt(raw);
        if (v == null || v < 0x20n || v > 0x7En) return;
        const lit = asciiCharLiteral(Number(v));
        if (lit && !charNotes.includes(lit)) charNotes.push(lit);
      };

      // `switch` case with 2-digit hex printable ASCII: `case 0x20:`
      const caseMatch = /^case\s+(0[xX][0-9A-Fa-f]{2}[uUlL]*)\s*:/.exec(code);
      if (caseMatch) {
        pushChar(caseMatch[1]);
      } else {
        // Comparisons with 2-digit hex printable ASCII: `== 0x20`, `>= 0x30`, `0x41 == x`
        for (const m of code.matchAll(/(?:==|!=|<=|>=|<|>)\s*(0[xX][0-9A-Fa-f]{2}[uUlL]*)\b|\b(0[xX][0-9A-Fa-f]{2}[uUlL]*)\s*(?:==|!=|<=|>=|<|>)/g)) {
          pushChar(m[1] ?? m[2]);
        }
      }

      if (charNotes.length > 0 && charNotes.length <= 2) {
        cmt = `// ${charNotes.join(', ')}`;
      }
    }

    if (!cmt) {
      // Standard integer limit & sign-bit mask annotations (comment-only).
      let constNote = null;
      for (const m of code.matchAll(/(?<![&|])([&|^])(?![&|=])\s*(0[xX][0-9A-Fa-f]{8,16}[uUlL]*)\b/g)) {
        const v = parseHexBigInt(m[2]);
        if (v != null && !annotatedAddresses.has(v) && BITMASK_CONSTANTS.has(v)) {
          constNote = BITMASK_CONSTANTS.get(v);
          break;
        }
      }
      if (!constNote) {
        for (const m of code.matchAll(/(?:==|!=|<=|>=|<|>|=(?!=)|\breturn)\s*(0[xX][0-9A-Fa-f]{8,16}[uUlL]*)\b/g)) {
          const v = parseHexBigInt(m[1]);
          if (v != null && !annotatedAddresses.has(v) && LIMIT_CONSTANTS.has(v)) {
            constNote = LIMIT_CONSTANTS.get(v);
            break;
          }
        }
      }
      if (constNote) {
        cmt = `// ${constNote}`;
      }
    }

    if (code !== origCode || lits !== origLits || cmt !== origCmt) {
      anyChanged = true;
      out[idx] = { ...r, code, lits, cmt };
    } else {
      out[idx] = r;
    }
  }

  return anyChanged ? out : null;
}
