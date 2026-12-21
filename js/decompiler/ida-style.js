/**
 * IDA-style Clean View presentation pass.
 *
 * Pure, deterministic, display-only rewrite of already-produced pseudo-C lines.
 * It never invents facts: every rewrite below is a meaning-preserving C
 * transformation (or a hidden compile-only prelude), and anything it cannot
 * prove safe is left exactly as the decompiler printed it.
 *
 *  1. Hides the compile-only prelude (`#if`, `#include`, primitive typedefs,
 *     `static inline __HEX_UNUSED` helpers, standalone prototypes).
 *  2. Expands one-line blocks (`if (c) { a; b; }`) into normal structured lines.
 *  3. Rewrites lane-wise NEON emulation loops into intrinsic-style calls.
 *  4. Merges parameter register copies (`uint64 x0 = a1;`) into the parameter.
 *  5. Folds `v = e; return v;`, removes write-only locals and single literal
 *     constants, and drops `= 0` initializers that are definitely overwritten.
 *  6. Simplifies casts and parentheses, inverts negated integer comparisons,
 *     recognises sign-bit tests and compound assignments.
 *  7. Uses IDA spellings (`unsigned __int64`, `_DWORD`, `vN // x8`) and
 *     IDA layout (`if ( c )`, brace-less single statements, blank after decls).
 *
 * INV-005 compliant: ZERO imports from `js/targets/architecture/`.
 */

import { cStringLiteral } from './string-literals.js';
import { structureStateMachine } from './ida-structure.js';
import { rewriteUniformGlobalBuffers } from '../core/hex-engine-bridge.js';
import { tagStdSimplifyNegate } from './ida-structure-wasm-bridge.js';
import { tidyExpressions } from './ida-expr.js';
import {
  HEX_IDA_EXPR_IS_FUNC_PTR_TYPE,
  HEX_IDA_EXPR_HAS_INDIRECT_CALL,
  HEX_IDA_EXPR_IS_PURE,
  HEX_IDA_EXPR_IS_PTR_NARROW_GUARD,
  HEX_IDA_EXPR_READS_MEMORY,
  magicDivisorWasm,
  matchMagicDivisionWasm,
  classifyExprWasm,
  writesAnywhereWasm,
  replaceIdentsWasm,
  dropRedundantParensWasm,
  simplifyNegationsWasm,
  sameTypeWasm,
  parseAssignWasm,
  bareCallWasm,
  maskWasm,
  unmaskWasm,
  foldConstTernariesWasm,
  simplifyStatementWasm,
} from './ida-passes-wasm-bridge.js';
import { promoteStackSlots, dropStackProtector } from './ida-frame.js';
import { splitWebs } from './ida-webs.js';
import { knownCallSignature } from './call-prototypes.js';

/**
 * §3 IDA-style presentation stage pipeline hooks.
 * Stage order (§3):
 *   1. Structure (L1: structureStateMachine -> L4: structureLoops)
 *   2. Types     (L2: tidyExpressions       -> L3: rewritePointers)
 *   3. Variables (L5: splitWebs             -> L6: folding / DCE / inlining)
 *   4. Names     (L7: annotateNames)
 *   5. Layout    (L8: polishLayout)
 *
 * Optional lane hooks default to `null` until their lanes merge; at integration
 * time each hook can be wired with a 1-line import + default entry below, or
 * injected via `options.stages.<name>` / `options.<name>`. Any hook returning
 * `null` or `undefined` (or throwing) bails out cleanly without modifying lines.
 */
// Integration import slots (1 line per lane):
import * as idaPointersMod from './ida-pointers.js';
const { rewritePointers } = idaPointersMod;
import { structureLoops } from './ida-structure.js';
import { annotateNames } from './ida-names.js';
import { polishLayout, looksLikeDeclarationStmt } from './ida-layout.js';
import { idaStyleCoreWasm } from './ida-style-wasm-bridge.js';
import { rewriteTypedPointersOnLines } from './ida-ptr-array-wasm-bridge.js';
import { eliminateDeadPreCallStores } from './ida-precall-dce.js';
export const IDA_STAGE_ORDER = Object.freeze(['structure', 'types', 'variables', 'names', 'layout']);
const DEFAULT_STAGE_HOOKS = Object.freeze({
  structureLoops: (state) => structureLoops(state.recs, {
    makeRec: state.makeRec,
    negate: state.negate,
    sig: state.sig,
    params: state.sig?.params,
    skipFlattenElse: state.options?.skipFlattenElse,
    reexecutable: state.options?.reexecutable,
    _engine: state.options?._engine,
  }),
  rewritePointers: (state) => {
    if (!state.sigRec || !state.openRec || !state.closeRec) return null;
    const full = [state.sigRec, state.openRec, ...state.recs, state.closeRec];
    const res = rewritePointers(full, state.options);
    if (!Array.isArray(res) || res.length < 3) return null;
    let openIdx = res.indexOf(state.openRec);
    if (openIdx < 1) openIdx = res.findIndex((r, idx) => idx >= 1 && r.indent === 0 && r.code === '{');
    if (openIdx < 1) openIdx = 1;
    if (openIdx > 1 && Array.isArray(state.prelude) && state.options?.inferStructs !== false && !state.options?.skipPreludePush) {
      state.prelude.push(...res.slice(0, openIdx - 1));
    }
    state.sigRec.code = res[openIdx - 1].code;
    return res.slice(openIdx + 1, -1);
  },
  annotateNames: (state) => annotateNames(state.recs, state.options),
  polishLayout: (state) => {
    if (!state.sigRec || !state.openRec || !state.closeRec) return null;
    const full = [state.sigRec, state.openRec, ...state.recs, state.closeRec];
    const res = polishLayout(full, { alignComments: false, elideBraces: true, maxVarsPerLine: 6, ...state.options, bodyIndent: state.bodyIndent });
    if (!Array.isArray(res) || res.length < 3) return null;
    return res.slice(2, -1);
  },
});

function resolveStageHook(options, name) {
  const fromStages = options?.stages && typeof options.stages[name] === 'function' ? options.stages[name] : null;
  if (fromStages) return fromStages;
  if (typeof options?.[name] === 'function') return options[name];
  return DEFAULT_STAGE_HOOKS[name] ?? null;
}

function runStageHook(options, name, state, fallback) {
  const hook = resolveStageHook(options, name);
  if (typeof hook !== 'function') return fallback;
  try {
    const res = hook(state);
    if (res == null) return fallback;
    if (Array.isArray(res)) return res;
    if (Array.isArray(res.recs)) return res.recs;
    if (Array.isArray(res.body)) return res.body;
    return fallback;
  } catch {
    return fallback;
  }
}

const IDENT_RE = /(?<![0-9])[A-Za-z_][A-Za-z0-9_]*/g; // never the `x8` inside `0x8`
const ATOM_SRC = '(?:[A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+(?:[uU]?[lL]{0,2})|\\d+(?:[uU]?[lL]{0,2}))';
const ATOM_RE = new RegExp(`^${ATOM_SRC}$`);
const LITERAL_RE = /^(?:0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})$/;

/** Canonical integer type facts. Width in bits, signedness, IDA spelling. */
const INT_TYPES = new Map([
  ['uint8', { w: 8, s: false, ida: 'unsigned __int8', mem: '_BYTE' }],
  ['uint8_t', { w: 8, s: false, ida: 'unsigned __int8', mem: '_BYTE' }],
  ['int8', { w: 8, s: true, ida: '__int8', mem: '__int8' }],
  ['int8_t', { w: 8, s: true, ida: '__int8', mem: '__int8' }],
  ['uint16', { w: 16, s: false, ida: 'unsigned __int16', mem: '_WORD' }],
  ['uint16_t', { w: 16, s: false, ida: 'unsigned __int16', mem: '_WORD' }],
  ['int16', { w: 16, s: true, ida: '__int16', mem: '__int16' }],
  ['int16_t', { w: 16, s: true, ida: '__int16', mem: '__int16' }],
  ['uint32', { w: 32, s: false, ida: 'unsigned int', mem: '_DWORD' }],
  ['uint32_t', { w: 32, s: false, ida: 'unsigned int', mem: '_DWORD' }],
  ['int32', { w: 32, s: true, ida: 'int', mem: 'int' }],
  ['int32_t', { w: 32, s: true, ida: 'int', mem: 'int' }],
  ['int', { w: 32, s: true, ida: 'int', mem: 'int' }],
  ['uint64', { w: 64, s: false, ida: 'unsigned __int64', mem: '_QWORD' }],
  ['uint64_t', { w: 64, s: false, ida: 'unsigned __int64', mem: '_QWORD' }],
  ['int64', { w: 64, s: true, ida: '__int64', mem: '__int64' }],
  ['int64_t', { w: 64, s: true, ida: '__int64', mem: '__int64' }],
  ['uintptr_t', { w: 64, s: false, ida: 'unsigned __int64', mem: '_QWORD' }],
  ['intptr_t', { w: 64, s: true, ida: '__int64', mem: '__int64' }],
  ['size_t', { w: 64, s: false, ida: 'size_t', mem: '_QWORD' }],
  ['uint128', { w: 128, s: false, ida: 'unsigned __int128', mem: '_OWORD' }],
  ['int128', { w: 128, s: true, ida: '__int128', mem: '_OWORD' }],
]);
const INT_TYPE_ALT = [...INT_TYPES.keys()].sort((a, b) => b.length - a.length).join('|');
const FLOAT_TYPES = new Set(['float', 'double']);
const TYPE_WORDS = new Set([...INT_TYPES.keys(), '_BYTE', '_WORD', '_DWORD', '_QWORD', '_OWORD', '__int8', '__int16', '__int64', '__int128', 'void', 'char', 'short', 'long', 'unsigned', 'signed', 'float', 'double', 'bool', '_Bool', 'const', 'volatile', 'struct', 'union', 'enum', 'id', 'SEL', 'Class', 'BOOL', 'vector128']);
const KEYWORDS = new Set(['if', 'else', 'while', 'for', 'do', 'return', 'goto', 'switch', 'case', 'default', 'break', 'continue', 'sizeof']);
const PURE_HELPERS = new Set(['__hex_u32_to_f32', '__hex_u64_to_f64', '__hex_f32_to_u32', '__hex_f64_to_u64', 'bit_extract', 'sizeof']);
const INT_RET_FUNCS = new Set(['printf', 'fprintf', 'sprintf', 'snprintf', 'puts', 'putchar', 'fputs', 'strcmp', 'strncmp', 'memcmp', 'atoi', 'close', 'unlink', 'rmdir', 'chdir', 'dup', 'dup2', 'kill', 'raise', 'fork', 'getpid', 'getppid', 'getuid', 'geteuid', 'getgid', 'getegid', 'pthread_mutex_lock', 'pthread_mutex_unlock', 'pthread_join', 'pthread_create', 'pthread_mutex_init', 'pthread_mutex_destroy', 'sem_wait', 'sem_post', 'fclose', 'fflush', 'fseek', 'remove', 'rename']);
const ARM64_NOP_INSNS = new Set(['0xD503201F', '0xD503203F', '0xD503205F', '0xD503207F', '0xD503209F', '0xD50320BF', '0xD503233F', '0xD50323BF', '0xD503241F', '0xD503245F', '0xD503249F', '0xD50324DF']);
const REGISTER_NAME_RE = /^(?:[xwqdsbh]\d{1,2}|fp|lr)$/;
const RENAMEABLE_RE = /^(?:[xwqdsbh]\d{1,2}(?:_\d+)?|v\d+|phi_\d+|load_\d+|call_\d+|tmp_\d+|local_[A-Za-z0-9_]+)$/;
const CALLEE_SAVED_RE = /^(?:x(?:19|2[0-9]|30)|fp|lr|d(?:[89]|1[0-5]))$/;
const NEON_OPS = new Map([['+', 'vadd'], ['-', 'vsub'], ['*', 'vmul'], ['&', 'vand'], ['|', 'vorr'], ['^', 'veor']]);

/* ── small text helpers ─────────────────────────────────────────────── */

function lineText(item) {
  return typeof item === 'string' ? item : String(item?.text ?? '');
}

/** Masks string/char literals and comments so rewrites never touch them. */
function mask(text) {
  const hasHexlit = text.includes('__hexlit');
  if (!hasHexlit) {
    const wm = maskWasm(text);
    if (wm !== null) return wm;
  }
  if (!text.includes('"') && !text.includes("'") && !text.includes('//') && !text.includes('/*')) {
    return { code: text.trim(), lits: [], cmt: '' };
  }
  const lits = [];
  const pushLit = (lit) => {
    if (hasHexlit) {
      while (text.includes(`__hexlit${lits.length}__`)) {
        lits.push(`__hexlit${lits.length}__`);
      }
    }
    lits.push(lit);
    return `__hexlit${lits.length - 1}__`;
  };
  let code = '';
  let cmt = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      j = Math.min(text.length, j + 1);
      code += pushLit(text.slice(i, j));
      i = j;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') { cmt = text.slice(i).trim(); break; }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const j = end < 0 ? text.length : end + 2;
      code += pushLit(text.slice(i, j));
      i = j;
      continue;
    }
    code += c;
    i++;
  }
  return { code: code.trim(), lits, cmt };
}

// The raw emitters mark incomplete argument lists with these comments.
const CALL_ARGUMENT_LOSS_NOTES = new Set([
  '/* arguments unknown */',
  '/* , additional arguments unknown */',
  '/* varargs unknown */',
  '/* , varargs unknown */',
]);

function callArgumentLossNoteCounts(lines) {
  const counts = new Map();
  for (const item of lines) {
    const text = lineText(item);
    if (!text.includes('arguments unknown */') && !text.includes('varargs unknown */')) continue;
    for (const literal of mask(text).lits) {
      if (CALL_ARGUMENT_LOSS_NOTES.has(literal)) counts.set(literal, (counts.get(literal) ?? 0) + 1);
    }
  }
  return counts;
}

// #9993: __hexlitN__ is local to one row. Only mask()'s unpadded
// indexes denote literals, not a name like __hexlit00__.
const ROW_LITERAL_RE = /__hexlit(0|[1-9]\d*)__/g;

function carryLiteralNote(dst, src) {
  if (src.lits?.length && src.cmt && !dst.cmt) dst.cmt = src.cmt;
}

// Move just the referenced literals and rebase their indexes. Merely
// appending the tables can turn "東京" : "大阪" into "東京" : "東京".
function importLiteralText(dst, src, text, carryNote = false) {
  if (!text.includes('__hexlit')) return text;
  if (carryNote) carryLiteralNote(dst, src);
  const lits = [...(dst.lits ?? [])];
  const moved = new Map();
  const reserved = new Set(dst.code.match(ROW_LITERAL_RE));
  const next = text.replace(ROW_LITERAL_RE, (token, n) => {
    if (moved.has(token)) return moved.get(token);
    // Leave a same-spelled user identifier in the destination intact.
    while (reserved.has(`__hexlit${lits.length}__`)) lits.push(`__hexlit${lits.length}__`);
    const key = `__hexlit${lits.length}__`;
    lits.push(src.lits?.[Number(n)] ?? token);
    moved.set(token, key);
    return key;
  });
  dst.lits = lits;
  return next;
}


function unmask(code, lits) {
  if (!Array.isArray(lits) || lits.length === 0 || !code.includes('__hexlit')) return code;
  const wu = lits.some((l) => typeof l === 'string' && l.includes('__hexlit')) ? null : unmaskWasm(code, lits);
  if (wu !== null) return wu;
  return code.replace(ROW_LITERAL_RE, (m, n) => {
    const idx = Number(n);
    return idx < lits.length ? lits[idx] : m;
  });
}

/** Index of the `)` matching the `(` at `open`, or -1. */
function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** Splits on `sep` at paren/bracket/brace depth 0. */
function splitTop(s, sep) {
  const out = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === sep && depth === 0) { out.push(s.slice(last, i)); last = i + 1; }
  }
  out.push(s.slice(last));
  return out;
}

const WRITES_RE_CACHE = new Map();
/** Any write to `name` anywhere in the line, including inside one-line blocks. */
function writesAnywhere(code, name) {
  if (!code.includes(name)) return false;
  if (!code.includes('=') && !code.includes('++') && !code.includes('--') && !code.includes('&')) return false;
  const wasmRes = writesAnywhereWasm(code, name);
  if (wasmRes !== null) return wasmRes;
  let re = WRITES_RE_CACHE.get(name);
  if (!re) {
    if (WRITES_RE_CACHE.size > 512) WRITES_RE_CACHE.clear();
    re = new RegExp(String.raw`(?<![0-9A-Za-z_.>])${name}\s*(?:<<|>>|[-+*/%&|^])?=(?!=)|(?:\+\+|--)\s*${name}\b|(?<![0-9A-Za-z_.>])${name}\s*(?:\+\+|--)|&\s*${name}\b(?!\s*[&=])`);
    WRITES_RE_CACHE.set(name, re);
  }
  return re.test(code.includes('&&') ? code.replace(/&&/g, '  ') : code);
}

function isIdentCharCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function countIdent(code, name) {
  let pos = code.indexOf(name);
  if (pos < 0) return 0;
  const len = name.length;
  const clen = code.length;
  let n = 0;
  while (pos >= 0) {
    const beforeOk = pos === 0 || !isIdentCharCode(code.charCodeAt(pos - 1));
    const afterOk = pos + len >= clen || !isIdentCharCode(code.charCodeAt(pos + len));
    if (beforeOk && afterOk) n++;
    pos = code.indexOf(name, pos + len);
  }
  return n;
}

function replaceIdents(code, map) {
  const wasmRes = replaceIdentsWasm(code, map);
  if (wasmRes !== null) return wasmRes;
  return code.replace(IDENT_RE, (id, at) => {
    if (!map.has(id)) return id;
    // never rename a member name (`p->x0`, `s.x0`)
    const before = code.slice(Math.max(0, at - 2), at);
    if (before.endsWith('.') || before.endsWith('->')) return id;
    return map.get(id);
  });
}

function identsOf(code) {
  IDENT_RE.lastIndex = 0;
  return code.match(IDENT_RE) || [];
}

function isAtom(s) { return ATOM_RE.test(String(s).trim()); }

function paren(e) {
  const t = e.trim();
  if (isAtom(t) || isPostfixExpr(t)) return t;
  if (t.startsWith('(') && matchParen(t, 0) === t.length - 1) return t;
  return `(${t})`;
}

/** `f(x)`, `a[i]`, `(e)` — expressions that bind tighter than any operator. */
function isPostfixExpr(e) {
  const s = e.trim();
  const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s);
  if (!m || KEYWORDS.has(m[0]) || TYPE_WORDS.has(m[0])) return false;
  let rest = s.slice(m[0].length);
  if (!rest) return true;
  while (rest) {
    if (rest[0] === '(') {
      const close = matchParen(rest, 0);
      if (close < 0) return false;
      rest = rest.slice(close + 1);
    } else if (rest[0] === '[') {
      let depth = 0;
      let k = 0;
      for (; k < rest.length; k++) {
        if (rest[k] === '[') depth++;
        else if (rest[k] === ']' && --depth === 0) break;
      }
      if (k >= rest.length) return false;
      rest = rest.slice(k + 1);
    } else return false;
  }
  return true;
}

/** Removes parentheses that only wrap a primary/postfix expression or another group. */
function dropRedundantParens(code) {
  if (!code.includes('(')) return code;
  // REG-IDA-NESTED-DECL-KIND / A-NEW-7: GNU `__attribute__((...))` requires
  // double parentheses; pre-built WASM dropRedundantParens strips the inner
  // pair into invalid C (`__attribute__(aligned(16))`), so handle in JS.
  const wasmRes = code.includes('__attribute') ? null : dropRedundantParensWasm(code);
  if (wasmRes !== null) return wasmRes;
  let s = code;
  for (let guard = 0; guard < 32; guard++) {
    let changed = false;
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== '(') continue;
      const close = matchParen(s, i);
      if (close < 0) break;
      const inner = s.slice(i + 1, close).trim();
      if (!inner || isTypeName(inner)) continue;
      // Parity with ida_passes_wasm.cpp:1061-1069: never unwrap when raw adjacent
      // characters would merge into a different lexical token (e.g. `a/(*b)` -> `a/*b`,
      // `a/(/b)` -> `a//b`, `a+(+b)` -> `a++b`, `a-(-b)` -> `a--b`).
      if (i > 0) {
        const rawPrev = s[i - 1];
        const firstIn = inner[0];
        if ((rawPrev === '/' && (firstIn === '*' || firstIn === '/'))
            || (rawPrev === '+' && firstIn === '+')
            || (rawPrev === '-' && firstIn === '-')) {
          continue;
        }
      }
      if (close + 1 < s.length) {
        const lastIn = inner[inner.length - 1];
        const rawNext = s[close + 1];
        if ((lastIn === '+' && rawNext === '+') || (lastIn === '-' && rawNext === '-')) {
          continue;
        }
      }
      const wrapsGroup = inner[0] === '(' && matchParen(inner, 0) === inner.length - 1;
      const before = s.slice(0, i).replace(/\s+$/, '');
      const prev = before.slice(-1);
      const afterText = s.slice(close + 1).replace(/^\s+/, '');
      // GNU `__attribute__((...))` / `__attribute((...))` requires double parens.
      if (prev === '(' && /(?:^|[^A-Za-z0-9_])__attribute__?$/.test(before.slice(0, -1).replace(/\s+$/, ''))) continue;
      // `f(a, (e), b)` / `if ((e))`: a group delimited by `(`/`,` and `,`/`)` never needs parens
      if ((prev === ',' || (prev === '(' && !isTypeName(inner))) && /^[,)]/.test(afterText) && (!inner.includes(',') || splitTop(inner, ',').length === 1) && !/^\{/.test(inner)) {
        const prevPrev = before.slice(0, -1).replace(/\s+$/, '');
        if (prev === ',' || !/\)$/.test(prevPrev) || /(?:^|[^A-Za-z0-9_])(?:if|while|for|switch|return)$/.test(prevPrev) || true) {
          s = s.slice(0, i) + inner + s.slice(close + 1);
          changed = true;
          break;
        }
      }
      // 1b. Whole RHS of assignment `x = (expr);` or `return (expr);` (parity with ida_passes_wasm.cpp)
      if (afterText[0] === ';' && (!inner.includes(',') || splitTop(inner, ',').length === 1) && !/^\{/.test(inner)) {
        const rhsEq = prev === '=' && !/[=!<>]=$/.test(before);
        if (rhsEq || /(?:^|[^A-Za-z0-9_])return$/.test(before)) {
          s = s.slice(0, i) + inner + s.slice(close + 1);
          changed = true;
          break;
        }
      }
      // `(cmp) ? a : b`: the conditional operator binds looser than any binary operator
      if (afterText[0] === '?' && (!/[?=,]/.test(inner) || !/[?=,]/.test(inner.replace(/[<>!=]=|==/g, '  '))) && (!prev || /[(,:?]/.test(prev) || (prev === '=' && !/[=!<>]=$/.test(before)) || /(?:^|[^A-Za-z0-9_])return$/.test(before))) {
        s = s.slice(0, i) + inner + s.slice(close + 1);
        changed = true;
        break;
      }
      const castPrev = prev === ')' && (() => {
        const open = before.lastIndexOf('(');
        return open >= 0 && isTypeName(before.slice(open + 1, -1)) && matchParen(before, open) === before.length - 1;
      })();
      // `(T)((U)e)` -> `(T)(U)e`: a cast operand may itself be any unary expression
      if (castPrev && isUnaryExpr(inner) && !/^[-+]/.test(inner) && !/^(?:[([.]|->|\+\+|--)/.test(afterText)) {
        s = s.slice(0, i) + inner + s.slice(close + 1);
        changed = true;
        break;
      }
      // `(T)(x) <op>` / `((T)x) << 1`: a cast/unary operand binds tighter than any binary operator
      const unaryInner = !isAtom(inner) && !isPostfixExpr(inner) && !wrapsGroup && isUnaryExpr(inner);
      if (unaryInner) {
        const prevOk = !prev || (/[=,(!~*+\-/%&|^<>?:\[]/.test(prev) && !(/[-+]/.test(prev) && /^[-+]/.test(inner)) && !(prev === '&' && !/&&$/.test(before)))
          || /(?:^|[^A-Za-z0-9_])return$/.test(before);
        const afterOk = !/^(?:[([.]|->|\+\+|--)/.test(afterText);
        if (prevOk && afterOk) {
          s = s.slice(0, i) + inner + s.slice(close + 1);
          changed = true;
          break;
        }
        continue;
      }
      if (!(isAtom(inner) || isPostfixExpr(inner) || wrapsGroup)) continue;
      // `(Name)(x)` / `(Name)y` may be a cast through a typedef we do not know
      if (/^[A-Za-z_]/.test(inner) && isAtom(inner) && /^[(A-Za-z0-9_]/.test(afterText)) continue;
      let ok;
      if (!prev) ok = true;
      else if (/[A-Za-z0-9_]/.test(prev)) ok = /(?:^|[^A-Za-z0-9_])return$/.test(before);
      else if (prev === ')') {
        const open = before.lastIndexOf('(');
        ok = open >= 0 && isTypeName(before.slice(open + 1, -1)) && matchParen(before, open) === before.length - 1;
      } else if (prev === ']') ok = false;
      else ok = true;
      const after = s.slice(close + 1).replace(/^\s+/, '');
      if (ok && /^[([]|^->|^\./.test(after) && !(isAtom(inner) || isPostfixExpr(inner) || wrapsGroup)) ok = false;
      if (ok && wrapsGroup === false && /^[([]/.test(after) && !isAtom(inner) && !isPostfixExpr(inner)) ok = false;
      if (!ok) continue;
      s = s.slice(0, i) + inner + s.slice(close + 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return s;
}

function literalValue(lit) {
  const m = /^(0[xX][0-9A-Fa-f]+|\d+)/.exec(String(lit).trim());
  if (!m) return null;
  try { return BigInt(m[1]); } catch { return null; }
}

/** True when `e` is one unary/postfix expression (no top-level binary operator). */
function isUnaryExpr(e) {
  let s = e.trim();
  if (!s) return false;
  for (let guard = 0; guard < 16; guard++) {
    if (/^[*\-~!&]/.test(s) && !/^(?:--|\+\+)/.test(s)) { s = s.slice(1).trim(); continue; }
    if (s.startsWith('(')) {
      const close = matchParen(s, 0);
      if (close < 0) return false;
      const inner = s.slice(1, close).trim();
      const rest = s.slice(close + 1).trim();
      if (isTypeName(inner) && rest) { s = rest; continue; }
      if (!rest) return true;
      return /^(?:\[[^\]]*\])+$/.test(rest);
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*|^(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*/.exec(s);
    if (!m || TYPE_WORDS.has(m[0]) || (KEYWORDS.has(m[0]) && m[0] !== 'sizeof')) return false;
    let rest = s.slice(m[0].length).trim();
    while (rest) {
      if (rest.startsWith('(') || rest.startsWith('[')) {
        const close = rest.startsWith('(') ? matchParen(rest, 0) : rest.indexOf(']');
        if (close < 0) return false;
        rest = rest.slice(close + 1).trim();
        continue;
      }
      const mm = /^(?:\.|->)\s*[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
      if (mm) { rest = rest.slice(mm[0].length).trim(); continue; }
      return false;
    }
    return true;
  }
  return false;
}

const TYPE_NAME_CACHE = new Map();
function isTypeName(s) {
  const key = String(s);
  const hit = TYPE_NAME_CACHE.get(key);
  if (hit !== undefined) return hit;
  const t = key.trim().replace(/\s*\*+$/, '').trim();
  let res = false;
  if (t) {
    const words = t.split(/\s+/);
    res = words.every((w) => TYPE_WORDS.has(w)) || INT_TYPES.has(t);
  }
  if (TYPE_NAME_CACHE.size > 512) TYPE_NAME_CACHE.clear();
  TYPE_NAME_CACHE.set(key, res);
  return res;
}

const IDA_INT_INFO = new Map([
  ['unsigned __int8', { w: 8, s: false, ida: 'unsigned __int8', mem: '_BYTE' }],
  ['__int8', { w: 8, s: true, ida: '__int8', mem: '__int8' }],
  ['_BYTE', { w: 8, s: false, ida: 'unsigned __int8', mem: '_BYTE' }],
  ['unsigned char', { w: 8, s: false, ida: 'unsigned __int8', mem: '_BYTE' }],
  ['signed char', { w: 8, s: true, ida: '__int8', mem: '__int8' }],
  ['char', { w: 8, s: true, ida: '__int8', mem: '__int8' }],
  ['unsigned __int16', { w: 16, s: false, ida: 'unsigned __int16', mem: '_WORD' }],
  ['__int16', { w: 16, s: true, ida: '__int16', mem: '__int16' }],
  ['_WORD', { w: 16, s: false, ida: 'unsigned __int16', mem: '_WORD' }],
  ['unsigned short', { w: 16, s: false, ida: 'unsigned __int16', mem: '_WORD' }],
  ['short', { w: 16, s: true, ida: '__int16', mem: '__int16' }],
  ['unsigned int', { w: 32, s: false, ida: 'unsigned int', mem: '_DWORD' }],
  ['_DWORD', { w: 32, s: false, ida: 'unsigned int', mem: '_DWORD' }],
  ['__int32', { w: 32, s: true, ida: 'int', mem: 'int' }],
  ['unsigned __int32', { w: 32, s: false, ida: 'unsigned int', mem: '_DWORD' }],
  ['unsigned __int64', { w: 64, s: false, ida: 'unsigned __int64', mem: '_QWORD' }],
  ['__int64', { w: 64, s: true, ida: '__int64', mem: '__int64' }],
  ['_QWORD', { w: 64, s: false, ida: 'unsigned __int64', mem: '_QWORD' }],
  ['unsigned long', { w: 64, s: false, ida: 'unsigned __int64', mem: '_QWORD' }],
  ['long', { w: 64, s: true, ida: '__int64', mem: '__int64' }],
  ['unsigned long long', { w: 64, s: false, ida: 'unsigned __int64', mem: '_QWORD' }],
  ['long long', { w: 64, s: true, ida: '__int64', mem: '__int64' }],
  ['unsigned __int128', { w: 128, s: false, ida: 'unsigned __int128', mem: '_OWORD' }],
  ['__int128', { w: 128, s: true, ida: '__int128', mem: '_OWORD' }],
  ['_OWORD', { w: 128, s: false, ida: 'unsigned __int128', mem: '_OWORD' }],
]);

function intInfo(type) {
  const t = String(type ?? '').replace(/\s+/g, ' ').trim();
  return INT_TYPES.get(t) ?? IDA_INT_INFO.get(t) ?? null;
}

const NORM_TYPE_CACHE = new Map();
function normType(type) {
  const key = String(type ?? '');
  const hit = NORM_TYPE_CACHE.get(key);
  if (hit !== undefined) return hit;
  const res = key.replace(/\s+/g, ' ').replace(/\s*\*/g, ' *').trim();
  if (NORM_TYPE_CACHE.size > 256) NORM_TYPE_CACHE.clear();
  NORM_TYPE_CACHE.set(key, res);
  return res;
}

function sameType(a, b) {
  const ws = sameTypeWasm(a, b);
  if (ws !== null) return ws;
  const x = normType(a);
  const y = normType(b);
  if (x === y) return true;
  const ix = intInfo(x);
  const iy = intInfo(y);
  return !!(ix && iy && ix.w === iy.w && ix.s === iy.s);
}

/* ── statement shapes ───────────────────────────────────────────────── */

function parseAssign(code) {
  if (!code.endsWith(';') || !code.includes('=')) return null;
  const wp = parseAssignWasm(code);
  if (wp !== undefined) return wp;
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(code);
  if (!m || m[2].includes(';')) return null;
  return { lhs: m[1], rhs: m[2].trim() };
}

function parseCompound(code) {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:[-+*/%&|^]|<<|>>)=\s*(.+);$/.exec(code);
  if (m) return m[2].includes(';') ? null : { lhs: m[1], rhs: m[2] };
  const inc = /^(?:(\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*(\+\+|--));$/.exec(code);
  if (inc) return { lhs: inc[2] || inc[3], rhs: '' };
  return null;
}

/** True when `s` is a C function-pointer type such as `uint64 (*)(uint64)`. */
function isFuncPtrType(s) {
  const wasmRes = classifyExprWasm(s, HEX_IDA_EXPR_IS_FUNC_PTR_TYPE);
  if (wasmRes !== null) return (wasmRes & HEX_IDA_EXPR_IS_FUNC_PTR_TYPE) !== 0;
  return /^[A-Za-z_][\w\s*]*\(\s*\*+\s*\)\s*\([^()]*\)$/.test(String(s).trim());
}

/** True when `e` contains an indirect call such as `((T (*)(...))fn)(args)` or `tbl[i](args)`. */
function hasIndirectCall(e) {
  if (!e.includes('(')) return false;
  const wasmRes = classifyExprWasm(e, HEX_IDA_EXPR_HAS_INDIRECT_CALL);
  if (wasmRes !== null) return (wasmRes & HEX_IDA_EXPR_HAS_INDIRECT_CALL) !== 0;
  for (let i = 0; i < e.length; i++) {
    if (e.charCodeAt(i) !== 40) continue; // '('
    let p = i - 1;
    while (p >= 0 && /\s/.test(e[p])) p--;
    if (p < 0) continue;
    const prevCh = e.charCodeAt(p);
    if (prevCh === 93) return true; // ']' followed by '(' -> e.g. tbl[i](args)
    if (prevCh === 41) { // ')' followed by '('
      let depth = 0;
      let open = -1;
      for (let k = p; k >= 0; k--) {
        const ch = e.charCodeAt(k);
        if (ch === 41) depth++;
        else if (ch === 40) {
          depth--;
          if (depth === 0) { open = k; break; }
        }
      }
      if (open >= 0) {
        const inner = e.slice(open + 1, p).trim();
        if (!isTypeName(inner) && !isFuncPtrType(inner)) return true;
      }
    }
  }
  return false;
}

/** RHS without calls, increments, nested assignment or volatile access. */
function isPureExpr(e) {
  const wasmRes = classifyExprWasm(e, HEX_IDA_EXPR_IS_PURE);
  if (wasmRes !== null) return (wasmRes & HEX_IDA_EXPR_IS_PURE) !== 0;
  if (/\+\+|--|\bvolatile\b/.test(e)) return false;
  if (/[^=!<>]=(?!=)/.test(e.replace(/[<>!=]=|==/g, '  '))) return false;
  if (hasIndirectCall(e)) return false;
  const callRe = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m;
  while ((m = callRe.exec(e)) !== null) {
    const name = m[1];
    if (PURE_HELPERS.has(name) || /^v[a-z]+q?_(?:n_)?[us]\d+$/.test(name) || TYPE_WORDS.has(name)) continue;
    return false;
  }
  return true;
}

/** Strips leading whole-expression casts: `(T)(U)f(x)` -> `f(x)` when the rest is a call. */
function bareCall(e) {
  const wb = bareCallWasm(e);
  if (wb !== undefined) return wb;
  let s = e.trim();
  for (let guard = 0; guard < 8 && s.startsWith('('); guard++) {
    const close = matchParen(s, 0);
    if (close < 0 || !isTypeName(s.slice(1, close))) break;
    s = s.slice(close + 1).trim();
  }
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(s);
  if (m && !KEYWORDS.has(m[1]) && !TYPE_WORDS.has(m[1])) {
    const open = s.indexOf('(');
    return matchParen(s, open) === s.length - 1 ? s : null;
  }
  if (s.startsWith('(')) {
    const close = matchParen(s, 0);
    if (close > 0 && close + 1 < s.length) {
      const callee = s.slice(1, close).trim();
      if (!isTypeName(callee) && !isFuncPtrType(callee)) {
        const rest = s.slice(close + 1).trimStart();
        if (rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1) return s;
      }
    }
  }
  return null;
}

const BRACELESS_HEAD_RE = /^(?:\}\s*)?(?:else\s+if|if|while|for)\s*\(.*\)$|^(?:\}\s*)?else$/;
const LABEL_RE = /^[A-Za-z_][A-Za-z0-9_]*:$/;

/* ── the pass ───────────────────────────────────────────────────────── */

function makeRec(src, indent, code, lits, cmt, extra = {}) {
  return { src, indent, code, lits, cmt, kind: extra.kind ?? src?.kind ?? 'stmt', blank: false, ...extra };
}

function detectIndentUnit(lines) {
  if (!Array.isArray(lines)) return 4;
  let minPos = Infinity;
  for (let i = 0; i < lines.length; i++) {
    const item = lines[i];
    if (typeof item === 'object' && item && Number.isInteger(item.indent)) return 4;
    const text = lineText(item);
    if (!text || text.trim() === '') continue;
    const ws = /^\s*/.exec(text)[0];
    if (!ws || ws.includes('\t')) continue;
    if (ws.length > 0 && ws.length < minPos) minPos = ws.length;
  }
  return minPos === 2 ? 2 : 4;
}

function recFromLine(item, indentUnit = 4) {
  const text = lineText(item);
  const unit = indentUnit === 2 ? 2 : 4;
  const indent = typeof item === 'object' && item && Number.isInteger(item.indent)
    ? item.indent
    : Math.floor((/^\s*/.exec(text)[0].replace(/\t/g, '    ').length) / unit);
  const blank = (typeof item === 'object' && item?.kind === 'blank') || text.trim() === '';
  const { code, lits, cmt } = mask(text.trim());
  return { src: item, indent, code, lits, cmt, kind: typeof item === 'object' ? item?.kind ?? null : null, blank };
}

function absorbRecSource(target, srcRec) {
  if (!target || !srcRec || target === srcRec) return;
  if (!target.mergedSrcs) target.mergedSrcs = [];
  if (srcRec.src && typeof srcRec.src === 'object') target.mergedSrcs.push(srcRec.src);
  if (Array.isArray(srcRec.mergedSrcs)) {
    for (const s of srcRec.mergedSrcs) target.mergedSrcs.push(s);
  }
}

function mergeSourceObjects(base, extraSrcs) {
  if (!Array.isArray(extraSrcs) || extraSrcs.length === 0) return base;
  const addrList = [];
  const addrSeen = new Set();
  const rowList = [];
  const rowSeen = new Set();
  const addAddr = (a) => {
    if (a === null || a === undefined || a === '') return;
    const k = String(a);
    if (!addrSeen.has(k)) { addrSeen.add(k); addrList.push(a); }
  };
  const addRow = (r) => {
    if (r === null || r === undefined) return;
    const k = String(r);
    if (!rowSeen.has(k)) { rowSeen.add(k); rowList.push(r); }
  };
  const collect = (it) => {
    if (!it || typeof it !== 'object') return;
    if (Array.isArray(it.source?.addresses)) { for (const a of it.source.addresses) addAddr(a); }
    addAddr(it.addr);
    if (Array.isArray(it.source?.rows)) { for (const r of it.source.rows) addRow(r); }
    addRow(it.row);
  };
  collect(base);
  for (const s of extraSrcs) collect(s);
  if (addrList.length === 0 && rowList.length === 0) return base;
  const prevSrc = (base.source && typeof base.source === 'object') ? base.source : {};
  return { ...base, source: { ...prevSrc, addresses: addrList, rows: rowList } };
}

function recToLine(rec, usesObjects) {
  const text = rec.blank ? '' : unmask(rec.code, rec.lits) + (rec.cmt ? (rec.code ? ' ' : '') + rec.cmt : '');
  if (!usesObjects) return rec.blank ? '' : '    '.repeat(Math.max(0, rec.indent)) + text;
  const rawBase = rec.src && typeof rec.src === 'object' ? rec.src : { row: null, addr: null, note: null, _origIdx: -1 };
  const base = rec.mergedSrcs ? mergeSourceObjects(rawBase, rec.mergedSrcs) : rawBase;
  // Keep the decompiler's own line kind: provenance keys (`L<n>:<kind>`) depend on it.
  return { ...base, kind: rec.blank ? 'blank' : (base.kind ?? rec.kind ?? 'stmt'), indent: rec.indent, text };
}

const GLOBAL_WINDOW_ALIAS_COMPILE_TYPEDEF_RE = /^typedef\b.*\b__hex_alias_u\d+\s*;/;
const GLOBAL_WINDOW_ALIAS_COMPILE_UNDEF_RE = /^#undef\s+global_[0-9A-Fa-f]+\b.*\/\*\s*hex:\s*global window alias end\s*\*\//;
function isGlobalWindowAliasCompileLine(item) {
  const t = lineText(item).trim();
  return GLOBAL_WINDOW_ALIAS_COMPILE_TYPEDEF_RE.test(t) || GLOBAL_WINDOW_ALIAS_COMPILE_UNDEF_RE.test(t);
}

function isCompilePrelude(code, cmt) {
  const t = code || cmt;
  if (!t) return true;
  if (/^#\s*(?:if|ifdef|ifndef|elif|else|endif|pragma|include|define|undef)\b/.test(t)) return true;
  if (!code && cmt) return /^(?:\/\/|\/\*)\s*hex:/.test(cmt);
  if (/^__hexlit\d+__$/.test(code)) return true; // stand-alone block comment
  if (/^extern\s+\w+\s+__stack_chk_guard;$/.test(code)) return true; // its checks are not shown
  if (/^typedef\b.*\b__hex_alias_u\d+\s*;/.test(code)) return true;
  if (/^typedef\b/.test(code) && !/\b(?:struct|union|enum)\b|[{(]/.test(code)) return true;
  if (/^static\s+inline\b.*__HEX_UNUSED\b/.test(code) && /\}$/.test(code)) return true;
  if (/^static\b.*\b__hex_[A-Za-z0-9_]+\b.*;$/.test(code)) return true;
  if (/^(?:extern\s+)?[A-Za-z_][\w\s*]*\b[A-Za-z_]\w*\s*\([^{}]*\)\s*;$/.test(code) && !/=/.test(code)) return true;
  if (/^extern\s+[A-Za-z_][\w\s*]*\s+[A-Za-z_~][^{};=]*\([^{}]*\)\s*;$/.test(code)) return true;
  if (/^(?:extern|static)\s+(?:const\s+)?(?:uint64|uint32_t|uint16_t|uint8_t|int64_t|int32_t|unsigned __int64|__int64)\s+(?:global_[0-9A-Fa-f]+|__gmon_start__|_[A-Za-z0-9_]+)(?:\s*=\s*[^;]+)?;/.test(code)) return true;
  return false;
}

function matchParenBackward(s, close) {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (s[i] === ')') depth++;
    else if (s[i] === '(' && --depth === 0) return i;
  }
  return -1;
}

const CPP_RET_PREFIX_RE = /^((?:const\s+|volatile\s+|struct\s+|union\s+|enum\s+|unsigned\s+|signed\s+|long\s+|short\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int64))?(?:\s*\*+\s*(?:const\s*)?|\s+))(.+)$/;
const WRAPPED_PARAM_RE = /^(.*?[\s*])\(\(\s*(?:uint64|uint64_t|unsigned __int64)\s*\)\s*\(\s*uintptr_t\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/;

function findSignature(recs, start = 0, end = recs.length) {
  for (let i = start; i < end - 1; i++) {
    const r = recs[i];
    if (r.blank) continue;
    const knr = r.code.endsWith('{') && !r.code.endsWith(';{')
      ? r.code.slice(0, -1).trim()
      : null;
    const sigText = knr ?? r.code;
    const firstWord = sigText.split(/[\s(]/)[0];
    const isSig = r.kind === 'sig'
      || (!KEYWORDS.has(firstWord) && firstWord !== 'typedef' && !sigText.startsWith('#')
        && sigText.endsWith(')') && !sigText.includes(';')
        && parseSignature(sigText) != null);
    if (!isSig) continue;
    if (knr != null) {
      // K&R opening brace on the signature line: verify a matching `}` exists at the same indent
      for (let k = i + 1; k < end; k++) {
        if (!recs[k].blank && recs[k].code === '}' && recs[k].indent === r.indent) return i;
      }
      continue;
    }
    let j = i + 1;
    while (j < end && recs[j].blank) j++;
    if (j < end && recs[j].code === '{') return i;
    if (r.kind === 'sig') return -1;
  }
  return -1;
}

function parseSignature(code) {
  const trimmed = code.trim();
  const close = trimmed.lastIndexOf(')');
  if (close < 0 || close !== trimmed.length - 1) return null;
  const open = matchParenBackward(trimmed, close);
  if (open <= 0) return null;
  const head = trimmed.slice(0, open).trim();
  if (!head || /[;{}]/.test(head)) return null;
  let retRaw = null;
  let name = null;
  const thunk = /^(.+?)\s+((?:non-)?virtual\s+thunk\s+to\s+.+)$/.exec(head);
  if (thunk) {
    retRaw = thunk[1];
    name = thunk[2].trim();
  } else if (!head.includes('<') && !/\boperator\b/.test(head)) {
    const m = /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_:~$]*)$/.exec(head);
    if (!m) return null;
    retRaw = m[1];
    name = m[2];
  } else {
    const stripped = head.replace(/^(?:(?:static|inline|extern|__attribute__\(\([^)]*\)\))\s+)+/, '');
    const cm = CPP_RET_PREFIX_RE.exec(stripped);
    if (!cm) return null;
    retRaw = cm[1];
    name = cm[2].trim();
  }
  if (!name || !/^[A-Za-z_~]/.test(name)) return null;
  const ret = normType(retRaw.replace(/\b(?:static|inline|extern|__attribute__\(\([^)]*\)\))\s*/g, ''));
  if (!ret) return null;
  const params = new Map();
  const inner = trimmed.slice(open + 1, close).trim();
  if (inner && inner !== 'void') {
    for (const p of splitTop(inner, ',')) {
      const pt = p.trim();
      const pm = /^(.*?[\s*])([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
      if (pm) {
        params.set(pm[2], normType(pm[1]));
      } else {
        const wm = WRAPPED_PARAM_RE.exec(pt);
        if (wm) params.set(wm[2], normType(wm[1]));
      }
    }
  }
  return { ret, name, params };
}

/** Expands `if (c) { a; b; }`, `if (c) a;` and `else { a; }` one-liners. */
function matchBrace(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) return i;
  }
  return -1;
}

/** One C statement starting at `i` (string literals are already masked). */
function parseOneStatement(s, i) {
  while (i < s.length && /\s/.test(s[i])) i++;
  if (i >= s.length) return null;
  if (s[i] === '{') {
    const j = matchBrace(s, i);
    if (j < 0) return null;
    const inner = s.slice(i + 1, j).trim();
    // a group that declares locals (flag helpers, lane loops) stays one opaque statement
    if (/^(?:const\s+)?(?:unsigned\s+)?(?:u?int\d*_t|uint\d+|int\d*|__int\d+|double|float|char|long)\s+[A-Za-z_]/.test(inner)) {
      return { node: { type: 'simple', code: s.slice(i, j + 1) }, next: j + 1 };
    }
    const nodes = parseStatementList(inner);
    if (!nodes) return null;
    return { node: { type: 'list', nodes }, next: j + 1 };
  }
  const km = /^(if|while)\s*\(/.exec(s.slice(i));
  if (km) {
    const open = i + km[0].length - 1;
    const close = matchParen(s, open);
    if (close < 0) return null;
    const thenPart = parseOneStatement(s, close + 1);
    if (!thenPart) return null;
    const node = { type: km[1], cond: s.slice(open + 1, close).trim(), then: thenPart.node, else: null };
    let next = thenPart.next;
    if (km[1] === 'if') {
      let k = next;
      while (k < s.length && /\s/.test(s[k])) k++;
      if (/^else\b/.test(s.slice(k))) {
        const elsePart = parseOneStatement(s, k + 4);
        if (!elsePart) return null;
        node.else = elsePart.node;
        next = elsePart.next;
      }
    }
    return { node, next };
  }
  if (/^(?:do|for|switch|else|case|default)\b/.test(s.slice(i))) return null;
  // simple statement up to the next top-level `;`
  let depth = 0;
  for (let k = i; k < s.length; k++) {
    const c = s[k];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth < 0) return null; }
    else if (c === ';' && depth === 0) return { node: { type: 'simple', code: s.slice(i, k + 1).trim() }, next: k + 1 };
  }
  return null;
}

function parseStatementList(s) {
  const nodes = [];
  let i = 0;
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) return nodes;
    const part = parseOneStatement(s, i);
    if (!part) return null;
    nodes.push(part.node);
    i = part.next;
  }
}

/** Expands one-line `if (c) { a; { flags } if (d) {..} }` lines into structured records. */
function expandOneLiners(body) {
  const out = [];
  for (const r of body) {
    if (r.blank) { out.push(r); continue; }
    const code = r.code;
    const isGroup = code.startsWith('{') && code.endsWith('}');
    if (!/^(?:if|while)\s*\(/.test(code) && !isGroup) { out.push(r); continue; }
    const parsed = parseStatementList(code);
    if (!parsed || (parsed.length === 1 && parsed[0].type === 'simple')) { out.push(r); continue; }
    const emitted = [];
    const emit = (node, indent) => {
      if (node.type === 'simple') { emitted.push(makeRec(r.src, indent, node.code, r.lits, '', { kind: 'stmt' })); return; }
      if (node.type === 'list') { for (const n of node.nodes) emit(n, indent); return; }
      const asBlock = (n) => (n.type === 'list' ? n.nodes : [n]);
      emitted.push(makeRec(r.src, indent, `${node.type} (${node.cond}) {`, r.lits, '', { kind: 'ctrl' }));
      for (const n of asBlock(node.then)) emit(n, indent + 1);
      if (node.else) {
        emitted.push(makeRec(r.src, indent, '} else {', r.lits, '', { kind: 'ctrl', synthetic: true }));
        for (const n of asBlock(node.else)) emit(n, indent + 1);
      }
      emitted.push(makeRec(r.src, indent, '}', r.lits, '', { kind: 'ctrl', synthetic: true }));
    };
    for (const n of parsed) emit(n, r.indent);
    if (emitted.length && r.cmt) emitted[0].cmt = r.cmt;
    out.push(...emitted);
  }
  return out;
}

/** Splits `T a = 0, b = 0;` declarations into one record each. */
function splitDeclarations(body, isDeclRec) {
  const out = [];
  for (const r of body) {
    if (!isDeclRec(r)) { out.push(r); continue; }
    const m = /^((?:(?:const|unsigned|signed|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*)\s+([^;]+);$/.exec(r.code);
    if (!m || /[[{]/.test(m[2])) { out.push(r); continue; }
    const parts = splitTop(m[2], ',').map((p) => p.trim());
    if (parts.length < 2 || !parts.every((p) => /^(?:\*+\s*)?[A-Za-z_][A-Za-z0-9_]*(?:\s*=\s*[^\r\n]+)?$/.test(p))) { out.push(r); continue; }
    for (const p of parts) out.push(makeRec(r.src, r.indent, `${m[1]} ${p};`, r.lits, '', { kind: 'decl' }));
  }
  return out;
}

function parseDecl(code) {
  const m = /^((?:(?:const|unsigned|signed|struct|union|enum)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*(?:\s*\*+)?)\s*\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*([^\r\n]+))?;$/.exec(code);
  if (!m || KEYWORDS.has(m[1].trim()) || m[1].trim() === 'return') return null;
  if (!isTypeName(m[1]) && !/\*$/.test(m[1].trim())) return null;
  return { type: normType(m[1]), name: m[2], init: m[3] != null ? m[3].trim() : null };
}

/* NEON lane-wise loops emitted for vector instructions. */
const LANE_BINOP_RE = new RegExp(String.raw`^\{ uint128 __vr = 0; for \(int __k = 0; __k < (\d+); \+\+__k\) \{ (u?int\d+_t) __a = \(\2\)\((\w+) >> \(__k \* (\d+)\)\), __b = \(\2\)\((\w+) >> \(__k \* \4\)\); __vr \|= \(uint128\)\(\2\)\(__a ([-+*&|^]) __b\) << \(__k \* \4\); \} (\w+) = __vr; \}$`);
const LANE_REDUCE_RE = new RegExp(String.raw`^\{ (u?int\d+_t) __acc = \(\1\)(?:\(u?int\d+_t\))?(\w+); for \(int __k = 1; __k < (\d+); \+\+__k\) \{ \1 __v = \(\1\)(?:\(u?int\d+_t\))?\(\2 >> \(__k \* (\d+)\)\); __acc = \(\1\)\(__acc \+ __v\); \} (\w+) = \(uint128\)\((u?int\d+_t)\)__acc; (.*)\}$`);
const LANE_DUP_RE = new RegExp(String.raw`^\{ (u?int\d+_t) __el = (.+?); uint128 __vr = 0; for \(int __k = 0; __k < (\d+); \+\+__k\) __vr \|= \(uint128\)__el << \(__k \* (\d+)\); (\w+) = __vr; \}$`);

function rewriteNeon(code, options = {}) {
  let m = options?.neonDup ? LANE_DUP_RE.exec(code) : null;
  if (m) {
    const [, lt, elExpr, lanes, esize, d] = m;
    const bits = Number(lanes) * Number(esize);
    const sign = lt.startsWith('u') ? 'u' : 's';
    return [`${d} = vdup${bits === 128 ? 'q' : ''}_n_${sign}${esize}(${elExpr.trim()});`];
  }
  m = LANE_BINOP_RE.exec(code);
  if (m) {
    const [, lanes, lt, a, esize, b, op, d] = m;
    const bits = Number(lanes) * Number(esize);
    const sign = lt.startsWith('u') ? 'u' : 's';
    return [`${d} = ${NEON_OPS.get(op)}${bits === 128 ? 'q' : ''}_${sign}${esize}(${a}, ${b});`];
  }
  m = LANE_REDUCE_RE.exec(code);
  if (m) {
    const [, ct, src, lanes, esize, d, ut, tail] = m;
    const bits = Number(lanes) * Number(esize);
    const sign = ct.startsWith('u') ? 'u' : 's';
    const out = [`${d} = (uint128)(${ut})vaddv${bits === 128 ? 'q' : ''}_${sign}${esize}(${src});`];
    for (const s of splitTop(tail, ';').map((x) => x.trim()).filter(Boolean)) {
      out.push(`${s.replace(/\b__acc\b/g, `(${ut})${d}`)};`);
    }
    return out;
  }
  return null;
}

/* ── expression cosmetics ───────────────────────────────────────────── */

const CAST_RE_SRC = `\\((${INT_TYPE_ALT})\\)`;

function invertCompare(op) {
  return { '>=': '<', '<=': '>', '>': '<=', '<': '>=', '==': '!=', '!=': '==' }[op];
}
/** Parity with ida_passes_wasm.cpp:1097-1135 (`inner_has_float_literal_or_type`). */
function innerHasFloatLiteralOrType(inner) {
  if (/\b(?:double|float)\b/.test(inner)) return true;
  const isWordCh = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
  const isDigitCh = (ch) => ch !== undefined && ch >= '0' && ch <= '9';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '"' || c === "'") {
      i++;
      while (i < inner.length && inner[i] !== c) {
        if (inner[i] === '\\' && i + 1 < inner.length) i++;
        i++;
      }
      continue;
    }
    if (c === '.') {
      if (i + 1 < inner.length && isDigitCh(inner[i + 1]) && (i === 0 || !isWordCh(inner[i - 1]))) {
        return true;
      }
      if (i > 0 && isDigitCh(inner[i - 1])) {
        let start = i;
        while (start > 0 && isWordCh(inner[start - 1])) start--;
        if (isDigitCh(inner[start])) return true;
      }
    } else if (isDigitCh(c) && (i === 0 || !isWordCh(inner[i - 1]))) {
      const isHex = c === '0' && i + 1 < inner.length && (inner[i + 1] === 'x' || inner[i + 1] === 'X');
      let j = i + (isHex ? 2 : 1);
      while (j < inner.length && (isWordCh(inner[j]) || inner[j] === '.')) {
        const cj = inner[j];
        if (cj === '.') return true;
        if ((!isHex && (cj === 'e' || cj === 'E')) || (isHex && (cj === 'p' || cj === 'P'))) {
          let k = j + 1;
          if (k < inner.length && (inner[k] === '+' || inner[k] === '-')) k++;
          if (k < inner.length && isDigitCh(inner[k])) return true;
        }
        j++;
      }
      i = j - 1;
    }
  }
  return false;
}
/** `!(a >= b)` -> `a < b` for integer comparisons (parity with ida_passes_wasm.cpp:1137-1235). */
function simplifyNegations(code, isFloatName) {
  if (!code.includes('!(')) return code;
  if (!identsOf(code).some(isFloatName)) {
    const wasmRes = simplifyNegationsWasm(code, false);
    if (wasmRes !== null) return wasmRes;
  }
  let s = code;
  for (let guard = 0; guard < 8; guard++) {
    let changed = false;
    for (let i = s.indexOf('!('); i >= 0; i = s.indexOf('!(', i + 1)) {
      if (i > 0 && s[i - 1] === '!') continue;
      const close = matchParen(s, i + 1);
      if (close < 0) continue;
      const inner = s.slice(i + 2, close);
      if (/&&|\|\||\?/.test(inner)) continue;
      let opCount = 0;
      let opK = 0;
      let opLen = 0;
      let invOp = null;
      let lowerPrec = false;
      let depth = 0;
      for (let k = 0; k < inner.length; k++) {
        const c = inner[k];
        if (c === '"' || c === "'") {
          const q = c;
          k++;
          while (k < inner.length) {
            if (inner[k] === '\\' && k + 1 < inner.length) { k += 2; continue; }
            if (inner[k] === q) break;
            k++;
          }
          continue;
        }
        if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') depth--;
        else if (depth === 0) {
          const nxt = k + 1 < inner.length ? inner[k + 1] : '';
          if (c === ',' || c === '?' || c === ':' || c === '|' || c === '^') {
            lowerPrec = true;
            break;
          }
          if (c === '&') {
            if (nxt === '&' || nxt === '=') { lowerPrec = true; break; }
            let prevIdx = k - 1;
            while (prevIdx >= 0 && /\s/.test(inner[prevIdx])) prevIdx--;
            if (prevIdx >= 0 && /[A-Za-z0-9_)\]"']/.test(inner[prevIdx])) {
              lowerPrec = true;
              break;
            }
          } else if (nxt === '=' && (c === '>' || c === '<' || c === '=' || c === '!')
              && !((c === '<' || c === '>') && k > 0 && inner[k - 1] === c)) {
            opK = k;
            opLen = 2;
            opCount++;
            invOp = invertCompare(c + nxt);
            k++;
          } else if (c === '=' && nxt !== '=') {
            lowerPrec = true;
            break;
          } else if ((c === '+' || c === '-' || c === '*' || c === '/' || c === '%') && nxt === '=') {
            lowerPrec = true;
            break;
          } else if ((c === '<' && nxt === '<') || (c === '>' && nxt === '>')) {
            if (k + 2 < inner.length && inner[k + 2] === '=') { lowerPrec = true; break; }
            k++;
          } else if (c === '-' && nxt === '>') {
            k++;
          } else if (c === '<' || c === '>') {
            opK = k;
            opLen = 1;
            opCount++;
            invOp = invertCompare(c);
          }
        }
      }
      if (lowerPrec || opCount !== 1 || !invOp) continue;
      if (identsOf(inner).some(isFloatName) || innerHasFloatLiteralOrType(inner)) continue;
      const lhs = inner.slice(0, opK).trim();
      const rhs = inner.slice(opK + opLen).trim();
      if (!lhs || !rhs) continue;
      const replacement = `${lhs} ${invOp} ${rhs}`;
      const needParen = !(s.slice(0, i).match(/(?:\(|^|&&|\|\|)\s*$/) && /^\s*(?:\)|$|&&|\|\|)/.test(s.slice(close + 1)));
      s = s.slice(0, i) + (needParen ? `(${replacement})` : replacement) + s.slice(close + 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return s;
}

/** `(10 != 0 ? a : b)` -> `a`: the condition is a literal compared with 0. */
function foldConstantTernaries(code) {
  if (!code.includes('?')) return code;
  const wf = foldConstTernariesWasm(code);
  if (wf !== null) return wf;
  let s = code;
  for (let guard = 0; guard < 16; guard++) {
    let hit = false;
    for (let i = s.indexOf('('); i >= 0; i = s.indexOf('(', i + 1)) {
      const close = matchParen(s, i);
      if (close < 0) break;
      const inner = s.slice(i + 1, close);
      const m = /^\s*(?:\((unsigned int|uint32_t|uint32|int|int32_t|int32|uint64|uint64_t|unsigned __int64)\)\s*)?(0[xX][0-9A-Fa-f]+|\d+)(?:[uUlL]*)\s*(!=|==)\s*0\s*\?/.exec(inner);
      if (!m) continue;
      const rest = inner.slice(m[0].length);
      let depth = 0;
      let colon = -1;
      let nested = 0;
      for (let k = 0; k < rest.length; k++) {
        const c = rest[k];
        if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') depth--;
        else if (depth === 0 && c === '?') nested++;
        else if (depth === 0 && c === ':') { if (nested === 0) { colon = k; break; } nested--; }
      }
      if (colon < 0) continue;
      const rawVal = literalValue(m[2]);
      if (rawVal == null) continue;
      const castType = m[1] ?? null;
      const val = castType == null
        ? rawVal
        : (/^(?:unsigned int|uint32_t|uint32|int|int32_t|int32)$/.test(castType)
          ? BigInt.asUintN(32, rawVal)
          : BigInt.asUintN(64, rawVal));
      const nonzero = val !== 0n;
      const take = (m[3] === '!=') === nonzero ? rest.slice(0, colon) : rest.slice(colon + 1);
      s = s.slice(0, i) + `(${take.trim()})` + s.slice(close + 1);
      hit = true;
      break;
    }
    if (!hit) break;
  }
  return s;
}

const RE_W7_ADDR_DEREF_HEAD = /(^|[^A-Za-z0-9_&])\*\(\s*((?:(?:const|unsigned|signed)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+|\s+int|\s+short|\s+char)?)\s*\*\s*\)\s*\(\s*(?:\(\s*)?\(unsigned __int64\)\s*/g;
const RE_W7_SAME_TYPE_DEREF = /(^|[^A-Za-z0-9_&])\*\(\s*((?:(?:const|unsigned|signed)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+|\s+int|\s+short|\s+char)?)\s*\*\s*\)\s*(?:\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*([^()]+?)\s*\)|([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*[([.]))/g;
const RE_W7_BYTE_PTR_DEREF = /(^|[^A-Za-z0-9_&])\*\(\s*((?:(?:const|unsigned|signed)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+|\s+int|\s+short|\s+char)?)\s*\*\s*\)\s*\(\s*\(\s*(?:const\s+)?(?:unsigned __int8|_BYTE|char)\s*\*\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*(\d+)\s*\)/g;
const RE_W7_DEREF_CAST_ADD = /(^|[^A-Za-z0-9_&])\*\(\s*\(\s*((?:(?:const|unsigned|signed)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+|\s+int|\s+short|\s+char)?)\s*\*\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*([^()]+?)\s*\)/g;
const RE_W7_CHAINED_PTR_U64 = /(\(\s*(?:(?:const|unsigned|signed|struct|union|volatile)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*\s*\*+\s*\))\s*\(unsigned __int64\)\s*/g;
const RE_W7_U8_MASK = /\(unsigned __int8\)\s*(\([^()]+&\s*(?:0[xX][0-9A-Fa-f]{1,2}|\d{1,3})\s*\))/g;
const RE_W7_U64_CMP_BINOP = /\(unsigned __int64\)\s*(\([^()]+(?:==|!=|<=|>=|<|>)[^()]+\))\s*([|^&+])\s*([A-Za-z_][A-Za-z0-9_]*)\b/g;
const RE_W7_STORE_CAST = /^(\*\([^;]+?\)\s*[^;=]+?|\*[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*\s*\[[^;]+\]|[A-Za-z_][A-Za-z0-9_]*(?:->|\.)[A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*\(([^()]+)\)(.+);$/;
const RE_UINTPTR_ATOM = new RegExp(String.raw`\(uintptr_t\)\s*\(\s*(${ATOM_SRC})\s*\)|\(uintptr_t\)\s*(${ATOM_SRC})\b`, 'g');
const RE_DEREF_INT_TYPE = new RegExp(String.raw`\*\(\s*(${INT_TYPE_ALT})\s*\*\s*\)`, 'g');
const RE_NARROW_CAST_CHECK = /\((?:u?int(?:8|16|32)(?:_t)?|int)\)/;
const RE_CAST_PAREN_ATOM = new RegExp(String.raw`(\((?:${INT_TYPE_ALT}|double|float|_[A-Z]+WORD|_BYTE)(?:\s*\*+)?\)\s*)\((${ATOM_SRC})\)(?!\s*\()`, 'g');
const RE_CAST_PAREN_CAST_ATOM = new RegExp(String.raw`(\((?:${INT_TYPE_ALT})\))\((\((?:${INT_TYPE_ALT})\)${ATOM_SRC})\)`, 'g');
const RE_U64_ULL_SUFFIX = /\b([A-Za-z_][A-Za-z0-9_]*) ([-+*&|^]) (0[xX][0-9A-Fa-f]+|\d+)(?:ULL|ull)\b/g;
const RE_CAST_PAIR = new RegExp(String.raw`${CAST_RE_SRC}\s*${CAST_RE_SRC}`, 'g');
const RE_UNSIGNED_CMP_LIT = /(\((?:uint32_t|uint32|uint64_t|uint64|uintptr_t)\)\s*)?\b([A-Za-z_][A-Za-z0-9_]*)\s*(==|!=|<=|>=|<|>)\s*\((?:uint32_t|uint32|uint64_t|uint64)\)\s*(0[xX][0-9A-Fa-f]+|\d+)\b(?![xX.uUlL])/g;
const RE_CAST_ZERO = new RegExp(String.raw`${CAST_RE_SRC}\s*0\b(?![xX.])`, 'g');
const RE_IDENT_ADD_SUB_ZERO = new RegExp(String.raw`\b(${ATOM_SRC})\s*[-+]\s*0\b(?![xX.])(?=\s*(?:[;),?:+\-]|==|!=|<=|>=|<|>|&&|\|\||$))`, 'g');
const RE_IDENT_SHIFT_ZERO = new RegExp(String.raw`\b(${ATOM_SRC})\s*(?:<<|>>)\s*0\b(?![xX.])(?=\s*(?:[;),?:+\-&|^]|==|!=|<=|>=|<|>|&&|\|\||$))`, 'g');
const RE_SIGNBIT_32 = new RegExp(String.raw`\(\((uint32_t|uint32)\)(${ATOM_SRC}) & 0x80000000u?\) (!=|==) 0`, 'g');
const RE_SIGNBIT_64 = new RegExp(String.raw`\((${ATOM_SRC}) & 0x8000000000000000(?:ULL|ull|uLL)?\) (!=|==) 0`, 'g');

function simplifyExpr(code, ctx) {
  let s = foldConstantTernaries(code);
  s = dropRedundantParens(s);
  if (!ctx.reexecutable) {
    // (uintptr_t)(x) / (uintptr_t)x on integer operands
    if (s.includes('uintptr_t')) {
      s = s.replace(RE_UINTPTR_ATOM, (all, a, b) => {
        const atom = a ?? b;
        return ctx.isIntegerAtom(atom) ? atom : all;
      });
    }
    // *(uint32_t *)p -> *(_DWORD *)p
    if (s.includes('*(')) {
      s = s.replace(RE_DEREF_INT_TYPE, (all, t) => `*(${INT_TYPES.get(t).mem} *)`);
    }
    // literal suffixes
    if (s.includes('0')) {
      s = s.replace(/\b0(?:ULL|ull|LL|ll|UL|ul|U|u)\b/g, '0');
    }
    if ((s.includes('ULL') || s.includes('ull')) && !RE_NARROW_CAST_CHECK.test(s)) {
      s = s.replace(/\b(0[xX][0-9A-Fa-f]+|\d+)(?:ULL|ull)\b/g, (all, v, offset, full) => {
        const before = full.slice(0, offset).trimEnd();
        const after = full.slice(offset + all.length).trimStart();
        if (/[*<+\/-]$/.test(before) || /^(?:\*|<<|\+|-|\/)/.test(after)) return all;
        const n = literalValue(v);
        return n != null && n < 0x80000000n ? v : all;
      });
    }
  }
  for (let guard = 0; guard < 8; guard++) {
    const before = s;
    const hasParen = s.includes('(');
    if (hasParen) {
      // (T)(atom) -> (T)atom
      s = s.replace(RE_CAST_PAREN_ATOM, (all, pre, atom) => (isTypeName(atom) ? all : pre + atom));
      // (T)((U)atom) -> (T)(U)atom
      s = s.replace(RE_CAST_PAREN_CAST_ATOM, '$1$2');
      s = dropRedundantParens(s);
      // (LIT op LIT) for small non-negative results
      s = s.replace(/\((\d+)(ULL|ull)? ([-+]) (\d+)(ULL|ull)?\)/g, (all, a, sa, op, b, sb) => {
        const v = op === '+' ? BigInt(a) + BigInt(b) : BigInt(a) - BigInt(b);
        if (v < 0n || v >= 0x80000000n) return all;
        return `${v}${sa || sb ? 'ULL' : ''}`;
      });
    }
    // (0x6667 & 0xFFFF) | 0x66660000 -> 0x66666667 (int-sized, unsuffixed bit operations)
    if (s.includes(' & ') || s.includes(' | ') || s.includes(' ^ ')) {
      s = s.replace(/(^|[=(,?:)]\s*|\breturn\s+)(\()?(0[xX][0-9A-Fa-f]+|\d+)((?:ULL|ull)?) ([&|^]) (0[xX][0-9A-Fa-f]+|\d+)((?:ULL|ull)?)(\))?(?![0-9A-Za-z_])(?=\s*(.?))/g, (all, pre, open, a, sa, op, b, sb, close, next) => {
        if (!!open !== !!close || (!open && /\)\s*$/.test(pre))) return all;
        if (sa || sb) {
          // unsigned long long operands: the folded value keeps that type
          if (!open && !(next === '' || /[;),:?]/.test(next))) return all;
          const x = BigInt(a);
          const y = BigInt(b);
          const v = op === '&' ? x & y : op === '|' ? x | y : x ^ y;
          return `${pre}0x${v.toString(16).toUpperCase()}ULL`;
        }
        // bare `a op b` must not be the left half of a tighter-binding operator
        if (!open && !(next === '' || /[;),:?]/.test(next) || (next === '|' && op !== '|' ? true : false) || (next === '^' && op === '&') || next === op)) return all;
        const x = BigInt(a);
        const y = BigInt(b);
        if (x >= 0x80000000n || y >= 0x80000000n) return all;
        const v = op === '&' ? x & y : op === '|' ? x | y : x ^ y;
        const hex = /^0[xX]/.test(a) || /^0[xX]/.test(b);
        return `${pre}${hex ? '0x' + v.toString(16).toUpperCase() : String(v)}`;
      });
    }
    if (!ctx.reexecutable && (s.includes('ULL') || s.includes('ull'))) {
      // unsigned 64-bit operand makes a ULL suffix redundant
      s = s.replace(RE_U64_ULL_SUFFIX, (all, id, op, lit) => {
        const t = intInfo(ctx.types.get(id));
        return t && t.w === 64 && !t.s ? `${id} ${op} ${lit}` : all;
      });
    }
    // small hex constants in comparisons read better in decimal
    if (s.includes(' 0x') || s.includes(' 0X')) {
      s = s.replace(/([<>]=?|[=!]=) 0[xX]([0-9A-Fa-f]{1,2})\b(?![uUlL])/g, (all, op, hex) => `${op} ${parseInt(hex, 16)}`);
    }
    // (A)(B)x with width(A) <= width(B) -> (A)x
    if (hasParen && s.includes(')')) {
      for (let k = 0; k < 8; k++) {
        RE_CAST_PAIR.lastIndex = 0;
        let m;
        let hit = false;
        while ((m = RE_CAST_PAIR.exec(s)) !== null) {
          const t1 = INT_TYPES.get(m[1]), t2 = INT_TYPES.get(m[2]);
          if (t1.w <= t2.w) {
            if (!t1.s && t2.s) {
              const after = s.slice(m.index + m[0].length).trimStart();
              const idM = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(after);
              if ((idM && (ctx.isFloatName(idM[1]) || /^(?:floor|ceil|round|trunc|rint|nearbyint|fabs|sqrt|cbrt|sin|cos|tan|asin|acos|atan|atan2|sinh|cosh|tanh|exp|exp2|log|log2|log10|pow|fmod|remainder|fma|fmin|fmax|atof|strtod|strtof)[fl]?$/.test(idM[1])))
                  || /^\(?\s*(?:float|double)\b/.test(after) || /^-?\d+\.\d+/.test(after)) {
                RE_CAST_PAIR.lastIndex = m.index + 1;
                continue;
              }
            }
            if (ctx.reexecutable) {
              if (/^u?intptr_t$/.test(m[2])) { RE_CAST_PAIR.lastIndex = m.index + 1; continue; }
              const after = s.slice(m.index + m[0].length).trim();
              const fm = /^\(?\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(after);
              const isFloatCall = fm && /^(?:ceil|floor|trunc|round|rint|nearbyint|sqrt|fabs|sin|cos|tan|exp|log|pow|fmod|atof|strtod|strtof)f?$/.test(fm[1]);
              const signedToUnsignedNonInt = !t1.s && t2.s
                && (!fm || !ctx.isIntegerAtom(fm[1]) || after.startsWith(fm[1] + '('));
              if ((fm && ctx.isFloatName(fm[1])) || isFloatCall || signedToUnsignedNonInt || /^\(\s*(?:float|double)\b/.test(after)) {
                RE_CAST_PAIR.lastIndex = m.index + 1;
                continue;
              }
            }
            s = s.slice(0, m.index) + `(${m[1]})` + s.slice(m.index + m[0].length);
            hit = true;
            break;
          }
          RE_CAST_PAIR.lastIndex = m.index + 1;
        }
        if (!hit) break;
      }
      // (int)21 -> 21: an int-sized literal already has type int
      s = s.replace(/\((?:int32_t|int32|int)\)\s*(0[xX][0-9A-Fa-f]+|\d+)\b(?![xX.uUlL])/g, (all, lit) => {
        const v = literalValue(lit);
        return v != null && v < 0x80000000n ? lit : all;
      });
      // `(size_t)40` inside call arguments `f((size_t)40)` -> `f(40)`
      if (s.includes('(size_t)')) {
        s = s.replace(/([(,]\s*)\(size_t\)\s*(0[xX][0-9A-Fa-f]+|\d+)\b(?![xX.uUlL])(?=\s*[,)])/g, (all, pre, lit) => {
          const v = literalValue(lit);
          return v != null && v < 0x80000000n ? `${pre}${lit}` : all;
        });
      }
      // `x > (uint32_t)99` with an unsigned x: the literal converts to x's type anyway
      if (s.includes('(uint')) {
        s = s.replace(RE_UNSIGNED_CMP_LIT, (all, cast, id, op, lit) => {
          const t = intInfo(ctx.types.get(id));
          const v = literalValue(lit);
          if (v == null || v >= 0x80000000n) return all;
          if (!cast && !(t && !t.s)) return all;
          return `${cast ?? ''}${id} ${op} ${lit}`;
        });
      }
      // (T)0 -> 0
      if (!ctx.reexecutable && s.includes('0')) {
        s = s.replace(RE_CAST_ZERO, '0');
      }
      // (const char *)"..." -> "..." (string literals are already const char * in C)
      s = s.replace(/\(\s*const\s+char\s*\*\s*\)\s*(?=")/g, '');
      s = s.replace(/^(\s*)\((u?int(?:8|16|32|64)(?:_t)?|uint128|int|char|short|float|double)\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\)\s*(=\s*[^;]+;)/, '$1$2 *$3 $4');
    }
    // identity integer arithmetic: `x + 0`, `x - 0`, `x << 0`, `x >> 0`
    if (s.includes('0')) {
      s = s.replace(RE_IDENT_ADD_SUB_ZERO, (all, atom) => (ctx.isIntegerAtom(atom) ? atom : all));
      s = s.replace(RE_IDENT_SHIFT_ZERO, (all, atom) => (ctx.isIntegerAtom(atom) ? atom : all));
    }
    if (s === before) break;
  }
  // sign-bit tests
  if (s.includes('0x80000000')) {
    s = s.replace(RE_SIGNBIT_32,
      (all, t, a, op) => `(int32_t)${a} ${op === '!=' ? '<' : '>='} 0`);
    s = s.replace(RE_SIGNBIT_64,
      (all, a, op) => (ctx.widthOf(a) === 64 ? `(int64_t)${a} ${op === '!=' ? '<' : '>='} 0` : all));
  }
  s = simplifyNegations(s, ctx.isFloatName);
  return s;
}

/** Statement-level cosmetics that need declared types. */
function simplifyStatement(code, ctx) {
  const ws = simplifyStatementWasm(code, ctx);
  if (ws !== null) return ws;
  let s = code;
  const asg = parseAssign(s);
  if (asg && ctx.types.has(asg.lhs)) {
    const lhsType = ctx.types.get(asg.lhs);
    let rhs = asg.rhs;
    // V = (typeof V)E;  ->  V = E;
    const cm = /^\(([^()]+)\)/.exec(rhs);
    if (cm && sameType(cm[1], lhsType) && intInfo(lhsType) && !/^u?intptr_t$/.test(cm[1].trim())) {
      const rest = rhs.slice(cm[0].length).trim();
      const unwrapped = rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1 ? rest.slice(1, -1).trim() : rest;
      const callM = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rest);
      const isKnownIntCall = callM && INT_RET_FUNCS.has(callM[1]) && matchParen(rest, rest.indexOf('(')) === rest.length - 1;
      if ((isUnaryExpr(rest) && isIntegerValued(rest, ctx)) || isKnownIntCall) {
        rhs = unwrapped;
      }
    }
    // V = V op E;  ->  V op= E;  /  ++V
    if (rhs.startsWith(asg.lhs) && (rhs.length === asg.lhs.length || !isIdentCharCode(rhs.charCodeAt(asg.lhs.length)))) {
      const opm = /^\s*(<<|>>|[-+*&|^])\s*(.+)$/.exec(rhs.slice(asg.lhs.length));
      if (opm && isUnaryExpr(opm[2]) && !/[?:]/.test(opm[2]) && intInfo(lhsType)) {
        if (opm[2].trim() === '1' && (opm[1] === '+' || opm[1] === '-')) return `${opm[1]}${opm[1]}${asg.lhs};`;
        return `${asg.lhs} ${opm[1]}= ${opm[2].trim()};`;
      }
    }
    // Commutative: V = E op V;  ->  V op= E;  /  ++V  (when E is pure, no memory read)
    if (rhs.endsWith(asg.lhs) && rhs.length > asg.lhs.length && !isIdentCharCode(rhs.charCodeAt(rhs.length - asg.lhs.length - 1))) {
      const comm = /^(.+?)\s*([+*&|^])\s*$/.exec(rhs.slice(0, rhs.length - asg.lhs.length));
      if (comm && isUnaryExpr(comm[1]) && isPureExpr(comm[1]) && !/\*\s*\(|\[|->|[?:]/.test(comm[1]) && intInfo(lhsType)) {
        const e = comm[1].trim();
        if (e === '1' && comm[2] === '+') return `++${asg.lhs};`;
        return `${asg.lhs} ${comm[2]}= ${e};`;
      }
    }
    s = `${asg.lhs} = ${rhs};`;
  }
  const rm = /^((?:case\s+[^:]+|default)\s*:\s*)?return\s+(.+);$/.exec(s);
  if (rm && ctx.ret) {
    const prefix = rm[1] ?? '';
    let e = rm[2].trim();
    const cm = /^\(([^()]+)\)/.exec(e);
    if (cm && sameType(cm[1], ctx.ret) && intInfo(ctx.ret) && !/^u?intptr_t$/.test(cm[1].trim()) && isUnaryExpr(e.slice(cm[0].length)) && isIntegerValued(e.slice(cm[0].length), ctx)) {
      e = e.slice(cm[0].length).trim();
    }
    if (e.startsWith('(') && matchParen(e, 0) === e.length - 1) e = e.slice(1, -1).trim();
    const info = intInfo(ctx.ret);
    if (info && info.s && info.w === 32 && LITERAL_RE.test(e)) {
      const v = literalValue(e);
      if (v != null && v >= 0x80000000n && v <= 0xFFFFFFFFn) e = String(v - 0x100000000n);
    }
    s = `${prefix}return ${e};`;
  }
  return s;
}

/** Conservatively: is the (unary) expression an integer, never a pointer? */
function isIntegerValued(e, ctx) {
  const t = e.trim();
  if (LITERAL_RE.test(t)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return intInfo(ctx.types.get(t)) != null;
  const cm = /^\(([^()]+)\)/.exec(t);
  if (cm && intInfo(cm[1]) && !/^u?intptr_t$/.test(cm[1].trim())) return true;
  if (/^\*\s*\(\s*(?:u?int(?:8|16|32|64|128)(?:_t)?|_[A-Z]*WORD|_BYTE)\s*\*\s*\)/.test(t)) return true;
  if (t.startsWith('(') && matchParen(t, 0) === t.length - 1) return !/&\s*[A-Za-z_]|\b[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(t.replace(/\((?:[^()]*)\)/g, (g) => (isTypeName(g.slice(1, -1)) ? '' : g)));
  return /^v[a-z]+q?_[us]\d+\(/.test(t);
}

/* ── analysis on the body ───────────────────────────────────────────── */

/**
 * Removes `= init` from declarations whose variable is definitely assigned
 * before every read. Structured code only (no labels, gotos or switches).
 */
function dropDefinitelyAssignedInits(body, decls, { skipEarlyExit = false } = {}) {
  const candidates = new Set();
  for (const [name, d] of decls) if (d.init != null && !d.removed && !(d.rec && d.rec.removed) && LITERAL_RE.test(d.init)) candidates.add(name);
  if (!candidates.size) return;
  if (body.some((r) => !r.blank && !r.removed && (LABEL_RE.test(r.code) || /^goto\b|\bswitch\s*\(|^case\b|^default\s*:/.test(r.code)))) {
    // Unconditional entry-prefix scan: any candidate assigned before its first read
    // and before any label, branch, loop, switch, or jump has a dead literal initializer.
    const assigned = new Set();
    const failed = new Set();
    const reads = (code) => {
      for (const id of identsOf(code)) if (candidates.has(id) && !assigned.has(id)) failed.add(id);
    };
    let entryIndent = null;
    for (let bi = 0; bi < body.length; bi++) {
      const r = body[bi];
      if (r.blank || r.removed) continue;
      const decl = r.kind === 'decl' || r.kind == null ? parseDecl(r.code) : null;
      if (decl) { if (decl.init != null) reads(decl.init); continue; }
      const code = r.code;
      if (entryIndent == null) entryIndent = r.indent;
      if (r.indent !== entryIndent) break;
      // In IDA mode, skip simple early-exit guards (`if (cond) { ... return ...; }`) with no else/labels
      if (skipEarlyExit && /^if\s*\(.*\)\s*\{$/.test(code)) {
        let closeIdx = -1;
        let lastBodyIdx = -1;
        let hasLabel = false;
        for (let k = bi + 1; k < body.length; k++) {
          const nk = body[k];
          if (nk.blank || nk.removed) continue;
          if (nk.indent === entryIndent) { closeIdx = k; break; }
          if (nk.indent < entryIndent) break;
          if (LABEL_RE.test(nk.code)) { hasLabel = true; break; }
          lastBodyIdx = k;
        }
        if (!hasLabel && closeIdx > bi && body[closeIdx].code === '}'
          && lastBodyIdx > bi && body[lastBodyIdx].indent === entryIndent + 1
          && /^return\b/.test(body[lastBodyIdx].code)) {
          let nextLive = closeIdx + 1;
          while (nextLive < body.length && (body[nextLive].blank || body[nextLive].removed)) nextLive++;
          if (nextLive >= body.length || !/^else\b/.test(body[nextLive].code)) {
            for (let k = bi; k < closeIdx; k++) if (!body[k].blank && !body[k].removed) reads(body[k].code);
            bi = closeIdx;
            continue;
          }
        }
      }
      if (LABEL_RE.test(code) || BRACELESS_HEAD_RE.test(code) || /[{}]/.test(code)
        || /^(?:goto\b|switch\b|case\b|default\s*:|if\b|else\b|while\b|for\b|do\b|return\b|break\s*;|continue\s*;)/.test(code)) {
        break;
      }
      const asg = parseAssign(code);
      if (asg) {
        reads(asg.rhs);
        if (candidates.has(asg.lhs) && !failed.has(asg.lhs)) assigned.add(asg.lhs);
        continue;
      }
      reads(code);
    }
    for (const name of assigned) {
      if (failed.has(name)) continue;
      const d = decls.get(name);
      if (!d || d.removed || (d.rec && d.rec.removed)) continue;
      d.rec.code = `${d.type} ${name};`;
      d.init = null;
    }
    return;
  }
  const failed = new Set();
  // A frame is one open block. `term` means control cannot fall out of it.
  const frame = (kind, branches = []) => ({ kind, set: new Set(), term: false, jump: false, branches });
  const stack = [frame('root')];
  const top = () => stack[stack.length - 1];
  const assigned = (v) => stack.some((f) => f.term || f.set.has(v));
  const reads = (code) => {
    for (const id of identsOf(code)) if (candidates.has(id) && !assigned(id)) failed.add(id);
  };
  const outcome = (f) => (f.term ? null : f.set); // null = every variable (path never falls through)
  const intersect = (sets) => {
    const real = sets.filter((x) => x !== null);
    if (!real.length) return null;
    return new Set([...real[0]].filter((v) => real.every((x) => x.has(v))));
  };
  const close = (f) => {
    const parent = top();
    if (!parent) return false;
    if (f.jump) parent.jump = true;
    if (f.kind === 'else') {
      const merged = intersect([...f.branches, outcome(f)]);
      if (merged === null) parent.term = true;
      else for (const v of merged) parent.set.add(v);
    } else if (f.kind === 'do' && !f.jump) {
      if (f.term) parent.term = true;
      else for (const v of f.set) parent.set.add(v);
    }
    return true;
  };
  let afterBraceless = false;
  for (const r of body) {
    if (r.blank) continue;
    const decl = r.kind === 'decl' || r.kind == null ? parseDecl(r.code) : null;
    if (decl) { if (decl.init != null) reads(decl.init); continue; }
    const code = r.code;
    const conditional = afterBraceless;
    afterBraceless = BRACELESS_HEAD_RE.test(code);
    if (/^\}\s*while\s*\(/.test(code)) {
      reads(code);
      const f = stack.pop();
      if (!stack.length || f.kind !== 'do' || !close(f)) return;
      continue;
    }
    if (/^\}\s*else\s+if\b.*\{$/.test(code)) {
      const f = stack.pop();
      if (!stack.length || (f.kind !== 'if' && f.kind !== 'elseif')) return;
      if (f.jump) top().jump = true;
      reads(code);
      stack.push(frame('elseif', [...f.branches, outcome(f)]));
      continue;
    }
    if (/^\}\s*else\s*\{$/.test(code)) {
      const f = stack.pop();
      if (!stack.length || (f.kind !== 'if' && f.kind !== 'elseif')) return;
      if (f.jump) top().jump = true;
      stack.push(frame('else', [...f.branches, outcome(f)]));
      continue;
    }
    if (code === '}') {
      const f = stack.pop();
      if (!stack.length || !close(f)) return;
      continue;
    }
    if (/\{$/.test(code)) {
      reads(code);
      stack.push(frame(/^if\b/.test(code) ? 'if' : /^do\b/.test(code) ? 'do' : 'loop'));
      continue;
    }
    if (/[{}]/.test(code)) { reads(code); continue; }
    if (/^return\b/.test(code)) { reads(code); if (!conditional) top().term = true; continue; }
    if (/^(?:break|continue)\s*;$/.test(code)) {
      for (const f of stack) f.jump = true;
      if (!conditional) top().term = true;
      continue;
    }
    const asg = parseAssign(code);
    if (asg) {
      reads(asg.rhs);
      if (!conditional && candidates.has(asg.lhs)) top().set.add(asg.lhs);
      continue;
    }
    reads(code);
  }
  for (const name of candidates) {
    if (failed.has(name)) continue;
    const d = decls.get(name);
    d.rec.code = `${d.type} ${name};`;
    d.init = null;
  }
}

/* ── division by a constant (compilers emit multiply + shift) ──────────── */

const DIV_CAST_RE = /\((?:unsigned\s+)?(?:__int64|__int32|int64_t|int64|uint64_t|uint64|int32_t|int32|uint32_t|uint32|int|unsigned int)\)/g;

function stripForDivision(e) {
  return e.replace(DIV_CAST_RE, '').replace(/\s+/g, '').replace(/[()]/g, '').replace(/(0[xX][0-9A-Fa-f]+|\d+)(?:ULL|ull|LL|ll|UL|ul|U|u|L|l)\b/g, '$1');
}

function divisionSamples(D, signed) {
  const xs = new Set([0n, 1n, 2n, 3n, D - 1n, D, D + 1n, 2n * D - 1n, 2n * D, 0x7FFFFFFFn, 0x7FFFFFFEn, 12345n, 99999n, 0x40000000n, 0x3FFFFFFFn]);
  if (signed) for (const v of [...xs]) xs.add(-v);
  if (signed) { xs.add(-0x80000000n); xs.add(-0x7FFFFFFFn); }
  else { xs.add(0xFFFFFFFFn); xs.add(0xFFFFFFFEn); xs.add(0x80000000n); xs.add(0x80000001n); }
  let seed = 0x2545F491n;
  for (let i = 0; i < 400; i++) {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) & 0xFFFFFFFFFFFFFFFFn;
    let v = seed >> 32n;
    if (signed) v -= 0x80000000n;
    xs.add(v);
  }
  return [...xs].filter((x) => (signed ? x >= -0x80000000n && x <= 0x7FFFFFFFn : x >= 0n && x <= 0xFFFFFFFFn));
}

const floorShift = (v, s) => (v >= 0n ? v >> s : -((-v + (1n << s) - 1n) >> s));
const truncDiv = (a, b) => (a < 0n ? -((-a) / b) : a / b);

/** #10026: sufficient all-input error bound, plus sampled sanity checks. */
export function magicDivisor(M, S, kind) {
  // PR #10027: 3074457345618258603 * 6 wraps to 2 in uint64_t.
  // The residual proof requires the entire u32 * M domain not to wrap.
  if (M > (kind === 'unsigned' ? 0x100000001n : 0x100000000n)) return null;
  const wasmRes = magicDivisorWasm(M, S, kind);
  if (wasmRes !== undefined) return wasmRes;
  if (S < 32n || S > 63n || M <= 1n) return null;
  const pow = 1n << S;
  const base = pow / M;
  for (const D of [base, base + 1n, base - 1n]) {
    if (D < 2n || D > 0x7FFFFFFFn) continue;
    const e = M * D - pow;
    if (e <= 0n) continue;
    // #10026: residual=(r*pow+x*e)/D; M=1083612994,S=46,D=64939,x=4294935581 yields 66138 instead of 66137.
    if (kind === 'unsigned' ? e * 0xFFFFFFFFn >= pow : e * 0x80000000n > pow) continue;
    const ok = divisionSamples(D, kind !== 'unsigned').every((x) => {
      const t = x * M;
      let q;
      if (kind === 'unsigned') q = t >> S;
      else q = floorShift(t, S) + (x < 0n ? 1n : 0n);
      return q === truncDiv(x, D);
    });
    if (ok) return D;
  }
  return null;
}

/** `(int)X * M >> S + (X*M >> 63)` / `... - (X >> 31)` / unsigned `X * M >> S` -> `X / D`. */
export function matchMagicDivision(expanded) {
  const wasmRes = matchMagicDivisionWasm(expanded);
  if (wasmRes !== undefined) return wasmRes;
  const flat = stripForDivision(expanded);
  const id = '([A-Za-z_][A-Za-z0-9_]*)';
  const lit = '(0[xX][0-9A-Fa-f]+|\\d+)';
  const twoShift = new RegExp(`^(.*?)>>32>>(\\d+)(.*)$`).exec(flat);
  if (twoShift && !/>>32>>/.test(twoShift[3])
    && /\((?:int|int32_t|int32)\)\s*\(\s*\((?:unsigned __int64|uint64_t|uint64)\)/.test(expanded)) {
    // `(int)(t >> 32) >> s` is `t >> (32 + s)` for the 64-bit product t
    const collapsed = expanded.replace(/>>\s*32\s*\)\s*>>\s*(\d+)/, (all, k) => `>> ${32 + Number(k)})`);
    if (collapsed !== expanded) return matchMagicDivision(collapsed);
  }
  let m = new RegExp(`^${id}\\*${lit}>>(\\d+)\\+\\1\\*\\2>>63$`).exec(flat)
    || new RegExp(`^${lit}\\*${id}>>(\\d+)\\+\\1\\*\\2>>63$`).exec(flat);
  let kind = 'signed';
  if (!m) { m = new RegExp(`^${id}\\*${lit}>>(\\d+)-\\1>>31$`).exec(flat); kind = 'signed'; }
  if (!m) { m = new RegExp(`^${id}\\*${lit}>>(\\d+)$`).exec(flat); kind = 'unsigned'; }
  if (!m) return null;
  let X = m[1];
  let Mtxt = m[2];
  if (/^(?:0[xX]|\d)/.test(X)) { X = m[2]; Mtxt = m[1]; }
  const xCast = new RegExp(String.raw`\((?:int32_t|int32|int)\)\s*\(?\s*${X}\b`);
  const uCast = new RegExp(String.raw`\((?:uint32_t|uint32|unsigned int)\)\s*\(?\s*${X}\b`);
  if (kind === 'signed' && !xCast.test(expanded)) return null;
  if (kind === 'unsigned' && (!uCast.test(expanded) || xCast.test(expanded))) return null;
  if (kind === 'signed' && !/\(\s*(?:int64_t|int64|__int64)\s*\)/.test(expanded)) return null;
  const D = magicDivisor(BigInt(Mtxt), BigInt(m[3]), kind);
  if (D == null) return null;
  return kind === 'signed' ? `(uint32_t)((int32_t)${X} / ${D})` : `(uint32_t)((uint32_t)${X} / ${D})`;
}

/* ── condition flags (NZCV) back to comparisons ─────────────────────── */

const FLAG_SUB_RE = /^\{ (uint32_t|uint64_t) __ca = (.+?), __cb = (.+?); \1 __cr = __ca ([-+]) __cb; __hex_nzcv = ([^;]+);(?: ([A-Za-z_][A-Za-z0-9_]*) = __cr;)? \}$/;
const FLAG_TST_RE = /^\{ (uint32_t|uint64_t) __tr = (.+?); __hex_nzcv = ([^;]+);(?: ([A-Za-z_][A-Za-z0-9_]*) = __tr;)? \}$/;

/** The 14 condition texts the ARM64 emitter prints for a flags variable. */
const FLAG_CONDS = [
  [/\(\(\(__hex_nzcv & 4u?\) == 0u?\) && \(\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)\)\)|\(\(__hex_nzcv & 4u?\) == 0u?\) && \(\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)\)/g, 'gt'],
  [/\(\(\(__hex_nzcv & 4u?\) != 0u?\) \|\| \(\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)\)\)|\(\(__hex_nzcv & 4u?\) != 0u?\) \|\| \(\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)\)/g, 'le'],
  [/\(\(\(__hex_nzcv & 2u?\) != 0u?\) && \(\(__hex_nzcv & 4u?\) == 0u?\)\)|\(\(__hex_nzcv & 2u?\) != 0u?\) && \(\(__hex_nzcv & 4u?\) == 0u?\)/g, 'hi'],
  [/\(\(\(__hex_nzcv & 2u?\) == 0u?\) \|\| \(\(__hex_nzcv & 4u?\) != 0u?\)\)|\(\(__hex_nzcv & 2u?\) == 0u?\) \|\| \(\(__hex_nzcv & 4u?\) != 0u?\)/g, 'ls'],
  [/\(\(\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)\)\)|\(\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)\)|\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)/g, 'ge'],
  [/\(\(\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)\)\)|\(\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)\)|\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)/g, 'lt'],
  [/\(\(__hex_nzcv & 4u?\) != 0u?\)|\(__hex_nzcv & 4u?\) != 0u?/g, 'eq'],
  [/\(\(__hex_nzcv & 4u?\) == 0u?\)|\(__hex_nzcv & 4u?\) == 0u?/g, 'ne'],
  [/\(\(__hex_nzcv & 2u?\) != 0u?\)|\(__hex_nzcv & 2u?\) != 0u?/g, 'hs'],
  [/\(\(__hex_nzcv & 2u?\) == 0u?\)|\(__hex_nzcv & 2u?\) == 0u?/g, 'lo'],
  [/\(\(__hex_nzcv & 8u?\) != 0u?\)|\(__hex_nzcv & 8u?\) != 0u?/g, 'mi'],
  [/\(\(__hex_nzcv & 8u?\) == 0u?\)|\(__hex_nzcv & 8u?\) == 0u?/g, 'pl'],
  [/\(\(__hex_nzcv & 1u?\) != 0u?\)|\(__hex_nzcv & 1u?\) != 0u?/g, 'vs'],
  [/\(\(__hex_nzcv & 1u?\) == 0u?\)|\(__hex_nzcv & 1u?\) == 0u?/g, 'vc'],
];

/** Comparison text for condition `cc` on flags from `a OP b` (or a TST of `a`). */
function flagComparison(kind, cc, w, a, b, { isExactA = false, isExactB = false } = {}) {
  const s = w === 32 ? 'int32_t' : 'int64_t';
  const u = w === 32 ? 'uint32_t' : 'uint64_t';
  const sa = `(${s})${paren(a)}`;
  const ua = (w === 32 && !isExactA) ? `(${u})${paren(a)}` : paren(a);
  const ub = b == null ? null : ((w === 32 && !isExactB) ? `(${u})${paren(b)}` : paren(b));
  if (kind === 'sub') {
    const sb = `(${s})${paren(b)}`;
    return {
      eq: `${ua} == ${ub}`, ne: `${ua} != ${ub}`, hs: `${ua} >= ${ub}`, lo: `${ua} < ${ub}`,
      hi: `${ua} > ${ub}`, ls: `${ua} <= ${ub}`, ge: `${sa} >= ${sb}`, lt: `${sa} < ${sb}`,
      gt: `${sa} > ${sb}`, le: `${sa} <= ${sb}`, mi: `(${s})(${u})(${ua} - ${ub}) < 0`, pl: `(${s})(${u})(${ua} - ${ub}) >= 0`,
    }[cc] ?? null;
  }
  if (kind === 'add') {
    return {
      eq: `(${u})(${ua} + ${ub}) == 0`,
      ne: `(${u})(${ua} + ${ub}) != 0`,
      mi: `(${s})(${u})(${ua} + ${ub}) < 0`,
      pl: `(${s})(${u})(${ua} + ${ub}) >= 0`,
      hs: `(${u})(${ua} + ${ub}) < ${ua}`,
      lo: `(${u})(${ua} + ${ub}) >= ${ua}`,
      hi: `(${u})(${ua} + ${ub}) < ${ua} && (${u})(${ua} + ${ub}) != 0`,
      ls: `(${u})(${ua} + ${ub}) >= ${ua} || (${u})(${ua} + ${ub}) == 0`,
    }[cc] ?? null;
  }
  // TST/ANDS: C = V = 0
  return {
    eq: `${ua} == 0`, ne: `${ua} != 0`, mi: `${sa} < 0`, pl: `${sa} >= 0`, ge: `${sa} >= 0`, lt: `${sa} < 0`,
    gt: `${sa} > 0`, le: `${sa} <= 0`, vc: '1', vs: '0', lo: '1', hs: '0', hi: '0', ls: '1',
  }[cc] ?? null;
}

/**
 * Rewrites `{ ... __hex_nzcv = ...; }` producers and their condition readers as
 * plain comparisons. Operates per-producer when safe: a producer and its
 * dominated readers are folded whenever every reader of that producer comes
 * strictly from it (no intervening labels/loops/branches) and the producer's
 * flags cannot reach any remaining unfolded reader or opaque consumer.
 * Operands that change before the reader are captured in a fresh local first.
 */
function evalFlagImm(cc, imm) {
  const N = (imm >> 3) & 1;
  const Z = (imm >> 2) & 1;
  const C = (imm >> 1) & 1;
  const V = imm & 1;
  switch (cc) {
    case 'eq': return Z === 1;
    case 'ne': return Z === 0;
    case 'hs': return C === 1;
    case 'lo': return C === 0;
    case 'mi': return N === 1;
    case 'pl': return N === 0;
    case 'vs': return V === 1;
    case 'vc': return V === 0;
    case 'hi': return C === 1 && Z === 0;
    case 'ls': return C === 0 || Z === 1;
    case 'ge': return N === V;
    case 'lt': return N !== V;
    case 'gt': return Z === 0 && N === V;
    case 'le': return Z === 1 || N !== V;
    default: return null;
  }
}

function foldConditionFlags(body, { bodyIndent, addTemp }) {
  const recs = body.filter((r) => !r.blank && !r.removed);
  if (!recs.some((r) => r.code.includes('__hex_nzcv'))) return false;
  const producers = new Map();
  const opaqueWriters = new Set();
  const opaqueConsumers = new Set();
  const readers = [];
  const ccmpSkip = new Set();

  // Pre-pass: recognize ARM64 CCMP blocks:
  //   if (COND) { <sub/add/tst producer without dest> } else { __hex_nzcv = IMM; }
  for (let i = 0; i + 4 < recs.length; i++) {
    const r0 = recs[i];
    const ifm = /^if\s*\((.+)\)\s*\{$/.exec(r0.code);
    if (!ifm) continue;
    const cond = ifm[1].trim();
    if (cond.includes('__hex_nzcv') || !isPureExpr(cond) || /\*\s*\(|\[|->/.test(cond)) continue;
    const r1 = recs[i + 1];
    if (r1.indent !== r0.indent + 1) continue;
    let prod = null;
    const sub = FLAG_SUB_RE.exec(r1.code);
    if (sub && !sub[6] && !/__cin/.test(sub[5]) && (sub[4] === '-' ? sub[5].includes('__ca >= __cb') : sub[5].includes('__cr < __ca'))) {
      const isSub = sub[4] === '-';
      prod = { kind: isSub ? 'sub' : 'add', w: sub[1] === 'uint32_t' ? 32 : 64, a: sub[2].trim(), b: sub[3].trim(), dest: null, op: sub[4] };
    } else {
      const tst = FLAG_TST_RE.exec(r1.code);
      if (tst && !tst[4]) prod = { kind: 'tst', w: tst[1] === 'uint32_t' ? 32 : 64, a: tst[2].trim(), b: null, dest: null };
    }
    if (!prod) continue;
    // Match `} else { __hex_nzcv = IMM; }` or `}` followed by `else { __hex_nzcv = IMM; }`
    let elseBodyIdx = -1;
    let endIdx = -1;
    if (recs[i + 2].indent === r0.indent && recs[i + 2].code === '} else {' && i + 4 < recs.length
      && recs[i + 3].indent === r0.indent + 1 && recs[i + 4].indent === r0.indent && recs[i + 4].code === '}') {
      elseBodyIdx = i + 3;
      endIdx = i + 4;
    } else if (recs[i + 2].indent === r0.indent && recs[i + 2].code === '}' && i + 5 < recs.length
      && recs[i + 3].indent === r0.indent && recs[i + 3].code === 'else {'
      && recs[i + 4].indent === r0.indent + 1 && recs[i + 5].indent === r0.indent && recs[i + 5].code === '}') {
      elseBodyIdx = i + 4;
      endIdx = i + 5;
    }
    if (elseBodyIdx < 0) continue;
    const immM = /^__hex_nzcv\s*=\s*(0[xX][0-9A-Fa-f]+|\d+)u?;$/.exec(recs[elseBodyIdx].code);
    if (!immM) continue;
    const imm = Number(immM[1]);
    // Register the CCMP block as a single producer anchored at `endIdx` (with indent = r0.indent)
    producers.set(endIdx, { ...prod, ccmp: { cond, imm, start: i, end: endIdx } });
    for (let k = i; k <= endIdx; k++) ccmpSkip.add(k);
    i = endIdx;
  }

  for (let i = 0; i < recs.length; i++) {
    if (ccmpSkip.has(i)) continue;
    const r = recs[i];
    if (!r.code.includes('__hex_nzcv')) continue;
    if (/^(?:uint32_t|uint32)\s+__hex_nzcv\s*=\s*0u?;$/.test(r.code)) continue; // the declaration
    const sub = FLAG_SUB_RE.exec(r.code);
    if (sub && !/__cin/.test(sub[5]) && (sub[4] === '-' ? sub[5].includes('__ca >= __cb') : sub[5].includes('__cr < __ca'))) {
      const isSub = sub[4] === '-';
      producers.set(i, { kind: isSub ? 'sub' : 'add', w: sub[1] === 'uint32_t' ? 32 : 64, a: sub[2].trim(), b: sub[3].trim(), dest: sub[6] ?? null, op: sub[4] });
      continue;
    }
    const tst = FLAG_TST_RE.exec(r.code);
    if (tst) {
      producers.set(i, { kind: 'tst', w: tst[1] === 'uint32_t' ? 32 : 64, a: tst[2].trim(), b: null, dest: tst[4] ?? null });
      continue;
    }
    const writesNzcv = /__hex_nzcv\s*(?:<<|>>|[-+*/%&|^])?=(?!=)/.test(r.code);
    if (!writesNzcv) {
      let rest = r.code;
      for (const [re] of FLAG_CONDS) rest = rest.replace(re, '');
      if (!rest.includes('__hex_nzcv')) {
        readers.push(i);
        continue;
      }
      opaqueConsumers.add(i);
      continue;
    }
    opaqueWriters.add(i);
    const withoutLhs = r.code.replace(/__hex_nzcv\s*=(?!=)/g, '');
    if (withoutLhs.includes('__hex_nzcv')) opaqueConsumers.add(i);
  }
  if (!producers.size) return false;

  // Check whether writer `pi` strictly dominates consumer `ri`
  const dominates = (pi, ri) => {
    const p = recs[pi];
    const r = recs[ri];
    const between = recs.slice(pi + 1, ri);
    const loopCloser = /^\}\s*while\s*\(/.test(r.code) && r.indent === p.indent - 1 && between.every((x) => x.indent >= p.indent);
    if (LABEL_RE.test(r.code) || between.some((x) => LABEL_RE.test(x.code) || /^(?:\}\s*)?(?:do|while|for|switch)\b/.test(x.code))) return false;
    if (loopCloser) {
      let k = pi - 1;
      while (k >= 0 && !(recs[k].indent === r.indent && /^do\s*\{$/.test(recs[k].code))) k--;
      if (k < 0 || recs.slice(k + 1, ri).some((x) => /^continue\s*;$/.test(x.code) || LABEL_RE.test(x.code))) return false;
    }
    if (!loopCloser && (/^(?:while|for|switch)\b/.test(r.code) || r.indent < p.indent || between.some((x) => x.indent < p.indent) || /^(?:\}\s*)?else\b/.test(r.code))) return false;
    return true;
  };

  const readersByProducer = new Map();
  for (const pi of producers.keys()) readersByProducer.set(pi, []);
  const unfoldedReaders = new Set();

  for (const ri of readers) {
    let pi = ri - 1;
    while (pi >= 0 && !producers.has(pi) && !opaqueWriters.has(pi)) pi--;
    if (pi < 0 || !producers.has(pi) || !dominates(pi, ri)) { unfoldedReaders.add(ri); continue; }
    const prod = producers.get(pi);
    const r = recs[ri];
    // For CCMP, bail if any identifier in `cond` is written between `pi` and `ri`
    if (prod.ccmp) {
      const condWritten = identsOf(prod.ccmp.cond).some((id) => recs.slice(pi + 1, ri).some((x) => writesAnywhere(x.code, id)));
      if (condWritten) { unfoldedReaders.add(ri); continue; }
    }
    let supported = true;
    for (const [re, cc] of FLAG_CONDS) {
      re.lastIndex = 0;
      if (!re.test(r.code)) continue;
      if (flagComparison(prod.kind, cc, prod.w, prod.a, prod.b) == null) { supported = false; break; }
      if (prod.ccmp && evalFlagImm(cc, prod.ccmp.imm) == null) { supported = false; break; }
    }
    if (!supported) { unfoldedReaders.add(ri); continue; }
    readersByProducer.get(pi).push(ri);
  }

  // Determine which writers are pinned by remaining unfolded readers or opaque consumers.
  // If every remaining consumer `u` is strictly dominated by a single preceding writer `w`,
  // then only `w` is pinned — all other producers cannot possibly reach `u`!
  const pinnedWriters = new Set();
  let hasWildConsumer = false;
  for (const u of new Set([...unfoldedReaders, ...opaqueConsumers])) {
    let w = u - 1;
    while (w >= 0 && !producers.has(w) && !opaqueWriters.has(w)) w--;
    if (w >= 0 && dominates(w, u)) {
      pinnedWriters.add(w);
    } else {
      hasWildConsumer = true;
    }
  }

  const producerDeadAfter = (pi, readersOf) => {
    if (pinnedWriters.has(pi)) return false;
    if (!hasWildConsumer) return true;
    const lastRi = readersOf.length ? Math.max(...readersOf) : pi;
    const pIndent = recs[pi].indent;
    const lastIndent = recs[lastRi].indent;
    const baseIndent = Math.min(pIndent, lastIndent);
    if (lastIndent < pIndent) {
      let k = pi - 1;
      while (k >= 0 && !(recs[k].indent === lastIndent && /^do\s*\{$/.test(recs[k].code))) k--;
      if (k < 0) return false;
      for (let b = k + 1; b < pi; b++) {
        if (unfoldedReaders.has(b) || opaqueConsumers.has(b)) return false;
      }
    }
    for (let k = lastRi + 1; k < recs.length; k++) {
      const x = recs[k];
      if (x.indent < baseIndent) return false;
      if (x.indent > baseIndent) {
        if (unfoldedReaders.has(k) || opaqueConsumers.has(k)) return false;
        if (/^(?:goto\b|break\s*;$|continue\s*;$)/.test(x.code)) return false;
        continue;
      }
      if (unfoldedReaders.has(k) || opaqueConsumers.has(k)) return false;
      if (producers.has(k) || (opaqueWriters.has(k) && !opaqueConsumers.has(k))) return true;
      if (/^return\b/.test(x.code)) return true;
      if (LABEL_RE.test(x.code) || /^(?:goto\b|break\s*;$|continue\s*;$|\}\s*while\b)/.test(x.code)) return false;
    }
    return true;
  };

  // Select committable producers
  const commitProducers = new Map();
  for (const [pi, p] of producers) {
    const readersOf = readersByProducer.get(pi);
    if (!producerDeadAfter(pi, readersOf)) continue;
    const lastReader = readersOf.length ? Math.max(...readersOf) : pi;
    const writes = (expr) => identsOf(expr).some((id) => (p.dest === id) || recs.slice(pi + 1, lastReader).some((x) => writesAnywhere(x.code, id)));
    const captureA = readersOf.length > 0 && writes(p.a);
    const captureB = readersOf.length > 0 && p.b != null && writes(p.b);
    if (p.ccmp && (captureA || captureB)) continue; // keep CCMP simple: skip if operands mutate before reader
    commitProducers.set(pi, { ...p, readersOf, captureA, captureB });
  }
  if (!commitProducers.size) return false;

  // Rewrite readers first, then producers
  for (const [, p] of commitProducers) {
    for (const ri of p.readersOf) {
      p.tempA ??= p.captureA ? addTemp(p.w) : null;
      p.tempB ??= p.captureB ? addTemp(p.w) : null;
      const a = p.tempA ?? p.a;
      const b = p.tempB ?? p.b;
      let code = recs[ri].code;
      for (const [re, cc] of FLAG_CONDS) {
        re.lastIndex = 0;
        if (!re.test(code)) continue;
        let cmp = flagComparison(p.kind, cc, p.w, a, b, { isExactA: p.tempA != null, isExactB: p.tempB != null });
        if (p.ccmp) {
          const immVal = evalFlagImm(cc, p.ccmp.imm);
          cmp = immVal ? `!(${p.ccmp.cond}) || (${cmp})` : `(${p.ccmp.cond}) && (${cmp})`;
        }
        code = code.replace(re, `(${cmp})`);
      }
      recs[ri].code = code;
    }
  }
  for (const [pi, p] of commitProducers) {
    if (p.ccmp) {
      for (let k = p.ccmp.start; k <= p.ccmp.end; k++) recs[k].removed = true;
      continue;
    }
    const r = recs[pi];
    const parts = [];
    const u = p.w === 32 ? 'uint32_t' : 'uint64_t';
    if (p.tempA) parts.push(`${p.tempA} = ${p.a};`);
    if (p.tempB) parts.push(`${p.tempB} = ${p.b};`);
    if (p.dest) parts.push(p.kind === 'tst' ? `${p.dest} = ${p.a};` : `${p.dest} = (${u})(${p.a} ${p.op} ${p.b});`);
    if (!parts.length) { r.removed = true; continue; }
    r.code = parts[0];
    r.kind = r.kind === 'ctrl' ? 'stmt' : r.kind;
    let at = body.indexOf(r);
    for (const extra of parts.slice(1)) body.splice(++at, 0, makeRec(r.src, r.indent, extra, r.lits, '', { kind: 'stmt' }));
  }
  // Only drop the `__hex_nzcv` declaration if no other live line still mentions it
  const stillUsed = body.some((r) => !r.blank && !r.removed && r.code.includes('__hex_nzcv') && !/^(?:uint32_t|uint32)\s+__hex_nzcv\s*=\s*0u?;$/.test(r.code));
  if (!stillUsed) {
    for (const r of body) if (/^(?:uint32_t|uint32)\s+__hex_nzcv\s*=\s*0u?;$/.test(r.code) && r.indent === bodyIndent) r.removed = true;
  }
  return true;
}

/* ── switch statements from compare chains ──────────────────────────── */

/** `else { if (c) {...} else {...} }` -> `else if (c) {...} else {...}` when the else holds only that chain. */
function flattenElseIf(recs, keepNotes = false) {
  let out = recs;
  for (let guard = 0; guard < 64; guard++) {
    let hit = false;
    for (let i = 0; i < out.length; i++) {
      const h = out[i];
      if (!/^\}\s*else\s*\{$/.test(h.code)) continue;
      const inner = out[i + 1];
      if (!inner || inner.indent !== h.indent + 1 || !/^if\s*\(.*\)\s*\{$/.test(inner.code)) continue;
      // the inner chain must end right before the else block's own `}`
      let k = i + 2;
      let end = -1;
      for (; k < out.length; k++) {
        const r = out[k];
        if (r.indent > inner.indent) continue;
        if (r.indent < inner.indent) { if (r.code === '}' && r.indent === h.indent) end = k; break; }
        if (/^\}\s*else\b/.test(r.code)) continue;
        if (r.code === '}') { const n = out[k + 1]; if (n && n.indent === h.indent && n.code === '}') end = k + 1; break; }
        break;
      }
      if (end < 0 || (keepNotes && (h.cmt || out[end].cmt))) continue;
      const mid = out.slice(i + 1, end).map((r) => ({ ...r, indent: r.indent - 1 }));
      mid[0] = { ...mid[0], code: `} else ${mid[0].code}` };
      out = [...out.slice(0, i), ...mid, ...out.slice(end + 1)];
      hit = true;
      break;
    }
    if (!hit) break;
  }
  return out;
}

/** `if (x == 1) {..} else if (x == 2) {..} else if (x == 3) {..} else {..}` -> `switch (x)`. */
function chainsToSwitch(recs, isFloatName = () => false, keepNotes = false) {
  let out = recs;
  for (let guard = 0; guard < 64; guard++) {
    let hit = false;
    for (let i = 0; i < out.length; i++) {
      const head = /^if\s*\((.+)\)\s*\{$/.exec(out[i].code);
      if (!head) continue;
      const ind = out[i].indent;
      const arms = [];
      let subject = null;
      let k = i;
      let ok = true;
      let end = -1;
      let defaultArm = null;
      let cond = head[1];
      let start = i;
      for (;;) {
        let matched = null;
        if (cond != null) {
          matched = /^(.+?)\s*==\s*(-?(?:0[xX][0-9A-Fa-f]+|\d+))(?:[uU]?[lL]{0,2})$/.exec(cond.trim());
          if (!matched || /[?&|=<>!]/.test(matched[1].replace(/^\(\s*(?:unsigned\s+)?(?:int|__int\d+)\s*\)/, ''))) { ok = false; break; }
          const subj = matched[1].trim();
          // one plain integer value: no float/double, no call, no memory read, no side effect to repeat or drop
          if (identsOf(subj).some(isFloatName) || /\b(?:float|double)\b/.test(subj)) { ok = false; break; }
          if (!isUnaryExpr(subj) || /[A-Za-z_]\w*\s*\(/.test(subj.replace(/^\(\s*(?:unsigned\s+)?(?:int|__int\d+)\s*\)/, '')) || subj.includes('*') || /\+\+|--/.test(subj)) { ok = false; break; }
          if (subject == null) subject = subj;
          else if (subject !== subj) { ok = false; break; }
        }
        // body: records deeper than `ind` until the next record at `ind`
        let b = start + 1;
        while (b < out.length && out[b].indent > ind) b++;
        if (b >= out.length) { ok = false; break; }
        const body = out.slice(start + 1, b);
        if (body.some((r) => /^break\s*;$|^case\b|^default\s*:|^switch\b/.test(r.code) || LABEL_RE.test(r.code))) { ok = false; break; }
        if (cond != null) arms.push({ value: matched[2], body, src: out[start] });
        else defaultArm = { body, src: out[start] };
        const closer = out[b];
        const elif = /^\}\s*else\s+if\s*\((.+)\)\s*\{$/.exec(closer.code);
        if (elif && closer.indent === ind) { cond = elif[1]; start = b; continue; }
        if (/^\}\s*else\s*\{$/.test(closer.code) && closer.indent === ind && cond != null) { cond = null; start = b; continue; }
        if (closer.code === '}' && closer.indent === ind) { end = b; break; }
        ok = false;
        break;
      }
      if (!ok || end < 0 || arms.length < 3) continue;
      if (new Set(arms.map((a) => literalValue(a.value.replace(/^-/, '')) * (a.value.startsWith('-') ? -1n : 1n))).size !== arms.length) continue;
      // Synthetic switch and break rows have no note; branch notes describe the case labels.
      const mk = (src, indent, code, carry = false) => ({ ...src, indent, code, cmt: carry ? src.cmt : '', blank: false, removed: false });
      const lines = [mk(out[i], ind, `switch (${subject}) {`)];
      const endsFlow = (body) => body.length && /^(?:return\b|goto\b|continue\s*;)/.test(body[body.length - 1].code) && body[body.length - 1].indent === ind + 1;
      for (const arm of [...arms, ...(defaultArm ? [{ value: null, ...defaultArm }] : [])]) {
        lines.push(mk(arm.src, ind + 1, arm.value == null ? 'default:' : `case ${arm.value}:`, keepNotes));
        for (const r of arm.body) lines.push({ ...r, indent: r.indent + 1 });
        if (!endsFlow(arm.body)) lines.push(mk(arm.src, ind + 2, 'break;'));
      }
      lines.push(mk(out[end], ind, '}', keepNotes));
      out = [...out.slice(0, i), ...lines, ...out.slice(end + 1)];
      hit = true;
      break;
    }
    if (!hit) break;
  }
  return out;
}

/* ── pointer types (IDA: `_DWORD *a1`, `a1[1]`) ─────────────────────── */

const ELEM_SIZE = new Map([
  ['_BYTE', 1], ['char', 1], ['__int8', 1], ['unsigned __int8', 1], ['uint8_t', 1], ['int8_t', 1], ['uint8', 1], ['int8', 1],
  ['_WORD', 2], ['__int16', 2], ['unsigned __int16', 2], ['short', 2], ['uint16_t', 2], ['int16_t', 2], ['uint16', 2], ['int16', 2],
  ['_DWORD', 4], ['int', 4], ['unsigned int', 4], ['float', 4], ['uint32_t', 4], ['int32_t', 4], ['uint32', 4], ['int32', 4],
  ['_QWORD', 8], ['__int64', 8], ['unsigned __int64', 8], ['double', 8], ['uint64', 8], ['uint64_t', 8], ['int64_t', 8], ['int64', 8],
  ['_OWORD', 16], ['uint128', 16],
]);
const DEREF_TYPE_SRC = String.raw`(?:const\s+)?(?:unsigned\s+__int(?:8|16|64)|unsigned\s+int|__int(?:8|16|64)|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|u?int(?:8|16|32|64)(?:_t)?|uint128|int|char|short|float|double)`;
const RETYPE_DEREF_OFF_RE = new RegExp(String.raw`(\*\(\s*(${DEREF_TYPE_SRC})\s*\*\s*\)\s*\(\s*)([A-Za-z_][A-Za-z0-9_]*)\b\s*([+-])\s*(0[xX][0-9A-Fa-f]+|\d+)\s*\)`, 'g');
const RETYPE_DEREF_BARE_RE = new RegExp(String.raw`(\*\(\s*(${DEREF_TYPE_SRC})\s*\*\s*\)\s*)([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*(?:[[(.)]|->|\+\+|--))`, 'g');
const RETYPE_CMP_ZERO_RE = /((?:^|[(?:,!]|(?<![=!<>])=|&&|\|\||\breturn\s)\s*)([A-Za-z_][A-Za-z0-9_]*)\b\s*[!=]=\s*0\b(?![xX.])/g;
const RETYPE_PTR_CAST_RE = /(\((?:const\s+)?(?:void|char)\s*\*\)\s*)([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*[[(])/g;
const RETYPE_STEP_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*([-+])=\s*(0[xX][0-9A-Fa-f]+|\d+);$/;
const RETYPE_ASSIGN_LHS_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/;
const RETYPE_ASSIGN_FULL_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/;
const RETYPE_SIG_PARAM_RE = /([(,]\s*)(?:unsigned __int64|uint64|uint64_t) ([A-Za-z_][A-Za-z0-9_]*)\b/g;

function elemType(t) {
  return String(t).replace(/^const\s+/, '').replace(/\s+/g, ' ').trim();
}

/**
 * A 64-bit integer that is only ever dereferenced, compared with 0, stepped by
 * whole elements, assigned or passed on is really a pointer: give it the
 * element type IDA would and index it. Every rewrite keeps the same bytes and
 * the same address arithmetic.
 */
function retypePointers(sigRec, recs, declRecs, sig, reexecutable = false) {
  const REEXEC_PTR_TYPE = new Map([
    ['unsigned __int8', 'uint8_t'], ['__int8', 'int8_t'], ['char', 'char'], ['uint8_t', 'uint8_t'], ['int8_t', 'int8_t'], ['uint8', 'uint8'], ['int8', 'int8'],
    ['unsigned __int16', 'uint16_t'], ['__int16', 'int16_t'], ['short', 'short'], ['uint16_t', 'uint16_t'], ['int16_t', 'int16_t'], ['uint16', 'uint16'], ['int16', 'int16'],
    ['unsigned int', 'uint32_t'], ['int', 'int32_t'], ['uint32_t', 'uint32_t'], ['int32_t', 'int32_t'], ['uint32', 'uint32'], ['int32', 'int32'],
    ['unsigned __int64', 'uint64'], ['__int64', 'int64_t'], ['uint64', 'uint64'], ['uint64_t', 'uint64_t'], ['int64_t', 'int64_t'], ['int64', 'int64_t'],
    ['float', 'float'], ['double', 'double'], ['uint128', 'uint128'],
  ]);
  const candidates = [];
  // REG-PHASE15-ABI: a store through (uint32_t *)a1 in one branch
  // does not change the caller's uint64 ABI. Keep parameter retyping
  // confined to display mode (wasm-phase15-ida-style-full-parity).
  if (!reexecutable) {
    for (const [name, type] of sig.params) if (/^(?:uint64|uint64_t|unsigned __int64)$/.test(type)) candidates.push({ name, decl: null });
  }
  for (const rec of declRecs) {
    const m = reexecutable
      ? /^(?:uint64|uint64_t) ([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*0)?;$/.exec(rec.code)
      : /^unsigned __int64 ([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*0)?;$/.exec(rec.code);
    if (m) candidates.push({ name: m[1], decl: rec });
  }
  if (!candidates.length) return;
  const candSet = new Set(candidates.map((c) => c.name));
  const recsByCand = new Map();
  const derefCands = new Set();
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    const hasStarParen = r.code.includes('*(');
    IDENT_RE.lastIndex = 0;
    let m;
    let seen = null;
    while ((m = IDENT_RE.exec(r.code)) !== null) {
      const id = m[0];
      if (!candSet.has(id)) continue;
      if (!seen) seen = new Set();
      if (seen.has(id)) continue;
      seen.add(id);
      let list = recsByCand.get(id);
      if (!list) { list = []; recsByCand.set(id, list); }
      list.push(r);
      if (hasStarParen) derefCands.add(id);
    }
  }
  const retIsInt = /^(?:unsigned\s+)?(?:__int\d+|int|char|short|long)/.test(String(sig.ret)) || INT_TYPES.has(String(sig.ret));
  let returns = null;
  for (const { name: X, decl } of candidates) {
    if (!derefCands.has(X)) continue;
    const xRecs = recsByCand.get(X);
    if (!xRecs || !xRecs.length) continue;
    const returnVarStr = `return ${X};`;
    const typeCount = new Map();
    let total = 0;
    let ok = true;
    for (let ri = 0; ri < xRecs.length; ri++) {
      const r = xRecs[ri];
      if (r === decl) continue;
      const n = countIdent(r.code, X);
      if (!n) continue;
      total += n;
      const coveredIndices = new Set();
      if (r.code.includes('*(')) {
        RETYPE_DEREF_OFF_RE.lastIndex = 0;
        for (const m of r.code.matchAll(RETYPE_DEREF_OFF_RE)) {
          if (m[3] !== X) continue;
          const t = elemType(m[2]);
          if (!ELEM_SIZE.has(t) || literalValue(m[5]) == null) { ok = false; break; }
          typeCount.set(t, (typeCount.get(t) ?? 0) + 1);
          coveredIndices.add(m.index + m[1].length);
        }
        if (!ok) break;
        RETYPE_DEREF_BARE_RE.lastIndex = 0;
        for (const m of r.code.matchAll(RETYPE_DEREF_BARE_RE)) {
          if (m[3] !== X) continue;
          const t = elemType(m[2]);
          typeCount.set(t, (typeCount.get(t) ?? 0) + 1);
          coveredIndices.add(m.index + m[1].length);
        }
      }
      if (r.code.includes('0') && (r.code.includes('==') || r.code.includes('!='))) {
        RETYPE_CMP_ZERO_RE.lastIndex = 0;
        for (const m of r.code.matchAll(RETYPE_CMP_ZERO_RE)) {
          if (m[2] === X) coveredIndices.add(m.index + m[1].length);
        }
      }
      if (r.code.includes('*)')) {
        RETYPE_PTR_CAST_RE.lastIndex = 0;
        for (const m of r.code.matchAll(RETYPE_PTR_CAST_RE)) {
          if (m[2] === X) coveredIndices.add(m.index + m[1].length);
        }
      }
      const lhsM = RETYPE_ASSIGN_LHS_RE.exec(r.code);
      if (lhsM && lhsM[1] === X) coveredIndices.add(0);
      const stepChk = RETYPE_STEP_RE.exec(r.code);
      if (stepChk && stepChk[1] === X) coveredIndices.add(0);
      if (r.code === returnVarStr) coveredIndices.add(7);
      if (coveredIndices.size !== n) { ok = false; break; }
    }
    if (!ok || !total || typeCount.size === 0) continue;
    if (reexecutable && decl == null) {
      // In reexecutable mode, only retype a uint64 parameter if it is unconditionally dereferenced
      // (no null-check guard and no return of X), so differential integer-signature tests stay intact.
      let hasZeroCmp = false;
      let isReturned = false;
      for (let ri = 0; ri < xRecs.length; ri++) {
        const r = xRecs[ri];
        if (r === decl) continue;
        if (r.code === returnVarStr) { isReturned = true; break; }
        if (r.code.includes('0') && (r.code.includes('==') || r.code.includes('!='))) {
          RETYPE_CMP_ZERO_RE.lastIndex = 0;
          for (const m of r.code.matchAll(RETYPE_CMP_ZERO_RE)) {
            if (m[2] === X) { hasZeroCmp = true; break; }
          }
          if (hasZeroCmp) break;
        }
      }
      if (hasZeroCmp || isReturned) continue;
    }
    let P = null;
    let best = -1;
    for (const [t, n] of typeCount) if (n > best) { P = t; best = n; }
    const emitP = reexecutable ? REEXEC_PTR_TYPE.get(P) : P;
    if (!emitP) continue;
    const size = BigInt(ELEM_SIZE.get(P));
    // a function that only ever returns this pointer (or 0) returns a pointer
    if (!returns) returns = recs.filter((r) => /^return\b/.test(r.code));
    const retPointer = !reexecutable && /^(?:uint64|uint64_t|unsigned __int64)$/.test(String(sig.ret)) && returns.length > 0
      && returns.every((r) => r.code === returnVarStr || r.code === 'return 0;');
    if (xRecs.some((r) => { const m = RETYPE_STEP_RE.exec(r.code); return m && m[1] === X && literalValue(m[3]) % size !== 0n; })) continue;
    for (let ri = 0; ri < xRecs.length; ri++) {
      const r = xRecs[ri];
      if (r === decl || !countIdent(r.code, X)) continue;
      let code = r.code;
      if (code.includes('*(')) {
        RETYPE_DEREF_OFF_RE.lastIndex = 0;
        code = code.replace(RETYPE_DEREF_OFF_RE, (all, _pre, t0, id, sign, lit) => {
          if (id !== X) return all;
          const t = elemType(t0);
          const ts = BigInt(ELEM_SIZE.get(t));
          const k = literalValue(lit);
          if (k % ts !== 0n) return `*(${t0} *)((char *)${X} ${sign} ${lit})`;
          const idx = k / ts;
          if (t === P) return sign === '-' ? `${X}[-${idx}]` : `${X}[${idx}]`;
          return `*((${t0} *)${X} ${sign} ${idx})`;
        });
        RETYPE_DEREF_BARE_RE.lastIndex = 0;
        code = code.replace(RETYPE_DEREF_BARE_RE, (all, _pre, t0, id) => {
          if (id !== X) return all;
          return elemType(t0) === P ? `*${X}` : `*(${t0} *)${X}`;
        });
      }
      const step = RETYPE_STEP_RE.exec(code);
      if (step && step[1] === X) {
        const k = literalValue(step[3]) / size;
        code = k === 1n ? `${step[2]}${step[2]}${X};` : `${X} ${step[2]}= ${k};`;
      }
      const asg = RETYPE_ASSIGN_FULL_RE.exec(code);
      if (asg && asg[1] === X) {
        let rhs = asg[2].trim();
        if (rhs !== '0' && !rhs.startsWith(`(${emitP} *)`)) {
          // only a cast of the whole value goes (`(unsigned __int64)buf | 8` keeps it)
          const whole = /^\((?:unsigned __int64|uint64|uint64_t|uintptr_t)\)\s*/.exec(rhs);
          if (whole && isUnaryExpr(rhs.slice(whole[0].length))) rhs = rhs.slice(whole[0].length);
          rhs = `(${emitP} *)${isUnaryExpr(rhs) ? rhs : `(${rhs})`}`;
        }
        code = `${X} = ${rhs};`;
      }
      if (retIsInt && !retPointer && code === returnVarStr) code = `return (${reexecutable ? 'uint64' : 'unsigned __int64'})${X};`;
      r.code = code;
    }
    if (retPointer) {
      sigRec.code = sigRec.code.replace(/^((?:(?:static|inline|extern)\s+)*)unsigned __int64 (?=[A-Za-z_])/, `$1${emitP} *`);
      sig.ret = `${emitP} *`;
    }
    if (decl) { decl.code = decl.code.replace(reexecutable ? /^(?:uint64|uint64_t) / : /^unsigned __int64 /, `${emitP} *`); decl.kind = 'decl'; }
    else {
      let replacedSigParam = false;
      RETYPE_SIG_PARAM_RE.lastIndex = 0;
      sigRec.code = sigRec.code.replace(RETYPE_SIG_PARAM_RE, (all, pre, id) => {
        if (replacedSigParam || id !== X) return all;
        replacedSigParam = true;
        return `${pre}${emitP} *${X}`;
      });
    }
    sig.params.set(X, `${emitP} *`);
    // recursive calls pass the same parameter slot: keep them type-correct
    const index = [...sig.params.keys()].indexOf(X);
    if (decl == null && index >= 0) {
      for (const r of recs) {
        let from = 0;
        for (;;) {
          const at = r.code.indexOf(`${sig.name}(`, from);
          if (at < 0) break;
          from = at + 1;
          if (at > 0 && /[A-Za-z0-9_]/.test(r.code[at - 1])) continue;
          const open = at + sig.name.length;
          const close = matchParen(r.code, open);
          if (close < 0) break;
          const args = splitTop(r.code.slice(open + 1, close), ',');
          if (index >= args.length) continue;
          const arg = args[index].trim();
          if (arg === '0' || arg === X || arg.startsWith(`(${emitP} *)`)) continue;
          args[index] = `${index ? ' ' : ''}(${emitP} *)${isUnaryExpr(arg) ? arg : `(${arg})`}`;
          r.code = r.code.slice(0, open + 1) + args.join(',') + r.code.slice(close);
        }
      }
    }
  }
}

/** True when a statement is a pure NOP with no observable effect. */
function isSafeNopStmt(r) {
  if (!r || r.blank || r.removed) return false;
  const code = r.code;
  if (code === '(void)0;') {
    if (!r.cmt) return true;
    const cm = r.cmt.trim();
    if (/^\/\/\s*(?:nop|hint|bti|pac)\b/i.test(cm)) return true;
    return false;
  }
  const litM = /^\(void\)0;\s*__hexlit(\d+)__$/.exec(code);
  if (litM) {
    const raw = (r.lits[Number(litM[1])] ?? '').trim();
    if (/^\/\*\s*(?:nop|hint|bti|pac)\b/i.test(raw)) return true;
    const insnM = /^\/\*\s*arm64 insn (0x[0-9A-Fa-f]+)\s*\*\/$/.exec(raw);
    if (insnM && ARM64_NOP_INSNS.has(`0x${insnM[1].slice(2).toUpperCase()}`)) return true;
    return false;
  }
  const vm = /^\(void\)\s*(.+);$/.exec(code);
  if (vm) {
    const inner = vm[1].trim();
    // Never drop memory reads (`*p`, `a[0]`, `p->x`): they may fault or be volatile loads.
    if (inner && isPureExpr(inner) && !/\bvolatile\b/.test(inner) && !/\[|->|(?:^|[(+\-*&|^~=,!?:\s])\*/.test(inner)) return true;
  }
  return false;
}

/** Removes self-assignments (`v = v;`), safe NOPs, and unreachable statements after terminators. */
function isStrictPureDceRhs(rhs) {
  const t = String(rhs ?? '').trim();
  if (!t || !isPureExpr(t) || /__atomic_|__sync_/.test(t)) return false;
  if (/[\/%\[\]]|->|\+\+|--/.test(t)) return false;
  if (/(?:^|[(+\-*&|^~=,!?:\s])\*/.test(t)) return false;
  // Reject any function call `ident(` except `sizeof(`
  const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(t)) !== null) {
    if (cm[1] !== 'sizeof') return false;
  }
  return true;
}

function isStraightLineDceStmt(r) {
  if (!r || r.removed || r.blank || r.kind === 'decl') return false;
  const c = r.code;
  if (!c || !c.endsWith(';') || c.indexOf(';') !== c.length - 1) return false;
  if (c.includes('{') || c.includes('}')) return false;
  if (LABEL_RE.test(c) || /^(?:case\b|default\s*:)/.test(c) || BRACELESS_HEAD_RE.test(c)) return false;
  if (/^(?:goto|break|continue|return|if|else|while|for|do|switch)\b/.test(c)) return false;
  return true;
}

function hasNonSizeofCallExpr(s) {
  const str = String(s ?? '');
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    if (m[1] !== 'sizeof') return true;
  }
  return false;
}

function extractMemCallRhs(rhs) {
  let t = String(rhs ?? '').trim();
  for (let guard = 0; guard < 6 && t.length > 0; guard++) {
    if (t.startsWith('(')) {
      const cl = matchParen(t, 0);
      if (cl < 0) return null;
      if (cl + 1 === t.length) {
        t = t.slice(1, cl).trim();
        continue;
      }
      const castInner = t.slice(1, cl).trim();
      if (castInner && (
        castInner === 'uintptr_t' || castInner === 'uint64' || castInner === 'uint64_t' ||
        castInner === 'int64_t' || castInner === 'size_t' || castInner.includes('*')
      )) {
        t = t.slice(cl + 1).trim();
        continue;
      }
    }
    break;
  }
  const mm = /^(?:memcpy|memmove|memset)\s*\(/.exec(t);
  if (!mm) return null;
  const openPos = t.indexOf('(');
  if (openPos < 0 || matchParen(t, openPos) !== t.length - 1) return null;
  return t;
}

function isU128DeclType(ty) {
  const t = String(ty ?? '').trim();
  return t === 'uint128' || t === 'unsigned __int128' || t === '__uint128_t' || t === '__int128';
}

function parseU128DerefExpr(expr) {
  const t = String(expr ?? '').trim();
  if (t.length < 12 || t[0] !== '*') return null;
  let p = 1;
  while (p < t.length && (t[p] === ' ' || t[p] === '\t')) p++;
  if (p >= t.length || t[p] !== '(') return null;
  const cl = matchParen(t, p);
  if (cl < 0) return null;
  let ty = t.slice(p + 1, cl).trim();
  if (/^const\s+/.test(ty)) ty = ty.replace(/^const\s+/, '').trim();
  if (!ty.endsWith('*')) return null;
  const baseTy = ty.slice(0, -1).trim();
  if (!isU128DeclType(baseTy)) return null;
  const ptr = t.slice(cl + 1).trim();
  return ptr || null;
}

function parseU128StoreStmt(code) {
  let t = String(code ?? '').trim();
  if (t.length < 16 || t[0] !== '*' || !t.endsWith(';')) return null;
  t = t.slice(0, -1).trim();
  let depth = 0;
  let eqPos = -1;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') { if (depth > 0) depth--; }
    else if (c === '=' && depth === 0) {
      if (i > 0 && '=!<>+-*/&|^'.includes(t[i - 1])) return null;
      if (i + 1 < t.length && t[i + 1] === '=') return null;
      eqPos = i;
      break;
    }
  }
  if (eqPos <= 0) return null;
  const lhs = t.slice(0, eqPos).trim();
  const rhs = t.slice(eqPos + 1).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) return null;
  const dstPtr = parseU128DerefExpr(lhs);
  if (!dstPtr) return null;
  return { lhsDeref: lhs, dstPtr, rhsIdent: rhs };
}

function eliminateStraightLineDeadLocalAssigns(rs, declSource, bodyIndent) {
  if (!Array.isArray(rs) || rs.length < 2) return false;
  const src = Array.isArray(declSource) ? declSource : rs;
  const localScalars = new Set();
  const u128Locals = new Set();
  const addrTakenSet = new Set();
  const minIndent = bodyIndent != null
    ? bodyIndent
    : src.reduce((m, r) => (!r || r.removed || r.blank ? m : Math.min(m, r.indent)), Infinity);

  for (let bi = 0; bi < src.length; bi++) {
    const r = src[bi];
    if (!r || r.removed || r.blank) continue;
    if (r.indent === minIndent && r.kind === 'decl') {
      if (!/\b(?:static|extern|volatile)\b/.test(r.code)) {
        const d = parseDecl(r.code);
        if (d && !d.isArray && d.name) {
          localScalars.add(d.name);
          if (isU128DeclType(d.type)) u128Locals.add(d.name);
        } else if (!r.code.includes('[') && !r.code.includes('*') && !r.code.includes('(')) {
          // Handle comma-separated scalar decls like `uint128 t5 = 0, t6 = 0;`
          let dc = r.code.trim();
          if (dc.length > 2 && dc.endsWith(';')) {
            dc = dc.slice(0, -1).trim();
            const um = /^(?:uint128|unsigned\s+__int128|__uint128_t)\s+(.+)$/.exec(dc);
            if (um) {
              for (const seg of um[1].split(',')) {
                const nm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(seg.trim());
                if (nm) {
                  localScalars.add(nm[1]);
                  u128Locals.add(nm[1]);
                }
              }
            }
          }
        }
      }
    }
    const c = r.code;
    for (let p = 0; p < c.length; p++) {
      if (c.charCodeAt(p) !== 38) continue; // '&'
      if (p + 1 < c.length && c.charCodeAt(p + 1) === 38) { p++; continue; }
      if (p > 0 && c.charCodeAt(p - 1) === 38) continue;
      let q = p + 1;
      while (q < c.length && (c[q] === ' ' || c[q] === '\t' || c[q] === '(')) q++;
      const im = /^[A-Za-z_][A-Za-z0-9_]*/.exec(c.slice(q));
      if (im) addrTakenSet.add(im[0]);
    }
  }
  if (localScalars.size === 0) return false;

  const isDeadAfterStraightLine = (fromIdx, varName, ind) => {
    for (let k = fromIdx + 1; k < rs.length; k++) {
      const n = rs[k];
      if (!n || n.removed || n.blank) continue;
      if (n.indent !== ind) return false;
      if (LABEL_RE.test(n.code) || /^(?:case\b|default\s*:)/.test(n.code) || BRACELESS_HEAD_RE.test(n.code)) return false;
      if (n.code.includes('{') || n.code.includes('}')) return false;
      if (/^return\b/.test(n.code)) return countIdent(n.code, varName) === 0;
      if (!isStraightLineDceStmt(n)) return false;
      const na = parseAssign(n.code);
      if (na && na.lhs === varName) return countIdent(na.rhs, varName) === 0;
      if (countIdent(n.code, varName) > 0) return false;
    }
    return ind === minIndent;
  };

  let changed = false;

  // Pass A (1:1 mirror of ida_style_opt.cpp): single-use `uint128` temp-copy folding
  // `t = *(uint128 *)src; ... *(uint128 *)dst = t;` -> `*(uint128 *)dst = *(uint128 *)src;`
  if (u128Locals.size > 0) {
    for (let i = 0; i + 1 < rs.length; i++) {
      const r = rs[i];
      if (!isStraightLineDceStmt(r)) continue;
      let prev = null;
      for (let pi = i - 1; pi >= 0; pi--) {
        if (rs[pi] && !rs[pi].removed && !rs[pi].blank) { prev = rs[pi]; break; }
      }
      if (prev && BRACELESS_HEAD_RE.test(prev.code)) continue;
      const afterLabel = prev && (LABEL_RE.test(prev.code) || /^(?:case\b|default\s*:)/.test(prev.code));
      if (afterLabel) {
        let next = null;
        for (let ni = i + 1; ni < rs.length; ni++) {
          if (rs[ni] && !rs[ni].removed && !rs[ni].blank) { next = rs[ni]; break; }
        }
        if (!next || next.code === '}') continue;
      }
      const asg = parseAssign(r.code);
      if (!asg || !u128Locals.has(asg.lhs) || addrTakenSet.has(asg.lhs)) continue;
      const srcPtr = parseU128DerefExpr(asg.rhs);
      if (!srcPtr) continue;
      const t = asg.lhs;
      if (countIdent(srcPtr, t) > 0 || hasNonSizeofCallExpr(srcPtr) ||
          srcPtr.includes('++') || srcPtr.includes('--') || srcPtr.includes('=')) {
        continue;
      }

      let storeIdx = -1;
      let storeLhsDeref = '';
      let ok = true;
      for (let k = i + 1; k < rs.length; k++) {
        const n = rs[k];
        if (!n || n.removed || n.blank) continue;
        if (n.indent !== r.indent || !isStraightLineDceStmt(n)) { ok = false; break; }
        const st = parseU128StoreStmt(n.code);
        if (st && st.rhsIdent === t) {
          if (countIdent(st.dstPtr, t) > 0) { ok = false; break; }
          storeIdx = k;
          storeLhsDeref = st.lhsDeref;
          break;
        }
        if (countIdent(n.code, t) > 0) { ok = false; break; }
        if (hasNonSizeofCallExpr(n.code)) { ok = false; break; }
        const ma = parseAssign(n.code);
        if (!ma) { ok = false; break; }
        const dummyPtr = parseU128DerefExpr(ma.rhs);
        const isIndepU128Load = Boolean(dummyPtr && !hasNonSizeofCallExpr(dummyPtr) &&
          !dummyPtr.includes('++') && !dummyPtr.includes('--'));
        if (!isStrictPureDceRhs(ma.rhs) && !isIndepU128Load) { ok = false; break; }
        if (countIdent(srcPtr, ma.lhs) > 0) { ok = false; break; }
      }
      if (!ok || storeIdx < 0) continue;
      if (!isDeadAfterStraightLine(storeIdx, t, r.indent)) continue;

      rs[storeIdx].code = `${storeLhsDeref} = ${asg.rhs.trim()};`;
      r.removed = true;
      changed = true;
    }
  }

  // Pass B (1:1 mirror of ida_style_opt.cpp): straight-line dead local assignment DCE & dead memcpy/memmove/memset return stripping
  for (let i = rs.length - 1; i >= 0; i--) {
    const r = rs[i];
    if (!isStraightLineDceStmt(r)) continue;
    const asg = parseAssign(r.code);
    if (!asg || !localScalars.has(asg.lhs) || addrTakenSet.has(asg.lhs)) continue;
    const v = asg.lhs;

    const isPure = isStrictPureDceRhs(asg.rhs);
    const memCall = !isPure ? extractMemCallRhs(asg.rhs) : null;
    if (!isPure && !memCall) continue;

    if (isPure) {
      let prev = null;
      for (let pi = i - 1; pi >= 0; pi--) {
        if (rs[pi] && !rs[pi].removed && !rs[pi].blank) { prev = rs[pi]; break; }
      }
      if (prev && BRACELESS_HEAD_RE.test(prev.code)) continue;
      const afterLabel = prev && (LABEL_RE.test(prev.code) || /^(?:case\b|default\s*:)/.test(prev.code));
      if (afterLabel) {
        let next = null;
        for (let ni = i + 1; ni < rs.length; ni++) {
          if (rs[ni] && !rs[ni].removed && !rs[ni].blank) { next = rs[ni]; break; }
        }
        if (!next || next.code === '}') continue;
      }
    }

    if (!isDeadAfterStraightLine(i, v, r.indent)) continue;

    if (isPure) {
      r.removed = true;
      changed = true;
    } else {
      const nc = `${memCall};`;
      if (nc !== r.code) {
        r.code = nc;
        changed = true;
      }
    }
  }
  return changed;
}

function eliminateDeadAndNops(rs, { stripVoid = false, body = null, bodyIndent = null } = {}) {
  let changed = false;
  const isTerm = (code) => /^(?:return\b|break\s*;|continue\s*;|goto\b)/.test(code);
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.removed || r.blank) continue;
    const prev = i > 0 ? rs[i - 1] : null;
    const afterBraceless = prev && !prev.removed && BRACELESS_HEAD_RE.test(prev.code);
    const afterLabel = prev && !prev.removed && (LABEL_RE.test(prev.code) || /^(?:case\b|default\s*:)/.test(prev.code));
    const next = i + 1 < rs.length ? rs[i + 1] : null;
    // `v = v;` self-assignment
    const asg = parseAssign(r.code);
    if (asg && asg.lhs === asg.rhs && !afterBraceless && !(afterLabel && (!next || next.code === '}'))) {
      r.removed = true;
      changed = true;
      continue;
    }
    // Safe NOP statement (`(void)0;`, `(void)(pure);`, ARM64 NOP/HINT/BTI/PAC)
    if (isSafeNopStmt(r) && !afterBraceless && !(afterLabel && (!next || next.code === '}'))) {
      r.removed = true;
      changed = true;
      continue;
    }
    // In non-reexecutable IDA view, strip redundant `(void)` casts on preserved statements:
    // `(void)0; /* arm64 insn ... */` -> `; /* arm64 insn ... */`
    // `(void)call(...);` -> `call(...);`, `(void)(*p + *p);` -> `*p + *p;`
    if (stripVoid && r.code.startsWith('(void)')) {
      const v0Lit = /^\(void\)0;\s*(__hexlit\d+__)$/.exec(r.code);
      if (v0Lit) {
        r.code = `; ${v0Lit[1]}`;
        changed = true;
        continue;
      }
      if (r.code === '(void)0;' && r.cmt) {
        r.code = ';';
        changed = true;
        continue;
      }
      const vm = /^\(void\)\s*(.+);$/.exec(r.code);
      if (vm) {
        let inner = vm[1].trim();
        while (inner.startsWith('(') && inner.endsWith(')') && matchParen(inner, 0) === inner.length - 1) {
          inner = inner.slice(1, -1).trim();
        }
        if (inner && !/^[{}]/.test(inner)) {
          r.code = `${inner};`;
          changed = true;
          continue;
        }
      }
    }
    // Unreachable statements immediately after an unconditional terminator at the same indent.
    // Skip if `r.code` itself closes an enclosing brace (e.g. `return 0; }`) or `prev` opened one.
    const braceDelta = (s) => {
      let d = 0;
      let q = 0;
      for (let k = 0; k < s.length; k++) {
        const ch = s.charCodeAt(k);
        if (q) {
          if (ch === 92 && k + 1 < s.length) { k++; continue; }
          if (ch === q) q = 0;
          continue;
        }
        if (ch === 34 || ch === 39) { q = ch; continue; }
        if (ch === 123) d++;
        else if (ch === 125) d--;
      }
      return d;
    };
    const closesEnclosing = braceDelta(r.code) < 0 || (prev && !prev.removed && braceDelta(prev.code) > 0);
    if (isTerm(r.code) && !afterBraceless && !closesEnclosing) {
      let j = i + 1;
      const dead = [];
      let hasJumpTarget = false;
      let depth = 0;
      let lastBalancedLen = 0;
      while (j < rs.length) {
        const n = rs[j];
        if (n.removed || n.blank) { j++; continue; }
        if (depth === 0) {
          if (n.indent < r.indent) break;
          if (n.indent === r.indent && (/^\}/.test(n.code) || LABEL_RE.test(n.code) || /^(?:case\b|default\s*:)/.test(n.code))) break;
        }
        if (LABEL_RE.test(n.code) || /^(?:case\b|default\s*:)/.test(n.code)) { hasJumpTarget = true; break; }
        let d = depth;
        let dippedBelowZero = false;
        for (let k = 0; k < n.code.length; k++) {
          const ch = n.code.charCodeAt(k);
          if (ch === 123) d++;
          else if (ch === 125) {
            d--;
            if (d < 0) { dippedBelowZero = true; break; }
          }
        }
        if (dippedBelowZero) break;
        depth = d;
        dead.push(n);
        if (depth === 0) lastBalancedLen = dead.length;
        j++;
      }
      if (lastBalancedLen > 0 && !hasJumpTarget) {
        for (let k = 0; k < lastBalancedLen; k++) dead[k].removed = true;
        changed = true;
      }
    }
  }
  if (eliminateStraightLineDeadLocalAssigns(rs, body, bodyIndent)) changed = true;
  return changed;
}

/** Drops redundant `else` after a terminating `if` branch (`if (c) { ... return ...; } else { ... }`). */
function dropElseAfterTerminator(recs, keepNotes = false) {
  let out = recs;
  const isTerm = (code) => /^(?:return\b|break\s*;|continue\s*;|goto\b)/.test(code);
  for (let guard = 0; guard < 64; guard++) {
    let hit = false;
    for (let i = 0; i < out.length; i++) {
      const r = out[i];
      if (r.blank || r.removed) continue;
      if (!/^\}\s*else\s*\{$/.test(r.code)) continue;
      const ind = r.indent;
      // Check that the preceding `if` / `else if` branch ends unconditionally at `ind + 1`
      let p = i - 1;
      while (p >= 0 && (out[p].blank || out[p].removed)) p--;
      if (p < 0 || out[p].indent !== ind + 1 || !isTerm(out[p].code)) continue;
      // Check that the statement before the terminator isn't a braceless control header
      let pp = p - 1;
      while (pp >= 0 && (out[pp].blank || out[pp].removed)) pp--;
      if (pp >= 0 && out[pp].indent === ind + 1 && BRACELESS_HEAD_RE.test(out[pp].code)) continue;
      // Ensure this `else` is attached to an `if` (or an `else if` chain where EVERY earlier branch terminates)
      let headIdx = p - 1;
      let chainOk = false;
      let curEnd = i;
      while (true) {
        let h = curEnd - 1;
        while (h >= 0 && (out[h].blank || out[h].removed || out[h].indent > ind)) h--;
        if (h < 0 || out[h].indent !== ind) break;
        if (/^if\s*\(/.test(out[h].code)) { chainOk = true; break; }
        if (/^\}\s*else\s+if\s*\(/.test(out[h].code)) {
          let prevTerm = h - 1;
          while (prevTerm >= 0 && (out[prevTerm].blank || out[prevTerm].removed)) prevTerm--;
          if (prevTerm < 0 || out[prevTerm].indent !== ind + 1 || !isTerm(out[prevTerm].code)) break;
          let prevHead = prevTerm - 1;
          while (prevHead >= 0 && (out[prevHead].blank || out[prevHead].removed)) prevHead--;
          if (prevHead >= 0 && out[prevHead].indent === ind + 1 && BRACELESS_HEAD_RE.test(out[prevHead].code)) break;
          curEnd = h;
          continue;
        }
        break;
      }
      void headIdx;
      if (!chainOk) continue;
      // Find the matching closing `}` of this `else {`
      let close = -1;
      for (let k = i + 1; k < out.length; k++) {
        if (out[k].blank || out[k].removed) continue;
        if (out[k].indent < ind) break;
        if (out[k].indent === ind && out[k].code === '}') { close = k; break; }
      }
      if (close < 0 || (keepNotes && (r.cmt || out[close].cmt))) continue;
      const mid = out.slice(i + 1, close).map((x) => ({ ...x, indent: Math.max(ind, x.indent - 1) }));
      const closeIf = { ...r, code: '}', cmt: '' };
      out = [...out.slice(0, i), closeIf, ...mid, ...out.slice(close + 1)];
      hit = true;
      break;
    }
    if (!hit) break;
  }
  return out;
}

/** Pushes trailing `return v;` into an exhaustive `if / else if / else` chain whose branches end in `v = expr;` or terminators. */
function foldIfElseReturn(recs, declRecs, keepNotes) {
  const isTerm = (code) => /^(?:return\b|break\s*;|continue\s*;|goto\b)/.test(code);
  let out = recs;
  const collectChain = (endIdx, ind) => {
    if (endIdx < 0 || out[endIdx].indent !== ind || out[endIdx].code !== '}') return null;
    const branches = [];
    let closeIdx = endIdx;
    let sawElse = false;
    while (closeIdx >= 0) {
      let openIdx = closeIdx - 1;
      while (openIdx >= 0 && (out[openIdx].blank || out[openIdx].removed || out[openIdx].indent > ind)) openIdx--;
      if (openIdx < 0 || out[openIdx].indent !== ind) return null;
      const h = out[openIdx].code;
      if (/^\}\s*else\s*\{$/.test(h)) {
        if (branches.length !== 0) return null;
        sawElse = true;
        branches.push([openIdx, closeIdx]);
        closeIdx = openIdx;
      } else if (/^\}\s*else\s+if\s*\(.*\)\s*\{$/.test(h)) {
        if (!sawElse) return null;
        branches.push([openIdx, closeIdx]);
        closeIdx = openIdx;
      } else if (/^if\s*\(.*\)\s*\{$/.test(h)) {
        if (!sawElse) return null;
        branches.push([openIdx, closeIdx]);
        break;
      } else {
        return null;
      }
    }
    return sawElse && branches.length >= 2 ? branches : null;
  };
  const collectBranchRewrites = (bStart, bEnd, ind, v, rewrites, depth = 0) => {
    let lastIdx = -1;
    for (let k = bStart + 1; k < bEnd; k++) {
      if (out[k].blank || out[k].removed) continue;
      if (LABEL_RE.test(out[k].code)) return false;
      lastIdx = k;
    }
    if (lastIdx < 0 || out[lastIdx].indent !== ind + 1) return false;
    const last = out[lastIdx];
    if (isTerm(last.code)) return true;
    if (last.code === '}' && depth < 6) {
      const inner = collectChain(lastIdx, ind + 1);
      if (!inner) return false;
      const firstOpen = inner[inner.length - 1][0];
      if (firstOpen <= bStart) return false;
      for (const [ibStart, ibEnd] of inner) {
        if (!collectBranchRewrites(ibStart, ibEnd, ind + 1, v, rewrites, depth + 1)) return false;
      }
      return true;
    }
    let prevInBranch = lastIdx - 1;
    while (prevInBranch > bStart && (out[prevInBranch].blank || out[prevInBranch].removed)) prevInBranch--;
    if (prevInBranch > bStart && out[prevInBranch].indent === ind + 1 && BRACELESS_HEAD_RE.test(out[prevInBranch].code)) {
      return false;
    }
    const a = parseAssign(last.code);
    if (!a || a.lhs !== v || splitTop(a.rhs, ',').length !== 1) return false;
    rewrites.push({ rec: last, rhs: a.rhs });
    return true;
  };
  for (let guard = 0; guard < 32; guard++) {
    let hit = false;
    for (let i = 1; i < out.length; i++) {
      const ret = out[i];
      if (ret.blank || ret.removed) continue;
      const rm = /^return\s+([A-Za-z_][A-Za-z0-9_]*);$/.exec(ret.code);
      if (!rm) continue;
      const v = rm[1];
      const ind = ret.indent;
      let prevIdx = i - 1;
      while (prevIdx >= 0 && (out[prevIdx].blank || out[prevIdx].removed)) prevIdx--;
      const branches = collectChain(prevIdx, ind);
      if (!branches) continue;
      let valid = true;
      const rewrites = [];
      for (const [bStart, bEnd] of branches) {
        if (!collectBranchRewrites(bStart, bEnd, ind, v, rewrites, 0)) { valid = false; break; }
      }
      if (!valid || !rewrites.length) continue;
      if (keepNotes && ret.cmt && rewrites.some((rw) => rw.rec.lits?.length)) continue;
      for (const rw of rewrites) {
        rw.rec.code = `return ${rw.rhs};`;
        if (ret.lits.length) rw.rec.lits = [...rw.rec.lits, ...ret.lits];
      }
      ret.removed = true;
      const stillUsed = out.some((x) => !x.blank && !x.removed && !declRecs.has(x) && countIdent(x.code, v) > 0);
      if (!stillUsed) {
        for (const x of out) {
          if (x.blank || x.removed || !declRecs.has(x)) continue;
          const d = parseDecl(x.code);
          if (d && d.name === v && (d.init == null || isPureExpr(d.init))) { x.removed = true; break; }
        }
      }
      out = out.filter((x) => !x.removed);
      hit = true;
      break;
    }
    if (!hit) break;
  }
  return out;
}

/** Simplifies `if (c) return a; return b;` -> `return c ? a : b;` for short pure expressions. */
function foldIfReturnReturn(recs) {
  const out = [];
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (i + 2 < recs.length && !r.blank && !r.cmt) {
      const mIf = /^if\s*\((.+)\)$/.exec(r.code);
      const r1 = recs[i + 1];
      const r2 = recs[i + 2];
      if (mIf && r1 && r2 && !r1.blank && !r2.blank && !r1.cmt && !r2.cmt
        && r1.indent === r.indent + 1 && r2.indent === r.indent) {
        const m1 = /^return\s+(.+);$/.exec(r1.code);
        const m2 = /^return\s+(.+);$/.exec(r2.code);
        if (m1 && m2) {
          const c = mIf[1].trim();
          const a = m1[1].trim();
          const b = m2[1].trim();
          const prev = out.length ? out[out.length - 1] : null;
          const afterElseOrCase = prev && (/^(?:else\b|case\b|default\s*:)/.test(prev.code) || BRACELESS_HEAD_RE.test(prev.code));
          if (!afterElseOrCase && !c.includes('?') && !a.includes('?') && !b.includes('?')
            && isPureExpr(a) && isPureExpr(b) && !/\*\s*\(|\[|->/.test(a) && !/\*\s*\(|\[|->/.test(b)) {
            const merged = { ...r };
            const yes = importLiteralText(merged, r1, a);
            const no = importLiteralText(merged, r2, b);
            const combined = `return ${c} ? ${yes} : ${no};`;
            if (combined.length <= 72) {
              out.push({ ...merged, code: combined });
              i += 2;
              continue;
            }
          }
        }
      }
    }
    out.push(r);
  }
  return out;
}

function safeStringAt(stringAt, raw) {
  if (typeof stringAt !== 'function' || raw == null) return null;
  try {
    const direct = stringAt(raw);
    if (direct != null) return direct;
  } catch { /* retry normalized */ }
  const cleaned = String(raw).trim().replace(/^&\s*global_/, '0x').replace(/^global_/, '0x').replace(/[uUlL]+$/, '');
  if (cleaned === raw) return null;
  try {
    return stringAt(cleaned);
  } catch {
    return null;
  }
}

const STYLE_CHAR_CAST_RE = /\((?:const\s+)?char\s*\*\)\s*(?:\((?:uintptr_t|intptr_t|unsigned\s+__int64|__int64|uint64_t|uint64)\)\s*)?(?:(0[xX][0-9A-Fa-f]+[uUlL]*|&?\s*global_[0-9A-Fa-f]+)\b|\(\s*(0[xX][0-9A-Fa-f]+[uUlL]*|&?\s*global_[0-9A-Fa-f]+)\s*\))/g;
const STYLE_CALL_ARG_ADDR_RE = /^\s*(?:\((?:(?:const\s+)?(?:char|void|unsigned\s+__int8|uint8_t|_BYTE)\s*\*|unsigned\s+__int64|__int64|uintptr_t|intptr_t|uint64_t|uint64)\)\s*){0,2}(?:(&?\s*global_[0-9A-Fa-f]+|0[xX][0-9A-Fa-f]{3,}[uUlL]*)|\(\s*(&?\s*global_[0-9A-Fa-f]+|0[xX][0-9A-Fa-f]{3,}[uUlL]*)\s*\))\s*$/;

function applyStringAtToBody(out, options) {
  for (const r of out) {
    if (r.blank) continue;
    const notText = new Set();
    r.code = r.code.replace(STYLE_CHAR_CAST_RE, (all, lit1, lit2) => {
      const lit = lit1 ?? lit2;
      const text = safeStringAt(options.stringAt, lit);
      if (text == null) return all;
      r.lits = [...r.lits, cStringLiteral(text)];
      return `__hexlit${r.lits.length - 1}__`;
    });
    if (r.code.includes('(')) {
      const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
      let cm;
      while ((cm = callRe.exec(r.code)) !== null) {
        const name = cm[1];
        if (KEYWORDS.has(name) || TYPE_WORDS.has(name)) continue;
        const open = cm.index + cm[0].length - 1;
        const close = matchParen(r.code, open);
        if (close < 0) continue;
        const args = splitTop(r.code.slice(open + 1, close), ',');
        let touched = false;
        const known = knownCallSignature(name);
        const paramTypes = known && Array.isArray(known.paramTypes) ? known.paramTypes : null;
        const next = args.map((arg, k) => {
          if (paramTypes && k < paramTypes.length && paramTypes[k] && paramTypes[k] !== 'ptr') {
            notText.add(arg.trim());
            for (const hm of arg.matchAll(/\b(0[xX][0-9A-Fa-f]+[uUlL]*)\b/g)) notText.add(hm[1]);
            return arg;
          }
          const am = STYLE_CALL_ARG_ADDR_RE.exec(arg);
          const lit = am ? (am[1] ?? am[2]) : null;
          const text = lit ? safeStringAt(options.stringAt, lit) : null;
          if (text == null) return arg;
          touched = true;
          r.lits = [...r.lits, cStringLiteral(text)];
          return `${/^\s/.test(arg) ? ' ' : ''}__hexlit${r.lits.length - 1}__`;
        });
        if (touched) {
          r.code = r.code.slice(0, open + 1) + next.join(',') + r.code.slice(close);
          callRe.lastIndex = open + 1;
        }
      }
    }
    if (!r.cmt) {
      for (const m of r.code.matchAll(/\b(0[xX][0-9A-Fa-f]{3,}[uUlL]*)\b|&\s*(global_[0-9A-Fa-f]+)\b/g)) {
        if (m[1] && notText.has(m[1])) continue;
        const text = safeStringAt(options.stringAt, m[1] ?? m[2]);
        if (text != null) { r.cmt = `// ${cStringLiteral(text)}`; break; }
      }
    }
  }
}

const STACK_SLOT_BYTES = new Map([
  ['uint8_t', 1], ['int8_t', 1], ['char', 1], ['unsigned char', 1], ['signed char', 1],
  ['uint16_t', 2], ['int16_t', 2], ['short', 2], ['unsigned short', 2],
  ['uint32_t', 4], ['int32_t', 4], ['int', 4], ['unsigned int', 4], ['float', 4],
  ['uint64_t', 8], ['int64_t', 8], ['uint64', 8], ['double', 8],
  ['uint128', 16], ['unsigned __int128', 16],
]);

/**
 * Demote stack-slot locals (`local_sp_<HEX> = 0;`) that are only read and whose
 * byte range overlaps a raw `sp` memory store (e.g. `*(uint128 *)(uintptr_t)sp = q0;`).
 * Prevents stale-zero reads when wide/vector stores write into the same stack frame.
 */
function demoteAliasedStackSlots(body, bodyIndent) {
  let hasFrame = false;
  let hasSp = false;
  const slots = [];
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (r.blank || r.removed) continue;
    if (r.code.includes('__hex_stack_frame')) hasFrame = true;
    if (/^uint64\s+sp\s*=/.test(r.code)) hasSp = true;
    if (r.indent !== bodyIndent) continue;
    const m = /^((?:unsigned\s+|signed\s+)?[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+)?)\s+(local_sp_([0-9A-Fa-f]+))\s*=\s*0\s*;$/.exec(r.code);
    if (!m) continue;
    const size = STACK_SLOT_BYTES.get(m[1].trim());
    if (!size) continue;
    slots.push({ type: m[1].trim(), name: m[2], offset: parseInt(m[3], 16), size, declIdx: i });
  }
  if (!hasFrame || !hasSp || !slots.length) return body;

  const stores = [];
  const spMods = [];
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (r.blank || r.removed) continue;
    if (/^sp\s*(?:=|\+=|-=)/.test(r.code) && !/^uint64\s+sp\s*=/.test(r.code)) {
      spMods.push(i);
    }
    const sm0 = /^\*\(\s*((?:unsigned\s+|signed\s+)?[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+)?)\s*\*\s*\)\s*\(?\s*(?:\(\s*uintptr_t\s*\)\s*)?\(?\s*sp\s*\)?\s*\)?\s*=/.exec(r.code);
    if (sm0) {
      const sz = STACK_SLOT_BYTES.get(sm0[1].trim());
      if (sz) stores.push({ idx: i, offset: 0, size: sz });
      continue;
    }
    const smOff = /^\*\(\s*((?:unsigned\s+|signed\s+)?[A-Za-z_][A-Za-z0-9_]*(?:\s+__int\d+)?)\s*\*\s*\)\s*\(\s*(?:\(\s*uintptr_t\s*\)\s*)?\(?\s*sp\s*\)?\s*\+\s*(0[xX][0-9A-Fa-f]+|\d+)\s*\)\s*=/.exec(r.code);
    if (smOff) {
      const sz = STACK_SLOT_BYTES.get(smOff[1].trim());
      const off = Number(smOff[2]);
      if (sz && Number.isSafeInteger(off)) stores.push({ idx: i, offset: off, size: sz });
    }
  }
  if (!stores.length) return body;

  let changed = false;
  for (const slot of slots) {
    const overlapping = stores.filter(
      (st) => st.offset < slot.offset + slot.size && slot.offset < st.offset + st.size,
    );
    if (!overlapping.length) continue;
    const firstStoreIdx = overlapping[0].idx;
    let written = false;
    let firstUseIdx = -1;
    let lastUseIdx = -1;
    for (let i = 0; i < body.length; i++) {
      if (i === slot.declIdx) continue;
      const r = body[i];
      if (r.blank || r.removed) continue;
      if (countIdent(r.code, slot.name) === 0) continue;
      if (writesAnywhere(r.code, slot.name)) { written = true; break; }
      if (firstUseIdx < 0) firstUseIdx = i;
      lastUseIdx = i;
    }
    if (written || firstUseIdx < 0 || firstUseIdx <= firstStoreIdx) continue;
    // Ensure `sp` is not adjusted between the overlapping store and the last read of the slot.
    if (spMods.some((mi) => mi > firstStoreIdx && mi < lastUseIdx)) continue;

    const deref = slot.offset === 0
      ? `*(${slot.type} *)(uintptr_t)sp`
      : `*(${slot.type} *)((uintptr_t)sp + ${slot.offset})`;
    const replMap = new Map([[slot.name, deref]]);
    body[slot.declIdx].removed = true;
    for (let i = 0; i < body.length; i++) {
      if (i === slot.declIdx) continue;
      const r = body[i];
      if (r.blank || r.removed || countIdent(r.code, slot.name) === 0) continue;
      r.code = replaceIdents(r.code, replMap);
    }
    changed = true;
  }
  return changed ? body.filter((r) => !r.removed) : body;
}

/**
 * Restructure guarded post-decrement countdown loops into canonical `for` loops:
 *   if ((int32_t)x < G) return r;
 *   v = x + C;
 *   while (1) { ... v -= S; if ((int32_t)v < B) return r; }
 * or:
 *   do { ... v -= S; } while ((int32_t)v >= B);
 * when `C > 0`, `S > 0`, and `B <= G + C`, into:
 *   for (v = x + C; (int32_t)v >= B; v -= S) { ... }
 */
function structureGuardedCountdownLoops(out) {
  const parseDec = (code, v) => {
    const m1 = new RegExp(`^${v}\\s*-=\\s*(\\d+)\\s*;$`).exec(code);
    if (m1) return Number(m1[1]);
    const m2 = new RegExp(`^${v}\\s*=\\s*\\(?\\s*${v}\\s*-\\s*(\\d+)\\s*\\)?\\s*;$`).exec(code);
    if (m2) return Number(m2[1]);
    return null;
  };
  const parseTy = (t) => (!t || /\bvolatile\b/.test(t)) ? null : { signed: !/\b(?:unsigned|uint\d+_t|uint64|size_t|uintptr_t)\b/.test(t), bits: /\b(?:int64_t|uint64_t|uint64|int64|size_t|ssize_t|uintptr_t|intptr_t|long)\b/.test(t) ? 64 : /\b(?:int16_t|uint16_t|short)\b/.test(t) ? 16 : /\b(?:int8_t|uint8_t|char)\b/.test(t) ? 8 : 32 };
  const fnTypesAt = (idx) => {
    const map = new Map(); let sIdx = idx, eIdx = out.length;
    while (sIdx > 0 && !(out[sIdx].indent === 0 && out[sIdx].code === '{')) sIdx--;
    for (let k = idx + 1; k < out.length; k++) if (out[k].indent === 0 && out[k].code === '}') { eIdx = k; break; }
    for (let k = Math.max(0, sIdx - 3); k < sIdx; k++) { const pm = /\(([^)]*)\)/.exec(out[k].code); if (pm) for (const a of pm[1].split(',')) { const am = /^\s*(.+?)\b([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(a.trim()); const ti = am && !am[1].includes('*') ? parseTy(am[1]) : null; if (ti) map.set(am[2], ti); } }
    for (let k = sIdx + 1; k < idx; k++) { const dm = out[k].indent === 1 && !out[k].blank && !out[k].removed ? /^([A-Za-z_][A-Za-z0-9_\s]+?)\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*=\s*[^,;]+)?(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*=\s*[^,;]+)?)*)\s*;/.exec(out[k].code) : null; const ti = dm && !dm[1].includes('*') ? parseTy(dm[1]) : null; if (ti) for (const part of dm[2].split(',')) { const nm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part); if (nm) map.set(nm[1], ti); } }
    return { map, sIdx, eIdx };
  };

  for (let w = 3; w < out.length; w++) {
    const head = out[w];
    if (head.blank || head.removed) continue;
    const isWhile1 = /^while\s*\(\s*1\s*\)\s*\{$/.test(head.code);
    const isDo = head.code === 'do {';
    const isAllmanDo = head.code === 'do' && w + 1 < out.length && out[w + 1].indent === head.indent && out[w + 1].code === '{';
    if (!isWhile1 && !isDo && !isAllmanDo) continue;
    const ind = head.indent, loopBodyStart = isAllmanDo ? w + 2 : w + 1;
    let cl = -1, whileRecIdx = -1;
    for (let k = loopBodyStart; k < out.length; k++) {
      if (out[k].blank || out[k].removed) continue;
      if (out[k].indent < ind) break;
      if (out[k].indent !== ind) continue;
      if (isWhile1 && out[k].code === '}') { cl = k; break; }
      if (isDo && /^\}\s*while\s*\(/.test(out[k].code)) { cl = k; whileRecIdx = k; break; }
      if (isAllmanDo && out[k].code === '}' && k + 1 < out.length && out[k + 1].indent === ind && /^while\s*\(/.test(out[k + 1].code)) { cl = k; whileRecIdx = k + 1; break; }
    }
    if (cl < 0) continue;

    const initRec = out[w - 1];
    if (!initRec || initRec.blank || initRec.removed || initRec.indent !== ind) continue;
    const initM = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+);$/.exec(initRec.code);
    if (!initM) continue;
    const V = initM[1], initRaw = initM[2].trim();
    let initClean = initRaw; while (initClean.startsWith('(') && initClean.endsWith(')') && matchParen(initClean, 0) === initClean.length - 1) initClean = initClean.slice(1, -1).trim();
    const addM = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*\+\s*(\d+))?$/.exec(initClean);
    if (!addM || (addM[2] !== undefined && !(Number(addM[2]) > 0))) continue;
    const X = addM[1], C = addM[2] ? Number(addM[2]) : 0, guardRet = out[w - 2], guardIf = out[w - 3];
    if (!guardIf || !guardRet || guardIf.blank || guardRet.blank || guardIf.indent !== ind || guardRet.indent !== ind + 1 || !/^return\b/.test(guardRet.code)) continue;
    const guardM = /^if\s*\(\s*(?:\(\s*(?:int32_t|int)\s*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(<|<=)\s*(-?\d+)\s*\)$/.exec(guardIf.code);
    if (!guardM || guardM[1] !== X) continue;
    const G = guardM[2] === '<' ? Number(guardM[3]) : Number(guardM[3]) + 1;
    let step = null, castPrefix = '', B = null, boundLiteral = null, innerEnd = -1, exitRetRec = null;
    if (isWhile1) {
      if (cl - w < 4) continue;
      const decRec = out[cl - 3], exitIfRec = out[cl - 2], retRec = out[cl - 1];
      if (decRec.indent !== ind + 1 || exitIfRec.indent !== ind + 1 || retRec.indent !== ind + 2 || !/^return\b/.test(retRec.code)) continue;
      step = parseDec(decRec.code, V); if (!(step > 0)) continue;
      const exitM = new RegExp(`^if\\s*\\(\\s*(\\(\\s*(?:int32_t|int)\\s*\\)\\s*)?${V}\\s*(<|<=)\\s*(-?\\d+)\\s*\\)$`).exec(exitIfRec.code);
      if (!exitM) continue;
      castPrefix = exitM[1] ? exitM[1].replace(/\s+/g, '') : '';
      boundLiteral = Number(exitM[3]); B = exitM[2] === '<' ? boundLiteral : boundLiteral + 1;
      innerEnd = cl - 3; exitRetRec = retRec;
    } else {
      if (cl - loopBodyStart < 1) continue;
      const decRec = out[cl - 1]; if (decRec.indent !== ind + 1) continue;
      step = parseDec(decRec.code, V); if (!(step > 0)) continue;
      const whileM = new RegExp(`^${isAllmanDo ? '' : '\\}\\s*'}while\\s*\\(\\s*(\\(\\s*(?:int32_t|int)\\s*\\)\\s*)?${V}\\s*(>=|>)\\s*(-?\\d+)\\s*\\);$`).exec(out[whileRecIdx].code);
      if (!whileM) continue;
      castPrefix = whileM[1] ? whileM[1].replace(/\s+/g, '') : '';
      boundLiteral = Number(whileM[3]); B = whileM[2] === '>=' ? boundLiteral : boundLiteral + 1;
      innerEnd = cl - 1;
    }

    if (B == null || B > G + C) continue;
    const { map: tyMap, sIdx, eIdx } = fnTypesAt(w), tx = tyMap.get(X), tv = tyMap.get(V), gCast = /\(\s*(?:int32_t|int)\s*\)/.test(guardIf.code);
    if (!tx || !tv || tx.signed !== tv.signed || tx.bits !== tv.bits || (C > 0 && !tx.signed) || (gCast || tx.signed) !== (Boolean(castPrefix) || tv.signed) || (gCast ? 32 : tx.bits) !== (castPrefix ? 32 : tv.bits)) continue;
    // C's unsigned conversion makes > -1 inequivalent to >= 0.
    const guardLiteral = Number(guardM[3]); if (![guardLiteral, boundLiteral, G, B, C, step].every(Number.isSafeInteger)) continue;
    const effectiveUnsigned = !castPrefix && !tv.signed && tv.bits >= 32;
    if (effectiveUnsigned && (guardLiteral < 0 || boundLiteral < 0 || [guardLiteral, boundLiteral, G, B].some((n) => n > 0x7fffffff))) continue;
    const addrRe = new RegExp(`&\\s*${V}\\b`); let safe = true;
    for (let k = sIdx; k < eIdx && safe; k++) if (!out[k].removed && addrRe.test(out[k].code)) safe = false;
    for (let k = loopBodyStart; k < innerEnd && safe; k++) { const r = out[k]; if (!r.blank && !r.removed && (/\b(?:continue|break|goto)\b/.test(r.code) || writesAnywhere(r.code, V))) safe = false; }
    if (!safe) continue;
    initRec.removed = true;
    const forHeader = /^if\s*\(\s/.test(guardIf.code) ? `for ( ${V} = ${initRaw}; ${castPrefix}${V} >= ${B}; ${V} -= ${step} )` : `for (${V} = ${initRaw}; ${castPrefix}${V} >= ${B}; ${V} -= ${step})`;
    if (isAllmanDo) {
      head.code = forHeader; out[cl - 1].removed = true; out[whileRecIdx].removed = true; w = whileRecIdx;
    } else {
      head.code = `${forHeader} {`;
      if (isWhile1) { out[cl - 3].removed = true; out[cl - 2].removed = true; out[cl - 1].removed = true; out.splice(cl + 1, 0, { ...exitRetRec, indent: ind, removed: false }); }
      else { out[cl - 1].removed = true; out[cl].code = '}'; }
      w = cl;
    }
  }
  return out.filter((r) => !r.removed);
}

/**
 * Reconcile helper definitions whose header was mistakenly overwritten with the
 * target function's signature when a translation unit contains `static` helpers
 * ahead of the main function. Restores the helper's name/types from the matching
 * unmatched `static` forward declaration while keeping body-referenced parameter names.
 */
function repairClobberedHelperSignatures(lines, chunks, sigs, recsAll, target) {
  if (chunks.length <= 1 || target <= 0 || !sigs[target]) return null;
  const targetSig = parseSignature(sigs[target].code);
  if (!targetSig?.name) return null;
  const targetName = targetSig.name;

  const definedNames = new Set();
  const clobberedChunks = [];
  for (let c = 0; c < chunks.length; c++) {
    if (!sigs[c]) continue;
    const ps = parseSignature(sigs[c].code);
    if (!ps?.name) continue;
    definedNames.add(ps.name);
    if (c < target && ps.name === targetName) clobberedChunks.push(c);
  }
  if (!clobberedChunks.length) return null;

  const targetText = lines.slice(chunks[target][0], chunks[target][1]).map(lineText).join('\n');
  const unmatchedDecls = [];
  const fwdRe = /^\s*(static\s+[^;()]+?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^;()]*)\)\s*;\s*$/;
  for (let i = 0; i < chunks[target][0]; i++) {
    const t = lineText(lines[i]);
    const m = fwdRe.exec(t);
    if (!m) continue;
    const name = m[2];
    if (definedNames.has(name)) continue;
    if (!new RegExp(`\\b${name}\\s*\\(`).test(targetText)) continue;
    unmatchedDecls.push({ retPrefix: m[1].trim(), name, paramsRaw: m[3].trim() });
  }
  if (!unmatchedDecls.length) return null;

  const updated = lines.slice();
  let changed = false;
  for (let k = 0; k < clobberedChunks.length && k < unmatchedDecls.length; k++) {
    const c = clobberedChunks[k];
    const decl = unmatchedDecls[k];
    const [from, to] = chunks[c];
    const rel = findSignature(recsAll.slice(from, to));
    if (rel < 0) continue;
    const absIdx = from + rel;
    const clobSig = parseSignature(sigs[c].code);
    const clobParamNames = clobSig ? [...clobSig.params.keys()] : [];
    const chunkBodyText = lines.slice(absIdx + 1, to).map(lineText).join('\n');

    let rebuiltParams = 'void';
    if (decl.paramsRaw && decl.paramsRaw !== 'void') {
      const declParts = splitTop(decl.paramsRaw, ',').map((s) => s.trim()).filter(Boolean);
      const outParams = declParts.map((part, idx) => {
        const pm = /^(.*?)([A-Za-z_][A-Za-z0-9_]*)$/.exec(part);
        const pType = pm ? pm[1].trim() : part;
        const origName = pm ? pm[2] : `a${idx + 1}`;
        const candName = idx < clobParamNames.length ? clobParamNames[idx] : null;
        const useName = candName && new RegExp(`\\b${candName}\\b`).test(chunkBodyText)
          ? candName
          : origName;
        return pType.endsWith('*') ? `${pType}${useName}` : `${pType} ${useName}`;
      });
      rebuiltParams = outParams.join(', ');
    }

    const newSig = `${decl.retPrefix} ${decl.name}(${rebuiltParams})`;
    const origLine = updated[absIdx];
    updated[absIdx] = (origLine !== null && typeof origLine === 'object')
      ? { ...origLine, text: newSig }
      : newSig;
    changed = true;
  }
  return changed ? updated : null;
}


const W7_INT64_TYPES = new Set([
  'uint64', 'uint64_t', 'int64', 'int64_t',
  'unsigned __int64', '__int64',
  'uintptr_t', 'intptr_t', 'size_t', 'ssize_t',
  'long', 'unsigned long', 'signed long',
  'long long', 'unsigned long long', 'signed long long',
]);

const W7_ANY_INT_TYPES = new Set([
  ...W7_INT64_TYPES,
  'int', 'unsigned int', 'signed int',
  'int32_t', 'uint32_t', 'int32', 'uint32', '__int32', 'unsigned __int32', '_DWORD',
  'short', 'unsigned short', 'signed short',
  'int16_t', 'uint16_t', 'int16', 'uint16', '__int16', 'unsigned __int16', '_WORD',
  'char', 'unsigned char', 'signed char',
  'int8_t', 'uint8_t', 'int8', 'uint8', '__int8', 'unsigned __int8', '_BYTE',
  'bool', '_Bool', 'ptrdiff_t',
]);

function isW7VoidPtrType(ty) {
  const t = String(ty ?? '').trim();
  if (!t || t.includes('(')) return false;
  const starIdx = t.indexOf('*');
  if (starIdx < 0) return false;
  let stars = 0;
  for (let k = starIdx; k < t.length; k++) if (t[k] === '*') stars++;
  if (stars !== 1) return false;
  let base = t.slice(0, starIdx).trim();
  while (/^(?:const|volatile|restrict)\b/.test(base)) {
    base = base.replace(/^(?:const|volatile|restrict)\b/, '').trim();
  }
  return base === 'void';
}

function isW7NonFnPtrType(ty) {
  const t = String(ty ?? '').trim();
  return t.length > 1 && !t.includes('(') && t.includes('*');
}

function hasW7PostfixAfter(s, pos) {
  let p = pos;
  while (p < s.length && /\s/.test(s[p])) p++;
  if (p >= s.length) return false;
  const c = s[p];
  if (c === '[' || c === '.' || c === '(') return true;
  if (c === '-' && s[p + 1] === '>') return true;
  return false;
}

function isW7ZeroIntLitPrefix(after) {
  const m = /^(?:0[xX]0+|0)[uUlL]*/.exec(after);
  if (!m) return false;
  const nx = after[m[0].length];
  if (nx && (/[A-Za-z0-9_.]/.test(nx))) return false;
  return true;
}

function isW7PlainIntLitExact(s) {
  return /^[+-]?\s*(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(String(s ?? '').trim());
}

function isSafeUintptrStripOperand(after, postTypes) {
  if (!after) return false;
  // 1. Literal zero
  if (isW7ZeroIntLitPrefix(after)) return true;
  // 2. Address-of plain identifier: &ident (no postfix)
  if (after[0] === '&' && after[1] !== '&') {
    const m = /^&\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(after);
    if (m && !hasW7PostfixAfter(after, m[0].length)) return true;
    return false;
  }
  // 3. Plain identifier in postTypes (64-bit int or ptr), no postfix, not global_ byte macro
  const idM = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(after);
  if (idM) {
    if (hasW7PostfixAfter(after, idM[0].length)) return false;
    const id = idM[1];
    if (id.startsWith('global_')) return false;
    const ty = postTypes.get(id);
    if (!ty) return false;
    const tr = ty.trim();
    return W7_INT64_TYPES.has(tr) || isW7NonFnPtrType(tr);
  }
  // 4. Parenthesized additive (lhs + rhs) / (lhs - rhs)
  if (after[0] === '(') {
    const acl = matchParen(after, 0);
    if (acl <= 1) return false;
    if (hasW7PostfixAfter(after, acl + 1)) return false;
    const inner = after.slice(1, acl).trim();
    if (!inner) return false;
    // 4a. Parenthesized single identifier `(ident)` in postTypes (64-bit int or non-fn ptr)
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && !inner.startsWith('global_')) {
      const ty = postTypes.get(inner);
      if (!ty) return false;
      const tr = ty.trim();
      return W7_INT64_TYPES.has(tr) || isW7NonFnPtrType(tr);
    }
    let depth = 0;
    let opPos = -1;
    for (let k = 0; k < inner.length; k++) {
      const c = inner[k];
      if (c === '(' || c === '[') depth++;
      else if ((c === ')' || c === ']') && depth > 0) depth--;
      else if (depth === 0 && (c === '+' || c === '-') && k > 0) {
        const nx = inner[k + 1];
        if (nx === c || nx === '=' || (c === '-' && nx === '>')) { k++; continue; }
        if (opPos >= 0) return false;
        opPos = k;
      }
    }
    if (opPos <= 0) return false;
    const lhs = inner.slice(0, opPos).trim();
    const rhs = inner.slice(opPos + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs) || lhs.startsWith('global_')) return false;
    const lty = postTypes.get(lhs);
    if (!lty) return false;
    const ltr = lty.trim();
    const lhsOk = W7_INT64_TYPES.has(ltr) || (isW7NonFnPtrType(ltr) && !isW7VoidPtrType(ltr));
    if (!lhsOk) return false;
    if (isW7PlainIntLitExact(rhs)) return true;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs) && !rhs.startsWith('global_')) {
      const rty = postTypes.get(rhs);
      return Boolean(rty && W7_ANY_INT_TYPES.has(rty.trim()));
    }
    return false;
  }
  return false;
}

function isFnPtrCastInside(inside) {
  const lp = inside.indexOf('(');
  if (lp <= 0) return false;
  let p = lp + 1;
  while (p < inside.length && /\s/.test(inside[p])) p++;
  if (p >= inside.length || inside[p] !== '*') return false;
  const rp = matchParen(inside, lp);
  if (rp < 0) return false;
  let q = rp + 1;
  while (q < inside.length && /\s/.test(inside[q])) q++;
  if (q >= inside.length || inside[q] !== '(') return false;
  const argRp = matchParen(inside, q);
  return argRp >= 0 && argRp + 1 === inside.length;
}

function applyW7ChainedPtrU64(s, postTypes, postCtx) {
  let out = '';
  let changed = false;
  let i = 0;
  while (i < s.length) {
    if (s[i] === '(') {
      const cl = matchParen(s, i);
      if (cl > i + 1) {
        const inside = s.slice(i + 1, cl).trim();
        if (inside === 'uint64' || inside === 'uint64_t') {
          let p = cl + 1;
          while (p < s.length && /\s/.test(s[p])) p++;
          if (s.slice(p).startsWith('(uintptr_t)')) {
            i = p;
            changed = true;
            continue;
          }
        }
        if (inside.includes('(') && isFnPtrCastInside(inside)) {
          let p = cl + 1;
          while (p < s.length && /\s/.test(s[p])) p++;
          const tail = s.slice(p);
          if (tail.startsWith('(uintptr_t)') || tail.startsWith('(intptr_t)')) {
            const castLen = tail.startsWith('(uintptr_t)') ? 11 : 10;
            let afterPos = p + castLen;
            while (afterPos < s.length && /\s/.test(s[afterPos])) afterPos++;
            const after = s.slice(afterPos);
            if (isW7ZeroIntLitPrefix(after)) {
              out += s.slice(i, cl + 1);
              i = afterPos;
              changed = true;
              continue;
            }
          }
        }
        if (!inside.includes('(') && inside.length > 1 && inside.endsWith('*')) {
          let q = 0;
          while (q < inside.length && inside[inside.length - 1 - q] === '*') q++;
          const tyBody = inside.slice(0, inside.length - q).trim();
          if (tyBody && /^(?:(?:const|unsigned|signed|struct|union|volatile)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*$/.test(tyBody)) {
            let p = cl + 1;
            while (p < s.length && /\s/.test(s[p])) p++;
            const tail = s.slice(p);
            if (tail.startsWith('(unsigned __int64)')) {
              let afterPos = p + 18;
              while (afterPos < s.length && /\s/.test(s[afterPos])) afterPos++;
              const after = s.slice(afterPos);
              let allow = after.length > 0;
              if (allow && after[0] === '(') {
                const acl = matchParen(after, 0);
                if (acl < 0 || !isUnaryExpr(after.slice(0, acl + 1))) allow = false;
                if (allow && /^\(\s*(?:float|double)\b/.test(after)) allow = false;
              }
              if (allow) {
                const idM = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(after);
                if (idM && postCtx.isFloatName(idM[1])) allow = false;
              }
              if (allow) {
                out += s.slice(i, cl + 1);
                i = afterPos;
                changed = true;
                continue;
              }
            } else if (tail.startsWith('(uintptr_t)') || tail.startsWith('(intptr_t)')) {
              const castLen = tail.startsWith('(uintptr_t)') ? 11 : 10;
              let afterPos = p + castLen;
              while (afterPos < s.length && /\s/.test(s[afterPos])) afterPos++;
              const after = s.slice(afterPos);
              if (isSafeUintptrStripOperand(after, postTypes)) {
                out += s.slice(i, cl + 1);
                i = afterPos;
                changed = true;
                continue;
              }
            }
          }
        }
      }
    }
    out += s[i++];
  }
  return changed ? out : s;
}

const MEMCOPY_STORE_SIZES = new Map([
  ['uint128', 16], ['__uint128_t', 16], ['unsigned __int128', 16], ['__int128', 16], ['_OWORD', 16],
  ['uint64', 8], ['uint64_t', 8], ['int64_t', 8], ['int64', 8], ['unsigned __int64', 8], ['__int64', 8], ['_QWORD', 8], ['double', 8],
  ['uint32_t', 4], ['uint32', 4], ['int32_t', 4], ['int32', 4], ['unsigned int', 4], ['int', 4], ['unsigned __int32', 4], ['__int32', 4], ['_DWORD', 4], ['float', 4],
  ['uint16_t', 2], ['uint16', 2], ['int16_t', 2], ['int16', 2], ['unsigned short', 2], ['short', 2], ['unsigned __int16', 2], ['__int16', 2], ['_WORD', 2],
  ['uint8_t', 1], ['uint8', 1], ['int8_t', 1], ['int8', 1], ['unsigned char', 1], ['char', 1], ['signed char', 1], ['unsigned __int8', 1], ['__int8', 1], ['_BYTE', 1],
]);

const MEMCOPY_INT_TYPES = new Set([
  'uint64', 'uint64_t', 'int64_t', 'unsigned __int64', '__int64',
  'uintptr_t', 'intptr_t', 'size_t', 'uint32_t', 'uint32', 'int', 'unsigned int',
]);

function splitTopLevelEqSemiJs(s) {
  if (!s || s.length < 5 || s[s.length - 1] !== ';') return null;
  let depth = 0;
  for (let i = 0; i + 1 < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && depth > 0) depth--;
    else if (depth === 0 && c === '=') {
      if (s[i + 1] === '=') { i++; continue; }
      const prev = i > 0 ? s[i - 1] : '';
      if ('!<>+-*/%&|^'.includes(prev)) return null;
      const lhs = s.slice(0, i).trim();
      const rhs = s.slice(i + 1, s.length - 1).trim();
      return lhs && rhs ? { lhs, rhs } : null;
    }
  }
  return null;
}

function parseMemCopyOffsetLitJs(s) {
  const t = String(s ?? '').trim();
  const m = /^([+-]?)\s*(?:0[xX]([0-9A-Fa-f]+)|(\d+))[uUlL]*$/.exec(t);
  if (!m) return null;
  const val = m[2] ? parseInt(m[2], 16) : parseInt(m[3], 10);
  if (!Number.isSafeInteger(val) || val > 0x7FFFFFFF) return null;
  return m[1] === '-' ? -val : val;
}

function splitBaseAndOffsetJs(addrExpr) {
  let e = String(addrExpr ?? '').trim();
  while (e.startsWith('(') && matchParen(e, 0) === e.length - 1) {
    e = e.slice(1, -1).trim();
  }
  const BYTE_CAST_RE = /^\(\s*(?:uintptr_t|intptr_t|uint64|uint64_t|unsigned\s+__int64|(?:const\s+)?(?:char|unsigned\s+char|uint8_t|uint8|_BYTE|void)\s*\*)\s*\)\s*/;
  let depth = 0;
  let opPos = -1;
  let opCh = '+';
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && depth > 0) depth--;
    else if (depth === 0 && (c === '+' || c === '-') && i > 0) {
      opPos = i;
      opCh = c;
    }
  }
  if (opPos <= 0) {
    let base = e;
    for (let g = 0; g < 3; g++) {
      const cm = BYTE_CAST_RE.exec(base);
      if (!cm) break;
      base = base.slice(cm[0].length).trim();
      while (base.startsWith('(') && matchParen(base, 0) === base.length - 1) {
        base = base.slice(1, -1).trim();
      }
    }
    if (/^&?[A-Za-z_][A-Za-z0-9_]*$/.test(base)) return { base, off: 0, hadByteCast: false };
    return null;
  }
  const offVal = parseMemCopyOffsetLitJs(e.slice(opPos + 1).trim());
  if (offVal === null) return null;
  let base = e.slice(0, opPos).trim();
  while (base.startsWith('(') && matchParen(base, 0) === base.length - 1) base = base.slice(1, -1).trim();
  let hadByteCast = false;
  for (let g = 0; g < 3; g++) {
    const cm = BYTE_CAST_RE.exec(base);
    if (!cm) break;
    hadByteCast = true;
    base = base.slice(cm[0].length).trim();
    while (base.startsWith('(') && matchParen(base, 0) === base.length - 1) base = base.slice(1, -1).trim();
  }
  if (!/^&?[A-Za-z_][A-Za-z0-9_]*$/.test(base)) return null;
  return { base, off: opCh === '-' ? -offVal : offVal, hadByteCast };
}

const POST_DCE_CTRL_KW_RE = /^(?:if|else|while|for|do|switch|return)\b/;
const POST_DCE_SKIP_KW_RE = /^(?:goto|break|continue|case|default)\b/;
const POST_DCE_ATOMIC_RE = /\b__atomic_[A-Za-z0-9_]*\s*\(/;
const POST_DCE_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^=][\s\S]*);\s*$/;

function postDceIsWordChar(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function postDceIsIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function postDceIsSimpleStmt(r, postDeclRecs) {
  if (!r || r.removed || r.blank) return false;
  if (r.kind === 'decl' || postDeclRecs.has(r)) return false;
  const c = r.code;
  if (!c) return false;
  const len = c.length;
  if (c.charCodeAt(len - 1) !== 59) return false;
  if (c.indexOf(';') !== len - 1 || c.includes('{') || c.includes('}')) return false;
  return !LABEL_RE.test(c) && !BRACELESS_HEAD_RE.test(c) && !POST_DCE_SKIP_KW_RE.test(c);
}

function postDceAddReadIdents(expr, localSet, readSet) {
  if (!expr) return;
  IDENT_RE.lastIndex = 0;
  let m;
  while ((m = IDENT_RE.exec(expr)) !== null) {
    if (localSet.has(m[0])) readSet.add(m[0]);
  }
}

function eliminatePostTidyDeadStores(body, activeParams, postDecls, overBudgetStep, markRemoved) {
  if (overBudgetStep && overBudgetStep()) return;
  const paramSet = new Set();
  if (activeParams) {
    for (const [pn] of activeParams) paramSet.add(pn);
  }
  const localSet = new Set();
  const postDeclRecs = new Set();
  for (const [name, de] of postDecls) {
    if (de && de.rec) postDeclRecs.add(de.rec);
    if (!name || !de || de.removed || de.rec?.removed) continue;
    if (name.startsWith('global_') || paramSet.has(name)) continue;
    if (String(de.type ?? '').trim().startsWith('hex_s_')) continue;
    localSet.add(name);
  }
  if (localSet.size === 0) return;

  const addrTaken = new Set();
  const readSet = new Set();
  for (let bi = 0; bi < body.length; bi++) {
    const r = body[bi];
    if (!r || r.removed || r.blank || !r.code) continue;
    const c = r.code;
    if (c.includes('&')) {
      for (let k = 0; k < c.length; k++) {
        if (c[k] !== '&') continue;
        if (k + 1 < c.length && (c[k + 1] === '&' || c[k + 1] === '=')) { k++; continue; }
        if (k > 0 && c[k - 1] === '&') continue;
        let j = k + 1;
        while (j < c.length && (c[j] === ' ' || c[j] === '\t')) j++;
        let hadLp = false;
        if (j < c.length && c[j] === '(') {
          hadLp = true;
          j++;
          while (j < c.length && (c[j] === ' ' || c[j] === '\t')) j++;
        }
        if (j < c.length && postDceIsIdentStart(c[j])) {
          const s = j++;
          while (j < c.length && postDceIsWordChar(c[j])) j++;
          let after = j;
          while (after < c.length && (c[after] === ' ' || c[after] === '\t')) after++;
          if (hadLp) {
            if (after >= c.length || c[after] !== ')') continue;
          }
          addrTaken.add(c.slice(s, j));
        }
      }
    }
    const isDecl = r.kind === 'decl' || postDeclRecs.has(r);
    if (isDecl) {
      const eq = c.indexOf('=');
      if (eq >= 0) postDceAddReadIdents(c.slice(eq + 1), localSet, readSet);
      continue;
    }
    if (postDceIsSimpleStmt(r, postDeclRecs)) {
      const am = POST_DCE_ASSIGN_RE.exec(c.trim());
      if (am) {
        postDceAddReadIdents(am[2].trim(), localSet, readSet);
        continue;
      }
    } else if (c.length >= 2 && c[0] === '{' && c[c.length - 1] === '}') {
      const inner = c.slice(1, -1);
      if (!inner.includes('{') && !inner.includes('}')) {
        let pos = 0;
        while (pos < inner.length) {
          const start = pos;
          let depth = 0;
          while (pos < inner.length) {
            const ch = inner[pos];
            if (ch === '"' || ch === "'") {
              const q = ch;
              pos++;
              while (pos < inner.length) {
                if (inner[pos] === '\\' && pos + 1 < inner.length) { pos += 2; continue; }
                if (inner[pos] === q) { pos++; break; }
                pos++;
              }
              continue;
            }
            if (ch === '(' || ch === '[') depth++;
            else if ((ch === ')' || ch === ']') && depth > 0) depth--;
            else if (ch === ';' && depth === 0) { pos++; break; }
            pos++;
          }
          const sub = inner.slice(start, pos).trim();
          if (!sub) continue;
          const am = POST_DCE_ASSIGN_RE.exec(sub);
          if (am && !POST_DCE_CTRL_KW_RE.test(sub)) {
            postDceAddReadIdents(am[2].trim(), localSet, readSet);
          } else {
            postDceAddReadIdents(sub, localSet, readSet);
          }
        }
        continue;
      }
    }
    postDceAddReadIdents(c, localSet, readSet);
  }

  let prevCode = '';
  for (let bi = 0; bi < body.length; bi++) {
    const r = body[bi];
    if (!r || r.removed || r.blank) continue;
    const curCode = r.code;
    const prevBraceless = prevCode.length > 0 && BRACELESS_HEAD_RE.test(prevCode);
    if (!prevBraceless && postDceIsSimpleStmt(r, postDeclRecs) && !POST_DCE_CTRL_KW_RE.test(curCode)) {
      const am = POST_DCE_ASSIGN_RE.exec(curCode.trim());
      if (am) {
        const lhs = am[1];
        const rhs = am[2].trim();
        if (
          localSet.has(lhs)
          && !addrTaken.has(lhs)
          && !readSet.has(lhs)
          && isPureExpr(rhs)
          && !POST_DCE_ATOMIC_RE.test(rhs)
        ) {
          markRemoved(r);
          continue;
        }
      }
    }
    prevCode = curCode;
  }
}

function coalesceContiguousMemCopiesJs(sig, body) {
  const varTypes = new Map();
  const paramSet = new Set();
  const writtenParamSet = new Set();
  const arrayElemSizes = new Map();
  const localDeclSet = new Set();
  if (sig?.params) {
    for (const [pn, pt] of sig.params) {
      varTypes.set(pn, pt);
      paramSet.add(pn);
    }
  }
  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (r.removed || r.blank) continue;
    const c = r.code.trim();
    const am = /^(.+?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d+)\s*\](?:\s*=\s*\{[^}]*\})?\s*;$/.exec(c);
    if (am) {
      const esz = MEMCOPY_STORE_SIZES.get(am[1].trim());
      if (esz && parseInt(am[3], 10) > 0) arrayElemSizes.set(am[2], esz);
    }
    if (r.kind === 'decl') {
      const d = parseDecl(c);
      if (d) {
        varTypes.set(d.name, d.type);
        localDeclSet.add(d.name);
      }
      continue;
    }
    for (const pn of paramSet) {
      if (!writtenParamSet.has(pn) && writesAnywhere(r.code, pn)) {
        writtenParamSet.add(pn);
      }
    }
  }

  const isBbBoundary = (r) => {
    if (r.kind === 'decl') return true;
    const c = r.code.trim();
    if (!c) return false;
    const last = c[c.length - 1];
    if (last === '{' || last === '}' || last === ':') return true;
    return /^(?:if|else|for|while|do|switch|case|default|return|goto|break|continue)\b/.test(c);
  };

  const lookupElemSize = (name) => {
    const esz = arrayElemSizes.get(name);
    if (esz) return esz;
    const vt = (varTypes.get(name) ?? '').trim();
    if (vt.endsWith('*')) {
      const baseTy = vt.slice(0, -1).trim().replace(/^const\s+/, '');
      return MEMCOPY_STORE_SIZES.get(baseTy) || 0;
    }
    return 0;
  };

  const parseMemRef = (expr) => {
    const e = expr.trim();
    if (e.endsWith(']')) {
      const lb = e.indexOf('[');
      if (lb > 0) {
        const arr = e.slice(0, lb).trim();
        const esz = /^[A-Za-z_][A-Za-z0-9_]*$/.test(arr) ? lookupElemSize(arr) : 0;
        const idx = parseMemCopyOffsetLitJs(e.slice(lb + 1, -1));
        if (esz && idx !== null && idx >= 0 && idx <= Math.floor(0x7FFFFFFF / esz)) {
          return { base: arr, byteOff: idx * esz, width: esz };
        }
      }
      return null;
    }
    if (!e.startsWith('*')) return null;
    const rest = e.slice(1).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest)) {
      const esz = lookupElemSize(rest);
      if (esz) return { base: rest, byteOff: 0, width: esz };
      return null;
    }
    if (rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1) {
      const inner = rest.slice(1, -1).trim();
      if (inner.startsWith('(')) {
        const pcl = matchParen(inner, 0);
        if (pcl > 2) {
          const pt = inner.slice(1, pcl).trim();
          if (pt.endsWith('*')) {
            const w = MEMCOPY_STORE_SIZES.get(pt.slice(0, -1).trim());
            if (w) {
              const tail = inner.slice(pcl + 1).trim();
              if (tail.startsWith('(') && matchParen(tail, 0) === tail.length - 1) return null;
              const bo = splitBaseAndOffsetJs(tail);
              if (bo && !bo.hadByteCast && Math.abs(bo.off) <= Math.floor(0x7FFFFFFF / w)) {
                return { base: bo.base, byteOff: bo.off * w, width: w };
              }
            }
          }
        }
      }
      return null;
    }
    if (!rest.startsWith('(')) return null;
    const tcl = matchParen(rest, 0);
    if (tcl <= 2) return null;
    const pt = rest.slice(1, tcl).trim();
    if (!pt.endsWith('*')) return null;
    const w = MEMCOPY_STORE_SIZES.get(pt.slice(0, -1).trim());
    if (!w) return null;
    const bo = splitBaseAndOffsetJs(rest.slice(tcl + 1).trim());
    if (!bo) return null;
    let byteOff = bo.off;
    if (bo.off !== 0 && !bo.hadByteCast) {
      const btype = (varTypes.get(bo.base) ?? '').trim();
      const baseIsInt = bo.base === 'stack_ptr' || MEMCOPY_INT_TYPES.has(btype);
      if (!baseIsInt) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(bo.base)) return null;
        const esz = lookupElemSize(bo.base);
        if (!esz) return null;
        if (Math.abs(bo.off) > Math.floor(0x7FFFFFFF / esz)) return null;
        byteOff = bo.off * esz;
      }
    }
    return { base: bo.base, byteOff, width: w };
  };

  const classifyBase = (base) => {
    if (arrayElemSizes.has(base)) return 'local_arr';
    if (base.startsWith('&')) {
      const inner = base.slice(1).trim();
      if (inner.startsWith('global_')) return 'global_addr';
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && (arrayElemSizes.has(inner) || localDeclSet.has(inner))) {
        return 'local_addr';
      }
    }
    return 'other';
  };

  const baseRoot = (b) => (b.startsWith('&') ? b.slice(1).trim() : b);
  const isUnmodifiedParam = (b) => paramSet.has(b) && !writtenParamSet.has(b);

  const emitPtr = (base, off, isSrc) => {
    const btype = (varTypes.get(base) ?? '').trim();
    const baseIsInt = base === 'stack_ptr' || MEMCOPY_INT_TYPES.has(btype);
    if (baseIsInt) {
      const cast = isSrc ? '(const void *)(uintptr_t)' : '(void *)(uintptr_t)';
      if (off === 0) return /^[A-Za-z_][A-Za-z0-9_]*$/.test(base) ? `${cast}${base}` : `${cast}(${base})`;
      return off > 0 ? `${cast}(${base} + ${off})` : `${cast}(${base} - ${-off})`;
    }
    if (off === 0) return base;
    const cast = isSrc ? '(const uint8_t *)' : '(uint8_t *)';
    return off > 0 ? `${cast}${base} + ${off}` : `${cast}${base} - ${-off}`;
  };

  let run = [];
  let runIndent = -1;
  const flush = () => {
    if (run.length < 2) { run = []; return; }
    let firstIdx = run[0].bodyIdx;
    for (let k = 1; k < run.length; k++) if (run[k].bodyIdx < firstIdx) firstIdx = run[k].bodyIdx;
    run.sort((a, b) => a.dstOff - b.dstOff);
    const minDst = run[0].dstOff;
    const minSrc = run[0].srcOff;
    let totalBytes = 0;
    let contiguous = true;
    for (let k = 0; k < run.length; k++) {
      if (totalBytes > 0x7FFFFFFF) { contiguous = false; break; }
      if (run[k].dstOff !== minDst + totalBytes || run[k].srcOff !== minSrc + totalBytes) {
        contiguous = false;
        break;
      }
      totalBytes += run[k].width;
    }
    if (!contiguous || totalBytes < 16) { run = []; return; }

    const dstBase = run[0].dstBase;
    const srcBase = run[0].srcBase;
    const dk = classifyBase(dstBase);
    const sk = classifyBase(srcBase);
    let disjoint = false;
    if (dstBase === srcBase) {
      disjoint = (minDst + totalBytes <= minSrc || minSrc + totalBytes <= minDst);
    } else if (baseRoot(dstBase) === baseRoot(srcBase)) {
      disjoint = false;
    } else if ((dk === 'local_arr' || dk === 'local_addr') &&
               (sk === 'local_arr' || sk === 'local_addr' || sk === 'global_addr' || isUnmodifiedParam(srcBase))) {
      disjoint = true;
    } else if ((sk === 'local_arr' || sk === 'local_addr') &&
               (dk === 'global_addr' || isUnmodifiedParam(dstBase))) {
      disjoint = true;
    } else if (dk === 'global_addr' && sk === 'global_addr' && minDst === 0 && minSrc === 0) {
      disjoint = true;
    }
    if (!disjoint) { run = []; return; }

    body[firstIdx].code = `memcpy(${emitPtr(dstBase, minDst, false)}, ${emitPtr(srcBase, minSrc, true)}, ${totalBytes});`;
    for (let k = 0; k < run.length; k++) {
      if (run[k].bodyIdx !== firstIdx) body[run[k].bodyIdx].removed = true;
    }
    run = [];
  };

  for (let i = 0; i < body.length; i++) {
    const r = body[i];
    if (r.removed || r.blank) continue;
    if (isBbBoundary(r) || r.indent !== runIndent) {
      flush();
      runIndent = r.indent;
      if (isBbBoundary(r)) continue;
    }
    const eq = splitTopLevelEqSemiJs(r.code.trim());
    if (eq) {
      const dr = parseMemRef(eq.lhs);
      const sr = parseMemRef(eq.rhs);
      if (dr && sr && dr.width === sr.width) {
        if (run.length >= 64 || (run.length > 0 && (run[0].dstBase !== dr.base || run[0].srcBase !== sr.base))) {
          flush();
        }
        run.push({ bodyIdx: i, dstBase: dr.base, dstOff: dr.byteOff, srcBase: sr.base, srcOff: sr.byteOff, width: dr.width });
        continue;
      }
    }
    flush();
  }
  flush();
}

function idaStyleCore(lines, options) {
  // Safe bail guard for pathological mega-lines (e.g. 345KB single-line hash expansions)
  let totalChars = 0;
  for (let i = 0; i < lines.length; i++) {
    const t = lineText(lines[i]);
    if (t.length > 32768) return null;
    totalChars += t.length;
    if (totalChars > 1048576) return null;
  }
  const rawLinesArr = Array.isArray(lines) ? lines : [];
  const hasAllmanStateMachine = rawLinesArr.some((l) => /\b__hex_state\b/.test(lineText(l)))
    && rawLinesArr.some((l) => /^[ \t]+\{\s*$/.test(lineText(l)));
  // REG-IDA-NESTED-DECL-KIND / U16 / U17 / A-NEW-6 / A-R2-6: pre-built WASM
  // idaStyleCore does not recognize demoted/stmt-kind block-scoped declarations
  // at brace depth >= 2 (multi-line OR single-line inline `if (x > 1) { int *x = 0; ... }`,
  // function-pointer shadows `void (*x)(void) = 0;`, or single-stmt `if (c) { T v = ...; }`),
  // causing invalid C (`x >> 1` on `int *` or braceless decl). Route only
  // chunks that actually contain a depth >= 2 declaration through the JS pass.
  //
  // PR #10074 nightly regression (tests/wasm-phase15-ida-style-full-parity
  // "full pipeline ... SUM: expected ida_style_full WASM call"): routing EVERY
  // depth >= 2 declaration through JS sent ordinary loop bodies such as
  // `do { uint32_t w10 = ...; x9 += w10; ... }` (byte-identical in both
  // engines) down the slower micro-pass path. Only the two shapes the WASM core
  // gets wrong go to JS: a nested declaration that shadows a parameter or
  // another declaration of the function (A-NEW-6 / A-R2-6, `(uintptr_t)` cast
  // stripped), and a declaration that is the only statement of its block
  // (A-NEW-7, braces elided). Single-line inline blocks keep the old rule.
  // Regressions: tests/reg-ida-nested-decl-kind.test.mjs and
  // tests/wasm-phase15-ida-style-full-parity.test.mjs.
  const hasNestedBodyDecl = (() => {
    const lex = { inBlockComment: false, inString: '' };
    let depth = 0;
    let seenSig = false;
    const declNamesOf = (code) => {
      const body = stripLineCommentsForDeclCheck(code).replace(/;\s*$/, '');
      const names = [];
      for (const seg of splitTop(body, ',')) {
        const fp = /\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/.exec(seg);
        if (fp) { names.push(fp[1]); continue; }
        const lhs = seg.split('=')[0].replace(/\[[^\]]*\]/g, ' ');
        const m = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(lhs.trim());
        if (m) names.push(m[1]);
      }
      return names;
    };
    const info = [];
    const nameCounts = new Map();
    const bump = (n) => nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
    for (let i = 0; i < rawLinesArr.length; i++) {
      const item = rawLinesArr[i];
      const raw = lineText(item);
      const trimmed = raw.trim();
      if (!lex.inBlockComment && !lex.inString && trimmed.startsWith('#')) { info.push(null); continue; }
      if (item && typeof item === 'object' && item.kind === 'sig') { seenSig = true; depth = 0; }
      const prevDepth = depth;
      const { open, close, leadingCloses } = countCodeBraces(raw, lex);
      const effDepth = Math.max(0, prevDepth - leadingCloses);
      // Single-line inline block: e.g. `if (x > 1) { int *x = (int *)0; consume(...); }`
      if (open > 0 && prevDepth + open >= 2 && trimmed.includes(';')) {
        const firstOpen = trimmed.indexOf('{');
        const innerSlice = firstOpen >= 0 ? trimmed.slice(firstOpen + 1) : '';
        const stripped = innerSlice.replace(/\}\s*$/, '');
        for (const seg of stripped.split(';')) {
          const st = seg.trim();
          if (st && looksLikeBodyDeclLine(`${st};`)) return true;
        }
      }
      let decl = null;
      if (effDepth >= 1 && looksLikeBodyDeclLine(trimmed)) {
        decl = declNamesOf(trimmed);
        for (const n of decl) bump(n);
      } else if (effDepth === 0 && !trimmed.endsWith(";") && (open > 0 || /\)\s*$/.test(trimmed))) {
        // Parameters of a signature line count as outer declarations.
        const lp = trimmed.indexOf('(');
        const rp = trimmed.lastIndexOf(')');
        if (lp > 0 && rp > lp) {
          for (const n of declNamesOf(trimmed.slice(lp + 1, rp))) bump(n);
        }
      }
      info.push({ trimmed, effDepth, decl });
      depth = Math.max(0, prevDepth + open - close);
      if (seenSig && depth === 0 && close > 0) seenSig = false;
    }
    const codeNeighbor = (i, step) => {
      for (let j = i + step; j >= 0 && j < info.length; j += step) {
        const x = info[j];
        if (!x) continue;
        const t = stripLineCommentsForDeclCheck(x.trimmed).trim();
        if (t) return t;
      }
      return '';
    };
    for (let i = 0; i < info.length; i++) {
      const x = info[i];
      if (!x || !x.decl || x.effDepth < 2) continue;
      if (x.decl.some((n) => (nameCounts.get(n) || 0) > 1)) return true;
      if (codeNeighbor(i, -1).endsWith('{') && codeNeighbor(i, 1).startsWith('}')) return true;
    }
    return false;
  })();
  const dwarfStackVars = options?.dwarfStackVars ?? options?.functionDwarfTypes?.stackVars ?? null;
  const wasmOpts = dwarfStackVars && !options?.dwarfStackVars
    ? { ...options, dwarfStackVars }
    : options;
  let wasmInputLines = lines;
  if (!hasAllmanStateMachine && !hasNestedBodyDecl && rawLinesArr.some((l) => lineText(l).includes('__hex_stack_frame')) && rawLinesArr.some((l) => /\blocal_sp_[0-9A-Fa-f]+\b/.test(lineText(l)))) {
    const preObj = lines.some((x) => x !== null && typeof x === 'object'), preIndent = preObj ? 4 : detectIndentUnit(lines);
    const preRecs = lines.map((l) => recFromLine(l, preIndent));
    const pSig = findSignature(preRecs);
    let pOpen = pSig >= 0 ? (preRecs[pSig].code.trimEnd().endsWith('{') ? pSig : pSig + 1) : -1;
    while (pOpen >= 0 && pOpen < preRecs.length && preRecs[pOpen].blank) pOpen++;
    const pClose = pOpen >= 0 && preRecs[pOpen]?.code.trimEnd().endsWith('{') ? preRecs.findLastIndex((r, i) => i > pOpen && !r.blank && r.code === '}' && r.indent === preRecs[pSig].indent) : -1;
    if (pClose >= 0) {
      const preBody = preRecs.slice(pOpen + 1, pClose);
      const demoted = demoteAliasedStackSlots(preBody, preRecs[pSig].indent + 1);
      if (demoted !== preBody) wasmInputLines = [...preRecs.slice(0, pOpen + 1), ...demoted, ...preRecs.slice(pClose)].map((r) => recToLine(r, preObj));
    }
  }
  const wasmRes = (hasAllmanStateMachine || hasNestedBodyDecl) ? undefined : idaStyleCoreWasm(wasmInputLines, wasmOpts, {
    applyStringAt: (body, opts) => {
      applyStringAtToBody(body, opts);
      return body;
    },
    runAnnotateNames: ({ recs: body, sigRec, bodyIndent, options: opts }) =>
      runStageHook(opts, 'annotateNames', {
        recs: body,
        sigRec,
        sig: parseSignature(sigRec.code),
        bodyIndent,
        options: opts,
      }, body),
  });
  if (wasmRes !== undefined) {
    let outWasm = wasmRes;
    if (
      outWasm !== null
      && typeof idaPointersMod.rewriteDwarfStructsOnLines === 'function'
      && (options?.dwarfTypes || options?.functionDwarfTypes || options?.dwarfGlobals?.size || options?.inferredParamStructs?.size)
    ) {
      const dwarfOut = idaPointersMod.rewriteDwarfStructsOnLines(outWasm, wasmOpts);
      if (Array.isArray(dwarfOut)) outWasm = dwarfOut;
    }
    if (
      outWasm !== null
      && options?.reexecutable === true
      && options?.inferStructs !== false
      && typeof idaPointersMod.inferParamStructsOnLines === 'function'
    ) {
      const infOut = idaPointersMod.inferParamStructsOnLines(outWasm, wasmOpts);
      if (Array.isArray(infOut)) outWasm = infOut;
    }
    if (Array.isArray(outWasm) && options?.structure !== false && outWasm.some((l) => /^\s*do(?:\s*\{)?\s*$/.test(lineText(l)))) {
      const postObj = outWasm.some((x) => x !== null && typeof x === 'object'), postIndent = postObj ? 4 : detectIndentUnit(outWasm);
      const postRecs = outWasm.map((l) => recFromLine(l, postIndent)), structuredPost = structureGuardedCountdownLoops(postRecs);
      if (structuredPost.length !== postRecs.length || structuredPost.some((r, idx) => r !== postRecs[idx])) outWasm = structuredPost.map((r) => recToLine(r, postObj));
    }
    return outWasm;
  }
  // The budget counts work, not time, so the same input always gives the same view.
  // Every rewrite below is meaning-preserving on its own, so stopping early only
  // leaves a huge function less folded; it keeps the iPad UI responsive.
  let work = 0;
  const workLimit = Number.isFinite(options.workBudget) ? options.workBudget : 400000;
  const overBudget = () => {
    work += body.length;
    return work > workLimit;
  };
  const overBudgetStep = () => {
    work += Math.max(8, body.length >> 5);
    return work > workLimit;
  };
  const usesObjects = lines.some((x) => x !== null && typeof x === 'object');
  const indentUnit = usesObjects ? 4 : detectIndentUnit(lines);
  let recs = lines.map((l) => {
    const rec = recFromLine(l, indentUnit);
    // Like the expression tokenizer, treat LS and PS between tokens as
    // spaces. Do this only in JS display, after masking strings and comments.
    if (options.reexecutable !== true && /[\u2028\u2029]/.test(rec.code)) {
      rec.code = rec.code.replace(/[\u2028\u2029]/g, ' ');
    }
    return rec;
  });
  const sigIdx = findSignature(recs);
  if (sigIdx < 0) return null;
  // Normalize K&R-style `type fn(args) {` into separate signature + `{` records
  if (recs[sigIdx].code.endsWith('{') && !recs[sigIdx].code.endsWith(';{')) {
    const rawSig = recs[sigIdx];
    const splitSig = { ...rawSig, code: rawSig.code.slice(0, -1).trim() };
    const splitOpen = makeRec(rawSig.src, rawSig.indent, '{', [], '', { kind: 'ctrl', synthetic: true });
    recs = [...recs.slice(0, sigIdx), splitSig, splitOpen, ...recs.slice(sigIdx + 1)];
  }
  let open = sigIdx + 1;
  while (recs[open]?.blank) open++;
  let close = -1;
  for (let i = recs.length - 1; i > open; i--) {
    if (!recs[i].blank && recs[i].code === '}' && recs[i].indent === recs[sigIdx].indent) { close = i; break; }
  }
  if (close < 0) return null;
  let sig = parseSignature(recs[sigIdx].code);
  if (!sig) return null;
  if (recs[sigIdx].code.includes('(uintptr_t)')) {
    recs[sigIdx].code = recs[sigIdx].code.replace(/\(\(\s*(?:uint64|uint64_t|unsigned __int64)\s*\)\s*\(\s*uintptr_t\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g, '$1');
  }

  const reexecutable = options.reexecutable === true;
  let prelude = recs.slice(0, sigIdx);
  if (!reexecutable && options.hideCompilePrelude !== false) {
    prelude = prelude.filter((r) => !(r.blank || isCompilePrelude(r.code, r.cmt)));
    if (prelude.length) prelude.push({ ...prelude[prelude.length - 1], src: null, blank: true, code: '', cmt: '', kind: 'blank' });
  }
  const sigRec = recs[sigIdx];
  let tail = recs.slice(close + 1);
  if (!reexecutable && options.hideCompilePrelude !== false) {
    tail = tail.filter((r) => !isGlobalWindowAliasCompileLine(r.src ?? unmask(r.code, r.lits)));
  }
  let body = recs.slice(open + 1, close);
  for (const [pname, ptype] of sig.params) {
    if (/^(?:uint64|uint64_t|unsigned __int64)$/.test(ptype)) {
      const wrapRe = new RegExp(String.raw`\(\(\s*(?:uint64|uint64_t|unsigned __int64)\s*\)\s*\(\s*uintptr_t\s*\)\s*${pname}\s*\)`, 'g');
      for (const r of body) {
        if (!r.blank && r.code.includes('(uintptr_t)') && r.code.includes(pname)) r.code = r.code.replace(wrapRe, pname);
      }
    }
  }
  const bodyIndent = recs[sigIdx].indent + 1;

  // 2. one-liners, declarations and NEON loops
  body = expandOneLiners(expandOneLiners(body));
  const isDeclRec = (r) => !r.blank && r.indent === bodyIndent && (r.kind === 'decl' || parseDecl(r.code) != null) && !/^return\b/.test(r.code);
  body = splitDeclarations(body, isDeclRec);
  body = demoteAliasedStackSlots(body, bodyIndent);
  if (!reexecutable) {
    const expanded = [];
    for (const r of body) {
      const neon = !r.blank && r.code.startsWith('{') ? rewriteNeon(r.code, options) : null;
      if (!neon) { expanded.push(r); continue; }
      neon.forEach((c, k) => expanded.push(makeRec(r.src, r.indent, c, r.lits, k === 0 ? r.cmt : '', { kind: 'stmt' })));
    }
    body = expanded;
  }

  // the decompiler's state-machine fallback back to if / while / do
  if (options.structure !== false) {
    const structured = structureStateMachine(body, bodyIndent, {
      makeRec,
      negate: tagStdSimplifyNegate((cond) => simplifyNegations(`!(${cond})`, (n) => FLOAT_TYPES.has(sig.params.get(n) ?? '') || /^[dsqhb]\d+$/.test(n))),
      sig,
      isVoid: sig.ret === 'void',
      _engine: options._engine,
    });
    if (structured) body = expandOneLiners(structured);
  }
  // §3 Stage 1 (L1 -> L4): loop structuring hook (bails cleanly on null)
  if (options.structure !== false && !overBudget()) {
    const floatsL4 = new Set();
    if (sig?.params) {
      for (const [pn, pt] of sig.params) if (FLOAT_TYPES.has(pt)) floatsL4.add(pn);
    }
    for (const r of body) {
      const fm = /^(?:float|double)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(r.code);
      if (fm) floatsL4.add(fm[1]);
    }
    const looped = runStageHook(options, 'structureLoops', {
      body,
      recs: body,
      bodyIndent,
      sig,
      sigRec,
      makeRec,
      negate: tagStdSimplifyNegate((cond) => simplifyNegations(`!(${cond})`, (n) => floatsL4.has(n) || /^[dsqhb]\d+$/.test(n))),
      options: { ...options, skipFlattenElse: true },
    }, null);
    if (looped) body = expandOneLiners(looped);
  }
  // stack slots of the emulated frame become locals where nothing else can reach them
  if (options.promoteFrame !== false) {
    const frameOpts = {
      ...(options && options._engine != null ? { _engine: options._engine } : {}),
      reexecutable,
      ...(dwarfStackVars ? { dwarfStackVars } : {}),
    };
    const unguarded = dropStackProtector(body, frameOpts);
    if (unguarded) {
      body = unguarded;
      if (options.structure !== false && body.length <= 2000 && !overBudget()) {
        const floatsPostDrop = new Set();
        if (sig?.params) {
          for (const [pn, pt] of sig.params) if (FLOAT_TYPES.has(pt)) floatsPostDrop.add(pn);
        }
        for (const r of body) {
          const fm = /^(?:float|double)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(r.code);
          if (fm) floatsPostDrop.add(fm[1]);
        }
        const loopedPostDrop = runStageHook(options, 'structureLoops', {
          body,
          recs: body,
          bodyIndent,
          sig,
          sigRec,
          makeRec,
          negate: tagStdSimplifyNegate((cond) => simplifyNegations(`!(${cond})`, (n) => floatsPostDrop.has(n) || /^[dsqhb]\d+$/.test(n))),
          options: { ...options, skipFlattenElse: true },
        }, null);
        if (loopedPostDrop) body = expandOneLiners(loopedPostDrop);
      }
    }
    const unmaskedScanf = new Map();
    for (let i = 0; i < body.length; i++) {
      const r = body[i];
      if (!r.blank && !r.removed && Array.isArray(r.lits) && r.lits.length > 0 &&
          r.code.includes('scanf(') && r.code.includes('__hexlit')) {
        unmaskedScanf.set(r, { code: r.code, lits: r.lits });
        r.code = unmask(r.code, r.lits);
      }
    }
    const promoted = promoteStackSlots(body, bodyIndent, frameOpts);
    if (promoted) {
      if (unmaskedScanf.size > 0) {
        for (let i = 0; i < promoted.length; i++) {
          const r = promoted[i];
          if (!r.blank && !r.removed && r.code.includes('scanf(') && (r.code.includes('"') || r.code.includes("'"))) {
            const m = mask(r.code);
            r.code = m.code;
            r.lits = m.lits;
          }
        }
      }
      body = promoted;
      if (options.structure !== false && body.length <= 2000 && !overBudget()) {
        let hasGotoRem = false;
        let hasLabelRem = false;
        for (let gi = 0; gi < body.length; gi++) {
          const gr = body[gi];
          if (!gr || gr.removed || gr.blank) continue;
          if (!hasGotoRem && (/^goto\b/.test(gr.code) || gr.code.includes('goto '))) hasGotoRem = true;
          if (!hasLabelRem && LABEL_RE.test(gr.code)) hasLabelRem = true;
          if (hasGotoRem && hasLabelRem) break;
        }
        if (hasGotoRem && hasLabelRem) {
          const floatsPostPromote = new Set();
          if (sig?.params) {
            for (const [pn, pt] of sig.params) if (FLOAT_TYPES.has(pt)) floatsPostPromote.add(pn);
          }
          for (const r of body) {
            const fm = /^(?:float|double)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(r.code);
            if (fm) floatsPostPromote.add(fm[1]);
          }
          const loopedPostPromote = runStageHook(options, 'structureLoops', {
            body,
            recs: body,
            bodyIndent,
            sig,
            sigRec,
            makeRec,
            negate: tagStdSimplifyNegate((cond) => simplifyNegations(`!(${cond})`, (n) => floatsPostPromote.has(n) || /^[dsqhb]\d+$/.test(n))),
            options: { ...options, skipFlattenElse: true },
          }, null);
          if (loopedPostPromote) body = expandOneLiners(loopedPostPromote);
        }
      }
    } else if (unmaskedScanf.size > 0) {
      for (const [r, saved] of unmaskedScanf) {
        r.code = saved.code;
        r.lits = saved.lits;
      }
    }
  }

  // condition flags back to comparisons (before anything reads the records)
  const flagTemps = new Set();
  {
    let tempNo = 9000;
    foldConditionFlags(body, {
      bodyIndent,
      addTemp: (w) => {
        const name = `v${tempNo++}`;
        flagTemps.add(name);
        let at = -1;
        for (let k = 0; k < body.length; k++) if (isDeclRec(body[k])) at = k;
        const ref = body[at] ?? body[0];
        body.splice(at + 1, 0, makeRec(ref?.src ?? null, bodyIndent, `${w === 32 ? 'uint32_t' : 'uint64_t'} ${name};`, [], '', { kind: 'decl' }));
        return name;
      },
    });
    body = body.filter((r) => !r.removed);
  }

  // declarations
  const decls = new Map();
  for (const r of body) {
    if (!isDeclRec(r)) continue;
    const d = parseDecl(r.code);
    if (d && !decls.has(d.name)) decls.set(d.name, { ...d, rec: r, removed: false });
  }
  // REG-IDA-NESTED-DECL-KIND / A-R2-6: collect identifiers redeclared inside
  // nested blocks (including `int *x`, `int x[4]`, `void (*x)(void)`) so
  // `ctx.isIntegerAtom` / `postCtx.isIntegerAtom` never treat a shadowed
  // pointer as the outer `uint64_t` param and strip `(uintptr_t)x >> 1`.
  const shadowedDeclNames = new Set();
  for (const r of body) {
    if (r.removed || r.blank || r.indent <= bodyIndent) continue;
    if (r.kind !== 'decl' && !looksLikeBodyDeclLine(r.code)) continue;
    const rc = r.code.trim();
    if (!rc.endsWith(';')) continue;
    for (const rawPart of splitTop(rc.slice(0, -1).trim(), ',')) {
      const part = rawPart.trim();
      let eqp = -1;
      for (let k = 0, dp = 0; k < part.length; k++) {
        if (part[k] === '(' || part[k] === '[') dp++;
        else if (part[k] === ')' || part[k] === ']') dp--;
        else if (dp === 0 && part[k] === '=') { eqp = k; break; }
      }
      const declLhs = (eqp >= 0 ? part.slice(0, eqp) : part).trim();
      const fpp = /\(\s*\*+\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])*\s*\)/.exec(declLhs);
      const vm = fpp ?? /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)*$/.exec(declLhs);
      if (vm?.[1]) shadowedDeclNames.add(vm[1]);
    }
  }
  const types = new Map([...sig.params]);
  for (const [n, d] of decls) types.set(n, d.type);
  const isFloatName = (n) => !shadowedDeclNames.has(n) && FLOAT_TYPES.has(types.get(n) ?? '');
  const isLocal = (n) => decls.has(n) && !decls.get(n).removed;
  const ctx = {
    types,
    ret: sig.ret,
    reexecutable,
    isFloatName,
    isIntegerAtom: (a) => LITERAL_RE.test(a) || (!shadowedDeclNames.has(a) && intInfo(types.get(a)) != null),
    widthOf: (a) => (shadowedDeclNames.has(a) ? null : (intInfo(types.get(a))?.w ?? null)),
  };
  const live = () => body.filter((r) => !r.removed && !r.blank);
  const declRecs = new Set([...decls.values()].map((d) => d.rec));
  const stmtRecs = () => {
    const out = [];
    for (let i = 0; i < body.length; i++) {
      const r = body[i];
      if (!r.removed && !r.blank && !declRecs.has(r)) out.push(r);
    }
    return out;
  };
  const identRecs = new Map();
  let identIndexReady = false;
  const indexRecIdents = (r) => {
    if (r.removed || r.blank) return;
    IDENT_RE.lastIndex = 0;
    let m;
    while ((m = IDENT_RE.exec(r.code)) !== null) {
      const id = m[0];
      let set = identRecs.get(id);
      if (!set) { set = new Set(); identRecs.set(id, set); }
      set.add(r);
    }
  };
  const unindexRecIdents = (r) => {
    IDENT_RE.lastIndex = 0;
    let m;
    while ((m = IDENT_RE.exec(r.code)) !== null) {
      const set = identRecs.get(m[0]);
      if (set) set.delete(r);
    }
  };
  const ensureIdentIndex = () => {
    if (identIndexReady) return;
    identRecs.clear();
    for (let i = 0; i < body.length; i++) indexRecIdents(body[i]);
    identIndexReady = true;
  };
  const setRecCode = (r, nextCode) => {
    if (r.code === nextCode) return;
    if (identIndexReady && !r.removed && !r.blank) unindexRecIdents(r);
    r.code = nextCode;
    if (identIndexReady && !r.removed && !r.blank) indexRecIdents(r);
  };
  const markRecRemoved = (r) => {
    if (r.removed) return;
    if (identIndexReady && !r.blank) unindexRecIdents(r);
    r.removed = true;
  };
  const occurrences = (name, except = null) => {
    ensureIdentIndex();
    const hits = identRecs.get(name);
    if (!hits || !hits.size) return 0;
    let n = 0;
    for (const r of hits) if (!r.removed && r !== except) n += countIdent(r.code, name);
    return n;
  };
  const isWritten = (name) => {
    ensureIdentIndex();
    const hits = identRecs.get(name);
    if (!hits || !hits.size) return false;
    for (const r of hits) if (!r.removed && !declRecs.has(r) && writesAnywhere(r.code, name)) return true;
    return false;
  };
  const removeDecl = (name) => {
    const d = decls.get(name);
    if (!d || d.removed) return;
    d.removed = true;
    markRecRemoved(d.rec);
  };

  const inPrefix = (r) => !(r.indent !== bodyIndent || /[{}]/.test(r.code) || LABEL_RE.test(r.code) || BRACELESS_HEAD_RE.test(r.code) || /^(?:goto|return)\b/.test(r.code));
  const addrTakenSet = new Set();
  const refreshAddrTaken = () => {
    addrTakenSet.clear();
    for (let i = 0; i < body.length; i++) {
      const r = body[i];
      if (r.removed || r.blank || !r.code.includes('&')) continue;
      const c = (r.code.includes('&&') || r.code.includes('&=')) ? r.code.replace(/&&|&=/g, '  ') : r.code;
      for (const m of c.matchAll(/&[\s(]*([A-Za-z_][A-Za-z0-9_]*)\b/g)) addrTakenSet.add(m[1]);
    }
  };
  refreshAddrTaken();
  const addrTaken = (name) => addrTakenSet.has(name);
  const isSimpleStmt = (r) => {
    if (!r || r.blank) return false;
    const c = r.code;
    const len = c.length;
    if (len === 0 || c.charCodeAt(len - 1) !== 59) return false; // ';'
    if (c.indexOf(';') !== len - 1 || c.includes('{') || c.includes('}')) return false;
    if (declRecs.has(r)) return false;
    return !LABEL_RE.test(c) && !BRACELESS_HEAD_RE.test(c) && !/^(?:goto|break|continue|case|default)\b/.test(c);
  };
  const writesOf = (r) => {
    const a = parseAssign(r.code) || parseCompound(r.code);
    return a ? a.lhs : null;
  };
  const hasMemWrite = (code) => /^\*|^[A-Za-z_][A-Za-z0-9_]*\s*\[|->|\./.test(code) && /=(?!=)/.test(code.replace(/[<>!=]=|==/g, '  '));
  const isStackBufStoreOnly = (code) => /^(?:\*(?:\([^;]+?\)\s*)?\(?\s*stack_buf\b|stack_buf\s*\[)/.test(code) && !/\bglobal_/.test(code.split('=')[0]);
  const isGlobalOnlyRead = (e) => /&\s*global_[0-9A-Fa-f]+\b/.test(e) && !/\bstack_buf\b/.test(e);
  const memWriteConflicts = (rhs, stmtCode) => {
    if (!hasMemWrite(stmtCode) && isPureExpr(stmtCode)) return false;
    if (isPureExpr(stmtCode) && isGlobalOnlyRead(rhs) && isStackBufStoreOnly(stmtCode)) return false;
    return true;
  };
  const readsMemory = (e) => {
    const w = classifyExprWasm(e, HEX_IDA_EXPR_READS_MEMORY);
    if (w !== null) return (w & HEX_IDA_EXPR_READS_MEMORY) !== 0;
    return /(?:^|\breturn\s+|[({[+\-*&|^~=,!?:]\s*)\*\s*[A-Za-z_(]|\*\s*\(|\[|->/.test(e) || /\bglobal_[0-9A-Fa-f]+\b/.test(e.replace(/&\s*\(*\s*global_[0-9A-Fa-f]+\b/g, ''));
  };

  // 4. parameter register copies
  const mergeParameterCopies = () => {
    let changed = false;
    for (const [name, d] of decls) {
      if (d.removed || d.init == null || !sig.params.has(d.init)) continue;
      const param = d.init;
      if (!sameType(sig.params.get(param), d.type) || isWritten(param) || addrTaken(name)) continue;
      const others = occurrences(param, d.rec);
      // Reuse the parameter name unless the register later holds an unrelated
      // fresh value (a literal or a call result), as IDA does for `a1 = a1->next`.
      const keepsMeaning = stmtRecs().every((r) => {
        if (!writesAnywhere(r.code, name)) return true;
        if (writesOf(r) !== name) return false;
        const a = parseAssign(r.code);
        return !a || !(LITERAL_RE.test(a.rhs) || bareCall(a.rhs));
      });
      if (others === 0 && keepsMeaning) {
        const map = new Map([[name, param]]);
        for (const r of live()) if (r !== d.rec) setRecCode(r, replaceIdents(r.code, map));
        removeDecl(name);
        changed = true;
        continue;
      }
      // Reads before the first write see the parameter. Structured code runs in
      // text order until a loop or label, so walk until the first write.
      let written = false;
      const map = new Map([[name, param]]);
      for (const r of stmtRecs()) {
        if (LABEL_RE.test(r.code) || /^(?:\}\s*)?(?:do|while|for|switch)\b|^goto\b/.test(r.code)) break;
        const a = parseAssign(r.code);
        if (a) {
          const next = `${a.lhs} = ${replaceIdents(a.rhs, map)};`;
          if (next !== r.code) { setRecCode(r, next); changed = true; }
          if (a.lhs === name) { written = r.indent === bodyIndent; break; }
        } else if (parseCompound(r.code) || writesAnywhere(r.code, name) || /[{}]/.test(r.code.replace(/^\}\s*|\s*\{$/g, ''))) {
          break;
        } else {
          const next = replaceIdents(r.code, map);
          if (next !== r.code) { setRecCode(r, next); changed = true; }
        }
      }
      if (written) { d.init = null; setRecCode(d.rec, `${d.type} ${name};`); changed = true; }
    }
    return changed;
  };

  // callee-saved register save/restore pairs through stack locals
  const foldCalleeSaved = () => {
    let hasCand = false;
    for (const [slot, d] of decls) {
      if (!d.removed && /^local_(?:sp|frame)_m?[0-9A-Fa-f]+_*$/.test(slot)) { hasCand = true; break; }
    }
    if (!hasCand) return false;
    let changed = false;
    const rs = stmtRecs();
    const hasAnyLabel = rs.some((r) => LABEL_RE.test(r.code));
    if (hasAnyLabel) return false;
    for (const [slot, d] of decls) {
      if (d.removed || !/^local_(?:sp|frame)_m?[0-9A-Fa-f]+_*$/.test(slot)) continue;
      const uses = rs.filter((r) => countIdent(r.code, slot) > 0);
      const saves = uses.filter((r) => { const a = parseAssign(r.code); return a && a.lhs === slot; });
      if (saves.length !== 1) continue;
      const reg = parseAssign(saves[0].code).rhs;
      if (!CALLEE_SAVED_RE.test(reg) || !isLocal(reg)) continue;
      const restores = uses.filter((r) => r !== saves[0]);
      if (!restores.every((r) => { const a = parseAssign(r.code); return a && a.lhs === reg && a.rhs === slot; })) continue;
      // the save must read the entry value: no earlier write to the register
      const rsIdxMap = getRsMeta(rs).recIdx;
      const saveIdx = rsIdxMap.get(saves[0]) ?? -1;
      if (saves[0].indent !== bodyIndent) continue;
      let regWrittenBefore = false;
      for (let k = 0; k < saveIdx; k++) if (writesAnywhere(rs[k].code, reg)) { regWrittenBefore = true; break; }
      if (regWrittenBefore) continue;
      // nothing may read the register after a restore before the function returns
      const safe = restores.every((r) => {
        for (let j = (rsIdxMap.get(r) ?? -1) + 1; j < rs.length; j++) {
          const n = rs[j];
          if (n.indent !== r.indent) return false;
          if (/^return\b/.test(n.code)) return countIdent(n.code, reg) === 0;
          if (!isSimpleStmt(n) || countIdent(parseAssign(n.code)?.rhs ?? n.code, reg) > 0) return false;
        }
        return false;
      });
      if (!safe) continue;
      markRecRemoved(saves[0]);
      for (const r of restores) markRecRemoved(r);
      removeDecl(slot);
      changed = true;
    }
    return changed;
  };

  const rsMetaCache = new WeakMap();
  const getRsMeta = (rs) => {
    let meta = rsMetaCache.get(rs);
    if (meta) return meta;
    const len = rs.length;
    const recIdx = new Map();
    const blockEnd = new Int32Array(len);
    blockEnd.fill(-1);
    const blockOpener = new Array(len);
    const stack = [];
    const lastOpenByIndent = new Map();
    for (let i = 0; i < len; i++) {
      const r = rs[i];
      const ind = r.indent;
      const code = r.code;
      recIdx.set(r, i);
      blockOpener[i] = lastOpenByIndent.get(ind) ?? null;
      if (code.charCodeAt(code.length - 1) === 123) lastOpenByIndent.set(ind, r); // '{'
      while (stack.length > 0 && rs[stack[stack.length - 1]].indent > ind) {
        blockEnd[stack.pop()] = -1;
      }
      if (stack.length > 0 && rs[stack[stack.length - 1]].indent === ind) {
        if (/^\}\s*else\b.*\{$/.test(code)) {
          // keep open headers at this indent on stack through else-if / else chains
        } else if (code.charCodeAt(0) === 125) { // '}'
          const endIdx = i + 1;
          while (stack.length > 0 && rs[stack[stack.length - 1]].indent === ind) {
            blockEnd[stack.pop()] = endIdx;
          }
        } else {
          while (stack.length > 0 && rs[stack[stack.length - 1]].indent === ind) {
            blockEnd[stack.pop()] = -1;
          }
        }
      }
      stack.push(i);
    }
    meta = { recIdx, blockEnd, blockOpener };
    rsMetaCache.set(rs, meta);
    return meta;
  };
  /** Index just past the block opened by the header at `rs[h]` (including else chains). */
  const skipBlock = (rs, h) => getRsMeta(rs).blockEnd[h];
  const openerOf = (rs, c) => getRsMeta(rs).blockOpener[c];
  const mentions = (rs, from, to, name) => {
    for (let k = from; k < to; k++) if (countIdent(rs[k].code, name) > 0) return true;
    return false;
  };
  /** True when the value `rs[idx]` leaves in `name` is never read afterwards. */
  /** `name` is dead once the loop that holds `rs[idx]` is left by `break`. */
  const deadAtLoopExit = (rs, idx, name, depth, visiting) => {
    if (reexecutable) return false;
    if (depth > 8) return false;
    let ind = rs[idx].indent;
    for (let k = idx - 1; k >= 0; k--) {
      const h = rs[k];
      if (h.indent >= ind) continue;
      ind = h.indent;
      if (/^(?:\}\s*)?(?:else\b|if\b)/.test(h.code)) continue;
      if (!/^(?:while|for|do)\b.*\{$/.test(h.code)) return false;
      const end = skipBlock(rs, k);
      if (end < 0) return false;
      return scanDead(rs, end, h.indent, name, depth + 1, visiting);
    }
    return false;
  };
  /** Local straight-line deadness within the same basic block (sound even with labels/gotos/switches elsewhere). */
  const deadInStraightLine = (rs, idx, name) => {
    const ind = rs[idx].indent;
    for (let k = idx + 1; k < rs.length; k++) {
      const n = rs[k];
      if (n.removed || n.blank) continue;
      if (n.indent !== ind) return false;
      if (LABEL_RE.test(n.code) || /^(?:case\b|default\s*:)/.test(n.code)) return false;
      if (/^return\b/.test(n.code)) return countIdent(n.code, name) === 0;
      if (!isSimpleStmt(n)) return false;
      const a = parseAssign(n.code);
      if (a && a.lhs === name) return countIdent(a.rhs, name) === 0;
      if (countIdent(n.code, name) > 0) return false;
    }
    return ind === bodyIndent;
  };
  const rsControlFlowCache = new WeakMap();
  const hasControlFlow = (rs) => {
    let v = rsControlFlowCache.get(rs);
    if (v === undefined) {
      v = false;
      for (let k = 0; k < rs.length; k++) {
        const c = rs[k].code;
        if (LABEL_RE.test(c) || /^goto\b|\bswitch\b/.test(c)) { v = true; break; }
      }
      rsControlFlowCache.set(rs, v);
    }
    return v;
  };
  const deadAfter = (rs, idx, name, def = null, depth = 0) => {
    if (deadInStraightLine(rs, idx, name)) return true;
    ensureIdentIndex();
    let anyOther = false;
    const curRec = rs[idx];
    const hits = identRecs.get(name);
    if (hits && hits.size) {
      for (const x of hits) {
        if (x.removed || x === curRec || x === def || declRecs.has(x)) continue;
        anyOther = true;
        break;
      }
    }
    if (!anyOther) return true;
    if (hasControlFlow(rs)) return false;
    return scanDead(rs, idx + 1, curRec.indent, name, depth, new Set());
  };
  /** Is `name` overwritten or never read on every path from `rs[j]` (at nesting `ind`)? */
  const scanDead = (rs, j, ind, name, depth, visiting) => {
    if (depth > 12) return false;
    while (j < rs.length) {
      const n = rs[j];
      if (n.indent < ind) {
        if (n.code === '}') {
          const op = openerOf(rs, j);
          if (op && /^(?:\}\s*)?(?:else\b|if\b)/.test(op.code)) {
            ind = n.indent;
            j++;
            continue;
          }
          // the end of a `while (c)` body: the next iteration, then the exit
          const wm = op ? /^while\s*\((.*)\)\s*\{$/.exec(op.code) : null;
          if (!wm || countIdent(wm[1], name) > 0) return false;
          const h = getRsMeta(rs).recIdx.get(op) ?? -1;
          if (visiting.has(h)) return true; // around the loop without a read
          const seen = new Set(visiting).add(h);
          if (!scanDead(rs, h + 1, op.indent + 1, name, depth + 1, seen)) return false;
          if (/^1$/.test(wm[1].trim())) return true;
          ind = n.indent;
          j++;
          continue;
        }
        if (/^\}\s*else\b.*\{$/.test(n.code)) {
          const end = skipBlock(rs, j);
          if (end < 0) return false;
          ind = n.indent;
          j = end;
          continue;
        }
        const dw = /^\}\s*while\s*\((.*)\);$/.exec(n.code);
        if (dw && countIdent(dw[1], name) === 0) {
          // next iteration: the body must overwrite `name` before it reads it
          let k = j - 1;
          while (k >= 0 && !(rs[k].indent === n.indent && /^do\s*\{$/.test(rs[k].code))) k--;
          if (k < 0) return false;
          let fresh = false;
          for (let b = k + 1; b < j; b++) {
            const x = rs[b];
            if (!countIdent(x.code, name)) continue;
            const xa = parseAssign(x.code);
            fresh = x.indent === n.indent + 1 && isSimpleStmt(x) && xa && xa.lhs === name && countIdent(xa.rhs, name) === 0;
            break;
          }
          if (!fresh) return false;
          ind = n.indent;
          j++;
          continue;
        }
        return false;
      }
      if (n.indent > ind) return false;
      if (/^return\b/.test(n.code)) return countIdent(n.code, name) === 0;
      if (/^break\s*;$/.test(n.code)) return deadAtLoopExit(rs, j, name, depth, visiting);
      if (/\{$/.test(n.code)) {
        const end = skipBlock(rs, j);
        if (end < 0 || mentions(rs, j, end, name)) return false;
        if (!blockLeavesDead(rs, j, end, name, depth, visiting)) return false;
        j = end;
        continue;
      }
      if (!isSimpleStmt(n)) return false;
      const a = parseAssign(n.code);
      if (a && a.lhs === name) return countIdent(a.rhs, name) === 0;
      if (countIdent(n.code, name) > 0) return false;
      j++;
    }
    return true;
  };
  /** A block (rs[j] .. end) that leaves by break / continue / goto skips the code after it. */
  const blockLeavesDead = (rs, j, end, name, depth, visiting) => {
    if (reexecutable) {
      for (let b = j; b < end; b++) if (/\b(?:continue|break|goto)\b/.test(rs[b].code)) return false;
      return true;
    }
    {
      {
        // a `break` of the loop around us is fine when `name` is dead after that loop
        for (let b = j + 1; b < end; b++) {
          if (/^continue\s*;$|^goto\b/.test(rs[b].code)) return false;
          if (!/^break\s*;$/.test(rs[b].code)) continue;
          let inner = false;
          for (let k = b - 1; k >= j; k--) {
            if (rs[k].indent < rs[b].indent && /^(?:\}\s*)?(?:while|for|do|switch)\b.*\{$/.test(rs[k].code) && skipBlock(rs, k) > b) { inner = true; break; }
          }
          if (inner) continue;
          if (!deadAtLoopExit(rs, j, name, depth, visiting)) return false;
        }
      }
    }
    return true;
  };

  // Later display folds must not erase a known integer assignment conversion.
  // For example, uint8_t v = (uint16_t)256; return v + 1; is not 256 + 1.
  const castInteger = (t, v) => t.s ? BigInt.asIntN(t.w, v) : BigInt.asUintN(t.w, v);
  const losesLiteralConversion = (type, rhs) => {
    if (reexecutable || !type || type === 'char' || !/^[0-9(-]/.test(rhs)) return false;
    const dst = intInfo(type);
    if (!dst || dst.w >= 64) return false;

    // Only a single known integer cast, never an inferred alias or expression.
    const cm = /^\(\s*([A-Za-z_]\w*(?:\s+[A-Za-z_]\w*)*)\s*\)\s*/.exec(rhs);
    const src = cm ? intInfo(cm[1]) : null;
    if (cm && (!src || src.w > 64 || cm[1] === 'char')) return false;
    if (cm) rhs = rhs.slice(cm[0].length);
    if (rhs.startsWith('(') && rhs.endsWith(')')) rhs = rhs.slice(1, -1).trim();
    const m = /^(-?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9]\d*)([uU]?[lL]{0,2}|[lL]{1,2}[uU])$/.exec(rhs);
    if (!m) return false;
    const n = BigInt(/^0[0-7]/.test(m[2]) ? '0o' + m[2] : m[2]);
    // Negation can happen in an unsigned type before assignment. Keep the
    // conversion rather than assuming the literal has the destination width.
    if (m[1] && (/[uU]/.test(m[3]) || (m[2].startsWith('0') && n > 0x7fffffffn))) {
      return n !== 0n && (!src || src.w !== dst.w || src.s !== dst.s);
    }
    const value = m[1] ? -n : n;
    const rhsValue = src ? castInteger(src, value) : value;
    return castInteger(dst, rhsValue) !== rhsValue;
  };

  // `v = &global_1A2F; f(v, 1); f(v, 2); v = ...;`: a constant reaches every read
  // until the next write in the same straight-line run.
  const CONST_RHS_RE = new RegExp(String.raw`^(?:\((?:${INT_TYPE_ALT})\)\s*)?-?(?:0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})$|^(?:\((?:${INT_TYPE_ALT})\)\s*)?&\s*global_[0-9A-Fa-f]+$`);
  const propagateConstants = () => {
    let changed = false;
    const rs = stmtRecs();
    for (let i = 0; i < rs.length; i++) {
      if (overBudgetStep()) break;
      const r = rs[i];
      if (r.removed || !isSimpleStmt(r)) continue;
      if (i > 0 && BRACELESS_HEAD_RE.test(rs[i - 1].code)) continue;
      const a = parseAssign(r.code);
      if (!a || !isLocal(a.lhs) || !CONST_RHS_RE.test(a.rhs) || addrTaken(a.lhs)) continue;
      const v = a.lhs;
      if (losesLiteralConversion(types.get(v), a.rhs)) continue;
      const map = new Map([[v, paren(a.rhs)]]);
      let replaced = false;
      let overwritten = false;
      let last = i;
      for (let j = i + 1; j < rs.length; j++) {
        const n = rs[j];
        if (n.removed) continue;
        if (n.indent !== r.indent || !isSimpleStmt(n)) {
          if (!reexecutable && n.indent === r.indent && /^(?:if|switch)\s*\(.*\)\s*\{$/.test(n.code) && countIdent(n.code, v) > 0 && !writesAnywhere(n.code, v)) {
            setRecCode(n, n.code.replace(/^(if|switch)\s*\((.*)\)\s*\{$/, (all, kw, c) => `${kw} (${replaceIdents(c, map)}) {`));
            replaced = true;
            last = j;
            const end = skipBlock(rs, j);
            if (end >= 0 && !mentions(rs, j + 1, end, v) && blockLeavesDead(rs, j, end, v, 0, new Set()) && scanDead(rs, end, n.indent, v, 0, new Set())) {
              overwritten = true;
            }
          }
          break;
        }
        const na = parseAssign(n.code);
        if (na && na.lhs === v) {
          if (countIdent(na.rhs, v) > 0) { setRecCode(n, `${v} = ${replaceIdents(na.rhs, map)};`); replaced = true; }
          overwritten = true;
          last = j;
          break;
        }
        if (writesAnywhere(n.code, v)) break;
        if (countIdent(n.code, v) > 0) {
          setRecCode(n, replaceIdents(n.code, map));
          replaced = true;
          last = j;
        }
      }
      if (!replaced) continue;
      changed = true;
      if (overwritten || deadAfter(rs, last, v, r)) markRecRemoved(r);
    }
    return changed;
  };

  // Straight-line copy propagation: `v = w; ... use(v); ...` inside one basic block
  // when `w` is not rewritten before the uses and `v` is dead afterwards (safe even
  // in functions that contain labels, gotos, or switches elsewhere).
  const propagateStraightLineCopies = () => {
    if (overBudget()) return false;
    let changed = false;
    const rs = stmtRecs();
    for (let i = 0; i < rs.length; i++) {
      const r = rs[i];
      if (r.removed || !isSimpleStmt(r)) continue;
      if (i > 0 && BRACELESS_HEAD_RE.test(rs[i - 1].code)) continue;
      const a = parseAssign(r.code);
      if (!a || !isLocal(a.lhs) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.rhs)) continue;
      const v = a.lhs;
      const w = a.rhs;
      if (v === w || !(isLocal(w) || sig.params.has(w)) || addrTaken(v) || addrTaken(w)) continue;
      if (!sameType(types.get(w) ?? '', types.get(v) ?? '')) continue;
      const map = new Map([[v, w]]);
      const edits = [];
      let overwritten = false;
      let last = i;
      for (let j = i + 1; j < rs.length; j++) {
        const n = rs[j];
        if (n.removed) continue;
        if (n.indent !== r.indent || !isSimpleStmt(n)) {
          if (!reexecutable && n.indent === r.indent && /^(?:if|switch)\s*\(.*\)\s*\{$/.test(n.code) && countIdent(n.code, v) > 0 && !writesAnywhere(n.code, v) && !writesAnywhere(n.code, w)) {
            const nextCode = n.code.replace(/^(if|switch)\s*\((.*)\)\s*\{$/, (all, kw, c) => `${kw} (${replaceIdents(c, map)}) {`);
            edits.push({ rec: n, code: nextCode });
            last = j;
            const end = skipBlock(rs, j);
            if (end >= 0 && !mentions(rs, j + 1, end, v) && blockLeavesDead(rs, j, end, v, 0, new Set()) && scanDead(rs, end, n.indent, v, 0, new Set())) {
              overwritten = true;
            }
          }
          break;
        }
        const na = parseAssign(n.code);
        if (na && na.lhs === v) {
          if (countIdent(na.rhs, v) > 0) edits.push({ rec: n, code: `${v} = ${replaceIdents(na.rhs, map)};` });
          overwritten = true;
          last = j;
          break;
        }
        if (writesAnywhere(n.code, v)) break;
        const writesW = writesAnywhere(n.code, w);
        if (countIdent(n.code, v) > 0) {
          if (writesW) {
            if (na && na.lhs === w && !writesAnywhere(na.rhs, w)) {
              edits.push({ rec: n, code: `${w} = ${replaceIdents(na.rhs, map)};` });
              last = j;
            }
            break;
          }
          edits.push({ rec: n, code: replaceIdents(n.code, map) });
          last = j;
        }
        if (writesW) break;
      }
      if (!edits.length) continue;
      if (!(overwritten || deadAfter(rs, last, v, r))) continue;
      for (const e of edits) setRecCode(e.rec, e.code);
      markRecRemoved(r);
      changed = true;
    }
    return changed;
  };

  // magic-number division: expand a statement through earlier statements of the
  // same straight-line run and recognise `X * M >> S` forms.
  const recoverDivisions = () => {
    let changed = false;
    const rs = stmtRecs();
    for (let i = 0; i < rs.length; i++) {
      if (overBudgetStep()) break;
      const b = rs[i];
      if (b.removed || !isSimpleStmt(b)) continue;
      const rm = /^return\s+(.+);$/.exec(b.code);
      const ba = parseAssign(b.code) ?? (rm ? { lhs: null, rhs: rm[1] } : null);
      if (!ba) continue;
      const put = (rhs) => (ba.lhs == null ? `return ${rhs};` : `${ba.lhs} = ${rhs};`);
      let expr = ba.rhs;
      let depth = 0;
      // run start: earlier simple statements of the same block
      let start = i;
      while (start > 0 && rs[start - 1].indent === b.indent && isSimpleStmt(rs[start - 1])) start--;
      let hasMul = expr.includes('*');
      let hasShr = expr.includes('>>');
      if (!hasMul || !hasShr) {
        for (let k = start; k < i; k++) {
          if (rs[k].removed) continue;
          if (!hasMul && rs[k].code.includes('*')) hasMul = true;
          if (!hasShr && rs[k].code.includes('>>')) hasShr = true;
          if (hasMul && hasShr) break;
        }
        if (!hasMul || !hasShr) continue;
      }
      let progress = true;
      const direct = expr.includes('*') && expr.includes('>>') ? matchMagicDivision(expr) : null;
      if (direct) {
        setRecCode(b, put(direct));
        changed = true;
        continue;
      }
      while (progress && depth < 4 && expr.length < 600) {
        progress = false;
        for (const id of new Set(identsOf(expr))) {
          if (!isLocal(id) && !sig.params.has(id)) continue;
          let k = i - 1;
          for (; k >= start; k--) if (!rs[k].removed && writesAnywhere(rs[k].code, id)) break;
          if (k < start) continue;
          const da = parseAssign(rs[k].code);
          if (!da || da.lhs !== id || !isPureExpr(da.rhs)) continue;
          const deps = new Set(identsOf(da.rhs));
          let clean = true;
          for (let j = k + 1; j < i; j++) {
            if (rs[j].removed) continue;
            for (const dep of deps) if (writesAnywhere(rs[j].code, dep)) { clean = false; break; }
            if (!clean) break;
          }
          if (!clean) continue;
          expr = replaceIdents(expr, new Map([[id, paren(da.rhs)]]));
          progress = true;
          depth++;
          break;
        }
        const div = /\*/.test(expr) && />>/.test(expr) ? matchMagicDivision(expr) : null;
        if (div) {
          setRecCode(b, put(div));
          changed = true;
          break;
        }
      }
    }
    return changed;
  };

  // A quoted assignment can move with its note, but not onto an unrelated note.
  const hasDistinctLiteralNotes = (r, use) => !reexecutable && r.lits?.length && r.cmt && use.cmt && r.cmt !== use.cmt;

  // forward substitution inside straight-line runs: `v = e; ...; use(v);`
  const forwardSubstitute = () => {
    let changed = false;
    const rs = stmtRecs();
    for (let i = 0; i < rs.length; i++) {
      if (overBudgetStep()) break;
      const r = rs[i];
      if (r.removed || !isSimpleStmt(r)) continue;
      if (i > 0 && BRACELESS_HEAD_RE.test(rs[i - 1].code)) continue;
      const a = parseAssign(r.code);
      if (!a || !(isLocal(a.lhs) || sig.params.has(a.lhs)) || addrTaken(a.lhs)) continue;
      const v = a.lhs;
      const vType = types.get(v);
      const vInfo = vType ? intInfo(vType) : null;
      if (vInfo && vInfo.w < 64) {
        const rhsTrim = a.rhs.trim();
        let preservesNarrowing = false;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhsTrim)) {
          const rInfo = intInfo(types.get(rhsTrim) ?? '');
          if (rInfo && ((rInfo.w === vInfo.w && rInfo.s === vInfo.s) || (rInfo.w < vInfo.w && (!rInfo.s || vInfo.s)))) {
            preservesNarrowing = true;
          }
        } else if (/^-?(?:0x[0-9A-Fa-f]+|\d+)$/.test(rhsTrim)) {
          if (rhsTrim.startsWith('-0x') && losesLiteralConversion(vType, rhsTrim)) continue;
          const litVal = rhsTrim.startsWith('-') ? -BigInt(rhsTrim.slice(1)) : BigInt(rhsTrim);
          const minV = vInfo.s ? -(1n << BigInt(vInfo.w - 1)) : 0n;
          const maxV = vInfo.s ? (1n << BigInt(vInfo.w - 1)) - 1n : (1n << BigInt(vInfo.w)) - 1n;
          if (litVal >= minV && litVal <= maxV) preservesNarrowing = true;
        } else {
          // Check if rhs is an explicit cast to the exact same integer width & signedness wrapping the whole expr
          const cm = /^\(\s*([^()]+?)\s*\)\s*(.+)$/.exec(rhsTrim);
          if (cm) {
            const cInfo = intInfo(cm[1]);
            const rest = cm[2].trim();
            if (cInfo && cInfo.w === vInfo.w && cInfo.s === vInfo.s && (isAtom(rest) || (rest.startsWith('(') && rest.endsWith(')') && splitTop(rest.slice(1, -1), ',').length === 1))) {
              // Ensure outer parens in rest actually match from index 0 to rest.length - 1
              if (isAtom(rest)) {
                preservesNarrowing = true;
              } else {
                let d = 0, closedEarly = false;
                for (let ci = 0; ci < rest.length - 1; ci++) {
                  if (rest[ci] === '(') d++;
                  else if (rest[ci] === ')') { d--; if (d === 0) { closedEarly = true; break; } }
                }
                if (!closedEarly) preservesNarrowing = true;
              }
            }
          }
        }
        if (!preservesNarrowing) continue;
      }
      const pure = isPureExpr(a.rhs);
      const atom = isAtom(a.rhs);
      if (!pure && !bareCall(a.rhs)) continue;
      const deps = new Set(identsOf(a.rhs));
      let j = i + 1;
      let blocked = false;
      for (; j < rs.length; j++) {
        const n = rs[j];
        if (n.removed) continue;
        if (n.indent !== r.indent || !isSimpleStmt(n)) {
          if (/^return\b/.test(n.code) && n.indent === r.indent) break;
          if (!reexecutable && n.indent === r.indent && /^(?:if|switch)\s*\(.*\)\s*\{$/.test(n.code) && countIdent(n.code, v) > 0) break;
          if (!reexecutable && n.indent === r.indent - 1 && /^\}\s*while\s*\(.*\);$/.test(n.code) && countIdent(n.code, v) > 0) break;
          blocked = true;
          break;
        }
        if (countIdent(n.code, v) > 0) break;
        if (!pure) { blocked = true; break; }
        const w = writesOf(n);
        if (w && deps.has(w)) { blocked = true; break; }
        if (readsMemory(a.rhs) && memWriteConflicts(a.rhs, n.code)) { blocked = true; break; }
      }
      if (blocked || j >= rs.length) continue;
      const use = rs[j];
      if (hasDistinctLiteralNotes(r, use)) continue;
      if (/^(?:if|switch)\s*\(.*\)\s*\{$/.test(use.code)) {
        // `v = e; if (v == 0) {` / `switch (v) {`: v is read once, in the test, and nowhere after it
        const cond = use.code.slice(use.code.indexOf('(') + 1, use.code.lastIndexOf(')'));
        const cnt = countIdent(cond, v);
        if (cnt !== 1 && !(atom && cnt > 1)) continue;
        if (!pure) {
          const rhsCall = bareCall(a.rhs);
          const rhsCallee = rhsCall ? /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rhsCall)?.[1] : null;
          const isIoCall = rhsCallee && /^(?:printf|fprintf|sprintf|snprintf|puts|putchar|fputs|fwrite|write|perror|__printf_chk)$/.test(rhsCallee);
          if (j !== i + 1 || cnt !== 1 || !rhsCall || isIoCall || a.rhs.length > 90 || !isPureExpr(cond) || /\?|&&|\|\|/.test(cond)) continue;
        } else {
          if (readsMemory(a.rhs) && !isPureExpr(cond)) continue;
          if (!atom && a.rhs.length > 90) continue;
          if (/\?|&&|\|\|/.test(cond) && !atom) continue;
        }
        const end = skipBlock(rs, j);
        if (end < 0 || mentions(rs, j + 1, end, v)) continue;
        if (!blockLeavesDead(rs, j, end, v, 0, new Set())) continue;
        const after = rs[end - 1];
        if (!scanDead(rs, end, use.indent, v, 0, new Set()) && !(after && deadAfter(rs, end - 1, v, r))) continue;
        const repl = importLiteralText(use, r, atom ? a.rhs : paren(a.rhs), !reexecutable);
        setRecCode(use, use.code.replace(/^(if|switch)\s*\((.*)\)\s*\{$/, (all, kw, c) => `${kw} (${replaceIdents(c, new Map([[v, repl]]))}) {`));
        markRecRemoved(r);
        changed = true;
        continue;
      }
      if (/^\}\s*while\s*\(.*\);$/.test(use.code)) {
        // `do { ... v = pure; } while (cond(v));`: v is only ever def'd at r and read in while cond
        const wm = /^\}\s*while\s*\((.*)\);$/.exec(use.code);
        const cond = wm ? wm[1] : '';
        const cnt = countIdent(cond, v);
        if (countIdent(a.rhs, v) > 0) continue;
        if (!pure || (cnt !== 1 && !(atom && cnt > 1)) || (!atom && a.rhs.length > 80)) continue;
        if (readsMemory(a.rhs) && !isPureExpr(cond)) continue;
        if (occurrences(v, r) !== cnt + (decls.has(v) && !decls.get(v).removed ? 1 : 0)) continue;
        const repl = importLiteralText(use, r, atom ? a.rhs : paren(a.rhs), !reexecutable);
        setRecCode(use, `} while (${replaceIdents(cond, new Map([[v, repl]]))});`);
        markRecRemoved(r);
        changed = true;
        continue;
      }
      const ua = parseAssign(use.code);
      const ucomp = !ua ? /^([A-Za-z_][A-Za-z0-9_]*)\s*((?:<<|>>|[-+*/%&|^])=)\s*(.+);$/.exec(use.code) : null;
      const rawStore = !ua && !ucomp ? /^(\*(?:\([^;]+?\)\s*)?[^;=]+?|[A-Za-z_][A-Za-z0-9_]*\s*\[[^;]+\]|[A-Za-z_][A-Za-z0-9_]*(?:->|\.)[A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(use.code) : null;
      const ustore = rawStore && !/[<>!=]=|==/.test(rawStore[1]) ? rawStore : null;
      const ustoreLhsCnt = ustore ? countIdent(ustore[1], v) : 0;
      const ustoreRhsCnt = ustore ? countIdent(ustore[2], v) : 0;
      if (ustore && ustoreLhsCnt > 0) {
        const total = ustoreLhsCnt + ustoreRhsCnt;
        if (!pure || (total > 1 && !atom) || (!atom && a.rhs.length > 90)) continue;
        if (!deadAfter(rs, j, v, r)) continue;
        if (readsMemory(a.rhs) && (!isPureExpr(ustore[1]) || !isPureExpr(ustore[2]))) continue;
        const repl = importLiteralText(use, r, atom ? a.rhs : paren(a.rhs), !reexecutable);
        const map = new Map([[v, repl]]);
        const newLhs = replaceIdents(ustore[1].trim(), map);
        const newRhs = ustoreRhsCnt > 0 ? replaceIdents(ustore[2].trim(), map) : ustore[2].trim();
        setRecCode(use, `${newLhs} = ${newRhs};`);
        markRecRemoved(r);
        changed = true;
        continue;
      }
      const target = ua
        ? ua.rhs
        : ucomp
          ? ucomp[3].trim()
          : ustore
            ? ustore[2].trim()
            : (/^return\s+(.+);$/.exec(use.code)?.[1] ?? (bareCall(use.code.slice(0, -1)) ? use.code.slice(0, -1) : null));
      if (target == null) continue;
      if (ucomp && ucomp[1] === v) continue;
      const n = countIdent(target, v);
      if (n === 0 || (n > 1 && !atom)) continue;
      if (!atom && !/^return\b/.test(use.code) && a.rhs.length > 90) continue;
      if (ua && ua.lhs !== v && !deadAfter(rs, j, v, r)) continue;
      if (!ua && !/^return\b/.test(use.code) && !deadAfter(rs, j, v, r)) continue;
      if (readsMemory(a.rhs) && (!isPureExpr(target) || (ustore && !isPureExpr(ustore[1])))) {
        // Allow pure memory read `v = *p; ... call(pure_args, v);` when all call arguments are pure
        let memIntoCallOk = false;
        if (pure && !ustore) {
          const bc = bareCall(target);
          if (bc) {
            const openP = bc.indexOf('(');
            const args = splitTop(bc.slice(openP + 1, -1), ',').map((x) => x.trim());
            if (args.every((x) => isPureExpr(x))) memIntoCallOk = true;
          }
        }
        if (!memIntoCallOk) continue;
      }
      if (!pure) {
        if (j !== i + 1) continue;
        const targetNoV = target.replace(new RegExp(String.raw`\b${v}\b`), '0');
        let callIntoCallOk = false;
        if (!isPureExpr(targetNoV)) {
          // Allow `v = f(a); g(pure_no_mem_args, v);` -> `g(pure_no_mem_args, f(a));`
          // Never inline side-effecting I/O calls (printf/puts/...) into another call's argument list.
          const rhsCall = bareCall(a.rhs);
          const rhsCallee = rhsCall ? /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rhsCall)?.[1] : null;
          const isIoCall = rhsCallee && /^(?:printf|fprintf|sprintf|snprintf|puts|putchar|fputs|fwrite|write|perror|__printf_chk)$/.test(rhsCallee);
          const bc = !isIoCall ? bareCall(target) : null;
          if (bc && n === 1) {
            const openP = bc.indexOf('(');
            const args = splitTop(bc.slice(openP + 1, -1), ',').map((x) => x.trim());
            const vArgs = args.filter((x) => countIdent(x, v) > 0);
            if (vArgs.length === 1 && (vArgs[0] === v || isPureExpr(vArgs[0]))) {
              const otherArgs = args.filter((x) => countIdent(x, v) === 0);
              if (otherArgs.every((x) => isPureExpr(x) && !readsMemory(x)) && target.length + a.rhs.length <= 120) {
                callIntoCallOk = true;
              }
            }
          }
          if (!callIntoCallOk) continue;
        }
      }
      const repl = importLiteralText(use, r, paren(a.rhs), !reexecutable);
      const replaced = replaceIdents(target, new Map([[v, repl]]));
      if (ua) setRecCode(use, `${ua.lhs} = ${replaced};`);
      else if (ucomp) setRecCode(use, `${ucomp[1]} ${ucomp[2]} ${replaced};`);
      else if (ustore) setRecCode(use, `${ustore[1]} = ${replaced};`);
      else if (/^return\b/.test(use.code)) setRecCode(use, `return ${replaced};`);
      else setRecCode(use, `${replaced};`);
      absorbRecSource(use, r);
      markRecRemoved(r);
      changed = true;
    }
    return changed;
  };

  // one variable per value: a reused register becomes several variables
  let noEntryVars = new Set();
  if (!reexecutable && options.splitVariables !== false && !overBudget()) {
    const candidates = new Set();
    for (const [name, d] of decls) {
      if (d.removed || sig.params.has(name) || addrTaken(name) || !/^(?:[xwqdsbh]\d{1,2}|local_(?:sp|frame)_m?[0-9A-Fa-f]+_*)$/.test(name)) continue;
      if (!intInfo(d.type) && !FLOAT_TYPES.has(d.type)) continue;
      candidates.add(name);
    }
    const taken = new Set();
    for (const r of live()) for (const id of identsOf(r.code)) taken.add(id);
    const split = splitWebs(live(), {
      isDecl: (r) => declRecs.has(r),
      candidates,
      bodyIndent,
      nameTaken: (n) => taken.has(n) || decls.has(n) || sig.params.has(n),
      _engine: options._engine,
    });
    if (split) noEntryVars = split.noEntry;
    if (split?.added.length) {
      for (const { base, name } of split.added) {
        const d = decls.get(base);
        const rec = { ...d.rec, code: `${d.type} ${name};` };
        const at = body.indexOf(d.rec);
        body.splice(at + 1, 0, rec);
        decls.set(name, { ...d, name, rec, init: null, removed: false });
        declRecs.add(rec);
        types.set(name, d.type);
      }
    }
  }

  // `v = w;` once, where w holds one value for the whole function: every v is w
  const propagateCopies = () => {
    let changed = false;
    const rs = stmtRecs();
    if (hasControlFlow(rs)) return false;
    const rsById = new Map();
    const rsIdx = new Map();
    for (let i = 0; i < rs.length; i++) {
      const r = rs[i];
      rsIdx.set(r, i);
      IDENT_RE.lastIndex = 0;
      let m;
      let seen = null;
      while ((m = IDENT_RE.exec(r.code)) !== null) {
        const id = m[0];
        if (!seen) seen = new Set();
        if (seen.has(id)) continue;
        seen.add(id);
        let list = rsById.get(id);
        if (!list) { list = []; rsById.set(id, list); }
        list.push(r);
      }
    }
    const writesOfName = (n) => {
      const list = rsById.get(n);
      if (!list) return [];
      const out = [];
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (!r.removed && writesAnywhere(r.code, n)) out.push(r);
      }
      return out;
    };
    for (const [v, d] of decls) {
      if (d.removed || sig.params.has(v) || addrTaken(v)) continue;
      const ws = writesOfName(v);
      if (ws.length !== 1) continue;
      const wIdx = rsIdx.get(ws[0]);
      if (!noEntryVars.has(v)) {
        // Also safe when `v = w;` is at top-level bodyIndent and no read of v precedes it
        if (ws[0].indent !== bodyIndent || d.init != null) continue;
        const vList = rsById.get(v) ?? [];
        let readBefore = false;
        for (let k = 0; k < vList.length; k++) {
          const r = vList[k];
          if (!r.removed && rsIdx.get(r) < wIdx && countIdent(r.code, v) > 0) { readBefore = true; break; }
        }
        if (readBefore) continue;
      }
      const a = parseAssign(ws[0].code);
      if (!a || a.lhs !== v || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.rhs)) continue;
      const w = a.rhs;
      if (w === v || addrTaken(w) || !(isLocal(w) || sig.params.has(w))) continue;
      if (!sameType(types.get(w) ?? '', d.type)) continue;
      const wws = writesOfName(w);
      if (sig.params.has(w)) {
        if (wws.length) continue;
      } else {
        // one assignment, at the top level (it runs once), before the copy
        if (wws.length !== 1 || wws[0].indent !== bodyIndent || !noEntryVars.has(w)) continue;
        if (rsIdx.get(wws[0]) > wIdx) continue;
        const wa = parseAssign(wws[0].code);
        if (!wa || wa.lhs !== w) continue;
      }
      const prev = wIdx > 0 ? rs[wIdx - 1] : null;
      if (prev && BRACELESS_HEAD_RE.test(prev.code)) continue;
      const map = new Map([[v, w]]);
      const vList = rsById.get(v) ?? [];
      let wList = rsById.get(w);
      if (!wList) { wList = []; rsById.set(w, wList); }
      const wSet = new Set(wList);
      for (let k = 0; k < vList.length; k++) {
        const r = vList[k];
        if (r === ws[0] || r.removed) continue;
        if (countIdent(r.code, v)) {
          setRecCode(r, replaceIdents(r.code, map));
          if (!wSet.has(r)) { wList.push(r); wSet.add(r); }
        }
      }
      for (const [, od] of decls) {
        if (!od.removed && od.rec !== d.rec && countIdent(od.rec.code, v)) {
          setRecCode(od.rec, replaceIdents(od.rec.code, map));
        }
      }
      markRecRemoved(ws[0]);
      removeDecl(v);
      noEntryVars.delete(v);
      changed = true;
    }
    return changed;
  };

  // 5. folding to a fixpoint
  for (let round = 0; round < (body.length > 400 ? 12 : 24); round++) {
    if (overBudget()) break;
    if (round > 0) refreshAddrTaken();
    let changed = eliminateDeadAndNops(stmtRecs(), { body, bodyIndent });
    if (changed) identIndexReady = false;
    changed = propagateCopies() || changed;
    changed = propagateStraightLineCopies() || changed;
    changed = mergeParameterCopies() || changed;
    changed = foldCalleeSaved() || changed;
    changed = forwardSubstitute() || changed;
    changed = propagateConstants() || changed;
    changed = recoverDivisions() || changed;
    const rs = live();
    // write-only locals (O(N) inverted index per round)
    const idToRecs = new Map();
    for (let ri = 0; ri < rs.length; ri++) {
      const r = rs[ri];
      if (r.removed) continue;
      for (const id of new Set(identsOf(r.code))) {
        let list = idToRecs.get(id);
        if (!list) { list = []; idToRecs.set(id, list); }
        list.push(r);
      }
    }
    for (const [name, d] of decls) {
      if (d.removed || name === 'sp' || (name.startsWith('__') && name !== '__hex_nzcv')) continue;
      if (d.init != null && !isPureExpr(d.init)) continue;
      let ok = true;
      const writes = [];
      const hits = idToRecs.get(name) ?? [];
      for (let hi = 0; hi < hits.length; hi++) {
        const r = hits[hi];
        if (r.removed || r === d.rec) continue;
        const c = countIdent(r.code, name);
        if (!c) continue;
        const a = parseAssign(r.code);
        if (a && a.lhs === name && c === 1) { writes.push({ r, a }); continue; }
        ok = false;
        break;
      }
      if (!ok) continue;
      for (const { r, a } of writes) {
        const prevIdx = rs.indexOf(r) - 1;
        if (prevIdx >= 0 && BRACELESS_HEAD_RE.test(rs[prevIdx].code)) { ok = false; break; }
        if (!isPureExpr(a.rhs) && !bareCall(a.rhs)) { ok = false; break; }
      }
      if (!ok) continue;
      for (const { r, a } of writes) {
        if (isPureExpr(a.rhs)) markRecRemoved(r);
        else setRecCode(r, `${bareCall(a.rhs)};`);
      }
      removeDecl(name);
      changed = true;
    }
    // individual dead stores: `v = e;` whose value nobody reads
    {
      const ss = stmtRecs();
      for (let i = 0; i < ss.length; i++) {
        if (overBudgetStep()) break;
        const r = ss[i];
        if (r.removed || !isSimpleStmt(r)) continue;
        if (i > 0 && BRACELESS_HEAD_RE.test(ss[i - 1].code)) continue;
        const a = parseAssign(r.code);
        if (!a || !isLocal(a.lhs) || addrTaken(a.lhs) || !deadAfter(ss, i, a.lhs)) continue;
        if (isPureExpr(a.rhs)) markRecRemoved(r);
        else if (bareCall(a.rhs)) setRecCode(r, `${bareCall(a.rhs)};`);
        else continue;
        changed = true;
      }
    }
    // dead pre-call argument register stores (Lane 6 mirror)
    {
      const liveLocals = new Set();
      for (const [ln, ld] of decls) {
        if (!ld.removed) liveLocals.add(ln);
      }
      if (eliminateDeadPreCallStores(body, stmtRecs(), {
        declRecs,
        decls,
        isLocal: (n) => liveLocals.has(n),
        isPureExpr,
        markRecRemoved,
        overBudgetStep,
      })) {
        identIndexReady = false;
        changed = true;
      }
    }
    // single literal assignment that dominates every read (structured code: every
    // later read sits inside the block that holds the assignment)
    {
      const ss = stmtRecs();
      if (!hasControlFlow(ss)) {
        for (let pi = 0; pi < ss.length; pi++) {
          const rec = ss[pi];
          if (rec.removed || !isSimpleStmt(rec)) continue;
          if (pi > 0 && BRACELESS_HEAD_RE.test(ss[pi - 1].code)) continue;
          const a = parseAssign(rec.code);
          if (!a || !isLocal(a.lhs) || !LITERAL_RE.test(a.rhs)) continue;
          const name = a.lhs;
          if (addrTaken(name) || losesLiteralConversion(types.get(name), a.rhs)) continue;
          let usedBefore = false;
          for (let k = 0; k < pi; k++) {
            if (!ss[k].removed && countIdent(ss[k].code, name) > 0) { usedBefore = true; break; }
          }
          if (usedBefore) continue;
          const others = [];
          let lastRead = -1;
          let writtenLater = false;
          for (let k = pi + 1; k < ss.length; k++) {
            const r = ss[k];
            if (r.removed || countIdent(r.code, name) === 0) continue;
            if (writesAnywhere(r.code, name)) { writtenLater = true; break; }
            others.push(r);
            lastRead = k;
          }
          if (writtenLater) continue;
          if (lastRead >= 0) {
            let escaped = false;
            for (let k = pi + 1; k <= lastRead; k++) {
              if (!ss[k].removed && ss[k].indent < rec.indent) { escaped = true; break; }
            }
            if (escaped) continue;
          }
          const map = new Map([[name, a.rhs]]);
          for (const r of others) setRecCode(r, replaceIdents(r.code, map));
          markRecRemoved(rec);
          removeDecl(name);
          changed = true;
        }
      }
    }
    // cosmetics
    for (const r of live()) {
      if (declRecs.has(r)) continue;
      const next = simplifyStatement(simplifyExpr(r.code, ctx), ctx);
      if (next !== r.code) { setRecCode(r, next); changed = true; }
    }
    if (!changed) break;
  }

  // 64-bit register locals whose every read only looks at the low 32 bits are
  // 32-bit locals: `uint64 x8; x8 = (uint32_t)(...); if ((int32_t)x8 > 0)`
  // -> `unsigned int v1; v1 = ...; if ((int)v1 > 0)`.
  {
    refreshAddrTaken();
    const TRUNC32 = /^\((?:uint32_t|uint32|int32_t|int32)\)/;
    const TRUNC_CAST_RE = new RegExp(String.raw`\((?:${INT_TYPE_ALT})\)`, 'g');
    /** Low 32 bits of `e` depend only on low 32 bits of its operands. */
    const truncSafe = (e) => {
      const t = e.replace(TRUNC_CAST_RE, ' ');
      if (/>>|\/|%|[<>]=?|==|!=|\?|\[|->|\.|&&|\|\|/.test(t.replace(/<</g, '  '))) return false;
      if (/(?:^|[(+\-*&|^~=,])\s*\*/.test(t)) return false; // a dereference
      if (/[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(t)) return false; // a call
      return /^[\sA-Za-z0-9_()+\-*&|^~<]*$/.test(t);
    };
    const rhsTruncated = (rhs) => {
      const m = TRUNC32.exec(rhs.trim());
      if (!m) return null;
      const rest = rhs.trim().slice(m[0].length).trim();
      return isUnaryExpr(rest) ? rest : null;
    };
    const curLive = live();
    const liveById = new Map();
    for (let li = 0; li < curLive.length; li++) {
      const r = curLive[li];
      IDENT_RE.lastIndex = 0;
      let m;
      let seen = null;
      while ((m = IDENT_RE.exec(r.code)) !== null) {
        const id = m[0];
        if (!seen) seen = new Set();
        if (seen.has(id)) continue;
        seen.add(id);
        let list = liveById.get(id);
        if (!list) { list = []; liveById.set(id, list); }
        list.push(r);
      }
    }
    for (const [name, d] of decls) {
      if (d.removed || !/^(?:uint64|uint64_t)$/.test(d.type) || addrTaken(name)) continue;
      if (d.init != null && !(LITERAL_RE.test(d.init) || sig.params.has(d.init) || isLocal(d.init))) continue;
      const hits = liveById.get(name);
      if (!hits || !hits.length) continue;
      const castedReadRe = new RegExp(String.raw`\((?:uint32_t|uint32|int32_t|int32)\)\s*${name}\b`, 'g');
      let ok = true;
      let reads = 0;
      for (let hi = 0; hi < hits.length; hi++) {
        const r = hits[hi];
        if (r === d.rec) continue;
        const total = countIdent(r.code, name);
        if (!total) continue;
        const a = parseAssign(r.code);
        const rm = /^return\s+(.+);$/.exec(r.code);
        const ownWrite = a && a.lhs === name;
        const rhs = a ? a.rhs : rm ? rm[1] : null;
        const inner = rhs != null ? rhsTruncated(rhs) : null;
        const readsHere = total - (ownWrite ? 1 : 0);
        reads += readsHere;
        if (!readsHere) {
          if (!ownWrite) { ok = false; break; }
          if (rhs != null) {
            const g3Wasm = classifyExprWasm(rhs, HEX_IDA_EXPR_IS_PTR_NARROW_GUARD);
            const g3Hit = g3Wasm !== null
              ? (g3Wasm & HEX_IDA_EXPR_IS_PTR_NARROW_GUARD) !== 0
              : /(?:&global_|^\s*\(uintptr_t\)|^\s*\((?:_QWORD|uint64|void)\s*\*\))/.test(rhs);
            if (g3Hit) {
              ok = false;
              break;
            }
          }
          continue;
        }
        const casted = (r.code.match(castedReadRe) || []).length;
        if (casted === readsHere) continue;
        // reads inside a 32-bit truncation of + - * & | ^ ~ << only
        const truncCtx = inner != null && truncSafe(inner) && (rm ? /^(?:int32_t|int32|int)$|^(?:uint32_t|uint32)$/.test(String(sig.ret)) || intInfo(sig.ret)?.w === 32 : true);
        if (truncCtx && (!a || intInfo(types.get(a.lhs))?.w >= 32)) continue;
        ok = false;
        break;
      }
      if (!ok || !reads) continue;
      // rewrite
      d.type = 'uint32_t';
      setRecCode(d.rec, d.rec.code.replace(/^(?:uint64|uint64_t)\s+/, 'uint32_t '));
      types.set(name, 'uint32_t');
      const stripU32Re = new RegExp(String.raw`\((?:uint32_t|uint32)\)\s*(${name})\b`, 'g');
      for (let hi = 0; hi < hits.length; hi++) {
        const r = hits[hi];
        if (r === d.rec || !countIdent(r.code, name)) continue;
        let code = r.code.replace(stripU32Re, '$1');
        const a = parseAssign(code);
        if (a && a.lhs === name) {
          const inner = rhsTruncated(a.rhs);
          if (inner != null && /^\((?:uint32_t|uint32)\)/.test(a.rhs.trim())) code = `${name} = ${inner};`;
        }
        setRecCode(r, dropRedundantParens(code));
      }
    }
    // parameters only ever read through a 32-bit cast are 32-bit parameters (IDA: `int a1`)
    if (!reexecutable) {
      for (const [param, ptype] of sig.params) {
        const info = intInfo(ptype);
        if (!info || info.w !== 64 || isWritten(param) || addrTaken(param)) continue;
        const hits = liveById.get(param);
        if (!hits || !hits.length) continue;
        const signedRe = new RegExp(String.raw`\((?:int32_t|int32|int)\)\s*${param}\b`, 'g');
        const unsignedRe = new RegExp(String.raw`\((?:uint32_t|uint32)\)\s*${param}\b`, 'g');
        let total = 0;
        let signed = 0;
        let unsigned = 0;
        for (let hi = 0; hi < hits.length; hi++) {
          const c = hits[hi].code;
          total += countIdent(c, param);
          signed += (c.match(signedRe) || []).length;
          unsigned += (c.match(unsignedRe) || []).length;
        }
        if (!total || signed + unsigned !== total) continue;
        const narrow = signed ? 'int32_t' : 'uint32_t';
        const castRe = signed
          ? new RegExp(String.raw`\((?:int32_t|int32|int)\)\s*(${param})\b`, 'g')
          : new RegExp(String.raw`\((?:uint32_t|uint32)\)\s*(${param})\b`, 'g');
        for (let hi = 0; hi < hits.length; hi++) setRecCode(hits[hi], dropRedundantParens(hits[hi].code.replace(castRe, '$1')));
        sigRec.code = sigRec.code.replace(new RegExp(String.raw`([(,]\s*)[^,()]*?\b${param}\s*(?=[,)])`), `$1${narrow} ${param}`);
        sig.params.set(param, narrow);
        types.set(param, narrow);
      }
    }
  }

  // Re-run lightweight copy/forward/DCE folding now that 64->32 narrowing aligned types
  for (let round = 0; round < 4; round++) {
    if (overBudget()) break;
    if (round > 0) refreshAddrTaken();
    let changed = eliminateDeadAndNops(stmtRecs(), { body, bodyIndent });
    if (changed) identIndexReady = false;
    changed = propagateCopies() || changed;
    changed = propagateStraightLineCopies() || changed;
    changed = forwardSubstitute() || changed;
    changed = propagateConstants() || changed;
    const curLive = live();
    const curLiveById = new Map();
    for (let ri = 0; ri < curLive.length; ri++) {
      const r = curLive[ri];
      if (r.removed) continue;
      for (const id of new Set(identsOf(r.code))) {
        let list = curLiveById.get(id);
        if (!list) { list = []; curLiveById.set(id, list); }
        list.push(r);
      }
    }
    for (const [name, d] of decls) {
      if (d.removed || name === 'sp' || name.startsWith('__')) continue;
      if (d.init != null && !isPureExpr(d.init)) continue;
      let ok = true;
      const writes = [];
      const hits = curLiveById.get(name) ?? [];
      for (let hi = 0; hi < hits.length; hi++) {
        const r = hits[hi];
        if (r.removed || r === d.rec) continue;
        const c = countIdent(r.code, name);
        if (!c) continue;
        const a = parseAssign(r.code);
        if (a && a.lhs === name && c === 1) { writes.push({ r, a }); continue; }
        ok = false;
        break;
      }
      if (!ok) continue;
      for (const { r, a } of writes) {
        const prevIdx = curLive.indexOf(r) - 1;
        if (prevIdx >= 0 && BRACELESS_HEAD_RE.test(curLive[prevIdx].code)) { ok = false; break; }
        if (!isPureExpr(a.rhs) && !bareCall(a.rhs)) { ok = false; break; }
      }
      if (!ok) continue;
      for (const { r, a } of writes) {
        if (isPureExpr(a.rhs)) markRecRemoved(r);
        else setRecCode(r, `${bareCall(a.rhs)};`);
      }
      removeDecl(name);
      changed = true;
    }
    for (const r of live()) {
      if (declRecs.has(r)) continue;
      const next = simplifyStatement(simplifyExpr(r.code, ctx), ctx);
      if (next !== r.code) { setRecCode(r, next); changed = true; }
    }
    if (!changed) break;
  }

  // drop `= 0` initializers that every path overwrites before reading
  dropDefinitelyAssignedInits(live(), decls);

  // 7. names, types and layout
  const used = new Set();
  for (const r of [sigRec, ...live()]) for (const id of identsOf(r.code)) used.add(id);
  const rename = new Map();
  let next = 1;
  const bodyIdxMap = new Map();
  for (let i = 0; i < body.length; i++) bodyIdxMap.set(body[i], i);
  const protectedDwarfNames = new Set(
    Array.isArray(dwarfStackVars)
      ? dwarfStackVars.map((v) => v?.name).filter((n) => typeof n === 'string' && n.length > 0)
      : [],
  );
  const declOrder = [...decls].sort((x, y) => (bodyIdxMap.get(x[1].rec) ?? -1) - (bodyIdxMap.get(y[1].rec) ?? -1));
  const willRename = new Set();
  for (const [name, d] of declOrder) {
    if (!d.removed && RENAMEABLE_RE.test(name) && !sig.params.has(name) && !protectedDwarfNames.has(name)) {
      willRename.add(name);
    }
  }
  for (const [name, d] of declOrder) {
    if (!willRename.has(name)) continue;
    let v;
    do { v = `v${next++}`; } while ((used.has(v) && !willRename.has(v)) || sig.params.has(v));
    rename.set(name, v);
    if (REGISTER_NAME_RE.test(name.replace(/_\d+$/, ''))) d.regComment = `// ${name.replace(/_\d+$/, '')}`;
    else if (/^local_(?:sp|frame)_([0-9A-Fa-f]+)_*$/.test(name)) d.regComment = `// [sp+0x${/^local_(?:sp|frame)_([0-9A-Fa-f]+)_*$/.exec(name)[1].toUpperCase()}]`;
  }
  const typeMap = new Map([...INT_TYPES].filter(([k]) => k !== 'int' && k !== 'size_t').map(([k, v]) => [k, v.ida]));
  const finish = reexecutable
    ? (code) => replaceIdents(code, rename)
    : (code) => replaceIdents(replaceIdents(code, rename), typeMap);
  for (const r of live()) r.code = finish(r.code);
  for (const [, d] of decls) if (!d.removed && d.regComment && !d.rec.cmt) d.rec.cmt = d.regComment;
  if (!reexecutable) {
    sigRec.code = replaceIdents(sigRec.code, typeMap);
    retypePointers(sigRec, live(), [...decls.values()].filter((d) => !d.removed).map((d) => d.rec), sig, false);
  }
  const renamedFloatNames = new Set();
  for (const [orig, t] of types) {
    if (FLOAT_TYPES.has(t)) renamedFloatNames.add(rename.get(orig) ?? orig);
  }

  // casts that keep the value, and 64-bit locals that only hold 32 bits (typed expression trees)
  if (options.tidyExpressions !== false && !overBudget()) {
    const now = parseSignature(sigRec.code);
    if (now) {
      const unshadowedParams = shadowedDeclNames.size
        ? new Map([...now.params].filter(([k]) => !shadowedDeclNames.has(k)))
        : now.params;
      tidyExpressions({
        globalTypes: options.globalTypes ?? null,
        recs: live(),
        declRecs: [...decls.values()].filter((d) => !d.removed).map((d) => d.rec),
        params: unshadowedParams,
        ret: now.ret,
        sigRec,
        reexecutable,
      });
    }
  }
  // Lane 1 parity: after tidyExpressions, re-run structureLoops once if goto + label remain
  if (options.structure !== false && body.length <= 2000) {
    let hasGotoPostTidy = false;
    let hasLabelPostTidy = false;
    for (let gi = 0; gi < body.length; gi++) {
      const gr = body[gi];
      if (!gr || gr.removed || gr.blank) continue;
      if (!hasGotoPostTidy && (/^goto\b/.test(gr.code) || gr.code.includes('goto '))) hasGotoPostTidy = true;
      if (!hasLabelPostTidy && LABEL_RE.test(gr.code)) hasLabelPostTidy = true;
      if (hasGotoPostTidy && hasLabelPostTidy) break;
    }
    if (hasGotoPostTidy && hasLabelPostTidy && !overBudget()) {
      const floatsPostTidy = new Set();
      if (sig?.params) {
        for (const [pn, pt] of sig.params) if (FLOAT_TYPES.has(pt)) floatsPostTidy.add(pn);
      }
      for (const r of body) {
        const fm = /^(?:float|double)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(r.code);
        if (fm) floatsPostTidy.add(fm[1]);
      }
      const loopedPostTidy = runStageHook(options, 'structureLoops', {
        body,
        recs: body,
        bodyIndent,
        sig,
        sigRec,
        makeRec,
        negate: tagStdSimplifyNegate((cond) => simplifyNegations(`!(${cond})`, (n) => floatsPostTidy.has(n) || /^[dsqhb]\d+$/.test(n))),
        options: { ...options, skipFlattenElse: true },
      }, null);
      if (loopedPostTidy) {
        body = expandOneLiners(loopedPostTidy);
        for (const br of body) {
          if (!br.removed && !br.blank && br.indent === bodyIndent && br.kind !== 'decl' && parseDecl(br.code)) {
            br.kind = 'decl';
          }
        }
      }
    }
  }
  // §3 Stage 2 (L2 -> L3): pointer rewrite hook (bails cleanly on null)
  if (!overBudget()) {
    const nowSig = parseSignature(sigRec.code) ?? sig;
    const ptrOpts = {
      ...options,
      reexecutable,
      inferStructs: options.inferStructs !== false,
      ...(dwarfStackVars ? { dwarfStackVars } : {}),
    };
    const ptrRes = runStageHook(options, 'rewritePointers', {
      recs: live(),
      declRecs: [...decls.values()].filter((d) => !d.removed).map((d) => d.rec),
      sig: nowSig,
      sigRec,
      prelude,
      openRec: recs[open],
      closeRec: recs[close],
      bodyIndent,
      options: ptrOpts,
    }, null);
    if (ptrRes) {
      body = ptrRes;
      if (!reexecutable) {
        for (const r of body) {
          if (!r.blank && !r.removed && r.code.includes('ULL') && r.code.includes('[')) {
            r.code = r.code.replace(/(\[\s*[A-Za-z_][A-Za-z0-9_]*\s*\*\s*)(\d+)ULL(\s*[+\-\]])/g, (all, pre, num, post) => (BigInt(num) < 0x80000000n ? `${pre}${num}${post}` : all));
          }
        }
      }
      declRecs.clear();
      for (const r of body) {
        if (!r.blank && !r.removed && r.indent === bodyIndent && (r.kind === 'decl' || parseDecl(r.code) != null) && !/^return\b/.test(r.code)) {
          declRecs.add(r);
        }
      }
    }
  }
  if (reexecutable) {
    const nowAfterTidy = parseSignature(sigRec.code) ?? sig;
    retypePointers(sigRec, live(), [...decls.values()].filter((d) => !d.removed).map((d) => d.rec), nowAfterTidy, true);
  }
  const prePostSnap = reexecutable ? body.map((r) => `${r.removed ? 1 : 0}:${r.code}`) : null;
  // Post-tidyExpressions polish: fold compound assigns, `v = e; return v;`, and newly dead locals
  if (!reexecutable) {
    const postSig = parseSignature(sigRec.code);
    const postTypes = new Map([...(postSig ? postSig.params : sig.params)]);
    const postArrayTypes = new Map();
    const postDecls = new Map();
    for (const r of live()) {
      if (r.blank || r.indent !== bodyIndent) continue;
      if (declRecs.has(r)) {
        const d = parseDecl(r.code);
        if (d) { postTypes.set(d.name, d.type); postDecls.set(d.name, { ...d, rec: r }); continue; }
      }
      const arrM = /^((?:(?:const|unsigned|signed)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\]/.exec(r.code);
      if (arrM && isTypeName(arrM[1])) postArrayTypes.set(arrM[2], normType(arrM[1]));
    }
    const TYPE_BYTES = new Map([
      ['_BYTE', 1], ['char', 1], ['unsigned char', 1], ['signed char', 1], ['__int8', 1], ['unsigned __int8', 1],
      ['_WORD', 2], ['short', 2], ['unsigned short', 2], ['__int16', 2], ['unsigned __int16', 2],
      ['_DWORD', 4], ['int', 4], ['unsigned int', 4], ['float', 4], ['__int32', 4], ['unsigned __int32', 4],
      ['_QWORD', 8], ['__int64', 8], ['unsigned __int64', 8], ['double', 8],
      ['_OWORD', 16], ['__int128', 16], ['unsigned __int128', 16],
    ]);
    const derefType = (pt) => {
      const n = normType(pt);
      if (!n.endsWith('*')) return null;
      const inner = normType(n.slice(0, -1).replace(/^const\s+/, ''));
      return inner || null;
    };
    // Optional struct field type map parsed from any `struct Name { ... };` declarations in input lines
    const postStructFields = new Map();
    {
      let curStruct = null;
      for (const l of lines) {
        const raw = typeof l === 'string' ? l : (l?.text ?? '');
        if (!curStruct && (!raw || !raw.includes('struct '))) continue;
        const t = String(raw).trim();
        const sm = /^struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(t);
        if (sm) {
          curStruct = new Map();
          postStructFields.set(sm[1], curStruct);
          const inlineBody = t.slice(t.indexOf('{') + 1);
          const endBrace = inlineBody.indexOf('}');
          const parts = (endBrace >= 0 ? inlineBody.slice(0, endBrace) : inlineBody).split(';');
          for (const p of parts) {
            const fd = parseDecl(`${p.trim()};`);
            if (fd) curStruct.set(fd.name, fd.type);
          }
          if (endBrace >= 0) curStruct = null;
          continue;
        }
        if (curStruct) {
          if (t.includes('}')) { curStruct = null; continue; }
          const fd = parseDecl(t);
          if (fd) curStruct.set(fd.name, fd.type);
        }
      }
    }
    const scaleByteTerm = (term, sz) => {
      const t = term.trim();
      const constM = /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(t);
      if (constM) {
        const val = Number(constM[1]);
        return (Number.isSafeInteger(val) && val >= 0 && val % sz === 0) ? String(val / sz) : null;
      }
      const mulR = /^(.+?)\s*\*\s*(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(t);
      if (mulR && isUnaryExpr(mulR[1].trim())) {
        const c = Number(mulR[2]);
        if (Number.isSafeInteger(c) && c > 0 && c % sz === 0) {
          const q = c / sz;
          return q === 1 ? mulR[1].trim() : `${mulR[1].trim()} * ${q}`;
        }
      }
      const mulL = /^(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*\s*\*\s*(.+)$/.exec(t);
      if (mulL && isUnaryExpr(mulL[2].trim())) {
        const c = Number(mulL[1]);
        if (Number.isSafeInteger(c) && c > 0 && c % sz === 0) {
          const q = c / sz;
          return q === 1 ? mulL[2].trim() : `${q} * ${mulL[2].trim()}`;
        }
      }
      // Handle `(expr << k)` or `((expr) << k)` where `1 << k` is a multiple of `sz`
      const unwrappedSh = t.startsWith('(') && matchParen(t, 0) === t.length - 1 ? t.slice(1, -1).trim() : t;
      const shIdx = unwrappedSh.lastIndexOf('<<');
      if (shIdx > 0) {
        const shRight = /^\s*(\d+)\s*$/.exec(unwrappedSh.slice(shIdx + 2));
        if (shRight) {
          const sh = Number(shRight[1]);
          const shLeft = unwrappedSh.slice(0, shIdx).trim();
          let bal = 0;
          let balOk = true;
          for (let k = 0; k < shLeft.length; k++) {
            if (shLeft[k] === '(') bal++;
            else if (shLeft[k] === ')' && --bal < 0) { balOk = false; break; }
          }
          if (balOk && bal === 0 && sh >= 0 && sh <= 6 && (1 << sh) % sz === 0) {
            const q = (1 << sh) / sz;
            if (q === 1) return shLeft;
            const log2q = Math.log2(q);
            if (Number.isInteger(log2q) && log2q > 0) return `(${shLeft} << ${log2q})`;
          }
        }
      }
      return null;
    };
    const simplifyAddrDerefCasts = (code) => {
      if (!code.includes('(unsigned __int64)') || !code.includes('*(')) return code;
      let s = code;
      // 1. *(T *)((unsigned __int64)BASE + byte_offset_terms) using balanced matchParen
      {
        for (let guard = 0; guard < 8; guard++) {
          RE_W7_ADDR_DEREF_HEAD.lastIndex = 0;
          let replaced = false;
          let m;
          while ((m = RE_W7_ADDR_DEREF_HEAD.exec(s)) !== null) {
            const pre = m[1];
            const rawT = m[2];
            const nt = normType(rawT);
            const sz = TYPE_BYTES.get(nt) ?? TYPE_BYTES.get(rawT.trim());
            if (!sz) continue;
            const outerOpen = s.indexOf('(', m.index + pre.length + 1);
            const castClose = matchParen(s, outerOpen);
            if (castClose < 0) continue;
            const exprOpen = s.indexOf('(', castClose + 1);
            if (exprOpen < 0) continue;
            const exprClose = matchParen(s, exprOpen);
            if (exprClose < 0) continue;
            const inner = s.slice(m.index + m[0].length, exprClose).trim();
            // Handle `(((unsigned __int64)base + a) + b)` where RE_W7_ADDR_DEREF_HEAD consumed the inner `(`
            const hadInnerParen = /\(\s*\(\s*\(unsigned __int64\)/.test(m[0]);
            let terms;
            if (hadInnerParen) {
              // Find the closing `)` matching the inner `(`
              let d = 1;
              let innerEnd = -1;
              for (let k = 0; k < inner.length; k++) {
                if (inner[k] === '(') d++;
                else if (inner[k] === ')') { d--; if (d === 0) { innerEnd = k; break; } }
              }
              if (innerEnd < 0) continue;
              const leftPart = inner.slice(0, innerEnd).trim();
              const rightPart = inner.slice(innerEnd + 1).trim();
              if (!rightPart.startsWith('+')) continue;
              terms = [...splitTop(leftPart, '+'), ...splitTop(rightPart.slice(1).trim(), '+')];
            } else {
              terms = splitTop(inner, '+');
            }
            if (terms.length < 2 || terms.length > 4) continue;
            let rawBase = terms[0].trim();
            let baseConstOff = 0;
            // Handle `(stack_buf + 228)` as base
            if (rawBase.startsWith('(') && matchParen(rawBase, 0) === rawBase.length - 1) {
              const bp = rawBase.slice(1, -1).trim();
              const bm = /^([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*(\d+)$/.exec(bp);
              if (bm) {
                rawBase = bm[1];
                baseConstOff = Number(bm[2]);
              }
            }
            const base = rawBase.replace(/\s+/g, '');
            const isGlobal = /^&global_[0-9A-Fa-f]+$/.test(base);
            const isId = /^[A-Za-z_][A-Za-z0-9_]*$/.test(base);
            if (!isGlobal && !isId) continue;
            const arrT = isId ? postArrayTypes.get(base) : null;
            const ptrT = isId && !arrT ? postTypes.get(base) : null;
            const isPtr = !!(ptrT && ptrT.includes('*'));
            if (!isGlobal && !arrT && !isPtr) continue;
            const elemT = arrT ?? (isPtr ? derefType(ptrT) : null);
            const baseSz = elemT ? (TYPE_BYTES.get(normType(elemT)) ?? TYPE_BYTES.get(elemT)) : null;
            const scaled = [];
            if (baseConstOff !== 0) {
              if (!baseSz || (baseConstOff * baseSz) % sz !== 0) continue;
              scaled.push(String((baseConstOff * baseSz) / sz));
            }
            let ok = true;
            for (let ti = 1; ti < terms.length; ti++) {
              const sc = scaleByteTerm(terms[ti], sz);
              if (sc == null) { ok = false; break; }
              if (sc !== '0') scaled.push(sc);
            }
            if (!ok) continue;
            const idxExpr = scaled.length ? scaled.join(' + ') : '0';
            const rep = (elemT && sameType(elemT, nt))
              ? `${pre}${base}[${idxExpr}]`
              : `${pre}((${rawT.trim()} *)${base})[${idxExpr}]`;
            s = s.slice(0, m.index) + rep + s.slice(exprClose + 1);
            replaced = true;
            break;
          }
          if (!replaced) break;
        }
      }
      return s;
    };
    const postCtx = {
      types: postTypes,
      ret: postSig?.ret ?? sig.ret,
      isFloatName: (n) => !shadowedDeclNames.has(n) && FLOAT_TYPES.has(postTypes.get(n) ?? ''),
      isIntegerAtom: (a) => LITERAL_RE.test(a) || (!shadowedDeclNames.has(a) && intInfo(postTypes.get(a)) != null),
      widthOf: (a) => (shadowedDeclNames.has(a) ? null : (intInfo(postTypes.get(a))?.w ?? null)),
    };
    const postAddrTakenSet = new Set();
    for (const r of live()) {
      if (!r.code.includes('&')) continue;
      const c = (r.code.includes('&&') || r.code.includes('&=')) ? r.code.replace(/&&|&=/g, '  ') : r.code;
      for (const m of c.matchAll(/&[\s(]*([A-Za-z_][A-Za-z0-9_]*)\b/g)) postAddrTakenSet.add(m[1]);
    }
    const postAddrTaken = (name) => postAddrTakenSet.has(name);
    for (let pass = 0; pass < (body.length > 400 ? 2 : 3); pass++) {
      if (overBudget()) break;
      let touched = false;
      const cur = live().filter((r) => !declRecs.has(r));
      // Precompute total mention count and last mention index per identifier in cur (O(N)) for fast dead-after checks
      const mentionCounts = new Map();
      const lastMentionIdx = new Map();
      let hasPostGotoOrLabel = false;
      for (let k = 0; k < cur.length; k++) {
        if (!hasPostGotoOrLabel && (LABEL_RE.test(cur[k].code) || /^goto\b/.test(cur[k].code))) hasPostGotoOrLabel = true;
        for (const id of identsOf(cur[k].code)) {
          mentionCounts.set(id, (mentionCounts.get(id) ?? 0) + 1);
          lastMentionIdx.set(id, k);
        }
      }
      const postDeadAfter = (rs, idx, name, def = null) => {
        const defCnt = def ? countIdent(def.code, name) : 0;
        const idxCnt = countIdent(rs[idx].code, name);
        if ((mentionCounts.get(name) ?? 0) <= defCnt + idxCnt) return true;
        if (!hasPostGotoOrLabel && rs[idx].indent === bodyIndent && (lastMentionIdx.get(name) ?? -1) <= idx) return true;
        const ind = rs[idx].indent;
        for (let k = idx + 1; k < rs.length; k++) {
          const n = rs[k];
          if (n.removed || n.blank) continue;
          if (n.indent !== ind) return false;
          if (LABEL_RE.test(n.code) || /^(?:case\b|default\s*:)/.test(n.code)) return false;
          if (/^return\b/.test(n.code)) return countIdent(n.code, name) === 0;
          if (!isSimpleStmt(n)) return false;
          const a = parseAssign(n.code);
          if (a && a.lhs === name) return countIdent(a.rhs, name) === 0;
          if (countIdent(n.code, name) > 0) return false;
        }
        return ind === bodyIndent;
      };
      const matchBracket = (s, open) => {
        let depth = 0;
        for (let k = open; k < s.length; k++) {
          const ch = s[k];
          if (ch === '[') depth++;
          else if (ch === ']') { depth--; if (depth === 0) return k; }
        }
        return -1;
      };
      const inferPostExprType = (expr) => {
        let s = String(expr ?? '').trim();
        while (s.startsWith('(') && s.endsWith(')') && matchParen(s, 0) === s.length - 1) {
          s = s.slice(1, -1).trim();
        }
        if (!s) return null;
        if (s.startsWith('(')) {
          const close = matchParen(s, 0);
          if (close > 1 && close < s.length - 1) {
            const castT = s.slice(1, close).trim();
            const rest = s.slice(close + 1).trim();
            if ((isTypeName(castT) || /\*$/.test(castT)) && isUnaryExpr(rest)) return normType(castT);
          }
        }
        const derefCast = /^\*\s*\(([^()]+)\*\)\s*/.exec(s);
        if (derefCast && isUnaryExpr(s.slice(derefCast[0].length).trim())) {
          const baseT = derefCast[1].trim();
          if (isTypeName(baseT) || /\*$/.test(baseT)) return normType(baseT);
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
          if (postTypes.has(s)) return normType(postTypes.get(s));
          if (postArrayTypes.has(s)) return normType(`${postArrayTypes.get(s)} *`);
          return null;
        }
        if (/^-?(?:0[xX][0-9A-Fa-f]+|\d+)(?:[uUlL]*)$/.test(s)) {
          const suf = /[uUlL]+$/.exec(s)?.[0]?.toUpperCase() ?? '';
          const isU = suf.includes('U');
          const isL = suf.includes('L');
          if (isL) return isU ? 'unsigned __int64' : '__int64';
          if (isU) return 'unsigned int';
          try {
            const val = BigInt(s.replace(/[uUlL]+$/, ''));
            if (val >= -2147483648n && val <= 2147483647n) return 'int';
            if (val >= 0n && val <= 0xFFFFFFFFn) return 'unsigned int';
            return val < 0n ? '__int64' : 'unsigned __int64';
          } catch { return null; }
        }
        if (/^-?\d+\.\d*(?:[eE][+-]?\d+)?[fF]?$/.test(s)) {
          return /[fF]$/.test(s) ? 'float' : 'double';
        }
        if (/(?:\+\+|--)/.test(s)) return null;
        if (/^sizeof\b/.test(s) && isUnaryExpr(s)) return 'unsigned __int64';
        const addrId = /^&\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(s);
        if (addrId) {
          const t = postTypes.get(addrId[1]) ?? postArrayTypes.get(addrId[1]);
          if (t) return normType(`${t} *`);
          if (/^global_[0-9A-Fa-f]+$/.test(addrId[1])) return 'void *';
          return null;
        }
        if (s.startsWith('&') && !s.startsWith('&&') && isUnaryExpr(s.slice(1).trim())) {
          const inner = inferPostExprType(s.slice(1));
          return inner ? normType(`${inner} *`) : null;
        }
        const starId = /^\*\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(s);
        if (starId) {
          const pt = postTypes.get(starId[1]);
          if (pt && pt.includes('*')) return derefType(pt);
          const at = postArrayTypes.get(starId[1]);
          return at ? normType(at) : null;
        }
        if (s.startsWith('*') && s.length > 1 && isUnaryExpr(s.slice(1).trim())) {
          const innerPt = inferPostExprType(s.slice(1));
          if (innerPt && innerPt.includes('*')) return derefType(innerPt);
        }
        const subM = /^([A-Za-z_][A-Za-z0-9_]*)\s*\[/.exec(s);
        if (subM) {
          const openB = s.indexOf('[');
          if (matchBracket(s, openB) === s.length - 1) {
            const pt = postTypes.get(subM[1]);
            if (pt && pt.includes('*')) return derefType(pt);
            const at = postArrayTypes.get(subM[1]);
            return at ? normType(at) : null;
          }
        }
        // ((T *)base)[idx] -> T
        if (s.endsWith(']')) {
          let bDepth = 0;
          let openB = -1;
          for (let k = s.length - 1; k >= 0; k--) {
            if (s[k] === ']') bDepth++;
            else if (s[k] === '[') { bDepth--; if (bDepth === 0) { openB = k; break; } }
          }
          if (openB > 0) {
            const baseT = inferPostExprType(s.slice(0, openB));
            if (baseT && baseT.includes('*')) return derefType(baseT);
          }
        }
        // p->field / s.field when struct layout is known
        const fieldM = /^(.+?)(->|\.)([A-Za-z_][A-Za-z0-9_]*)$/.exec(s);
        if (fieldM && postStructFields.size && isUnaryExpr(s)) {
          const baseT = inferPostExprType(fieldM[1]);
          if (baseT) {
            const structT = fieldM[2] === '->' ? derefType(baseT) : normType(baseT);
            const sName = structT ? structT.replace(/^(?:const\s+)?struct\s+/, '').trim() : null;
            const ft = sName ? postStructFields.get(sName)?.get(fieldM[3]) : null;
            if (ft) return normType(ft);
          }
        }
        if (/^!(?!=)/.test(s) && isUnaryExpr(s.slice(1).trim())) return 'int';
        if (/^[-+~]/.test(s) && !/^[-+]{2}/.test(s) && isUnaryExpr(s.slice(1).trim())) {
          const inner = inferPostExprType(s.slice(1));
          if (!inner) return null;
          const ii = intInfo(inner);
          return ii && ii.w < 32 ? 'int' : inner;
        }
        const callM = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(s);
        if (callM && matchParen(s, callM[0].length - 1) === s.length - 1) {
          const fn = callM[1];
          if (/^(?:strcmp|strncmp|memcmp|strcasecmp|strncasecmp|abs|isalpha|isdigit|isalnum|isspace|isupper|islower|tolower|toupper|atoi|vaddvq_s32|vmaxvq_s32|vminvq_s32)$/.test(fn)) return 'int';
          if (/^(?:vaddvq_u32|vmaxvq_u32|vminvq_u32)$/.test(fn)) return 'unsigned int';
          if (/^(?:labs|llabs|strtol|strtoll|atol|atoll|vaddvq_s64)$/.test(fn)) return '__int64';
          if (/^(?:sizeof|strlen|strnlen|strspn|strcspn|strtoul|strtoull|vaddvq_u64)$/.test(fn)) return 'unsigned __int64';
          if (/^(?:fabs|sqrt|sin|cos|tan|exp|log|log10|pow|floor|ceil|round|fmod|atof)$/.test(fn)) return 'double';
          if (/^(?:fabsf|sqrtf|sinf|cosf|tanf|expf|logf|powf|floorf|ceilf|roundf|fmodf)$/.test(fn)) return 'float';
          if (/^(?:strchr|strrchr|strstr|strdup)$/.test(fn)) return 'char *';
          if (/^(?:malloc|calloc|realloc|memcpy|memmove|memset|memchr)$/.test(fn)) return 'void *';
          if (postSig && fn === postSig.name && postSig.ret && postSig.ret !== 'void') return normType(postSig.ret);
          return null;
        }
        // Top-level ternary `c ? a : b`: infer type when both arms have the exact same type
        {
          let tDepth = 0;
          let qIdx = -1;
          let colonIdx = -1;
          let qNested = 0;
          for (let k = 0; k < s.length; k++) {
            const ch = s[k];
            if (ch === '(' || ch === '[') { tDepth++; continue; }
            if (ch === ')' || ch === ']') { tDepth--; continue; }
            if (tDepth !== 0) continue;
            if (ch === '?') {
              if (qIdx < 0) qIdx = k;
              else qNested++;
            } else if (ch === ':' && qIdx >= 0) {
              if (qNested === 0) { colonIdx = k; break; }
              qNested--;
            }
          }
          if (qIdx > 0 && colonIdx > qIdx) {
            const ta = inferPostExprType(s.slice(qIdx + 1, colonIdx));
            const tb = inferPostExprType(s.slice(colonIdx + 1));
            if (ta && tb && sameType(ta, tb)) {
              const ii = intInfo(ta);
              return ii && ii.w < 32 ? 'int' : ta;
            }
            return null;
          }
          if (qIdx >= 0) return null;
        }
        let depth = 0;
        let bestIdx = -1, bestOp = '', bestPrec = 999;
        for (let k = 0; k < s.length; k++) {
          const ch = s[k];
          if (ch === '(' || ch === '[') { depth++; continue; }
          if (ch === ')' || ch === ']') { depth--; continue; }
          if (depth !== 0) continue;
          if (ch === '?') return null;
          const two = s.slice(k, k + 2);
          let op = '', prec = 999;
          if (two === '||' || two === '&&') { op = two; prec = two === '||' ? 1 : 2; }
          else if (two === '==' || two === '!=' || two === '<=' || two === '>=') { op = two; prec = (two === '==' || two === '!=') ? 6 : 7; }
          else if (two === '<<' || two === '>>') { op = two; prec = 8; }
          else if (ch === '|' && s[k + 1] !== '|') { op = '|'; prec = 3; }
          else if (ch === '^') { op = '^'; prec = 4; }
          else if (ch === '&' && s[k + 1] !== '&') { op = '&'; prec = 5; }
          else if ((ch === '<' || ch === '>') && s[k + 1] !== '=' && s[k + 1] !== ch) { op = ch; prec = 7; }
          else if ((ch === '+' || ch === '-') && k > 0 && s[k + 1] !== ch && !/[+\-*/%&|^<>=(,?!]/.test(s.slice(0, k).trim().slice(-1) || ' ')) { op = ch; prec = 9; }
          else if (ch === '*' || ch === '/' || ch === '%') { op = ch; prec = 10; }
          if (op && prec <= bestPrec) {
            bestPrec = prec; bestIdx = k; bestOp = op;
            if (op.length === 2) k++;
          }
        }
        if (bestIdx > 0) {
          if (bestPrec <= 2 || bestPrec === 6 || bestPrec === 7) return 'int';
          const lt = inferPostExprType(s.slice(0, bestIdx));
          const rt = inferPostExprType(s.slice(bestIdx + bestOp.length));
          if (!lt || !rt) return null;
          if (bestOp === '<<' || bestOp === '>>') {
            const li = intInfo(lt);
            return li && li.w < 32 ? 'int' : lt;
          }
          if ((bestOp === '+' || bestOp === '-') && lt.includes('*') && !rt.includes('*')) return lt;
          if (bestOp === '+' && rt.includes('*') && !lt.includes('*')) return rt;
          if (bestOp === '-' && lt.includes('*') && rt.includes('*')) return '__int64';
          if (FLOAT_TYPES.has(lt) || FLOAT_TYPES.has(rt)) {
            return (lt === 'double' || rt === 'double') ? 'double' : 'float';
          }
          const li = intInfo(lt), ri = intInfo(rt);
          if (!li || !ri) return null;
          const lb = Math.max(32, li.w), ls = li.w < 32 ? true : li.s;
          const rb = Math.max(32, ri.w), rs = ri.w < 32 ? true : ri.s;
          if (lb > rb) return ls ? '__int64' : 'unsigned __int64';
          if (rb > lb) return rs ? '__int64' : 'unsigned __int64';
          const signed = ls && rs;
          return lb === 64 ? (signed ? '__int64' : 'unsigned __int64') : (signed ? 'int' : 'unsigned int');
        }
        return null;
      };
      // Collapsing a local into a wider return must not discard the
      // assignment conversion. For a named copy keep the declaration;
      // for an expression render the conversion once around the whole RHS.
      const integerReturnConversion = (r, a, type) => {
        const fixed = t => /^(?:u?int(?:8|16|32|64)(?:_t)?|(?:unsigned )?(?:int|short|long long|__int(?:8|16|32|64))|(?:un)?signed char|_(?:BYTE|WORD|DWORD|QWORD))$/.test(t);
        const dst = intInfo(type), ret = intInfo(postSig?.ret);
        if (!dst || dst.w >= 64 || !ret || ret.w <= dst.w || !fixed(sig.ret)) return null;
        const src = parseAssign(mask(lineText(r.src)).code);
        if (!src || (rename.get(src.lhs) ?? src.lhs) !== a.lhs || !fixed(types.get(src.lhs))) return null;
        const name = s => {
          // Match one name, possibly grouped and preceded by one integer cast.
          const text = s.replace(/\s+/g, ' ').replace(/ ?([()]) ?/g, '$1');
          const m = /^(\(*)(?:\(([\w ]+)\)(\(*))?([A-Za-z_]\w*)(\)*)$/.exec(text);
          if (!m || m[1].length + (m[3] || '').length !== m[5].length) return null;
          return { cast: m[2], id: m[4] };
        };
        const fits = (x, y) => x.w === y.w ? x.s === y.s : x.w < y.w && (!x.s || y.s);
        const original = name(src.rhs);
        if (original) {
          if (!fixed(types.get(original.id)) || (original.cast && !fixed(original.cast))) return null;
          const rhs = name(a.rhs);
          if (rhs && (rename.get(original.id) ?? original.id) === rhs.id) {
            const from = intInfo(postTypes.get(rhs.id));
            const cast = rhs.cast ? intInfo(rhs.cast) : from;
            // Widening with the same values adds no range at the next assignment.
            return from && cast && !fits(fits(from, cast) ? from : cast, dst) ? 'keep' : null;
          }
          // The copy was replaced by an expression. Recheck that value below.
        }
        // Single literals have their own check. (a1)-2 is a subtraction, not a cast.
        const lit = /^\(*\s*(?:\(\s*([A-Za-z_][\w ]*)\s*\)\s*\(*\s*)?-?\d\w*\s*\)*$/.exec(src.rhs);
        if (lit && !types.has(lit[1]?.trim())) return null;
        if (/^(?:!\w+|!?\w+\s*(?:==|!=|<=|>=|<|>|&&|\|\|)\s*!?\w+)$/.test(a.rhs)) return null;
        const rhsType = inferPostExprType(a.rhs);
        const from = intInfo(rhsType);
        return !rhsType || (from && !fits(from, dst)) ? 'cast' : null;
      };
      const postSubTypeSafe = (v, rhs) => {
        const vt = postTypes.get(v);
        if (!vt) return false;
        const rt = inferPostExprType(rhs);
        if (!rt) return false;
        return sameType(vt, rt);
      };
      if (eliminateDeadAndNops(cur, { stripVoid: true, body, bodyIndent })) touched = true;
      for (let i = 0; i < cur.length; i++) {
        const r = cur[i];
        if (r.removed || !isSimpleStmt(r)) continue;
        if (i > 0 && BRACELESS_HEAD_RE.test(cur[i - 1].code)) continue;
        // Consecutive constant arithmetic folding: `v = x + C1; v += C2;` or `v += C1; v += C2;`
        if (i + 1 < cur.length && !cur[i + 1].removed && cur[i + 1].indent === r.indent && isSimpleStmt(cur[i + 1])) {
          const n = cur[i + 1];
          const c2m = /^([A-Za-z_][A-Za-z0-9_]*)\s*([+-])=\s*(0[xX][0-9A-Fa-f]+|\d+);$/.exec(n.code)
            || /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\1\s*([+-])\s*(0[xX][0-9A-Fa-f]+|\d+);$/.exec(n.code);
          if (c2m) {
            const v = c2m[1];
            const t = postTypes.get(v) ?? '';
            if (!FLOAT_TYPES.has(t) && (intInfo(t) != null || t.includes('*'))) {
              const d2 = (c2m[2] === '-' ? -1 : 1) * Number(c2m[3]);
              const c1a = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*([+-])\s*(0[xX][0-9A-Fa-f]+|\d+);$/.exec(r.code);
              const c1c = !c1a ? /^([A-Za-z_][A-Za-z0-9_]*)\s*([+-])=\s*(0[xX][0-9A-Fa-f]+|\d+);$/.exec(r.code) : null;
              if (c1a && c1a[1] === v && isAtom(c1a[2].trim()) && Number.isSafeInteger(d2)) {
                const d1 = (c1a[3] === '-' ? -1 : 1) * Number(c1a[4]);
                const sum = d1 + d2;
                if (Number.isSafeInteger(sum) && Math.abs(sum) < 0x7FFFFFFF) {
                  r.code = sum === 0 ? `${v} = ${c1a[2].trim()};` : `${v} = ${c1a[2].trim()} ${sum > 0 ? '+' : '-'} ${Math.abs(sum)};`;
                  n.removed = true;
                  touched = true;
                  continue;
                }
              } else if (c1c && c1c[1] === v && Number.isSafeInteger(d2)) {
                const d1 = (c1c[2] === '-' ? -1 : 1) * Number(c1c[3]);
                const sum = d1 + d2;
                if (Number.isSafeInteger(sum) && Math.abs(sum) < 0x7FFFFFFF) {
                  if (sum === 0) { r.removed = true; n.removed = true; }
                  else { r.code = `${v} ${sum > 0 ? '+' : '-'}= ${Math.abs(sum)};`; n.removed = true; }
                  touched = true;
                  continue;
                }
              }
            }
          }
        }
        // Straight-line forward substitution & dead-store elimination after tidyExpressions & rewritePointers
        const a = parseAssign(r.code);
        if (a && (postDecls.has(a.lhs) || postSig?.params.has(a.lhs)) && !postAddrTaken(a.lhs)) {
          const v = a.lhs;
          const pure = isPureExpr(a.rhs);
          // Dead straight-line pure store (`v = 0; ... v = expr;` overwritten before any read)
          if (pure && postDecls.has(v) && postDeadAfter(cur, i, v, null)) {
            r.removed = true;
            touched = true;
            continue;
          }
          if (!pure && bareCall(a.rhs) && postDecls.has(v) && postDeadAfter(cur, i, v, null)) {
            r.code = `${bareCall(a.rhs)};`;
            touched = true;
            continue;
          }
          const typeSafe = postSubTypeSafe(v, a.rhs) && !losesLiteralConversion(postTypes.get(v), a.rhs);
          const atom = isAtom(a.rhs);
          const immediateNext = i + 1 < cur.length && !cur[i + 1].removed && cur[i + 1].indent === r.indent && splitTop(a.rhs, ',').length === 1;
          const immediateCopyOrRet = immediateNext && (
            cur[i + 1].code === `return ${v};`
            || (isSimpleStmt(cur[i + 1]) && parseAssign(cur[i + 1].code)?.rhs === v)
          );
          if (pure || bareCall(a.rhs) || immediateCopyOrRet) {
            const deps = new Set(identsOf(a.rhs));
            let j = i + 1;
            let blocked = false;
            for (; j < cur.length; j++) {
              const n = cur[j];
              if (n.removed) continue;
              if (n.indent !== r.indent || !isSimpleStmt(n)) {
                if (/^return\b/.test(n.code) && n.indent === r.indent) break;
                if (n.indent === r.indent && /^(?:if|switch)\s*\(.*\)\s*\{$/.test(n.code) && countIdent(n.code, v) > 0) break;
                if (n.indent === r.indent - 1 && /^\}\s*while\s*\(.*\);$/.test(n.code) && countIdent(n.code, v) > 0) break;
                blocked = true;
                break;
              }
              if (countIdent(n.code, v) > 0) break;
              if (!pure) { blocked = true; break; }
              const w = writesOf(n);
              if (w && deps.has(w)) { blocked = true; break; }
              if (readsMemory(a.rhs)) {
                const sa = parseAssign(n.code);
                const sc = !sa ? parseCompound(n.code) : null;
                const localPureWrite = (sa && (postDecls.has(sa.lhs) || postSig?.params.has(sa.lhs)) && !postAddrTaken(sa.lhs) && isPureExpr(sa.rhs))
                  || (sc && (postDecls.has(sc.lhs) || postSig?.params.has(sc.lhs)) && !postAddrTaken(sc.lhs) && (sc.rhs === '' || isPureExpr(sc.rhs)));
                if (!localPureWrite && memWriteConflicts(a.rhs, n.code)) { blocked = true; break; }
              }
            }
            if (!blocked && j < cur.length) {
              const use = cur[j];
              if (hasDistinctLiteralNotes(r, use)) continue;
              if (/^(?:if|switch)\s*\(.*\)\s*\{$/.test(use.code)) {
                const cond = use.code.slice(use.code.indexOf('(') + 1, use.code.lastIndexOf(')'));
                const cnt = countIdent(cond, v);
                let okIf = typeSafe && (cnt === 1 || (atom && cnt > 1));
                if (okIf && !pure) {
                  const rhsCall = bareCall(a.rhs);
                  const rhsCallee = rhsCall ? /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rhsCall)?.[1] : null;
                  const isIoCall = rhsCallee && /^(?:printf|fprintf|sprintf|snprintf|puts|putchar|fputs|fwrite|write|perror|__printf_chk)$/.test(rhsCallee);
                  if (j !== i + 1 || cnt !== 1 || !rhsCall || isIoCall || a.rhs.length > 90 || !isPureExpr(cond) || /\?|&&|\|\|/.test(cond)) okIf = false;
                } else if (okIf) {
                  if (readsMemory(a.rhs) && !isPureExpr(cond)) okIf = false;
                  if (!atom && a.rhs.length > 90) okIf = false;
                  if (/\?|&&|\|\|/.test(cond) && !atom) okIf = false;
                }
                if (okIf) {
                  let deadAfterIf = (mentionCounts.get(v) ?? 0) <= countIdent(r.code, v) + cnt
                    && !cur.some((x) => !x.removed && x !== r && x !== use && countIdent(x.code, v) > 0);
                  if (!deadAfterIf) {
                    // Check if v is unused inside this if/switch block and dead right after its closing `}`
                    let closeIdx = -1;
                    let usedInBlock = false;
                    for (let k = j + 1; k < cur.length; k++) {
                      const nk = cur[k];
                      if (nk.removed) continue;
                      if (nk.indent === use.indent) { closeIdx = k; break; }
                      if (nk.indent < use.indent) break;
                      if (LABEL_RE.test(nk.code) || countIdent(nk.code, v) > 0) { usedInBlock = true; break; }
                    }
                    if (!usedInBlock && closeIdx > j && cur[closeIdx].code === '}') {
                      let nextAfter = closeIdx + 1;
                      while (nextAfter < cur.length && cur[nextAfter].removed) nextAfter++;
                      if (nextAfter >= cur.length || !/^else\b/.test(cur[nextAfter].code)) {
                        if (postDeadAfter(cur, closeIdx, v, r)) deadAfterIf = true;
                      }
                    }
                  }
                  if (deadAfterIf) {
                    const repl = importLiteralText(use, r, atom ? a.rhs : paren(a.rhs), !reexecutable);
                    for (const id of identsOf(a.rhs)) {
                      if (cnt > 1) mentionCounts.set(id, (mentionCounts.get(id) ?? 0) + cnt - 1);
                      if ((lastMentionIdx.get(id) ?? -1) < j) lastMentionIdx.set(id, j);
                    }
                    use.code = use.code.replace(/^(if|switch)\s*\((.*)\)\s*\{$/, (all, kw, c) => `${kw} (${replaceIdents(c, new Map([[v, repl]]))}) {`);
                    r.removed = true;
                    touched = true;
                    continue;
                  }
                }
              } else if (!/^\}\s*while\b/.test(use.code)) {
                const ua = parseAssign(use.code);
                const ucomp = !ua ? /^([A-Za-z_][A-Za-z0-9_]*)\s*((?:<<|>>|[-+*/%&|^])=)\s*(.+);$/.exec(use.code) : null;
                const rawStore = !ua && !ucomp ? /^(\*(?:\([^;]+?\)\s*)?[^;=]+?|[A-Za-z_][A-Za-z0-9_]*\s*\[[^;]+\]|[A-Za-z_][A-Za-z0-9_]*(?:->|\.)[A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(use.code) : null;
                const ustore = rawStore && !/[<>!=]=|==/.test(rawStore[1]) ? rawStore : null;
                const ustoreLhsCnt = ustore ? countIdent(ustore[1], v) : 0;
                const ustoreRhsCnt = ustore ? countIdent(ustore[2], v) : 0;
                if (ustore && ustoreLhsCnt > 0) {
                  const total = ustoreLhsCnt + ustoreRhsCnt;
                  if (typeSafe && pure && (total === 1 || atom) && (atom || a.rhs.length <= 90)
                    && postDeadAfter(cur, j, v, r)
                    && (!readsMemory(a.rhs) || (isPureExpr(ustore[1]) && isPureExpr(ustore[2])))) {
                    const repl = importLiteralText(use, r, atom ? a.rhs : paren(a.rhs), !reexecutable);
                    const map = new Map([[v, repl]]);
                    for (const id of identsOf(a.rhs)) {
                      if (total > 1) mentionCounts.set(id, (mentionCounts.get(id) ?? 0) + total - 1);
                      if ((lastMentionIdx.get(id) ?? -1) < j) lastMentionIdx.set(id, j);
                    }
                    use.code = `${replaceIdents(ustore[1].trim(), map)} = ${ustoreRhsCnt > 0 ? replaceIdents(ustore[2].trim(), map) : ustore[2].trim()};`;
                    r.removed = true;
                    touched = true;
                    continue;
                  }
                } else {
                  const target = ua
                    ? ua.rhs
                    : ucomp
                      ? ucomp[3].trim()
                      : ustore
                        ? ustore[2].trim()
                        : (/^return\s+(.+);$/.exec(use.code)?.[1] ?? (bareCall(use.code.slice(0, -1)) ? use.code.slice(0, -1) : null));
                  if (target != null && !(ucomp && ucomp[1] === v)) {
                    const n = countIdent(target, v);
                    const lenOk = atom || /^return\b/.test(use.code) || a.rhs.length <= 90;
                    const deadOk = (ua && ua.lhs === v) || /^return\b/.test(use.code) || postDeadAfter(cur, j, v, r);
                    let memOk = true;
                    if (readsMemory(a.rhs) && (!isPureExpr(target) || (ustore && !isPureExpr(ustore[1])))) {
                      memOk = false;
                      if (pure && !ustore) {
                        const bc = bareCall(target);
                        if (bc) {
                          const openP = bc.indexOf('(');
                          const args = splitTop(bc.slice(openP + 1, -1), ',').map((x) => x.trim());
                          if (args.every((x) => isPureExpr(x))) memOk = true;
                        }
                      }
                    }
                    let callOk = true;
                    if (!pure) {
                      if (j !== i + 1) {
                        callOk = false;
                      } else {
                        const targetNoV = target.replace(new RegExp(String.raw`\b${v}\b`), '0');
                        if (!isPureExpr(targetNoV)) {
                          callOk = false;
                          const rhsCall = bareCall(a.rhs);
                          const rhsCallee = rhsCall ? /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rhsCall)?.[1] : null;
                          const isIoCall = rhsCallee && /^(?:printf|fprintf|sprintf|snprintf|puts|putchar|fputs|fwrite|write|perror|__printf_chk)$/.test(rhsCallee);
                          const bc = !isIoCall ? bareCall(target) : null;
                          if (bc && n === 1) {
                            const openP = bc.indexOf('(');
                            const args = splitTop(bc.slice(openP + 1, -1), ',').map((x) => x.trim());
                            const vArgs = args.filter((x) => countIdent(x, v) > 0);
                            if (vArgs.length === 1 && (vArgs[0] === v || isPureExpr(vArgs[0]))) {
                              const otherArgs = args.filter((x) => countIdent(x, v) === 0);
                              if (otherArgs.every((x) => isPureExpr(x) && !readsMemory(x)) && target.length + a.rhs.length <= 120) {
                                callOk = true;
                              }
                            }
                          }
                        }
                      }
                    }
                    const pureCopySameType = !!(ua && target.trim() === v && postTypes.has(ua.lhs) && postTypes.has(v) && sameType(postTypes.get(ua.lhs), postTypes.get(v)));
                    let widthPreservingCopy = false;
                    if (!typeSafe && !pureCopySameType && ua && target.trim() === v && postTypes.has(ua.lhs) && postTypes.has(v)) {
                      const vi = intInfo(postTypes.get(v));
                      const ui = intInfo(postTypes.get(ua.lhs));
                      const rhsT = inferPostExprType(a.rhs);
                      if (vi && ui && vi.w >= ui.w && rhsT && sameType(postTypes.get(ua.lhs), rhsT)) widthPreservingCopy = true;
                    }
                    const retSameType = !!(/^return\b/.test(use.code) && target.trim() === v && postSig?.ret && postTypes.has(v) && sameType(postTypes.get(v), postSig.ret));
                    let storeSameType = false;
                    if (!typeSafe && ustore && target.trim() === v && postTypes.has(v)) {
                      const dstT = inferPostExprType(ustore[1].trim());
                      const rhsT = inferPostExprType(a.rhs);
                      const vi = intInfo(postTypes.get(v));
                      const di = dstT ? intInfo(dstT) : null;
                      if (dstT && rhsT && vi && di && vi.w >= di.w && sameType(dstT, rhsT)) storeSameType = true;
                    }
                    if ((typeSafe || pureCopySameType || widthPreservingCopy || retSameType || storeSameType) && n > 0 && (n === 1 || atom) && lenOk && deadOk && memOk && callOk) {
                      const repl = importLiteralText(use, r, (atom || target.trim() === v) ? a.rhs : paren(a.rhs), !reexecutable);
                      for (const id of identsOf(a.rhs)) {
                        if (n > 1) mentionCounts.set(id, (mentionCounts.get(id) ?? 0) + n - 1);
                        if ((lastMentionIdx.get(id) ?? -1) < j) lastMentionIdx.set(id, j);
                      }
                      const replaced = replaceIdents(target, new Map([[v, repl]]));
                      if (ua) use.code = `${ua.lhs} = ${replaced};`;
                      else if (ucomp) use.code = `${ucomp[1]} ${ucomp[2]} ${replaced};`;
                      else if (ustore) use.code = `${ustore[1].trim()} = ${replaced};`;
                      else if (/^return\b/.test(use.code)) use.code = `return ${replaced};`;
                      else use.code = `${replaced};`;
                      r.removed = true;
                      touched = true;
                      continue;
                    }
                  }
                }
              }
            }
          }
        }
      }
      for (let i = 0; i < cur.length; i++) {
        const r = cur[i];
        if (r.removed) continue;
        // `v = expr; return v;` -> `return expr;`
        if (i + 1 < cur.length && !cur[i + 1].removed && cur[i + 1].indent === r.indent && !(i > 0 && BRACELESS_HEAD_RE.test(cur[i - 1].code))) {
          const a = parseAssign(r.code);
          if (a && !hasDistinctLiteralNotes(r, cur[i + 1]) && cur[i + 1].code === `return ${a.lhs};` && (postDecls.has(a.lhs) || postSig?.params.has(a.lhs)) && splitTop(a.rhs, ',').length === 1) {
            const type = postTypes.get(a.lhs);
            if (losesLiteralConversion(type, a.rhs) && !sameType(type, postSig?.ret)) continue;
            const conversion = integerReturnConversion(r, a, type);
            // Quoted values already use hasDistinctLiteralNotes and carryLiteralNote.
            // Only defer when folding would discard a note without a literal.
            if (conversion === 'keep' || (conversion && r.cmt && !r.lits.length)) continue;
            carryLiteralNote(cur[i + 1], r);
            cur[i + 1].code = conversion === 'cast' ? `return (${type})${paren(a.rhs)};` : `return ${a.rhs};`;
            if (r.lits.length) cur[i + 1].lits = [...cur[i + 1].lits, ...r.lits];
            r.removed = true;
            touched = true;
            continue;
          }
        }
        let next = simplifyStatement(r.code, postCtx);
        // Strip redundant pointer / `(unsigned __int64)` cast on assignment RHS (`v = (T *)ptr;` or `v = (T *)u64;` or `v = (unsigned __int64)ptr;`)
        if (next.endsWith(';') && next.includes(' = (')) {
          const asgP = parseAssign(next);
          if (asgP && postTypes.has(asgP.lhs)) {
            const lhsT = normType(postTypes.get(asgP.lhs));
            const cmP = /^\(([^()]+)\)/.exec(asgP.rhs);
            if (cmP && !/^u?intptr_t$/.test(cmP[1].trim())) {
              const castT = normType(cmP[1].replace(/^const\s+/, ''));
              const restP = asgP.rhs.slice(cmP[0].length).trim();
              const unwP = restP.startsWith('(') && matchParen(restP, 0) === restP.length - 1 ? restP.slice(1, -1).trim() : restP;
              const rhsT = isUnaryExpr(restP) ? inferPostExprType(unwP) : null;
              const rhsIsPtr = !!(rhsT && rhsT.includes('*'));
              const rhsIs64 = !!(rhsT && !FLOAT_TYPES.has(rhsT) && intInfo(rhsT)?.w === 64);
              const rhsIsSubCall = /^sub_[0-9A-Fa-f]+\s*\(/.test(unwP) && matchParen(unwP, unwP.indexOf('(')) === unwP.length - 1;
              if ((lhsT.includes('*') && sameType(castT, lhsT) && (rhsIsPtr || rhsIsSubCall))
                || (sameType(lhsT, 'unsigned __int64') && sameType(castT, 'unsigned __int64') && rhsIsPtr)) {
                next = `${asgP.lhs} = ${unwP};`;
              }
            }
          }
          // Store RHS: `*p = (T)e;` or `arr[i] = (T)e;`
          const stM = RE_W7_STORE_CAST.exec(next);
          if (stM && !/[<>!=]=|==/.test(stM[1]) && !/^u?intptr_t$/.test(stM[2].trim())) {
            const lhsT = inferPostExprType(stM[1].trim());
            const rest = stM[3].trim();
            if (lhsT && isUnaryExpr(rest)) {
              const unwrapped = rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1 ? rest.slice(1, -1).trim() : rest;
              if (intInfo(lhsT) && sameType(stM[2], lhsT) && isIntegerValued(rest, postCtx)) {
                next = `${stM[1].trim()} = ${unwrapped};`;
              } else {
                const rhsT = inferPostExprType(unwrapped);
                if (rhsT && rhsT.includes('*') && ((lhsT.includes('*') && sameType(normType(stM[2].replace(/^const\s+/, '')), lhsT)) || (sameType(lhsT, 'unsigned __int64') && sameType(stM[2], 'unsigned __int64')))) {
                  next = `${stM[1].trim()} = ${unwrapped};`;
                }
              }
            }
          }
        }
        // Strip redundant pointer / `(unsigned __int64)` cast on `return (T)ptr;`
        if (next.startsWith('return (') && postCtx.ret) {
          const rmP = /^return\s+\(([^()]+)\)(.+);$/.exec(next);
          if (rmP && !/^u?intptr_t$/.test(rmP[1].trim())) {
            const retT = normType(postCtx.ret);
            const castT = normType(rmP[1].replace(/^const\s+/, ''));
            const restR = rmP[2].trim();
            const unwR = restR.startsWith('(') && matchParen(restR, 0) === restR.length - 1 ? restR.slice(1, -1).trim() : restR;
            const rhsT = isUnaryExpr(restR) ? inferPostExprType(unwR) : null;
            if (rhsT && rhsT.includes('*') && ((retT.includes('*') && sameType(castT, retT)) || (sameType(retT, 'unsigned __int64') && sameType(castT, 'unsigned __int64')))) {
              next = `return ${unwR};`;
            }
          }
        }
        if (next !== r.code) { r.code = next; touched = true; }
      }
      // Post-tidyExpressions copy propagation for newly type-matched single-write copies (`v17 = a1;`)
      {
        const hasGotoOrSwitch = cur.some((x) => LABEL_RE.test(x.code) || /^goto\b|\bswitch\b/.test(x.code));
        // Entry-prefix boundary: statements strictly before this index execute unconditionally on function entry.
        let entryEnd = 0;
        while (entryEnd < cur.length) {
          const x = cur[entryEnd];
          if (x.removed) { entryEnd++; continue; }
          if (x.indent !== bodyIndent || !isSimpleStmt(x) || LABEL_RE.test(x.code) || BRACELESS_HEAD_RE.test(x.code)) break;
          entryEnd++;
        }
        const renamedFlagTemps = new Set([...flagTemps].map((t) => rename.get(t) ?? t));
        const curById = new Map();
        const curIdx = new Map();
        for (let k = 0; k < cur.length; k++) {
          const x = cur[k];
          if (x.removed) continue;
          curIdx.set(x, k);
          IDENT_RE.lastIndex = 0;
          let m;
          let seen = null;
          while ((m = IDENT_RE.exec(x.code)) !== null) {
            const id = m[0];
            if (!seen) seen = new Set();
            if (seen.has(id)) continue;
            seen.add(id);
            let list = curById.get(id);
            if (!list) { list = []; curById.set(id, list); }
            list.push(x);
          }
        }
        const curWrites = (id) => {
          const list = curById.get(id);
          if (!list) return [];
          const out = [];
          for (let k = 0; k < list.length; k++) {
            const x = list[k];
            if (!x.removed && writesAnywhere(x.code, id)) out.push(x);
          }
          return out;
        };
        const mergeCurId = (fromId, toId) => {
          const src = curById.get(fromId);
          if (!src) return;
          let dst = curById.get(toId);
          if (!dst) { dst = []; curById.set(toId, dst); }
          const dstSet = new Set(dst);
          for (let k = 0; k < src.length; k++) {
            if (!src[k].removed && !dstSet.has(src[k])) { dst.push(src[k]); dstSet.add(src[k]); }
          }
        };
        // A) Declaration-initializer copies (`T v = w;`, width-preserving reg-spill chains, param merges, or single-use `T v = pure; x = v;`)
        for (const [v, d] of postDecls) {
          if (d.rec.removed || postSig?.params.has(v) || postAddrTaken(v) || d.init == null) continue;
          // Strip redundant same-type integer/pointer cast on declaration initializer: `T v = (T)e;` -> `T v = e;`
          if (d.init.startsWith('(')) {
            const cm = /^\(([^()]+)\)/.exec(d.init);
            if (cm && !/^u?intptr_t$/.test(cm[1].trim())) {
              const castT = normType(cm[1].replace(/^const\s+/, ''));
              const rest = d.init.slice(cm[0].length).trim();
              if (isUnaryExpr(rest)) {
                const unwrapped = rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1 ? rest.slice(1, -1).trim() : rest;
                const okInt = intInfo(d.type) && sameType(castT, d.type) && isIntegerValued(rest, postCtx);
                const rhsT = !okInt ? inferPostExprType(unwrapped) : null;
                const okPtr = !!(rhsT && rhsT.includes('*') && ((d.type.includes('*') && sameType(castT, d.type)) || (sameType(d.type, 'unsigned __int64') && sameType(castT, 'unsigned __int64'))));
                if (okInt || okPtr) {
                  d.init = unwrapped;
                  d.rec.code = `${d.type} ${d.name} = ${d.init};`;
                  touched = true;
                }
              }
            }
          }
          if (!d.rec.cmt && !renamedFlagTemps.has(v) && !/^v\d+$/.test(v)) continue;
          const vWrites = curWrites(v);
          // A0) Parameter copy merge when `T v = param;` and `param` is otherwise unused & unwritten (same safety rule as mergeParameterCopies)
          if (vWrites.length && /^[A-Za-z_][A-Za-z0-9_]*$/.test(d.init) && postSig?.params.has(d.init)) {
            const param = d.init;
            if (param !== v && !postAddrTaken(param) && sameType(postTypes.get(param) ?? '', d.type) && !curWrites(param).length) {
              const paramInCur = (curById.get(param) ?? []).some((x) => !x.removed && countIdent(x.code, param) > 0);
              const paramInOtherDecl = [...postDecls.values()].some((od) => !od.rec.removed && od !== d && od.init != null && countIdent(od.init, param) > 0);
              const keepsMeaning = !paramInCur && !paramInOtherDecl && vWrites.every((r) => {
                if (writesOf(r) !== v) return false;
                const a = parseAssign(r.code);
                return !a || !(LITERAL_RE.test(a.rhs) || bareCall(a.rhs));
              });
              if (keepsMeaning) {
                const map = new Map([[v, param]]);
                for (const x of (curById.get(v) ?? [])) if (!x.removed && countIdent(x.code, v)) x.code = replaceIdents(x.code, map);
                mergeCurId(v, param);
                for (const [, od] of postDecls) {
                  if (!od.rec.removed && od !== d && od.init != null && countIdent(od.init, v)) {
                    od.init = replaceIdents(od.init, map);
                    od.rec.code = `${od.type} ${od.name} = ${od.init};`;
                  }
                }
                d.rec.removed = true;
                touched = true;
                continue;
              }
            }
          }
          if (vWrites.length) continue;
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(d.init)) {
            const w = d.init;
            if (w !== v && !postAddrTaken(w) && (postDecls.has(w) || postSig?.params.has(w)) && !curWrites(w).length) {
              if (sameType(postTypes.get(w) ?? '', d.type)) {
                const map = new Map([[v, w]]);
                for (const x of (curById.get(v) ?? [])) if (!x.removed && countIdent(x.code, v)) x.code = replaceIdents(x.code, map);
                mergeCurId(v, w);
                for (const [, od] of postDecls) {
                  if (!od.rec.removed && od !== d && od.init != null && countIdent(od.init, v)) {
                    od.init = replaceIdents(od.init, map);
                    od.rec.code = `${od.type} ${od.name} = ${od.init};`;
                  }
                }
                d.rec.removed = true;
                touched = true;
                continue;
              }
              // A1b) Same-width equality-only copy: `unsigned int v2 = x;` where every use of v2 is `v2 == N` or `v2 != N` (0 <= N < 2^(w-1))
              const eqVi = intInfo(d.type);
              const eqWi = intInfo(postTypes.get(w) ?? '');
              if (eqVi && eqWi && eqVi.w === eqWi.w && eqVi.w >= 32
                && ![...postDecls.values()].some((od) => !od.rec.removed && od !== d && od.init != null && countIdent(od.init, v) > 0)) {
                const maxPos = (1n << BigInt(eqVi.w - 1)) - 1n;
                const vListEq = (curById.get(v) ?? []).filter((x) => !x.removed && countIdent(x.code, v) > 0);
                if (vListEq.length > 0) {
                  const eqRe = new RegExp(String.raw`(?:^|\breturn\s+|[(?:,!]|(?<![=!<>])=|&&|\|\|)\s*${v}\b\s*[!=]=\s*(0[xX][0-9A-Fa-f]+|\d+)\b(?![xX.uUlL])|(?:^|\breturn\s+|[(?:,!]|(?<![=!<>])=|&&|\|\|)\s*(0[xX][0-9A-Fa-f]+|\d+)\b(?![xX.uUlL])\s*[!=]=\s*${v}\b`, 'g');
                  let allEqOnly = true;
                  for (const x of vListEq) {
                    const tot = countIdent(x.code, v);
                    let eqHits = 0;
                    for (const em of x.code.matchAll(eqRe)) {
                      const lv = literalValue(em[1] ?? em[2]);
                      if (lv == null || lv < 0n || lv > maxPos) { allEqOnly = false; break; }
                      eqHits++;
                    }
                    if (!allEqOnly || eqHits !== tot) { allEqOnly = false; break; }
                  }
                  if (allEqOnly) {
                    const map = new Map([[v, w]]);
                    for (const x of vListEq) x.code = replaceIdents(x.code, map);
                    mergeCurId(v, w);
                    d.rec.removed = true;
                    touched = true;
                    continue;
                  }
                }
              }
              // A1) Width-preserving O0 register-spill chain: `unsigned int v2 = x; int v1 = v2;` -> `int v1 = x;`
              const vUsedInCur = (curById.get(v) ?? []).some((x) => !x.removed && countIdent(x.code, v) > 0);
              const vi = intInfo(d.type);
              const wi = intInfo(postTypes.get(w) ?? '');
              if (!vUsedInCur && vi && wi && vi.w >= wi.w) {
                const consumers = [];
                let allExact = true;
                for (const [, od] of postDecls) {
                  if (od.rec.removed || od === d || od.init == null || !countIdent(od.init, v)) continue;
                  if (od.init.trim() === v && sameType(postTypes.get(w) ?? '', od.type)) {
                    consumers.push(od);
                  } else {
                    allExact = false;
                    break;
                  }
                }
                if (allExact && consumers.length > 0) {
                  for (const od of consumers) {
                    od.init = w;
                    od.rec.code = `${od.type} ${od.name} = ${w};`;
                  }
                  d.rec.removed = true;
                  touched = true;
                  continue;
                }
              }
            }
          }
          // Single-use entry-prefix copy from decl init: `T v = (T)dst; ... v4 = v;`
          if (isPureExpr(d.init) && !readsMemory(d.init) && (mentionCounts.get(v) ?? 0) === 1
            && ![...postDecls.values()].some((od) => !od.rec.removed && od !== d && od.init != null && countIdent(od.init, v) > 0)) {
            const vRecs = curById.get(v) ?? [];
            let useIdx = -1;
            for (let k = 0; k < vRecs.length; k++) {
              if (!vRecs[k].removed && countIdent(vRecs[k].code, v) > 0) { useIdx = curIdx.get(vRecs[k]); break; }
            }
            if (useIdx >= 0 && useIdx < entryEnd) {
              const ua = parseAssign(cur[useIdx].code);
              const initT = ua && ua.rhs === v && postTypes.has(ua.lhs) ? inferPostExprType(d.init) : null;
              const widthSafeInit = !!(initT && intInfo(d.type) && intInfo(postTypes.get(ua.lhs)) && intInfo(d.type).w >= intInfo(postTypes.get(ua.lhs)).w && sameType(postTypes.get(ua.lhs), initT));
              if (ua && ua.rhs === v && postTypes.has(ua.lhs) && (sameType(postTypes.get(ua.lhs), d.type) || widthSafeInit)) {
                const deps = new Set(identsOf(d.init));
                let depWritten = false;
                for (let k = 0; k < useIdx; k++) {
                  if (cur[k].removed) continue;
                  const wk = writesOf(cur[k]);
                  if (wk && deps.has(wk)) { depWritten = true; break; }
                }
                if (!depWritten) {
                  cur[useIdx].code = `${ua.lhs} = ${d.init};`;
                  if (d.rec.lits.length) cur[useIdx].lits = [...cur[useIdx].lits, ...d.rec.lits];
                  for (const dep of deps) {
                    let dl = curById.get(dep);
                    if (!dl) { dl = []; curById.set(dep, dl); }
                    if (!dl.includes(cur[useIdx])) dl.push(cur[useIdx]);
                  }
                  d.rec.removed = true;
                  touched = true;
                  continue;
                }
              }
            }
          }
        }
        // B) Statement copies (`v = w;`): full-body if structured, or entry-prefix even when gotos/switches exist
        for (const [v, d] of postDecls) {
          if (d.rec.removed || postSig?.params.has(v) || postAddrTaken(v)) continue;
          if (!d.rec.cmt && !renamedFlagTemps.has(v) && !/^v\d+$/.test(v)) continue;
          if (d.init != null && !LITERAL_RE.test(d.init)) continue;
          const ws = curWrites(v);
          if (!ws.length) continue;
          const firstW = ws[0];
          if (firstW.indent !== bodyIndent) continue;
          const wIdx = curIdx.get(firstW);
          if (hasGotoOrSwitch && wIdx >= entryEnd) continue;
          if (wIdx > 0 && BRACELESS_HEAD_RE.test(cur[wIdx - 1].code)) continue;
          const vRecs = curById.get(v) ?? [];
          let readBefore = false;
          for (let k = 0; k < vRecs.length; k++) {
            const x = vRecs[k];
            if (!x.removed && curIdx.get(x) < wIdx && countIdent(x.code, v) > 0) { readBefore = true; break; }
          }
          if (readBefore) continue;
          const a = parseAssign(firstW.code);
          if (!a || a.lhs !== v || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.rhs)) continue;
          const w = a.rhs;
          if (w === v || postAddrTaken(w) || !(postDecls.has(w) || postSig?.params.has(w))) continue;
          const wws = curWrites(w);
          // B0) Entry-prefix parameter copy merge: `v = param; ... v <<= 1;` when param is otherwise unused & unwritten
          if (ws.length > 1 && postSig?.params.has(w) && !wws.length && sameType(postTypes.get(w) ?? '', d.type) && wIdx < entryEnd) {
            const paramUsedElsewhere = (curById.get(w) ?? []).some((x) => !x.removed && x !== firstW && countIdent(x.code, w) > 0);
            const paramInDecls = [...postDecls.values()].some((od) => !od.rec.removed && od.init != null && countIdent(od.init, w) > 0);
            const keepsMeaning = !paramUsedElsewhere && !paramInDecls && ws.slice(1).every((r) => {
              if (writesOf(r) !== v) return false;
              const ra = parseAssign(r.code);
              return !ra || !(LITERAL_RE.test(ra.rhs) || bareCall(ra.rhs));
            });
            if (keepsMeaning) {
              const map = new Map([[v, w]]);
              for (let k = 0; k < vRecs.length; k++) {
                const x = vRecs[k];
                if (x !== firstW && !x.removed && countIdent(x.code, v)) x.code = replaceIdents(x.code, map);
              }
              mergeCurId(v, w);
              firstW.removed = true;
              d.rec.removed = true;
              touched = true;
              continue;
            }
          }
          if (ws.length !== 1) continue;
          const wOk = postSig?.params.has(w)
            ? !wws.length
            : (wws.length === 0
              ? !!(postDecls.get(w) && postDecls.get(w).init != null)
              : (wws.length === 1 && wws[0].indent === bodyIndent && curIdx.get(wws[0]) <= wIdx && (!hasGotoOrSwitch || curIdx.get(wws[0]) < entryEnd) && parseAssign(wws[0].code)?.lhs === w));
          if (!wOk) continue;
          if (sameType(postTypes.get(w) ?? '', d.type)) {
            const map = new Map([[v, w]]);
            for (let k = 0; k < vRecs.length; k++) {
              const x = vRecs[k];
              if (x !== firstW && !x.removed && countIdent(x.code, v)) x.code = replaceIdents(x.code, map);
            }
            mergeCurId(v, w);
            firstW.removed = true;
            d.rec.removed = true;
            touched = true;
            continue;
          }
          // B1) Width-preserving O0 register-spill statement chain: `v2 = x; v1 = v2;` -> `v1 = x;`
          const vi = intInfo(d.type);
          const wi = intInfo(postTypes.get(w) ?? '');
          if (vi && wi && vi.w >= wi.w) {
            const otherUses = vRecs.filter((x) => !x.removed && x !== firstW && countIdent(x.code, v) > 0);
            if (otherUses.length === 1) {
              const uRec = otherUses[0];
              const ua = parseAssign(uRec.code);
              if (ua && ua.rhs === v && postTypes.has(ua.lhs) && sameType(postTypes.get(w) ?? '', postTypes.get(ua.lhs))) {
                uRec.code = `${ua.lhs} = ${w};`;
                mergeCurId(v, w);
                firstW.removed = true;
                d.rec.removed = true;
                touched = true;
              }
            }
          }
        }
      }
      // Post-tidyExpressions straight-line copy propagation (`v = w; ... use(v); ...`) even with gotos/switches elsewhere
      for (let i = 0; i < cur.length; i++) {
        const r = cur[i];
        if (r.removed || !isSimpleStmt(r)) continue;
        if (i > 0 && BRACELESS_HEAD_RE.test(cur[i - 1].code)) continue;
        const a = parseAssign(r.code);
        if (!a || !postDecls.has(a.lhs) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.rhs)) continue;
        const v = a.lhs;
        const w = a.rhs;
        if (v === w || !(postDecls.has(w) || postSig?.params.has(w)) || postAddrTaken(v) || postAddrTaken(w)) continue;
        if (!sameType(postTypes.get(w) ?? '', postTypes.get(v) ?? '')) continue;
        const map = new Map([[v, w]]);
        const edits = [];
        let overwritten = false;
        let last = i;
        for (let j = i + 1; j < cur.length; j++) {
          const n = cur[j];
          if (n.removed) continue;
          if (n.indent !== r.indent || !isSimpleStmt(n)) break;
          const na = parseAssign(n.code);
          if (na && na.lhs === v) {
            if (countIdent(na.rhs, v) > 0) edits.push({ rec: n, code: `${v} = ${replaceIdents(na.rhs, map)};` });
            overwritten = true;
            last = j;
            break;
          }
          if (writesAnywhere(n.code, v)) break;
          const writesW = writesAnywhere(n.code, w);
          if (countIdent(n.code, v) > 0) {
            if (writesW) {
              if (na && na.lhs === w && !writesAnywhere(na.rhs, w)) {
                edits.push({ rec: n, code: `${w} = ${replaceIdents(na.rhs, map)};` });
                last = j;
              }
              break;
            }
            edits.push({ rec: n, code: replaceIdents(n.code, map) });
            last = j;
          }
          if (writesW) break;
        }
        if (!edits.length) continue;
        if (!(overwritten || postDeadAfter(cur, last, v, r))) continue;
        for (const e of edits) e.rec.code = e.code;
        r.removed = true;
        touched = true;
      }
      // Drop declarations that became completely unused or write-only after tidyExpressions (O(N) index)
      const allLive = live();
      const postIdToRecs = new Map();
      for (let li = 0; li < allLive.length; li++) {
        const r = allLive[li];
        if (r.removed) continue;
        for (const id of new Set(identsOf(r.code))) {
          let list = postIdToRecs.get(id);
          if (!list) { list = []; postIdToRecs.set(id, list); }
          list.push(r);
        }
      }
      for (const [name, d] of postDecls) {
        if (d.rec.removed || name === 'sp' || name.startsWith('__')) continue;
        if (d.init != null && !isPureExpr(d.init)) continue;
        let ok = true;
        const writes = [];
        const hits = postIdToRecs.get(name) ?? [];
        for (let hi = 0; hi < hits.length; hi++) {
          const r = hits[hi];
          if (r === d.rec || r.removed) continue;
          const c = countIdent(r.code, name);
          if (!c) continue;
          const a = parseAssign(r.code);
          if (a && a.lhs === name && c === 1) { writes.push({ r, a }); continue; }
          ok = false;
          break;
        }
        if (!ok) continue;
        for (const { r, a } of writes) {
          const prevIdx = allLive.indexOf(r) - 1;
          if (prevIdx >= 0 && BRACELESS_HEAD_RE.test(allLive[prevIdx].code)) { ok = false; break; }
          if (!isPureExpr(a.rhs) && !bareCall(a.rhs)) { ok = false; break; }
        }
        if (!ok) continue;
        for (const { r, a } of writes) {
          if (isPureExpr(a.rhs)) r.removed = true;
          else r.code = `${bareCall(a.rhs)};`;
        }
        d.rec.removed = true;
        touched = true;
      }
      if (!touched) break;
    }
    // Single-pass final cast polish (zero extra post-tidy loop iterations)
    {
      let hasPtrOrArr = postArrayTypes.size > 0;
      if (!hasPtrOrArr) {
        for (const t of postTypes.values()) {
          if (t && t.includes('*')) { hasPtrOrArr = true; break; }
        }
      }
      const inferFinalType = (expr) => {
        let s = String(expr ?? '').trim();
        while (s.startsWith('(') && s.endsWith(')') && matchParen(s, 0) === s.length - 1) s = s.slice(1, -1).trim();
        if (!s) return null;
        if (/^&\s*[A-Za-z_]/.test(s)) return 'void *';
        if (/^\([^()]+\*\)\s*/.test(s)) return 'void *';
        if (/^(?:malloc|calloc|realloc|memcpy|memmove|memset|memchr|strchr|strrchr|strstr|strdup)\s*\(/.test(s)) return 'void *';
        const idm = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*[+-]\s*[^,]+)?$/.exec(s);
        if (idm) {
          if (postArrayTypes.has(idm[1])) return `${postArrayTypes.get(idm[1])} *`;
          const pt = postTypes.get(idm[1]);
          if (pt) return normType(pt);
        }
        return null;
      };
      for (const r of live()) {
        if (r.blank || r.removed || declRecs.has(r)) continue;
        let next = r.code;
        if (next.includes('*(')) {
          if (hasPtrOrArr) {
            next = next.replace(RE_W7_SAME_TYPE_DEREF, (all, pre, rawT, basePlus, off, baseOnly) => {
              const base = basePlus ?? baseOnly;
              const nt = normType(rawT);
              const arrT = postArrayTypes.get(base);
              const ptrT = !arrT ? postTypes.get(base) : null;
              const elemT = arrT ?? (ptrT && ptrT.includes('*') ? derefType(ptrT) : null);
              if (!elemT || !sameType(elemT, nt)) return all;
              if (arrT && base === 'stack_buf' && sameType(nt, '_BYTE')) return all;
              if (basePlus) return `${pre}${base}[${off.trim()}]`;
              return arrT ? `${pre}${base}[0]` : `${pre}*${base}`;
            });
          }
          if (next.includes('__int8 *)') || next.includes('_BYTE *)')) {
            next = next.replace(RE_W7_BYTE_PTR_DEREF, (all, pre, rawT, base, rawOff) => {
              const nt = normType(rawT.replace(/^const\s+/, ''));
              const sz = TYPE_BYTES.get(nt) ?? TYPE_BYTES.get(rawT.replace(/^const\s+/, '').trim());
              const byteOff = Number(rawOff);
              if (!sz || !Number.isSafeInteger(byteOff) || byteOff % sz !== 0) return all;
              const idx = byteOff / sz;
              const arrT = postArrayTypes.get(base);
              const ptrT = !arrT ? postTypes.get(base) : null;
              const elemT = arrT ?? (ptrT && ptrT.includes('*') ? derefType(ptrT) : null);
              if (elemT && sameType(elemT, nt)) return `${pre}${base}[${idx}]`;
              return `${pre}((${rawT.trim()} *)${base})[${idx}]`;
            });
          }
          if (hasPtrOrArr && next.includes('*((')) {
            next = next.replace(RE_W7_DEREF_CAST_ADD, (all, pre, rawT, base, off) => {
              const nt = normType(rawT);
              const arrT = postArrayTypes.get(base);
              const ptrT = !arrT ? postTypes.get(base) : null;
              const elemT = arrT ?? (ptrT && ptrT.includes('*') ? derefType(ptrT) : null);
              if (!elemT || !sameType(elemT, nt)) return all;
              return `${pre}${base}[${off.trim()}]`;
            });
          }
        }
        if (next.includes('(unsigned __int64)') || next.includes('(uintptr_t)') || next.includes('(intptr_t)')) {
          next = applyW7ChainedPtrU64(next, postTypes, postCtx);
          if (next.includes('(unsigned __int64)(')) {
            next = next.replace(RE_W7_U64_CMP_BINOP, (all, grp, op, id) => {
              const it = intInfo(postTypes.get(id));
              return it && it.w === 64 && !it.s ? `${grp} ${op} ${id}` : all;
            });
          }
        }
        if (next.includes('(unsigned __int8)')) {
          next = next.replace(RE_W7_U8_MASK, (all, grp) => {
            const mm = /&\s*(0[xX][0-9A-Fa-f]{1,2}|\d{1,3})\s*\)$/.exec(grp);
            const mv = mm ? Number(mm[1]) : 999;
            return mv >= 0 && mv <= 255 ? grp : all;
          });
        }
        if (next.includes('(void *)') || next.includes('(pthread_')) {
          const postConstVars = new Set();
          {
            const lp = sigRec.code.indexOf('(');
            const rp = lp >= 0 ? matchParen(sigRec.code, lp) : -1;
            if (lp >= 0 && rp > lp + 1) {
              for (const prm of splitTop(sigRec.code.slice(lp + 1, rp), ',')) {
                const pt = prm.trim();
                if (!/\bconst\b/.test(pt)) continue;
                const pm = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*$/.exec(pt);
                if (pm) postConstVars.add(pm[1]);
              }
            }
            for (let ci = 0; ci < body.length; ci++) {
              const br = body[ci];
              if (br.removed || br.blank || !/\bconst\b/.test(br.code)) continue;
              const cmtAt = br.code.indexOf('//');
              let bs = (cmtAt >= 0 ? br.code.slice(0, cmtAt) : br.code).trim();
              if (bs.length < 8 || !bs.endsWith(';')) continue;
              bs = bs.slice(0, -1).trim();
              if (/^(?:return|if|while|for|goto)\b/.test(bs)) continue;
              for (const part of splitTop(bs, ',')) {
                let it = part.trim();
                let d0 = 0;
                for (let k = 0; k < it.length; k++) {
                  const ch = it[k];
                  if (ch === '(' || ch === '[' || ch === '{') d0++;
                  else if (ch === ')' || ch === ']' || ch === '}') d0--;
                  else if (ch === '=' && d0 === 0) { it = it.slice(0, k).trim(); break; }
                }
                const lb = it.indexOf('[');
                if (lb > 0) it = it.slice(0, lb).trim();
                const nm = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(it);
                if (nm && !KEYWORDS.has(nm[1]) && !TYPE_WORDS.has(nm[1]) && nm[1] !== 'const') {
                  postConstVars.add(nm[1]);
                }
              }
            }
          }
          const exprUsesConstNormal = (expr) => {
            let e = expr.trim();
            while (e.startsWith('(') && e.endsWith(')') && matchParen(e, 0) === e.length - 1) {
              e = e.slice(1, -1).trim();
            }
            if (!e) return false;
            if (e.startsWith('&') && !e.startsWith('&&')) e = e.slice(1).trim();
            const im = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(e);
            return Boolean(im && postConstVars.has(im[1]));
          };
          const callReV = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
          let cmV;
          while ((cmV = callReV.exec(next)) !== null) {
            const fnName = cmV[1];
            if (KEYWORDS.has(fnName) || TYPE_WORDS.has(fnName) || /^(?:printf|fprintf|sprintf|snprintf|vprintf|vfprintf|vsprintf|vsnprintf|scanf|fscanf|sscanf)$/.test(fnName)) continue;
            const oP = cmV.index + cmV[0].length - 1;
            const cP = matchParen(next, oP);
            if (cP < 0) continue;
            const argsV = splitTop(next.slice(oP + 1, cP), ',');
            let changedV = false;
            const isPthreadFn = fnName.startsWith('pthread_');
            for (let ai = 0; ai < argsV.length; ai++) {
              const aTrim = argsV[ai].trim();
              let restA = null;
              if (aTrim.startsWith('(void *)')) restA = aTrim.slice(8).trim();
              else if (isPthreadFn) {
                const pm = /^\(pthread_[a-z_]+\s*\*\)\s*/.exec(aTrim);
                if (pm) restA = aTrim.slice(pm[0].length).trim();
              }
              if (restA == null) continue;
              const unwA = restA.startsWith('(') && matchParen(restA, 0) === restA.length - 1 ? restA.slice(1, -1).trim() : restA;
              if (exprUsesConstNormal(unwA)) continue;
              const argT = inferFinalType(unwA);
              if (/\bconst\b/.test(argT ?? '')) continue;
              if ((argT && argT.includes('*')) || (isPthreadFn && argT && intInfo(argT)?.w === 64)) {
                argsV[ai] = `${ai ? ' ' : ''}${unwA}`;
                changedV = true;
              }
            }
            if (changedV) {
              next = next.slice(0, oP + 1) + argsV.join(',') + next.slice(cP);
              callReV.lastIndex = oP + 1;
            }
          }
        }
        if (next !== r.code) r.code = next;
      }
    }
    // Self-contained post-tidy zero-read pure local store cleanup (1:1 mirror of C++ eliminate_post_tidy_dead_stores)
    eliminatePostTidyDeadStores(body, postSig ? postSig.params : sig.params, postDecls, overBudgetStep, markRecRemoved);
    dropDefinitelyAssignedInits(live(), postDecls, { skipEarlyExit: true });
  }

  // Round 8 Lane 4: Promote uint32_t/uint32 locals used strictly as signed via (int32_t)/(int) casts (1:1 with C++ ida_style_opt.cpp)
  {
    const isU32LocalType = (ty) => /^(?:(?:const|register)\s+)*(?:uint32_t|uint32)$/.test(String(ty ?? '').trim());
    const is32ScalarInt = (ty) => /^(?:(?:const|register)\s+)*(?:int|int32_t|int32|signed\s+int|uint32_t|uint32|unsigned\s+int)$/.test(String(ty ?? '').trim());
    const isI32RetType = (ty) => /^(?:(?:const|register)\s+)*(?:int|int32_t|int32|signed\s+int)$/.test(String(ty ?? '').trim());
    const hasUnsignedFmtSpec = (s) => {
      for (let i = 0; i + 1 < s.length; i++) {
        if (s[i] !== '%') continue;
        if (s[i + 1] === '%') { i++; continue; }
        let p = i + 1;
        while (p < s.length && /[-+ #0-9.*hlLzjt]/.test(s[p])) p++;
        if (p < s.length && /[uxXo]/.test(s[p])) return true;
      }
      return false;
    };
    const isCastToI32Before = (code, pos) => {
      let p = pos;
      while (p > 0 && /\s/.test(code[p - 1])) p--;
      if (p < 5 || code[p - 1] !== ')') return -1;
      let lp = p - 1;
      let d = 1;
      while (lp > 0 && d > 0) {
        lp--;
        if (code[lp] === ')') d++;
        else if (code[lp] === '(') d--;
      }
      if (d !== 0) return -1;
      const inner = code.slice(lp + 1, p - 1).trim();
      if (inner !== 'int32_t' && inner !== 'int') return -1;
      let q = lp;
      while (q > 0 && /\s/.test(code[q - 1])) q--;
      if (q > 0 && /[A-Za-z0-9_*]/.test(code[q - 1])) return -1;
      return lp;
    };
    const isSafe32EqOperand = (tok, varTypes) => {
      const t = tok.trim();
      if (!t || t.includes('.')) return false;
      const m = /^(0[xX][0-9A-Fa-f]+|[0-9]+)([uUlL]*)$/.exec(t);
      if (m) {
        if (m[2] && /[lL]/.test(m[2])) return false;
        return BigInt(m[1]) <= 0x7FFFFFFFn;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) {
        return is32ScalarInt(varTypes.get(t));
      }
      return false;
    };
    const isCondDelimBefore = (s, p) => {
      if (p === 0) return true;
      const c = s[p - 1];
      if (c === '(' || c === '?' || c === ':' || c === ',') return true;
      if (c === '&' && p >= 2 && s[p - 2] === '&') return true;
      if (c === '|' && p >= 2 && s[p - 2] === '|') return true;
      if (c === '=' && (p < 2 || !'=!<>+-*/%&|^'.includes(s[p - 2]))) return true;
      if (p >= 6 && s.slice(p - 6, p) === 'return' && (p === 6 || !/[A-Za-z0-9_]/.test(s[p - 7]))) return true;
      return false;
    };
    const isCondDelimAfter = (s, p) => {
      if (p >= s.length) return true;
      const c = s[p];
      if (c === ')' || c === ';' || c === '?' || c === ':' || c === ',') return true;
      if (c === '&' && s[p + 1] === '&') return true;
      if (c === '|' && s[p + 1] === '|') return true;
      return false;
    };
    const isInsideCallOrSubscript = (code, pos) => {
      let brk = 0;
      let pd = 0;
      for (let i = pos - 1; i >= 0; i--) {
        const c = code[i];
        if (c === ']') brk++;
        else if (c === '[') { if (brk === 0) return true; brk--; }
        else if (c === ')') pd++;
        else if (c === '(') {
          if (pd === 0) {
            let q = i;
            while (q > 0 && /\s/.test(code[q - 1])) q--;
            if (q > 0 && /[A-Za-z0-9_]/.test(code[q - 1])) {
              let ks = q;
              while (ks > 0 && /[A-Za-z0-9_]/.test(code[ks - 1])) ks--;
              const kw = code.slice(ks, q);
              if (kw !== 'if' && kw !== 'while' && kw !== 'for' &&
                  kw !== 'switch' && kw !== 'return') return true;
            }
          } else {
            pd--;
          }
        }
      }
      return false;
    };
    const containsWord = (s, w) => {
      if (!w || s.length < w.length) return false;
      let pos = 0;
      while (pos + w.length <= s.length) {
        const idx = s.indexOf(w, pos);
        if (idx < 0) return false;
        const lb = idx === 0 || !/[A-Za-z0-9_]/.test(s[idx - 1]);
        const rb = idx + w.length === s.length || !/[A-Za-z0-9_]/.test(s[idx + w.length]);
        if (lb && rb) return true;
        pos = idx + 1;
      }
      return false;
    };

    const curSigU32 = parseSignature(sigRec.code) ?? sig;
    const paramsSet = new Set();
    const varTypes = new Map();
    for (const [pk, pv] of curSigU32.params) {
      paramsSet.add(pk);
      varTypes.set(pk, pv);
    }
    const cands = [];
    const innerDecls = new Set();

    for (let bi = 0; bi < body.length; bi++) {
      const r = body[bi];
      if (r.removed || r.blank || (r.kind !== 'decl' && (r.kind !== 'stmt' || r.indent === bodyIndent))) continue;
      const rc = r.code.trim();
      if (!rc.endsWith(';')) continue;
      const hasSv = /\b(?:static|volatile)\b/.test(rc);
      const withoutSemi = rc.slice(0, -1).trim();
      const parts = splitTop(withoutSemi, ',');
      if (!parts.length) continue;
      const p0 = parts[0].trim();
      let eq0 = -1;
      for (let k = 0, dp = 0; k < p0.length; k++) {
        if (p0[k] === '(' || p0[k] === '[') dp++;
        else if (p0[k] === ')' || p0[k] === ']') dp--;
        else if (dp === 0 && p0[k] === '=') { eq0 = k; break; }
      }
      const lhs0 = (eq0 >= 0 ? p0.slice(0, eq0) : p0).trim();
      if (lhs0.includes('[') || lhs0.includes('*')) continue;
      const lm0 = /^(.+?[\s*]+)([A-Za-z_][A-Za-z0-9_]*)$/.exec(lhs0);
      if (!lm0) continue;
      const declTy = lm0[1].trim();
      const isU32Ty = isU32LocalType(declTy);

      for (let pi = 0; pi < parts.length; pi++) {
        let vname = '';
        let hasInit = false;
        let initS = '';
        if (pi === 0) {
          vname = lm0[2];
          if (eq0 >= 0) { hasInit = true; initS = p0.slice(eq0 + 1).trim(); }
        } else {
          const part = parts[pi].trim();
          let eqp = -1;
          for (let k = 0, dp = 0; k < part.length; k++) {
            if (part[k] === '(' || part[k] === '[') dp++;
            else if (part[k] === ')' || part[k] === ']') dp--;
            else if (dp === 0 && part[k] === '=') { eqp = k; break; }
          }
          const plhs = (eqp >= 0 ? part.slice(0, eqp) : part).trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(plhs)) {
            vname = plhs;
            if (eqp >= 0) { hasInit = true; initS = part.slice(eqp + 1).trim(); }
          }
        }
        if (!vname) continue;
        if (r.indent !== bodyIndent) { innerDecls.add(vname); continue; }
        varTypes.set(vname, declTy);
        if (!isU32Ty || hasSv || paramsSet.has(vname)) continue;
        if (vname === 'sp' || vname === 'stack_ptr' || vname.startsWith('__') || vname.startsWith('global_')) continue;

        let safeInit = true;
        if (hasInit) {
          const lmLit = /^(0[xX][0-9A-Fa-f]+|[0-9]+)[uUlL]*$/.exec(initS);
          if (lmLit) {
            if (BigInt(lmLit[1]) > 0x7FFFFFFFn) safeInit = false;
          } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(initS)) {
            if (!is32ScalarInt(varTypes.get(initS))) safeInit = false;
          } else {
            safeInit = false;
          }
        }
        cands.push({ name: vname, origTy: declTy, declBi: bi, safeInit });
      }
    }

    if (cands.length > 0) {
      const retIsI32 = isI32RetType(curSigU32.ret);
      const accepted = [];
      for (const c of cands) {
        if (!c.safeInit || innerDecls.has(c.name)) continue;
        let ok = true;
        let signedCastCnt = 0;

        for (let bi = 0; bi < body.length && ok; bi++) {
          const r = body[bi];
          if (r.removed || r.blank) continue;
          const s = r.code;
          if (!containsWord(s, c.name)) continue;

          if (r.kind === 'decl') {
            if (bi === c.declBi) continue;
            const rc = s.trim();
            const withoutSemi = rc.endsWith(';') ? rc.slice(0, -1).trim() : rc;
            const dparts = splitTop(withoutSemi, ',');
            if (!dparts.length) { ok = false; break; }
            const dp0 = dparts[0].trim();
            let deq0 = -1;
            for (let k = 0, dp = 0; k < dp0.length; k++) {
              if (dp0[k] === '(' || dp0[k] === '[') dp++;
              else if (dp0[k] === ')' || dp0[k] === ']') dp--;
              else if (dp === 0 && dp0[k] === '=') { deq0 = k; break; }
            }
            const dlhs0 = (deq0 >= 0 ? dp0.slice(0, deq0) : dp0).trim();
            const dlm0 = /^(.+?)\s+[A-Za-z_][A-Za-z0-9_]*$/.exec(dlhs0);
            const dty = dlm0 ? dlm0[1].trim() : '';
            for (let pi = 0; pi < dparts.length && ok; pi++) {
              const dpart = dparts[pi].trim();
              if (!containsWord(dpart, c.name)) continue;
              let deqp = -1;
              for (let k = 0, dp = 0; k < dpart.length; k++) {
                if (dpart[k] === '(' || dpart[k] === '[') dp++;
                else if (dpart[k] === ')' || dpart[k] === ']') dp--;
                else if (dp === 0 && dpart[k] === '=') { deqp = k; break; }
              }
              if (deqp < 0) { ok = false; break; }
              const rhsD = dpart.slice(deqp + 1).trim();
              if (rhsD === c.name) {
                if (!is32ScalarInt(dty)) { ok = false; break; }
                continue;
              }
              for (let pos = 0; pos + c.name.length <= rhsD.length && ok; pos++) {
                if (!rhsD.startsWith(c.name, pos)) continue;
                const lb = pos === 0 || !/[A-Za-z0-9_]/.test(rhsD[pos - 1]);
                const rb = pos + c.name.length === rhsD.length || !/[A-Za-z0-9_]/.test(rhsD[pos + c.name.length]);
                if (!lb || !rb) continue;
                if (isCastToI32Before(rhsD, pos) < 0) { ok = false; break; }
                signedCastCnt++;
              }
            }
            continue;
          }

          if (s.includes('printf')) {
            if (hasUnsignedFmtSpec(s) || (Array.isArray(r.lits) && r.lits.some((lt) => hasUnsignedFmtSpec(lt)))) {
              ok = false; break;
            }
          }
          const tr = s.trim();
          const ap = parseAssign(tr);

          for (let pos = 0; pos + c.name.length <= s.length && ok; pos++) {
            if (!s.startsWith(c.name, pos)) continue;
            const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
            const rb = pos + c.name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + c.name.length]);
            if (!lb || !rb) continue;

            let after = pos + c.name.length;
            while (after < s.length && /\s/.test(s[after])) after++;
            if (after < s.length && (s[after] === '[' || s[after] === '(' || s[after] === '.' ||
                s.startsWith('->', after) || s.startsWith('++', after) || s.startsWith('--', after))) {
              ok = false; break;
            }

            const castStart = isCastToI32Before(s, pos);
            if (castStart >= 0) {
              signedCastCnt++;
              continue;
            }

            let prev = pos;
            while (prev > 0 && /\s/.test(s[prev - 1])) prev--;
            if (isInsideCallOrSubscript(s, pos)) { ok = false; break; }

            if (ap && ap.lhs === c.name && s[after] === '=' && s[after + 1] !== '=' && prev === 0) {
              continue;
            }
            if (ap && ap.lhs !== c.name && is32ScalarInt(varTypes.get(ap.lhs)) &&
                ap.rhs.trim() === c.name && prev > 0 && s[prev - 1] === '=') {
              continue;
            }
            const rm = /^return\s+(.+);$/.exec(tr);
            if (retIsI32 && rm && rm[1].trim() === c.name) {
              continue;
            }
            if ((s.startsWith('==', after) || s.startsWith('!=', after)) && isCondDelimBefore(s, prev)) {
              let rp = after + 2;
              while (rp < s.length && /\s/.test(s[rp])) rp++;
              let re = rp;
              while (re < s.length && /[A-Za-z0-9_.]/.test(s[re])) re++;
              let ra = re;
              while (ra < s.length && /\s/.test(s[ra])) ra++;
              if (re > rp && isCondDelimAfter(s, ra) && isSafe32EqOperand(s.slice(rp, re), varTypes)) {
                continue;
              }
            }
            if (prev >= 2 && s[prev - 1] === '=' && (s[prev - 2] === '=' || s[prev - 2] === '!') &&
                isCondDelimAfter(s, after)) {
              let le = prev - 2;
              while (le > 0 && /\s/.test(s[le - 1])) le--;
              let ls = le;
              while (ls > 0 && /[A-Za-z0-9_.]/.test(s[ls - 1])) ls--;
              let lp = ls;
              while (lp > 0 && /\s/.test(s[lp - 1])) lp--;
              if (le > ls && isCondDelimBefore(s, lp) && isSafe32EqOperand(s.slice(ls, le), varTypes)) {
                continue;
              }
            }
            let prevCondOk = isCondDelimBefore(s, prev);
            if (!prevCondOk && prev > 0 && s[prev - 1] === '!' && (prev < 2 || s[prev - 2] !== '!')) {
              let pp = prev - 1;
              while (pp > 0 && /\s/.test(s[pp - 1])) pp--;
              prevCondOk = isCondDelimBefore(s, pp);
            }
            if (prevCondOk && isCondDelimAfter(s, after)) {
              continue;
            }

            ok = false;
            break;
          }
        }
        if (ok && signedCastCnt > 0) accepted.push(c);
      }

      for (let ci = 0; ci < accepted.length; ci++) {
        const c = accepted[ci];
        const newTy = (reexecutable || c.origTy === 'uint32_t') ? 'int32_t' : 'int';
        const dr = body[c.declBi];
        const rc = dr.code.trim();
        const withoutSemi = rc.slice(0, -1).trim();
        const parts = splitTop(withoutSemi, ',');
        if (parts.length === 1) {
          const ns = rc.indexOf(c.origTy);
          if (ns >= 0) dr.code = rc.slice(0, ns) + newTy + rc.slice(ns + c.origTy.length);
        } else if (parts.length > 1) {
          const p0 = parts[0].trim();
          let eq0 = -1;
          for (let k = 0, dp = 0; k < p0.length; k++) {
            if (p0[k] === '(' || p0[k] === '[') dp++;
            else if (p0[k] === ')' || p0[k] === ']') dp--;
            else if (dp === 0 && p0[k] === '=') { eq0 = k; break; }
          }
          const lhs0 = (eq0 >= 0 ? p0.slice(0, eq0) : p0).trim();
          const lm0 = /^(.+?)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(lhs0);
          const tyPrefix = lm0 ? lm0[1].trim() : c.origTy;
          const p0Rest = lm0 ? p0.slice(lhs0.length - lm0[2].length).trim() : p0;
          const keepParts = [];
          let movedDecl = '';
          for (let pi = 0; pi < parts.length; pi++) {
            const part = pi === 0 ? p0Rest : parts[pi].trim();
            const vm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
            if (vm && vm[1] === c.name) movedDecl = part;
            else keepParts.push(part);
          }
          if (movedDecl) {
            if (keepParts.length === 0) {
              dr.code = `${newTy} ${movedDecl};`;
            } else {
              dr.code = `${tyPrefix} ${keepParts.join(', ')};`;
              body.splice(c.declBi + 1, 0, {
                indent: dr.indent,
                code: `${newTy} ${movedDecl};`,
                cmt: '',
                kind: 'decl',
                blank: false,
                removed: false,
                lits: [],
              });
              for (let cj = ci + 1; cj < accepted.length; cj++) {
                if (accepted[cj].declBi > c.declBi) accepted[cj].declBi++;
              }
            }
          }
        }

        for (let bi = 0; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || r.kind === 'decl') continue;
          if (!containsWord(r.code, c.name)) continue;
          const s = r.code;
          let outS = '';
          let copied = 0;
          let anyRep = false;
          for (let pos = 0; pos + c.name.length <= s.length; pos++) {
            if (!s.startsWith(c.name, pos)) continue;
            const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
            const rb = pos + c.name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + c.name.length]);
            if (!lb || !rb) continue;
            const castStart = isCastToI32Before(s, pos);
            if (castStart >= 0) {
              outS += s.slice(copied, castStart) + c.name;
              copied = pos + c.name.length;
              pos = copied - 1;
              anyRep = true;
            }
          }
          if (anyRep) r.code = outS + s.slice(copied);
        }
      }
    }
  }

  // Round 9 Lane 3: Narrow uint64/uint64_t locals to uint32_t when all uses are 32-bit (1:1 with C++ ida_style_opt.cpp)
  {
    const isU64LocalType = (ty) => /^(?:(?:const|register)\s+)*(?:uint64|uint64_t)$/.test(String(ty ?? '').trim());
    const isU64OrUptrType = (ty) => /^(?:(?:const|register|static|volatile)\s+)*(?:uint64|uint64_t|uintptr_t)$/.test(String(ty ?? '').trim());
    const is32ScalarInt = (ty) => /^(?:(?:const|register)\s+)*(?:int|int32_t|int32|signed\s+int|uint32_t|uint32|unsigned\s+int)$/.test(String(ty ?? '').trim());
    const containsWord = (s, w) => {
      if (!w || s.length < w.length) return false;
      let pos = 0;
      while (pos + w.length <= s.length) {
        const idx = s.indexOf(w, pos);
        if (idx < 0) return false;
        const lb = idx === 0 || !/[A-Za-z0-9_]/.test(s[idx - 1]);
        const rb = idx + w.length === s.length || !/[A-Za-z0-9_]/.test(s[idx + w.length]);
        if (lb && rb) return true;
        pos = idx + 1;
      }
      return false;
    };
    const isCastToU32OrI32Before = (code, pos) => {
      let p = pos;
      while (p > 0 && /\s/.test(code[p - 1])) p--;
      if (p < 5 || code[p - 1] !== ')') return null;
      let lp = p - 1;
      let d = 1;
      while (lp > 0 && d > 0) {
        lp--;
        if (code[lp] === ')') d++;
        else if (code[lp] === '(') d--;
      }
      if (d !== 0) return null;
      const inner = code.slice(lp + 1, p - 1).trim();
      const isU32 = inner === 'uint32_t';
      if (!isU32 && inner !== 'int32_t' && inner !== 'int') return null;
      let q = lp;
      while (q > 0 && /\s/.test(code[q - 1])) q--;
      if (q > 0 && /[A-Za-z0-9_*]/.test(code[q - 1])) return null;
      return { castStart: lp, isU32 };
    };
    const parseU64Lit = (tok) => {
      const t = tok.trim();
      if (!t || t.includes('.')) return null;
      const m = /^(0[xX][0-9A-Fa-f]+|[0-9]+)([uUlL]*)$/.exec(t);
      if (!m) return null;
      try { return BigInt(m[1]); } catch { return null; }
    };
    const isStrictU32Rhs = (rhs, varTypes) => {
      const t = rhs.trim();
      if (!t) return false;
      if (t[0] === '(') {
        let d = 0, cl = -1;
        for (let i = 0; i < t.length; i++) {
          if (t[i] === '(') d++;
          else if (t[i] === ')') { d--; if (d === 0) { cl = i; break; } }
        }
        if (cl > 1 && cl + 1 < t.length) {
          const castTy = t.slice(1, cl).trim();
          if (castTy === 'uint32_t' || castTy === 'int32_t') {
            const rest = t.slice(cl + 1).trim();
            if (rest) {
              if (rest[0] === '(') {
                let rd = 0, rcl = -1;
                for (let i = 0; i < rest.length; i++) {
                  if (rest[i] === '(') rd++;
                  else if (rest[i] === ')') { rd--; if (rd === 0) { rcl = i; break; } }
                }
                if (rcl + 1 === rest.length) return true;
              } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest) || parseU64Lit(rest) !== null) {
                return true;
              }
            }
          }
        }
      }
      const lv = parseU64Lit(t);
      if (lv !== null && lv <= 0xFFFFFFFFn) return true;
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return is32ScalarInt(varTypes.get(t));
      return false;
    };
    const stripUllLit = (tok) => {
      const t = tok.trim();
      const lv = parseU64Lit(t);
      if (lv === null || lv > 0xFFFFFFFFn) return t;
      if (/(?:ULL|ull|Ull|uLL)$/.test(t)) {
        const core = t.slice(0, -3);
        return lv > 0x7FFFFFFFn ? `${core}u` : core;
      }
      if (/(?:LL|ll)$/.test(t)) return t.slice(0, -2);
      return t;
    };

    const curSigU64 = parseSignature(sigRec.code) ?? sig;
    const retIs32 = is32ScalarInt(curSigU64.ret);
    const paramsSet = new Set();
    const varTypes = new Map();
    for (const [pk, pv] of curSigU64.params) {
      paramsSet.add(pk);
      varTypes.set(pk, pv);
    }
    const cands = [];
    const innerDecls = new Set();

    for (let bi = 0; bi < body.length; bi++) {
      const r = body[bi];
      if (r.removed || r.blank || (r.kind !== 'decl' && (r.kind !== 'stmt' || r.indent === bodyIndent))) continue;
      const rc = r.code.trim();
      if (!rc.endsWith(';')) continue;
      const hasSvc = /\b(?:static|volatile|const)\b/.test(rc);
      const withoutSemi = rc.slice(0, -1).trim();
      const parts = splitTop(withoutSemi, ',');
      if (!parts.length) continue;
      const p0 = parts[0].trim();
      let eq0 = -1;
      for (let k = 0, dp = 0; k < p0.length; k++) {
        if (p0[k] === '(' || p0[k] === '[') dp++;
        else if (p0[k] === ')' || p0[k] === ']') dp--;
        else if (dp === 0 && p0[k] === '=') { eq0 = k; break; }
      }
      const lhs0 = (eq0 >= 0 ? p0.slice(0, eq0) : p0).trim();
      const lm0 = /^(.+?[\s*]+)([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[[^\]]*\])*$/.exec(lhs0);
      if (!lm0) continue;
      const baseTy = lm0[1].trim();

      for (let pi = 0; pi < parts.length; pi++) {
        const part = parts[pi].trim();
        let eqp = -1;
        for (let k = 0, dp = 0; k < part.length; k++) {
          if (part[k] === '(' || part[k] === '[') dp++;
          else if (part[k] === ')' || part[k] === ']') dp--;
          else if (dp === 0 && part[k] === '=') { eqp = k; break; }
        }
        const declLhs = (eqp >= 0 ? part.slice(0, eqp) : part).trim();
        const initRhs = eqp >= 0 ? part.slice(eqp + 1).trim() : '';
        const hasInit = eqp >= 0;
        const isArrOrPtr = declLhs.includes('[') || declLhs.includes('*') || baseTy.includes('*');
        const vm = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(declLhs);
        if (!vm) continue;
        const vname = vm[1];

        if (r.indent !== bodyIndent || varTypes.has(vname)) {
          innerDecls.add(vname);
        } else if (!isArrOrPtr) {
          varTypes.set(vname, baseTy);
        } else {
          varTypes.set(vname, '__ptr_or_arr__');
        }

        if (r.indent === bodyIndent && !hasSvc && !isArrOrPtr &&
            !paramsSet.has(vname) && !innerDecls.has(vname) && isU64LocalType(baseTy)) {
          const safeInit = !hasInit || isStrictU32Rhs(initRhs, varTypes);
          cands.push({ name: vname, origTy: baseTy, declBi: bi, safeInit });
        }
      }
    }

    if (cands.length > 0) {
      const accepted = [];
      for (const c of cands) {
        if (!c.safeInit || innerDecls.has(c.name)) continue;
        let ok = true;
        let u32CastCnt = 0;
        for (let bi = 0; bi < body.length && ok; bi++) {
          const r = body[bi];
          if (r.removed || r.blank) continue;
          if (!containsWord(r.code, c.name)) continue;

          if (r.kind === 'decl') {
            if (bi === c.declBi) continue;
            const s = r.code;
            let declIs32 = false;
            const rc = s.trim();
            if (rc.length > 1 && rc.endsWith(';')) {
              const ws = rc.slice(0, -1).trim();
              let eqp = -1;
              for (let k = 0, dp = 0; k < ws.length; k++) {
                if (ws[k] === '(' || ws[k] === '[') dp++;
                else if (ws[k] === ')' || ws[k] === ']') dp--;
                else if (dp === 0 && ws[k] === '=') { eqp = k; break; }
              }
              if (eqp > 0) {
                const dl = ws.slice(0, eqp).trim();
                const dr = ws.slice(eqp + 1).trim();
                if (dr === c.name && !dl.includes('*') && !dl.includes('[')) {
                  const lm = /^(.+?)\s+[A-Za-z_][A-Za-z0-9_]*$/.exec(dl);
                  if (lm && is32ScalarInt(lm[1])) declIs32 = true;
                }
              }
            }
            if (declIs32) continue;
            for (let pos = 0; pos + c.name.length <= s.length; pos++) {
              if (!s.startsWith(c.name, pos)) continue;
              const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
              const rb = pos + c.name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + c.name.length]);
              if (!lb || !rb) continue;
              const end = pos + c.name.length;
              let aft = end;
              while (aft < s.length && /\s/.test(s[aft])) aft++;
              if (aft < s.length && (s[aft] === '(' || s[aft] === '[' || s[aft] === '.' ||
                  s.slice(aft, aft + 2) === '->' || s.slice(aft, aft + 2) === '++' || s.slice(aft, aft + 2) === '--')) {
                ok = false; break;
              }
              const ci = isCastToU32OrI32Before(s, pos);
              if (!ci) { ok = false; break; }
              if (ci.isU32 || s.slice(ci.castStart, pos).includes('int32_t')) u32CastCnt++;
            }
            continue;
          }

          const s = r.code;
          for (let pos = 0; pos + c.name.length <= s.length && ok; pos++) {
            if (!s.startsWith(c.name, pos)) continue;
            const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
            const rb = pos + c.name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + c.name.length]);
            if (!lb || !rb) continue;
            const end = pos + c.name.length;
            let aft = end;
            while (aft < s.length && /\s/.test(s[aft])) aft++;
            if (aft < s.length && (s[aft] === '(' || s[aft] === '[' || s[aft] === '.' ||
                s.slice(aft, aft + 2) === '->' || s.slice(aft, aft + 2) === '++' || s.slice(aft, aft + 2) === '--')) {
              ok = false; break;
            }
            let bef = pos;
            while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
            if (bef > 0 && (s[bef - 1] === '&' || s.slice(bef - 2, bef) === '++' || s.slice(bef - 2, bef) === '--')) {
              ok = false; break;
            }

            const ci = isCastToU32OrI32Before(s, pos);
            if (ci) {
              if (ci.isU32 || s.slice(ci.castStart, pos).includes('int32_t')) u32CastCnt++;
              continue;
            }

            const isAssignLhs = aft < s.length && s[aft] === '=' && s[aft + 1] !== '=';
            if (isAssignLhs && (bef === 0 || ';{('.includes(s[bef - 1]))) {
              const rhsSt = aft + 1;
              let dp = 0, brk = 0, rhsEnd = rhsSt, foundEnd = false;
              for (; rhsEnd < s.length; rhsEnd++) {
                const ch = s[rhsEnd];
                if (ch === '(') dp++;
                else if (ch === ')') {
                  if (dp === 0 && brk === 0) { foundEnd = true; break; }
                  dp--;
                } else if (ch === '[') brk++;
                else if (ch === ']') brk--;
                else if (ch === ';' && dp === 0 && brk === 0) { foundEnd = true; break; }
              }
              if (!foundEnd || !isStrictU32Rhs(s.slice(rhsSt, rhsEnd), varTypes)) {
                ok = false; break;
              }
              continue;
            }

            if (bef > 0 && s[bef - 1] === '=' &&
                (bef < 2 || !'=!<>+-*/%&|^'.includes(s[bef - 2])) &&
                aft < s.length && (s[aft] === ';' || s[aft] === ')')) {
              let lEnd = bef - 1;
              while (lEnd > 0 && /\s/.test(s[lEnd - 1])) lEnd--;
              let lSt = lEnd;
              while (lSt > 0 && /[A-Za-z0-9_]/.test(s[lSt - 1])) lSt--;
              const lhsIdent = s.slice(lSt, lEnd);
              let lbef = lSt;
              while (lbef > 0 && /\s/.test(s[lbef - 1])) lbef--;
              if ((lbef === 0 || ';{('.includes(s[lbef - 1])) &&
                  /^[A-Za-z_][A-Za-z0-9_]*$/.test(lhsIdent) && is32ScalarInt(varTypes.get(lhsIdent))) {
                continue;
              }
            }

            if (retIs32 && bef >= 6 && s.slice(bef - 6, bef) === 'return' &&
                (bef === 6 || !/[A-Za-z0-9_]/.test(s[bef - 7])) &&
                aft < s.length && s[aft] === ';') {
              continue;
            }

            ok = false;
          }
        }
        if (ok && u32CastCnt > 0) accepted.push(c);
      }

      for (let ci = 0; ci < accepted.length; ci++) {
        const c = accepted[ci];
        const dr = body[c.declBi];
        const rc = dr.code.trim();
        const withoutSemi = rc.slice(0, -1).trim();
        const parts = splitTop(withoutSemi, ',');
        const fixDeclPart = (part) => {
          let eqp = -1;
          for (let k = 0, dp = 0; k < part.length; k++) {
            if (part[k] === '(' || part[k] === '[') dp++;
            else if (part[k] === ')' || part[k] === ']') dp--;
            else if (dp === 0 && part[k] === '=') { eqp = k; break; }
          }
          if (eqp < 0) return part;
          const lhs = part.slice(0, eqp).trim();
          const rhs = part.slice(eqp + 1).trim();
          const fixedRhs = stripUllLit(rhs);
          return fixedRhs === rhs ? part : `${lhs} = ${fixedRhs}`;
        };
        if (parts.length === 1) {
          const fixed = fixDeclPart(rc.slice(0, -1));
          const ns = fixed.indexOf(c.origTy);
          if (ns >= 0) dr.code = `${fixed.slice(0, ns)}uint32_t${fixed.slice(ns + c.origTy.length)};`;
        } else if (parts.length > 1) {
          const p0 = parts[0].trim();
          let eq0 = -1;
          for (let k = 0, dp = 0; k < p0.length; k++) {
            if (p0[k] === '(' || p0[k] === '[') dp++;
            else if (p0[k] === ')' || p0[k] === ']') dp--;
            else if (dp === 0 && p0[k] === '=') { eq0 = k; break; }
          }
          const lhs0 = (eq0 >= 0 ? p0.slice(0, eq0) : p0).trim();
          const lm0 = /^(.+?)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(lhs0);
          const tyPrefix = lm0 ? lm0[1].trim() : c.origTy;
          const p0Rest = lm0 ? p0.slice(lhs0.length - lm0[2].length).trim() : p0;
          const keepParts = [];
          let movedDecl = '';
          for (let pi = 0; pi < parts.length; pi++) {
            const part = pi === 0 ? p0Rest : parts[pi].trim();
            const vm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
            if (vm && vm[1] === c.name) movedDecl = fixDeclPart(part);
            else keepParts.push(part);
          }
          if (movedDecl) {
            if (keepParts.length === 0) {
              dr.code = `uint32_t ${movedDecl};`;
            } else {
              dr.code = `${tyPrefix} ${keepParts.join(', ')};`;
              body.splice(c.declBi + 1, 0, {
                indent: dr.indent,
                code: `uint32_t ${movedDecl};`,
                cmt: '',
                kind: 'decl',
                blank: false,
                removed: false,
                lits: [],
              });
              for (let cj = ci + 1; cj < accepted.length; cj++) {
                if (accepted[cj].declBi > c.declBi) accepted[cj].declBi++;
              }
            }
          }
        }

        for (let bi = 0; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || (r.kind === 'decl' && bi === c.declBi)) continue;
          if (!containsWord(r.code, c.name)) continue;
          const s = r.code;
          let outS = '', copied = 0, anyRep = false;
          for (let pos = 0; pos + c.name.length <= s.length; pos++) {
            if (!s.startsWith(c.name, pos)) continue;
            const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
            const rb = pos + c.name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + c.name.length]);
            if (!lb || !rb) continue;

            const ciCast = isCastToU32OrI32Before(s, pos);
            if (ciCast && ciCast.isU32) {
              outS += s.slice(copied, ciCast.castStart) + c.name;
              copied = pos + c.name.length;
              pos = copied - 1;
              anyRep = true;
              continue;
            }

            if (r.kind !== 'decl') {
              const end = pos + c.name.length;
              let aft = end;
              while (aft < s.length && /\s/.test(s[aft])) aft++;
              let bef = pos;
              while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
              if (aft < s.length && s[aft] === '=' && s[aft + 1] !== '=' &&
                  (bef === 0 || ';{('.includes(s[bef - 1]))) {
                let rhsSt = aft + 1;
                while (rhsSt < s.length && /\s/.test(s[rhsSt])) rhsSt++;
                let rhsEnd = rhsSt;
                while (rhsEnd < s.length && s[rhsEnd] !== ';' && s[rhsEnd] !== ')') rhsEnd++;
                const rhsRaw = s.slice(rhsSt, rhsEnd).trim();
                const fixedLit = stripUllLit(rhsRaw);
                if (fixedLit !== rhsRaw) {
                  outS += s.slice(copied, rhsSt) + fixedLit;
                  copied = rhsSt + rhsRaw.length;
                  pos = copied - 1;
                  anyRep = true;
                }
              }
            }
          }
          if (anyRep) r.code = outS + s.slice(copied);
        }
      }
    }

    // Strip redundant (uintptr_t)v on uint64/uint64_t/uintptr_t locals/params
    const uptrVarTypes = new Map();
    const ambiguousUptr = new Set();
    for (const [pk, pv] of curSigU64.params) uptrVarTypes.set(pk, pv);
    for (let bi = 0; bi < body.length; bi++) {
      const r = body[bi];
      if (r.removed || r.blank || (r.kind !== 'decl' && !looksLikeBodyDeclLine(r.code))) continue;
      const rc = r.code.trim();
      if (!rc.endsWith(';')) continue;
      const parts = splitTop(rc.slice(0, -1).trim(), ',');
      if (!parts.length) continue;
      const p0 = parts[0].trim();
      let eq0 = -1;
      for (let k = 0, dp = 0; k < p0.length; k++) {
        if (p0[k] === '(' || p0[k] === '[') dp++;
        else if (p0[k] === ')' || p0[k] === ']') dp--;
        else if (dp === 0 && p0[k] === '=') { eq0 = k; break; }
      }
      const lhs0 = (eq0 >= 0 ? p0.slice(0, eq0) : p0).trim();
      // REG-IDA-NESTED-DECL-KIND / U17 / A-NEW-6 / A-R2-6: match pointer shadows
      // without whitespace (`int *x = ...`), array shadows (`int x[4];`), AND
      // function/array-pointer declarators (`void (*x)(void) = 0;`, `int (*x)[4];`)
      // so `(uintptr_t)x >> 1` is never stripped on a shadowed var.
      const fp0 = /^.+?\(\s*\*+\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])*\s*\)/.exec(lhs0);
      const lm0 = fp0 ? null : /^(.+?[\s*]+)([A-Za-z_][A-Za-z0-9_]*)(?:\s*\[[^\]]*\])*$/.exec(lhs0);
      if (!fp0 && !lm0) continue;
      const baseTy = lm0 ? lm0[1].trim() : '__ptr_or_arr__';
      for (const rawPart of parts) {
        const part = rawPart.trim();
        let eqp = -1;
        for (let k = 0, dp = 0; k < part.length; k++) {
          if (part[k] === '(' || part[k] === '[') dp++;
          else if (part[k] === ')' || part[k] === ']') dp--;
          else if (dp === 0 && part[k] === '=') { eqp = k; break; }
        }
        const declLhs = (eqp >= 0 ? part.slice(0, eqp) : part).trim();
        const fpp = /\(\s*\*+\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])*\s*\)/.exec(declLhs);
        const isPtrOrArr = Boolean(fpp) || declLhs.includes('[') || declLhs.includes('*') || baseTy.includes('*') || baseTy === '__ptr_or_arr__';
        const vm = fpp ? fpp : /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)*$/.exec(declLhs);
        if (!vm) continue;
        const vname = vm[1];
        const recTy = isPtrOrArr ? '__ptr_or_arr__' : baseTy;
        if (uptrVarTypes.has(vname)) {
          if (uptrVarTypes.get(vname) !== recTy) ambiguousUptr.add(vname);
        } else {
          uptrVarTypes.set(vname, recTy);
        }
      }
    }
    for (let bi = 0; bi < body.length; bi++) {
      const r = body[bi];
      if (r.removed || r.blank || !r.code.includes('uintptr_t')) continue;
      const s = r.code;
      let outS = '', copied = 0, anyRep = false;
      for (let pos = 0; pos + 11 <= s.length; pos++) {
        if (s[pos] !== '(') continue;
        let q = pos;
        while (q > 0 && /\s/.test(s[q - 1])) q--;
        if (q > 0 && /[A-Za-z0-9_]/.test(s[q - 1])) continue;
        let k = pos + 1;
        while (k < s.length && /\s/.test(s[k])) k++;
        if (!s.startsWith('uintptr_t', k)) continue;
        k += 9;
        while (k < s.length && /\s/.test(s[k])) k++;
        if (s[k] !== ')') continue;
        k++;
        while (k < s.length && /\s/.test(s[k])) k++;
        if (k >= s.length || !/[A-Za-z_]/.test(s[k])) continue;
        const idSt = k;
        while (k < s.length && /[A-Za-z0-9_]/.test(s[k])) k++;
        const vname = s.slice(idSt, k);
        if (ambiguousUptr.has(vname) || !isU64OrUptrType(uptrVarTypes.get(vname))) continue;
        let aft = k;
        while (aft < s.length && /\s/.test(s[aft])) aft++;
        if (aft < s.length && (s[aft] === '(' || s[aft] === '[' || s[aft] === '.' ||
            s.slice(aft, aft + 2) === '->' || s.slice(aft, aft + 2) === '++' || s.slice(aft, aft + 2) === '--')) {
          continue;
        }
        outS += s.slice(copied, pos) + vname;
        copied = k;
        pos = copied - 1;
        anyRep = true;
      }
      if (anyRep) r.code = outS + s.slice(copied);
    }
  }

  // C11-safe `(T *)(uintptr_t)expr` reduction, cast cleanup & immediate single-use forward sub (both modes; 1:1 mirror of ida_style_post.cpp run_reexec_safe_polish)
  let runPostPtrCastCleanupFn = null;
  let runPostAliasMultiPtrCastFn = null;
  {
    const curSigPost = parseSignature(sigRec.code);
    let activeSig = curSigPost ?? sig;
    const types = new Map();
    const arrTypes = new Map();
    const arrCounts = new Map();
    const floats = new Set(renamedFloatNames);
    const localVars = new Set();
    const constVars = new Set();
    const paramVars = new Set();
    const staticVolatileVars = new Set();
    const ambiguousVars = new Set();

    const stripQualPrefix = (t) => String(t ?? '').trim().replace(/^(?:(?:const|volatile|register|static)\s+)+/, '').trim();
    const parseNonnegU64LitPost = (s) => {
      const t = String(s ?? '').trim();
      if (!t || t.startsWith('-')) return null;
      const m = /^(?:0[xX]([0-9A-Fa-f]+)|([0-9]+))[uUlL]*$/.exec(t);
      if (!m) return null;
      const v = BigInt(m[1] ? `0x${m[1]}` : m[2]);
      return v <= 0xFFFFFFFFFFFFFFFFn ? v : null;
    };
    const isConstQualified = (t) => /\bconst\b/.test(String(t ?? ''));
    const isNonConstObjPtrType = (t) => {
      const s = String(t ?? '');
      if (!s || !s.includes('*')) return false;
      if (s.includes('(*)') || s.includes('(* ')) return false;
      return !isConstQualified(s);
    };
    const isI32TypePost = (t) => {
      const q = stripQualPrefix(t);
      return q === 'int' || q === 'int32_t' || q === 'signed int';
    };
    const isAny32BitIntTypePost = (t) => {
      const q = stripQualPrefix(t);
      return q === 'uint32_t' || q === 'uint32' || q === 'unsigned int' || q === 'int32_t' || q === 'int' || q === 'signed int';
    };
    const VARIADIC_POST_FNS = new Set([
      'printf', 'fprintf', 'sprintf', 'snprintf', 'vprintf', 'vfprintf', 'vsprintf', 'vsnprintf',
      '__printf_chk', '__fprintf_chk', '__sprintf_chk', '__snprintf_chk',
      'scanf', 'fscanf', 'sscanf', 'open', 'fcntl', 'ioctl', 'syslog', 'execl', 'execlp', 'execle',
    ]);
    const isKeywordOrTypeWord = (tok) => (
      /^(?:if|else|for|while|do|switch|case|default|break|continue|return|goto|sizeof|typeof|_Alignof|const|volatile|restrict|static|extern|register|auto|inline|typedef|struct|union|enum|void|char|short|int|long|float|double|signed|unsigned|bool|_Bool|int8_t|uint8_t|int16_t|uint16_t|int32_t|uint32_t|int64_t|uint64_t|intptr_t|uintptr_t|size_t|ssize_t|ptrdiff_t|__int8|__int16|__int32|__int64|uint64|uint32|uint128)$/.test(tok)
    );
    const tuFnNames = new Set();
    const tuFnPtrOrU64Ret = new Set();
    const KNOWN_PTR_RET_FNS_R19 = new Set([
      'malloc', 'calloc', 'realloc', 'mmap', 'mmap64', 'shmat', 'sbrk',
      'dlsym', 'dlopen', 'fopen', 'fdopen', 'freopen', 'opendir',
      'getenv', 'strerror', '__errno_location', '__error',
    ]);
    const STRICT_64BIT_INT_RET_R19 = new Set([
      'uint64', 'uint64_t', 'int64_t', 'int64', 'uintptr_t', 'intptr_t',
      'size_t', 'ssize_t', 'long', 'unsigned long', 'long long',
      'unsigned long long', '__int64', 'unsigned __int64',
    ]);
    for (const r0 of recs) {
      if (!r0 || r0.blank || r0.removed || r0.indent !== 0) continue;
      const pm = /^\s*(?:static\s+|extern\s+)?(?:[A-Za-z_][A-Za-z0-9_\s*]+?)\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(r0.code);
      if (pm && !isKeywordOrTypeWord(pm[1])) tuFnNames.add(pm[1]);
      const tr0 = r0.code.trim();
      if (!tr0 || tr0[0] === '#' || /^typedef\b/.test(tr0)) continue;
      if (tr0.includes('(*') || tr0.includes('( *')) continue;
      const lp0 = tr0.indexOf('(');
      if (lp0 <= 0) continue;
      let b0 = lp0;
      while (b0 > 0 && /\s/.test(tr0[b0 - 1])) b0--;
      if (b0 === 0 || !/[A-Za-z0-9_]/.test(tr0[b0 - 1])) continue;
      let s0 = b0;
      while (s0 > 0 && /[A-Za-z0-9_]/.test(tr0[s0 - 1])) s0--;
      const fn0 = tr0.slice(s0, b0);
      if (!fn0 || isKeywordOrTypeWord(fn0)) continue;
      const retPre = tr0.slice(0, s0).trim();
      if (!retPre) continue;
      let okRet = retPre.endsWith('*');
      if (!okRet) {
        const cleaned = retPre
          .replace(/^(?:(?:extern|static|inline|__inline__|__inline|const|volatile|restrict)\s+)+/, '')
          .replace(/\s+/g, ' ')
          .trim();
        okRet = STRICT_64BIT_INT_RET_R19.has(cleaned);
      }
      if (okRet) tuFnPtrOrU64Ret.add(fn0);
    }
    const collectConstVarsFromSig = (sigCode) => {
      const openP = sigCode.indexOf('(');
      const closeP = openP >= 0 ? matchParen(sigCode, openP) : -1;
      if (openP < 0 || closeP < 0) return;
      for (const p of splitTop(sigCode.slice(openP + 1, closeP), ',')) {
        const pt = p.trim();
        if (!/\bconst\b/.test(pt)) continue;
        const m = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*$/.exec(pt);
        if (m) constVars.add(m[1]);
      }
    };
    collectConstVarsFromSig(sigRec.code);

    const collectDeclLineTypesPost = (code) => {
      const cmtAt = code.indexOf('//');
      let s = (cmtAt >= 0 ? code.slice(0, cmtAt) : code).trim();
      if (s.length < 3 || !s.endsWith(';')) return;
      s = s.slice(0, -1).trim();
      if (/^(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b/.test(s)) return;
      let pos = 0;
      let typeEnd = 0;
      let tokCnt = 0;
      let sawStruct = false;
      while (pos < s.length) {
        while (pos < s.length && /\s/.test(s[pos])) pos++;
        if (pos >= s.length || !/[A-Za-z_]/.test(s[pos])) break;
        const ts = pos;
        while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
        const tok = s.slice(ts, pos);
        let isTy = isKeywordOrTypeWord(tok) || tok.startsWith('hex_s_');
        if (sawStruct) { isTy = true; sawStruct = false; }
        else if (tok === 'struct' || tok === 'union' || tok === 'enum') { sawStruct = true; }
        if (!isTy) { pos = ts; break; }
        typeEnd = pos;
        tokCnt++;
      }
      if (tokCnt === 0 || typeEnd >= s.length) return;
      const baseT = s.slice(0, typeEnd).trim();
      const rest = s.slice(typeEnd).trim();
      if (!rest) return;
      const baseConst = isConstQualified(baseT);
      for (const rawItem of splitTop(rest, ',')) {
        let item = rawItem.trim();
        if (!item) continue;
        let depth = 0;
        for (let k = 0; k < item.length; k++) {
          const ch = item[k];
          if (ch === '(' || ch === '[' || ch === '{') depth++;
          else if (ch === ')' || ch === ']' || ch === '}') depth--;
          else if (ch === '=' && depth === 0) { item = item.slice(0, k).trim(); break; }
        }
        let stars = 0;
        let q = 0;
        while (q < item.length) {
          while (q < item.length && /\s/.test(item[q])) q++;
          if (q < item.length && item[q] === '*') { stars++; q++; continue; }
          if (item.slice(q).startsWith('const') && (q + 5 === item.length || !/[A-Za-z0-9_]/.test(item[q + 5]))) { q += 5; continue; }
          break;
        }
        if (q >= item.length || !/[A-Za-z_]/.test(item[q])) continue;
        const ns = q;
        while (q < item.length && /[A-Za-z0-9_]/.test(item[q])) q++;
        const name = item.slice(ns, q);
        while (q < item.length && /\s/.test(item[q])) q++;
        const isArr = q < item.length && item[q] === '[';
        const fullT = stars > 0 ? `${baseT} ${'*'.repeat(stars)}` : baseT;
        if (baseConst) constVars.add(name);
        if (isArr) {
          if (!arrTypes.has(name)) arrTypes.set(name, fullT);
        } else {
          if (!types.has(name)) types.set(name, fullT);
          localVars.add(name);
          if (stars === 0 && FLOAT_TYPES.has(fullT)) floats.add(name);
        }
      }
    };

    if (activeSig?.params) {
      for (const [k, v] of activeSig.params) {
        types.set(k, v);
        localVars.add(k);
        paramVars.add(k);
        if (FLOAT_TYPES.has(v)) floats.add(k);
        if (isConstQualified(v)) constVars.add(k);
      }
    }
    for (let i = 0; i < body.length; i++) {
      const r = body[i];
      if (r.removed || r.blank) continue;
      if (r.kind === 'decl') {
        const d = parseDecl(r.code);
        if (d) {
          if (types.has(d.name) && normType(types.get(d.name)) !== normType(d.type)) ambiguousVars.add(d.name);
          types.set(d.name, d.type);
          localVars.add(d.name);
          if (/\b(?:static|volatile)\b/.test(r.code)) staticVolatileVars.add(d.name);
          if (FLOAT_TYPES.has(d.type)) floats.add(d.name);
          if (isConstQualified(d.type)) constVars.add(d.name);
          continue;
        }
      }
      const arrDeclCode = r.code.trim().replace(/^_Alignas\(\s*\d+\s*\)\s+/, '');
      const am = /^([A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[([^\]]+)\]\s*(?:=[^;]*)?;/.exec(arrDeclCode);
      if (am && !/^(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b/.test(am[1].trim())) {
        arrTypes.set(am[2], normType(am[1].trim()));
        if (isConstQualified(am[1])) constVars.add(am[2]);
        const cntVal = parseNonnegU64LitPost(am[3].trim());
        if (cntVal !== null && cntVal > 0n) arrCounts.set(am[2], cntVal);
        continue;
      }
      collectDeclLineTypesPost(r.code);
    }

    const isPureIntRhsForU32AssignPost = (expr) => {
      const s = expr.trim();
      if (!s) return false;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '"' || ch === "'" || ch === '.') return false;
        if (ch === '-' && i + 1 < s.length && s[i + 1] === '>') return false;
        if (ch === '&') {
          if (i + 1 < s.length && s[i + 1] === '&') { i++; continue; }
          let prev = i - 1;
          while (prev >= 0 && /\s/.test(s[prev])) prev--;
          if (prev < 0 || (!/[A-Za-z0-9_]/.test(s[prev]) && s[prev] !== ')' && s[prev] !== ']')) return false;
        }
      }
      let pos = 0;
      while (pos < s.length) {
        if (s[pos] === '(') {
          const cp = matchParen(s, pos);
          if (cp < 0) return false;
          const inside = s.slice(pos + 1, cp).trim();
          if (inside.includes('*')) {
            let prev = pos - 1;
            while (prev >= 0 && /\s/.test(s[prev])) prev--;
            if (prev < 0 || s[prev] !== '*') return false;
            if (inside.includes('**') || inside.includes('float') || inside.includes('double') || inside.includes('void')) return false;
            let after = cp + 1;
            while (after < s.length && /\s/.test(s[after])) after++;
            if (after < s.length && s[after] === '(') {
              const acp = matchParen(s, after);
              if (acp < 0) return false;
              pos = acp + 1;
              continue;
            }
            while (after < s.length && /[A-Za-z0-9_]/.test(s[after])) after++;
            pos = after;
            continue;
          }
          if (inside === 'float' || inside === 'double') return false;
          pos++;
          continue;
        }
        if (/[A-Za-z_]/.test(s[pos])) {
          const ns = pos;
          while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
          const tok = s.slice(ns, pos);
          let q = pos;
          while (q < s.length && /\s/.test(s[q])) q++;
          if (q < s.length && s[q] === '(' && !isKeywordOrTypeWord(tok)) return false;
          if (tok === 'float' || tok === 'double' || tok === 'NULL' || tok.startsWith('__hexlit') || floats.has(tok)) return false;
          if (isKeywordOrTypeWord(tok)) continue;
          const vt = types.get(tok) ?? '';
          const at = arrTypes.get(tok) ?? '';
          if (at) {
            if (q >= s.length || s[q] !== '[') return false;
            if (FLOAT_TYPES.has(at) || at.includes('*')) return false;
          } else if (vt) {
            if (FLOAT_TYPES.has(vt)) return false;
            if (vt.includes('*')) {
              if (q < s.length && s[q] === '[') {
                if (vt.includes('**') || vt.includes('float') || vt.includes('double') || vt.includes('void')) return false;
              } else {
                return false;
              }
            }
          } else if (tok !== 'stack_ptr') {
            return false;
          }
          continue;
        }
        pos++;
      }
      return true;
    };

    const stripAssignU32CastPost = (code) => {
      if (!code.includes('(uint32_t)')) return code;
      const s = code.trim();
      if (s.length < 14 || !s.endsWith(';')) return code;
      const am = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*\(uint32_t\)\s*(.+);$/.exec(s);
      if (!am) return code;
      const lhs = am[1];
      if (isKeywordOrTypeWord(lhs) || !isAny32BitIntTypePost(types.get(lhs))) return code;
      const after = am[2].trim();
      if (!after) return code;
      let inner = '';
      if (after.startsWith('(')) {
        const cp = matchParen(after, 0);
        if (cp !== after.length - 1) return code;
        inner = after.slice(1, -1).trim();
      } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(after) || LITERAL_RE.test(after)) {
        inner = after;
      } else {
        return code;
      }
      if (!isPureIntRhsForU32AssignPost(inner)) return code;
      return `${lhs} = ${inner};`;
    };

    const stripAllOuterParens = (s) => {
      let t = s.trim();
      while (t.startsWith('(') && t.endsWith(')') && matchParen(t, 0) === t.length - 1) {
        t = t.slice(1, -1).trim();
      }
      return t;
    };

    const exprUsesConstVar = (expr) => {
      let e = stripAllOuterParens(expr);
      if (!e) return false;
      if (e.startsWith('&') && !e.startsWith('&&')) e = e.slice(1).trim();
      const im = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(e);
      return Boolean(im && constVars.has(im[1]));
    };

    const isNonConstPtrOrArrExprPost = (expr) => {
      const e = stripAllOuterParens(expr);
      if (!e || exprUsesConstVar(e)) return false;
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e)) {
        const at = arrTypes.get(e);
        if (at) return !isConstQualified(at);
        const vt = types.get(e);
        if (vt) return isNonConstObjPtrType(vt);
        return false;
      }
      if (e.startsWith('&') && !e.startsWith('&&')) {
        const sub = e.slice(1).trim();
        const bm = /^([A-Za-z_][A-Za-z0-9_]*)\s*(\[[^\]]*\])?$/.exec(sub);
        if (!bm) return false;
        const base = bm[1];
        const at = arrTypes.get(base);
        if (at) return !isConstQualified(at);
        const vt = types.get(base);
        if (vt) return !isConstQualified(vt);
        return false;
      }
      const pm = /^([A-Za-z_][A-Za-z0-9_]*)\s*([+-])(?!\2)(.*)$/.exec(e);
      if (pm) {
        const base = pm[1];
        if (pm[2] === '-') {
          const rhs = stripAllOuterParens(pm[3]);
          if (!rhs) return false;
          let rhsIntOk = LITERAL_RE.test(rhs);
          if (!rhsIntOk && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs) && !arrTypes.has(rhs)) {
            const rt = types.get(rhs) ?? '';
            if (rt && !rt.includes('*') && intInfo(stripQualPrefix(rt)) != null) rhsIntOk = true;
          }
          if (!rhsIntOk) return false;
        }
        const at = arrTypes.get(base);
        if (at && !isConstQualified(at)) return true;
        const vt = types.get(base);
        if (vt && isNonConstObjPtrType(vt)) return true;
      }
      return false;
    };

    const isKnownVoidPtrParamPosPost = (fnName, argIdx) => {
      if (fnName === 'memcpy' || fnName === 'memmove' || fnName === 'memcmp' || fnName === 'bsearch') {
        return argIdx === 0 || argIdx === 1;
      }
      if (fnName === 'memset' || fnName === 'memchr' || fnName === 'bzero' ||
          fnName === 'free' || fnName === 'realloc' || fnName === 'qsort' ||
          fnName === 'fread' || fnName === 'fwrite' || fnName === 'pthread_exit' ||
          fnName === 'munmap' || fnName === 'mprotect') {
        return argIdx === 0;
      }
      if (fnName === 'read' || fnName === 'write' || fnName === 'pread' || fnName === 'pwrite' ||
          fnName === 'send' || fnName === 'recv') {
        return argIdx === 1;
      }
      if (fnName === 'pthread_create') {
        return argIdx === 3;
      }
      return false;
    };

    const stripReexecCallVoidPtrPost = (code) => {
      if (!code.includes('(void *)') && !code.includes('(void*)')) return code;
      let s = code;
      let pos = 0;
      while (pos < s.length) {
        if (s[pos] === '"' || s[pos] === "'") {
          const qch = s[pos++];
          while (pos < s.length) {
            if (s[pos] === '\\') { pos += 2; continue; }
            if (s[pos] === qch) { pos++; break; }
            pos++;
          }
          continue;
        }
        if (/[A-Za-z_]/.test(s[pos]) && (pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]))) {
          const ns = pos;
          let p = pos + 1;
          while (p < s.length && /[A-Za-z0-9_]/.test(s[p])) p++;
          const fnName = s.slice(ns, p);
          let q = p;
          while (q < s.length && /\s/.test(s[q])) q++;
          if (q < s.length && s[q] === '(' && !isKeywordOrTypeWord(fnName) && !VARIADIC_POST_FNS.has(fnName)) {
            const cp = matchParen(s, q);
            if (cp > q) {
              const argsV = splitTop(s.slice(q + 1, cp), ',');
              let changedV = false;
              for (let ai = 0; ai < argsV.length; ai++) {
                if (!isKnownVoidPtrParamPosPost(fnName, ai)) continue;
                const aTrim = argsV[ai].trim();
                let restA = null;
                if (aTrim.startsWith('(void *)')) restA = aTrim.slice(8).trim();
                else if (aTrim.startsWith('(void*)')) restA = aTrim.slice(7).trim();
                else continue;
                const unwA = (restA.startsWith('(') && restA.endsWith(')') && matchParen(restA, 0) === restA.length - 1)
                  ? restA.slice(1, -1).trim()
                  : restA;
                if (isNonConstPtrOrArrExprPost(unwA)) {
                  argsV[ai] = ai > 0 ? ` ${unwA}` : unwA;
                  changedV = true;
                }
              }
              if (changedV) {
                s = s.slice(0, q + 1) + argsV.join(',') + s.slice(cp);
                pos = q + 1;
                continue;
              }
            }
          }
          pos = p;
          continue;
        }
        pos++;
      }
      return s;
    };

    const stripReturnVoidPtrPost = (code) => {
      if (!code.includes('return') || (!code.includes('(void *)') && !code.includes('(void*)'))) return code;
      const retT = activeSig?.ret ? normType(activeSig.ret) : '';
      if (retT !== 'void *' && retT !== 'const void *') return code;
      const retConst = retT === 'const void *';
      const rm = /^return\s+\(\s*void\s*\*\s*\)\s*(.+);$/.exec(code.trim());
      if (!rm) return code;
      const p = stripAllOuterParens(rm[1]);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p) || ambiguousVars.has(p)) return code;
      if (!retConst && constVars.has(p)) return code;
      const pt = types.get(p) ?? '';
      if (!pt || !pt.includes('*') || pt.includes('(*)')) return code;
      return `return ${p};`;
    };

    const stripRedundantU32I32CastsPost = (code) => {
      if (!code.includes('(uint32_t)') && !code.includes('(uint32)') && !code.includes('(unsigned int)') &&
          !code.includes('(int32_t)') && !code.includes('(int32)') && !code.includes('(int)')) {
        return code;
      }
      const isU32T = (t) => {
        const q = stripQualPrefix(t);
        return q === 'uint32_t' || q === 'uint32' || q === 'unsigned int' || q === 'unsigned __int32';
      };
      const isI32T = (t) => {
        const q = stripQualPrefix(t);
        return q === 'int32_t' || q === 'int32' || q === 'int' || q === 'signed int' || q === '__int32';
      };
      let s = code;
      const ap = parseAssign(s.trim());
      if (ap && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ap.lhs) && !ambiguousVars.has(ap.lhs)) {
        const lt = types.get(ap.lhs) ?? '';
        const lu = isU32T(lt), li = !lu && isI32T(lt);
        if (lu || li) {
          const rhs = ap.rhs.trim();
          if (rhs.length > 5 && rhs[0] === '(') {
            const cCp = matchParen(rhs, 0);
            if (cCp > 1 && cCp + 1 < rhs.length) {
              const cty = rhs.slice(1, cCp).trim();
              const matchCast = lu
                ? (cty === 'uint32_t' || cty === 'uint32' || cty === 'unsigned int')
                : (cty === 'int32_t' || cty === 'int32' || cty === 'int');
              if (matchCast) {
                const rest = rhs.slice(cCp + 1).trim();
                if (rest.length >= 3 && rest[0] === '(' && matchParen(rest, 0) === rest.length - 1) {
                  const inner = rest.slice(1, -1).trim();
                  if (inner && !/(?:ULL|LL|<<|[?:,])/.test(inner) && isPureIntRhsForU32AssignPost(inner)) {
                    s = `${ap.lhs} = ${inner};`;
                  }
                }
              }
            }
          }
        }
      }
      let outS = '', any = false, pos = 0;
      const callStack = [];
      while (pos < s.length) {
        if (s[pos] === '"' || s[pos] === "'") {
          const st = pos, qch = s[pos++];
          while (pos < s.length) {
            if (s[pos] === '\\') { pos += 2; continue; }
            if (s[pos] === qch) { pos++; break; }
            pos++;
          }
          outS += s.slice(st, pos);
          continue;
        }
        if (s[pos] === '(') {
          let b = pos;
          while (b > 0 && /\s/.test(s[b - 1])) b--;
          let fn = '';
          if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
            let fs = b;
            while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
            const cand = s.slice(fs, b);
            if (!isKeywordOrTypeWord(cand)) fn = cand;
          }
          const inVariadic = callStack.some((f) => f && VARIADIC_POST_FNS.has(f));
          if (!fn && !inVariadic) {
            const cp = matchParen(s, pos);
            if (cp > pos + 1) {
              const cty = s.slice(pos + 1, cp).trim();
              const castIsU = cty === 'uint32_t' || cty === 'uint32' || cty === 'unsigned int';
              const castIsI = !castIsU && (cty === 'int32_t' || cty === 'int32' || cty === 'int');
              if (castIsU || castIsI) {
                let prev = pos - 1;
                while (prev >= 0 && /\s/.test(s[prev])) prev--;
                let badPrev = false;
                if (prev >= 0) {
                  const pc = s[prev];
                  if (pc === '*' || pc === '&' || /[A-Za-z0-9_]/.test(pc)) badPrev = true;
                  let sp = prev;
                  if (pc === '(') { sp--; while (sp >= 0 && /\s/.test(s[sp])) sp--; }
                  if (sp >= 5 && s.slice(sp - 5, sp + 1) === 'sizeof' && (sp === 5 || !/[A-Za-z0-9_]/.test(s[sp - 6]))) {
                    badPrev = true;
                  }
                }
                if (!badPrev) {
                  let q = cp + 1;
                  while (q < s.length && /\s/.test(s[q])) q++;
                  if (q < s.length && /[A-Za-z_]/.test(s[q])) {
                    const ns = q;
                    while (q < s.length && /[A-Za-z0-9_]/.test(s[q])) q++;
                    const ident = s.slice(ns, q);
                    let aft = q;
                    while (aft < s.length && /\s/.test(s[aft])) aft++;
                    const badAft = aft < s.length && (
                      s[aft] === '(' || s[aft] === '[' || s[aft] === '.' ||
                      s.slice(aft, aft + 2) === '->' || s.slice(aft, aft + 2) === '++' ||
                      s.slice(aft, aft + 2) === '--' || s.slice(aft, aft + 2) === '<<' ||
                      s.slice(aft, aft + 2) === '>>'
                    );
                    const vt = !ambiguousVars.has(ident) ? (types.get(ident) ?? '') : '';
                    const sameExact = (castIsU && isU32T(vt)) || (castIsI && isI32T(vt));
                    if (!badAft && sameExact) {
                      outS += ident;
                      pos = q;
                      any = true;
                      continue;
                    }
                  }
                }
              }
            }
          }
          callStack.push(fn);
          outS += '(';
          pos++;
          continue;
        }
        if (s[pos] === ')' && callStack.length > 0) callStack.pop();
        outS += s[pos++];
      }
      return any ? outS : s;
    };

    const stripRedundantI32VarCastPost = (code) => {
      if (!code.includes('(int32_t)') && !code.includes('(int)')) return code;
      let outS = '';
      let any = false;
      let pos = 0;
      while (pos < code.length) {
        if (code[pos] === '"' || code[pos] === "'") {
          const st = pos;
          const qch = code[pos++];
          while (pos < code.length) {
            if (code[pos] === '\\') { pos += 2; continue; }
            if (code[pos] === qch) { pos++; break; }
            pos++;
          }
          outS += code.slice(st, pos);
          continue;
        }
        let castLen = 0;
        if (code.startsWith('(int32_t)', pos)) castLen = 9;
        else if (code.startsWith('(int)', pos)) castLen = 5;
        if (castLen > 0) {
          let prev = pos - 1;
          while (prev >= 0 && /\s/.test(code[prev])) prev--;
          let badPrev = false;
          if (prev >= 0) {
            const pc = code[prev];
            if (pc === '*' || pc === '&') badPrev = true;
            let sp = prev;
            if (pc === '(') {
              sp--;
              while (sp >= 0 && /\s/.test(code[sp])) sp--;
            }
            if (sp >= 5 && code.slice(sp - 5, sp + 1) === 'sizeof') badPrev = true;
          }
          if (!badPrev) {
            let q = pos + castLen;
            while (q < code.length && /\s/.test(code[q])) q++;
            if (q < code.length && /[A-Za-z_]/.test(code[q])) {
              const ns = q;
              while (q < code.length && /[A-Za-z0-9_]/.test(code[q])) q++;
              const ident = code.slice(ns, q);
              let after = q;
              while (after < code.length && /\s/.test(code[after])) after++;
              const badAfter = after < code.length && (
                code[after] === '(' || code[after] === '[' || code[after] === '.' ||
                (code[after] === '-' && after + 1 < code.length && code[after + 1] === '>')
              );
              let ptrArith = false;
              if (!badAfter && prev >= 0 && (code[prev] === '+' || code[prev] === '-')) {
                let lp = prev - 1;
                while (lp >= 0 && /\s/.test(code[lp])) lp--;
                if (lp >= 0 && /[A-Za-z0-9_]/.test(code[lp])) {
                  const le = lp + 1;
                  while (lp >= 0 && /[A-Za-z0-9_]/.test(code[lp])) lp--;
                  const ltok = code.slice(lp + 1, le);
                  if (arrTypes.has(ltok) || (types.get(ltok) ?? '').includes('*')) ptrArith = true;
                }
              }
              if (!badAfter && !ptrArith && isI32TypePost(types.get(ident))) {
                if (pos > 0 && /[A-Za-z0-9_]/.test(code[pos - 1])) outS += ' ';
                outS += ident;
                pos = q;
                any = true;
                continue;
              }
            }
          }
        }
        outS += code[pos++];
      }
      return any ? outS : code;
    };

    const stripPtrCastUintptrPost = (code) => {
      if (!code.includes('(uintptr_t)')) return code;
      const isSafeIdent = (id) => {
        if (floats.has(id)) return false;
        if (arrTypes.has(id)) return true;
        const t = types.get(id) ?? '';
        if (!t) return false;
        if (FLOAT_TYPES.has(t)) return false;
        if (t.includes('*')) return true;
        const ii = intInfo(stripQualPrefix(t));
        return Boolean(ii && ii.w === 64);
      };
      const isAnyIntOrPtrIdent = (id) => {
        if (floats.has(id)) return false;
        if (arrTypes.has(id)) return true;
        const t = types.get(id) ?? '';
        if (!t || FLOAT_TYPES.has(t)) return false;
        return t.includes('*') || intInfo(stripQualPrefix(t)) != null;
      };
      const isSafeParenExpr = (inner, depthRec = 0) => {
        if (depthRec > 4) return false;
        const s = inner.trim();
        if (!s) return false;
        if (/[.,?:;"']|->/.test(s)) return false;
        let has64 = false;
        let depth = 0;
        let pos = 0;
        while (pos < s.length) {
          const ch = s[pos];
          if (/\s/.test(ch)) { pos++; continue; }
          if (ch === '(') {
            const cp = matchParen(s, pos);
            if (cp < 0) return false;
            const sub = s.slice(pos + 1, cp).trim();
            if (/^(?:const\s+)?(?:uint64|uint64_t|int64_t|uintptr_t|size_t|unsigned\s+long(?:\s+long)?|long\s+long)$/.test(sub) || sub.includes('*')) {
              if (depth === 0) has64 = true;
              pos = cp + 1;
              continue;
            }
            if (sub === 'float' || sub === 'double') return false;
            if (depth === 0 && isSafeParenExpr(sub, depthRec + 1)) has64 = true;
            depth++;
            pos++;
            continue;
          }
          if (ch === ')') { depth--; pos++; continue; }
          if (/[A-Za-z_]/.test(ch)) {
            const ns = pos;
            while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
            const id = s.slice(ns, pos);
            let q = pos;
            while (q < s.length && /\s/.test(s[q])) q++;
            if (q < s.length && s[q] === '(') return false;
            if (isKeywordOrTypeWord(id)) return false;
            if (!isAnyIntOrPtrIdent(id)) return false;
            if (depth === 0 && isSafeIdent(id)) has64 = true;
            continue;
          }
          if (/[0-9]/.test(ch)) {
            const ns = pos;
            while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
            const lit = s.slice(ns, pos);
            const isHex = /^0[xX]/.test(lit);
            if (!isHex && /[eEfF]/.test(lit)) return false;
            if (isHex && /[pP]/.test(lit)) return false;
            if (depth === 0 && /[lL]{2}$/.test(lit)) has64 = true;
            continue;
          }
          pos++;
        }
        return depth === 0 && has64;
      };
      const hasPostfixOrArithAfter = (s, pos) => {
        let after = pos;
        while (after < s.length && /\s/.test(s[after])) after++;
        if (after >= s.length) return false;
        const c = s[after];
        return c === '[' || c === '(' || c === '.' || c === '+' || c === '-' || (c === '-' && s[after + 1] === '>');
      };
      const stripOuterParensLocal = (str) => {
        let res = String(str ?? '').trim();
        while (res.startsWith('(') && res.endsWith(')')) {
          let d = 0, ok = true;
          for (let k = 0; k < res.length - 1; k++) {
            if (res[k] === '(') d++;
            else if (res[k] === ')') { d--; if (d === 0) { ok = false; break; } }
          }
          if (!ok || d !== 1) break;
          res = res.slice(1, -1).trim();
        }
        return res;
      };
      const isProvablyPtrExpr = (expr) => {
        const s = stripOuterParensLocal(expr);
        if (!s) return false;
        if (/^(?:malloc|calloc|realloc)\s*\(/.test(s)) {
          const lp = s.indexOf('(');
          const cp = matchParen(s, lp);
          return cp === s.length - 1;
        }
        if (/^&\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]+\])?$/.test(s)) return true;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
          if (floats.has(s)) return false;
          if (arrTypes.has(s)) return true;
          const t = types.get(s) ?? '';
          return Boolean(t && !FLOAT_TYPES.has(t) && t.includes('*') && !t.includes('(*)'));
        }
        return false;
      };
      const matchFnPtrCastEnd = (pre) => {
        let end = pre.length;
        while (end > 0 && /\s/.test(pre[end - 1])) end--;
        if (end < 8 || pre[end - 1] !== ')') return false;
        let open = end - 1, d = 1;
        while (open > 0 && d > 0) {
          open--;
          if (pre[open] === ')') d++;
          else if (pre[open] === '(') d--;
        }
        if (d !== 0) return false;
        let bef = open;
        while (bef > 0 && /\s/.test(pre[bef - 1])) bef--;
        if (bef > 0 && (/[A-Za-z0-9_)\].]/.test(pre[bef - 1]) || pre.slice(bef - 2, bef) === '->')) return false;
        const inner = pre.slice(open + 1, end - 1);
        if (/[;={}]/.test(inner)) return false;
        return /\(\s*\*\s*(?:[A-Za-z_][A-Za-z0-9_]*)?\s*\)\s*\(/.test(inner);
      };
      const isSafeFnPtrOperand = (raw) => {
        const inner = stripOuterParensLocal(raw);
        if (!inner) return false;
        if (/^(?:0[uUlL]*|NULL)$/.test(inner)) return true;
        const am = /^&\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(inner);
        if (am) {
          const fn = am[1];
          if (/^(?:global_|g_|stack_buf)/.test(fn)) return false;
          if (types.has(fn) || arrTypes.has(fn) || floats.has(fn)) return false;
          return /^sub_[0-9A-Fa-f]+$/.test(fn) || tuFnNames.has(fn);
        }
        return false;
      };
      let outS = '';
      let changed = false;
      let i = 0;
      while (i < code.length) {
        const isObjPtrCast = /\(\s*(?:(?:const|volatile|restrict)\s+)*(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*(?:(?:const|volatile|restrict)\s*)*\)\s*$/.test(outS);
        const isFnPtrCast = !isObjPtrCast && matchFnPtrCastEnd(outS);
        if (code.startsWith('(uintptr_t)', i) && (isObjPtrCast || isFnPtrCast)) {
          if (isFnPtrCast) {
            let p = i + 11;
            while (p < code.length && /\s/.test(code[p])) p++;
            let canStripFn = false;
            if (p < code.length && code[p] === '(') {
              const cp = matchParen(code, p);
              if (cp > p && !hasPostfixOrArithAfter(code, cp + 1) && isSafeFnPtrOperand(code.slice(p + 1, cp))) canStripFn = true;
            } else if (p < code.length && code[p] === '&' && code[p + 1] !== '&') {
              const am = /^&\s*[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(p));
              if (am && !hasPostfixOrArithAfter(code, p + am[0].length) && isSafeFnPtrOperand(am[0])) canStripFn = true;
            } else if (p < code.length && (code[p] === '0' || code.startsWith('NULL', p))) {
              const lm = /^(?:0[uUlL]*|NULL)\b/.exec(code.slice(p));
              if (lm && !hasPostfixOrArithAfter(code, p + lm[0].length)) canStripFn = true;
            }
            if (canStripFn) {
              i = p;
              changed = true;
              continue;
            }
            outS += code[i++];
            continue;
          }
          let p = i + 11;
          while (p < code.length && /\s/.test(code[p])) p++;
          let canStrip = false;
          if (p < code.length && code[p] === '(') {
            const cp = matchParen(code, p);
            if (cp > p) {
              const inner = code.slice(p + 1, cp);
              if (!hasPostfixOrArithAfter(code, cp + 1) && (isSafeParenExpr(inner) || isProvablyPtrExpr(inner))) {
                canStrip = true;
              }
            }
          } else if (p < code.length && code[p] === '&' && code[p + 1] !== '&') {
            const am = /^&\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*\[[^\]]*\])?/.exec(code.slice(p));
            if (am && !hasPostfixOrArithAfter(code, p + am[0].length)) canStrip = true;
          } else if (p < code.length && /[A-Za-z_]/.test(code[p])) {
            let ae = p;
            while (ae < code.length && /[A-Za-z0-9_]/.test(code[ae])) ae++;
            const idTok = code.slice(p, ae);
            if (!hasPostfixOrArithAfter(code, ae)) {
              if (isSafeIdent(idTok)) canStrip = true;
            } else {
              let callLp = ae;
              while (callLp < code.length && /\s/.test(code[callLp])) callLp++;
              if (callLp < code.length && code[callLp] === '(') {
                const callRp = matchParen(code, callLp);
                if (callRp > callLp &&
                    !hasPostfixOrArithAfter(code, callRp + 1) &&
                    !types.has(idTok) && !arrTypes.has(idTok) && !floats.has(idTok) &&
                    (KNOWN_PTR_RET_FNS_R19.has(idTok) || tuFnPtrOrU64Ret.has(idTok))) {
                  canStrip = true;
                }
              }
            }
          }
          if (canStrip) {
            i = p;
            changed = true;
            continue;
          }
        }
        outS += code[i++];
      }
      return changed ? outS : code;
    };

    const ELEM_SIZE_POST = new Map([
      ['uint8_t', 1n], ['int8_t', 1n], ['char', 1n], ['unsigned char', 1n], ['signed char', 1n], ['_BYTE', 1n], ['unsigned __int8', 1n], ['__int8', 1n],
      ['uint16_t', 2n], ['int16_t', 2n], ['short', 2n], ['unsigned short', 2n], ['_WORD', 2n], ['unsigned __int16', 2n], ['__int16', 2n],
      ['uint32_t', 4n], ['uint32', 4n], ['int32_t', 4n], ['int32', 4n], ['int', 4n], ['signed int', 4n], ['unsigned int', 4n], ['float', 4n], ['_DWORD', 4n], ['unsigned __int32', 4n], ['__int32', 4n],
      ['uint64_t', 8n], ['uint64', 8n], ['int64_t', 8n], ['int64', 8n], ['long', 8n], ['unsigned long', 8n], ['long long', 8n],
      ['unsigned long long', 8n], ['double', 8n], ['size_t', 8n], ['ssize_t', 8n], ['ptrdiff_t', 8n], ['uintptr_t', 8n], ['intptr_t', 8n], ['_QWORD', 8n], ['unsigned __int64', 8n], ['__int64', 8n],
      ['uint128', 16n], ['uint128_t', 16n], ['unsigned __int128', 16n], ['__uint128_t', 16n], ['__int128', 16n], ['int128', 16n], ['_OWORD', 16n],
    ]);

    const knownTypeSizePost = (rawTy) => ELEM_SIZE_POST.get(stripQualPrefix(rawTy)) ?? 0n;

    const isU8ElemTypePost = (rawTy) => {
      const t = stripQualPrefix(rawTy);
      return t === 'uint8_t' || t === 'unsigned char' || t === 'unsigned __int8' || t === '_BYTE';
    };
    const isCharElemTypePost = (rawTy) => stripQualPrefix(rawTy) === 'char';
    const isLvalueUsePost = (code, startPos, afterPos) => {
      let prev = startPos - 1;
      while (prev >= 0 && /\s/.test(code[prev])) prev--;
      if (prev >= 0 && code[prev] === '&' && (prev === 0 || code[prev - 1] !== '&')) return true;
      let q = afterPos;
      while (q < code.length && /\s/.test(code[q])) q++;
      if (q >= code.length) return false;
      const c = code[q];
      if (c === '=') return !(q + 1 < code.length && code[q + 1] === '=');
      if ('+-*/%&|^'.includes(c) && q + 1 < code.length && code[q + 1] === '=') return true;
      if ((c === '<' || c === '>') && q + 2 < code.length && code[q + 1] === c && code[q + 2] === '=') return true;
      return false;
    };

    // Lane 8 parity (1:1 mirror of ida_style_post.cpp rewrite_aligned_arr_and_byte_ptr_derefs_post)
    const rewriteArrAndBytePtrDerefsPost = (code) => {
      if (!code.includes('*(') && !code.includes('* (')) return code;
      let outS = '';
      let any = false;
      let pos = 0;
      while (pos < code.length) {
        if (code[pos] === '"' || code[pos] === "'") {
          const st = pos;
          const qch = code[pos++];
          while (pos < code.length) {
            if (code[pos] === '\\') { pos += 2; continue; }
            if (code[pos] === qch) { pos++; break; }
            pos++;
          }
          outS += code.slice(st, pos);
          continue;
        }
        if (code[pos] === '*') {
          let prev = pos - 1;
          while (prev >= 0 && /\s/.test(code[prev])) prev--;
          const unaryStar = prev < 0 || (!/[A-Za-z0-9_]/.test(code[prev]) && code[prev] !== ')' && code[prev] !== ']');
          if (unaryStar) {
            let p = pos + 1;
            while (p < code.length && /\s/.test(code[p])) p++;
            if (p < code.length && code[p] === '(') {
              const cp = matchParen(code, p);
              if (cp > p + 2) {
                const rawCast = code.slice(p + 1, cp).trim();
                if (rawCast.length >= 2 && rawCast.endsWith('*') && !rawCast.includes('**') && !rawCast.includes('(')) {
                  const castBase = rawCast.slice(0, -1).trim();
                  const tSz = knownTypeSizePost(castBase);
                  let ap = cp + 1;
                  while (ap < code.length && /\s/.test(code[ap])) ap++;
                  if (tSz > 0n && ap < code.length && code[ap] === '(') {
                    const acp = matchParen(code, ap);
                    if (acp > ap + 2) {
                      const after = acp + 1;
                      let afterNw = after;
                      while (afterNw < code.length && /\s/.test(code[afterNw])) afterNw++;
                      let badPostfix = false;
                      if (afterNw < code.length) {
                        const ac = code[afterNw];
                        if (ac === '[' || ac === '.' ||
                            (ac === '-' && afterNw + 1 < code.length && (code[afterNw + 1] === '>' || code[afterNw + 1] === '-')) ||
                            (ac === '+' && afterNw + 1 < code.length && code[afterNw + 1] === '+')) {
                          badPostfix = true;
                        }
                      }
                      if (!badPostfix) {
                        const addr = code.slice(ap + 1, acp).trim();
                        let plusPos = -1;
                        let dp = 0;
                        let multiPlus = false;
                        for (let k = 0; k < addr.length; k++) {
                          const ch = addr[k];
                          if (ch === '(' || ch === '[') dp++;
                          else if (ch === ')' || ch === ']') dp--;
                          else if (dp === 0 && ch === '+') {
                            if (k + 1 < addr.length && addr[k + 1] === '+') { multiPlus = true; break; }
                            if (plusPos >= 0) { multiPlus = true; break; }
                            plusPos = k;
                          } else if (dp === 0 && (ch === '-' || ch === '?' || ch === ':' || ch === ',')) {
                            multiPlus = true;
                            break;
                          }
                        }
                        if (!multiPlus && plusPos > 0) {
                          let baseExpr = addr.slice(0, plusPos).trim();
                          const offExpr = stripAllOuterParens(addr.slice(plusPos + 1));
                          let hasUptr = false;
                          if (baseExpr.startsWith('(uintptr_t)')) {
                            hasUptr = true;
                            baseExpr = baseExpr.slice(11).trim();
                          }
                          const base = stripAllOuterParens(baseExpr);
                          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(base) && offExpr) {
                            // Case 1: Aligned local array deref `*(T *)(arr + K)` -> `((T *)arr)[B / sizeof(T)]`
                            const arrE = arrTypes.get(base) ?? '';
                            if (arrE) {
                              const eSz = knownTypeSizePost(arrE);
                              const kVal = parseNonnegU64LitPost(offExpr);
                              if (eSz > 0n && kVal !== null) {
                                const noOvf = hasUptr || kVal <= 0x0FFFFFFFFFFFFFFFn;
                                if (noOvf) {
                                  const byteOff = hasUptr ? kVal : (kVal * eSz);
                                  if (byteOff % tSz === 0n) {
                                    const idx = byteOff / tSz;
                                    outS += `((${castBase} *)${base})[${idx.toString()}]`;
                                    pos = after;
                                    any = true;
                                    continue;
                                  }
                                }
                              }
                            }
                            // Case 2: Byte pointer deref `*(uint8_t *)(p + K)` / `*(char *)(p + K)`
                            if (!hasUptr && tSz === 1n) {
                              const pt = types.get(base) ?? '';
                              if (pt.length >= 5 && pt.endsWith('*') && !pt.includes('**')) {
                                const pElem = pt.slice(0, -1).trim();
                                const pIsU8 = isU8ElemTypePost(pElem);
                                const pIsChar = isCharElemTypePost(pElem);
                                const cIsU8 = isU8ElemTypePost(castBase);
                                const cIsChar = isCharElemTypePost(castBase);
                                let offOk = parseNonnegU64LitPost(offExpr) !== null;
                                if (!offOk && /^[A-Za-z_][A-Za-z0-9_]*$/.test(offExpr) &&
                                    !isKeywordOrTypeWord(offExpr) && !arrTypes.has(offExpr)) {
                                  const ot = types.get(offExpr) ?? '';
                                  if (ot && !ot.includes('*') && intInfo(stripQualPrefix(ot)) != null) {
                                    offOk = true;
                                  }
                                }
                                if (offOk) {
                                  const lval = isLvalueUsePost(code, pos, after);
                                  const constMismatch = isConstQualified(pt) && !isConstQualified(castBase);
                                  if ((pIsU8 && cIsU8) || (pIsChar && cIsChar)) {
                                    if (!lval || !constMismatch) {
                                      outS += `${base}[${offExpr}]`;
                                      pos = after;
                                      any = true;
                                      continue;
                                    }
                                  } else if (pIsChar && cIsU8 && !lval) {
                                    outS += `(uint8_t)${base}[${offExpr}]`;
                                    pos = after;
                                    any = true;
                                    continue;
                                  }
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        outS += code[pos++];
      }
      return any ? outS : code;
    };

    // Lane 3 parity (1:1 mirror of ida_style_opt.cpp is_addressable_u128_lvalue_opt):
    // Strictly verify LHS is a declared 16-byte uint128 scalar/array/ptr-subscript/struct-field.
    const u128Scalars = new Set();
    const u128Arrays = new Set();
    const u128Ptrs = new Set();
    const u128Fields = new Set();
    const structLocalsU128 = new Set();
    if (reexecutable) {
      if (activeSig?.params) {
        for (const [pname, pty] of activeSig.params) {
          if (pty.includes('*') && !isConstQualified(pty) &&
              (pty.startsWith('uint128 ') || pty.startsWith('uint128*') || pty.startsWith('unsigned __int128 '))) {
            u128Ptrs.add(pname);
          }
        }
      }
      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank) continue;
        const c = r.code.trim();
        if (c.startsWith('struct')) {
          const lb = c.indexOf('{');
          const rb = c.lastIndexOf('}');
          if (lb > 0 && rb > lb) {
            const afterRb = c.slice(rb + 1).trim().replace(/;$/, '').trim();
            const vnM = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(afterRb);
            if (vnM) {
              const varName = vnM[1];
              structLocalsU128.add(varName);
              for (const fDecl of c.slice(lb + 1, rb).split(';')) {
                const ft = fDecl.trim();
                const fm = /^(?:uint128|unsigned\s+__int128|__uint128_t|__int128)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(ft);
                if (fm) u128Fields.add(`${varName}.${fm[1]}`);
              }
            }
          }
          continue;
        }
        if (r.kind !== 'decl') continue;
        const d = parseDecl(r.code);
        if (d && d.name) {
          if (d.isArray) {
            if (!isConstQualified(d.type) && isU128DeclType(d.type)) u128Arrays.add(d.name);
          } else if (d.type.includes('*')) {
            if (!isConstQualified(d.type) && (d.type.startsWith('uint128 ') || d.type.startsWith('uint128*'))) {
              u128Ptrs.add(d.name);
            }
          } else if (!isConstQualified(d.type) && isU128DeclType(d.type)) {
            u128Scalars.add(d.name);
          }
        }
      }
    }
    const isAddressableU128LvaluePost = (expr) => {
      const e = String(expr ?? '').trim();
      if (!e || /\+\+|--|__atomic_|__sync_/.test(e) || hasNonSizeofCallExpr(e)) return null;
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e)) {
        return u128Scalars.has(e) ? e : null;
      }
      if (u128Fields.has(e)) {
        const dot = e.indexOf('.');
        return dot > 0 ? e.slice(0, dot) : e;
      }
      const bm = /^([A-Za-z_][A-Za-z0-9_]*)\[/.exec(e);
      if (bm && e.endsWith(']')) {
        const base = bm[1];
        let d = 0;
        let closesAtEnd = true;
        for (let k = base.length; k < e.length; k++) {
          if (e[k] === '[') d++;
          else if (e[k] === ']') {
            d--;
            if (d === 0 && k + 1 !== e.length) { closesAtEnd = false; break; }
          }
        }
        if (closesAtEnd && d === 0 && (u128Arrays.has(base) || u128Ptrs.has(base))) return base;
      }
      return null;
    };
    const rewriteU128LvalueLoadPost = (code) => {
      if (!reexecutable || !code.includes('128') || !code.endsWith(';')) return code;
      let eq = -1;
      let depth = 0;
      for (let i = 0; i + 1 < code.length; i++) {
        const c = code[i];
        if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') depth--;
        else if (depth === 0 && c === '=') {
          if (i > 0 && '=!<>+-*/%&|^'.includes(code[i - 1])) return code;
          if (i + 1 < code.length && code[i + 1] === '=') return code;
          if (eq >= 0) return code;
          eq = i;
        }
      }
      if (eq <= 0) return code;
      const lhs = code.slice(0, eq).trim();
      const rhs = code.slice(eq + 1, -1).trim();
      const srcPtr = parseU128DerefExpr(rhs);
      if (!srcPtr) return code;
      const lhsBase = isAddressableU128LvaluePost(lhs);
      if (!lhsBase) return code;
      const srcExpr = stripAllOuterParens(srcPtr);
      if (!srcExpr || hasNonSizeofCallExpr(srcExpr) || /\+\+|--/.test(srcExpr)) return code;
      let srcGlob = false;
      let srcBase = '';
      if (/^&\s*([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?$/.test(srcExpr)) {
        const m = /^&\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(srcExpr);
        srcBase = m[1];
        srcGlob = srcBase.startsWith('global_') || srcBase.startsWith('g_');
      } else {
        const sm = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*[+-]\s*.+)?$/.exec(srcExpr);
        if (!sm) return code;
        srcBase = sm[1];
        const sTy = types.get(srcBase) ?? '';
        const sArr = arrTypes.get(srcBase) ?? '';
        if (!sArr && !(sTy && sTy.includes('*'))) return code;
        if (sTy && /\bvoid\s*\*/.test(sTy) && srcExpr !== srcBase) return code;
      }
      const lhsIsLocal = u128Scalars.has(lhsBase) || u128Arrays.has(lhsBase) || structLocalsU128.has(lhsBase);
      const disjoint = (lhsIsLocal && srcGlob) ||
        (lhsIsLocal && (arrTypes.has(srcBase) || u128Scalars.has(srcBase)) && lhsBase !== srcBase);
      return `${disjoint ? 'memcpy' : 'memmove'}(&${lhs}, ${srcPtr}, 16);`;
    };

    // Lane 6 parity (1:1 with ida_style_post.cpp rewrite_arr_bulk_copy_to_memcpy_post):
    // `((T *)arr)[idx] = *(T *)src;` or `*(T *)arr = *(T *)src;` -> `memcpy/memmove(&arr[elemIdx], src, sizeof(T));`
    const isVoidPtrTypePost = (pt) => {
      const t = stripQualPrefix(pt);
      if (!t.endsWith('*')) return false;
      return stripQualPrefix(t.slice(0, -1).trim()) === 'void';
    };
    const isObjPtrTypePost = (pt) => Boolean(pt && pt.includes('*') && !pt.includes('(*)') && !pt.includes('(* '));
    const isSimpleIntOffsetPost = (off) => {
      const t = stripAllOuterParens(off);
      if (!t) return false;
      if (parseNonnegU64LitPost(t) !== null) return true;
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t) && !isKeywordOrTypeWord(t) && !arrTypes.has(t)) {
        const ot = types.get(t) ?? '';
        if (ot && !ot.includes('*') && intInfo(stripQualPrefix(ot)) != null) return true;
      }
      return false;
    };
    const containsWordPost = (s, w) => {
      if (!w || s.length < w.length) return false;
      let pos = 0;
      while (pos + w.length <= s.length) {
        const idx = s.indexOf(w, pos);
        if (idx < 0) return false;
        const lb = idx === 0 || !/[A-Za-z0-9_]/.test(s[idx - 1]);
        const rb = idx + w.length === s.length || !/[A-Za-z0-9_]/.test(s[idx + w.length]);
        if (lb && rb) return true;
        pos = idx + 1;
      }
      return false;
    };

    const validateBulkCopySrcPtrPost = (srcExpr, dstArr, allowTopOff) => {
      const s = stripAllOuterParens(srcExpr);
      if (!s) return null;
      if (s.includes('(intptr_t)')) return null;
      if (s.includes('++') || s.includes('--') || s.includes('=') || s.includes('?') || s.includes(',') || s.includes(';')) return null;
      if (hasNonSizeofCallExpr(s)) return null;
      let opPos = -1;
      let dp = 0;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '(' || ch === '[') dp++;
        else if (ch === ')' || ch === ']') dp--;
        else if (dp === 0 && (ch === '+' || ch === '-')) {
          if (i === 0 || opPos >= 0) return null;
          opPos = i;
        }
      }
      let basePart = opPos > 0 ? stripAllOuterParens(s.slice(0, opPos)) : s;
      const hasOff = opPos > 0;
      if (hasOff && !allowTopOff) return null;
      let offPart = '';
      if (hasOff) {
        offPart = s.slice(opPos + 1).trim();
        if (!isSimpleIntOffsetPost(offPart)) return null;
      }
      if (!basePart) return null;
      let hadUptr = false;
      if (basePart.startsWith('(uintptr_t)')) {
        hadUptr = true;
        basePart = stripAllOuterParens(basePart.slice(11));
        if (!basePart) return null;
      }
      if (basePart.includes('(uintptr_t)')) return null;
      const finalizeClean = (distinct) => {
        if (!hadUptr) return { distinct, cleanSrc: s };
        if (!hasOff) return { distinct, cleanSrc: basePart };
        return { distinct, cleanSrc: `${basePart} ${s[opPos]} ${offPart}` };
      };
      if (basePart.startsWith('&') && !basePart.startsWith('&&')) {
        const sub = basePart.slice(1).trim();
        const am = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(sub);
        if (!am) return null;
        const sbase = am[1];
        const tail = am[2].trim();
        let hasSubscript = false;
        if (tail) {
          if (!tail.startsWith('[')) return null;
          let bd = 0;
          let closeIdx = -1;
          for (let k = 0; k < tail.length; k++) {
            if (tail[k] === '[') bd++;
            else if (tail[k] === ']') { bd--; if (bd === 0) { closeIdx = k; break; } }
          }
          if (closeIdx !== tail.length - 1) return null;
          hasSubscript = true;
        }
        if (sbase.startsWith('global_') || sbase.startsWith('__hex_global_')) {
          if (hadUptr && hasOff) {
            const gty = arrTypes.get(sbase) || types.get(sbase) || '';
            const isConstG = gty !== '' && isConstQualified(gty);
            basePart = `${isConstG ? '(const uint8_t *)' : '(uint8_t *)'}${basePart}`;
          }
          return finalizeClean(true);
        }
        const sat = arrTypes.get(sbase) ?? '';
        if (sat) {
          if (hadUptr && hasOff && knownTypeSizePost(sat) !== 1n) return null;
          return finalizeClean(sbase !== dstArr);
        }
        const st = types.get(sbase) ?? '';
        if (st) {
          if (hadUptr && hasOff) return null;
          return finalizeClean(!hasSubscript && !isObjPtrTypePost(st) && sbase !== dstArr);
        }
        return null;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(basePart)) {
        const sat = arrTypes.get(basePart) ?? '';
        if (sat) {
          const satSz = knownTypeSizePost(sat);
          if (hadUptr && hasOff && satSz !== 1n) {
            if (s[opPos] !== '+' || satSz === 0n) return null;
            const kVal = parseNonnegU64LitPost(offPart);
            if (kVal === null || (kVal % satSz) !== 0n) return null;
            return { distinct: basePart !== dstArr, cleanSrc: `&${basePart}[${(kVal / satSz).toString()}]` };
          }
          return finalizeClean(basePart !== dstArr);
        }
        const spt = types.get(basePart) ?? '';
        if (isObjPtrTypePost(spt)) {
          if (hasOff && isVoidPtrTypePost(spt)) return null;
          if (hadUptr && hasOff) {
            const pelem = spt.slice(0, spt.indexOf('*')).trim();
            if (knownTypeSizePost(pelem) !== 1n) return null;
          }
          return finalizeClean(false);
        }
      }
      return null;
    };

    const isIntZeroLitPost = (expr) => {
      let t = stripAllOuterParens(expr);
      if (!t) return false;
      if (t[0] === '(') {
        const cp = matchParen(t, 0);
        if (cp <= 1 || cp + 1 >= t.length) return false;
        const castT = stripQualPrefix(t.slice(1, cp));
        if (!castT || castT.includes('*') || castT.includes('(') || FLOAT_TYPES.has(castT)) return false;
        if (knownTypeSizePost(castT) === 0n && intInfo(castT) == null) return false;
        t = stripAllOuterParens(t.slice(cp + 1));
      }
      const val = parseNonnegU64LitPost(t);
      return val !== null && val === 0n;
    };

    const rewriteTypedArrCopyPost = (code) => {
      const s = code.trim();
      if (s.length < 16 || !s.endsWith(';')) return code;
      if (s.includes('{') || s.includes('}')) return code;
      if (s[0] !== '(' && s[0] !== '*') return code;
      const bodyS = s.slice(0, -1).trim();
      let dp = 0;
      let eqPos = -1;
      let quote = 0;
      for (let i = 0; i < bodyS.length; i++) {
        const ch = bodyS[i];
        if (quote) {
          if (ch === '\\') { i++; continue; }
          if (ch.charCodeAt(0) === quote) quote = 0;
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch.charCodeAt(0); continue; }
        if (ch === '(' || ch === '[') dp++;
        else if (ch === ')' || ch === ']') dp--;
        else if (dp === 0 && ch === ';') return code;
        else if (dp === 0 && ch === '=') {
          if (i > 0 && '=!<>=+-*/%&|^'.includes(bodyS[i - 1])) return code;
          if (i + 1 < bodyS.length && bodyS[i + 1] === '=') return code;
          if (eqPos >= 0) return code;
          eqPos = i;
        }
      }
      if (eqPos <= 0 || dp !== 0) return code;
      const lhs = bodyS.slice(0, eqPos).trim();
      const rhs = bodyS.slice(eqPos + 1).trim();
      if (lhs.length < 8 || !rhs) return code;

      let lhsTy = '';
      let arrName = '';
      let idxVal = 0n;
      if (lhs[0] === '(') {
        const outerCp = matchParen(lhs, 0);
        if (outerCp <= 2 || outerCp + 1 >= lhs.length) return code;
        const tail = lhs.slice(outerCp + 1).trim();
        if (!tail.startsWith('[') || !tail.endsWith(']')) return code;
        const parsedIdx = parseNonnegU64LitPost(tail.slice(1, -1));
        if (parsedIdx === null) return code;
        idxVal = parsedIdx;
        const inner = lhs.slice(1, outerCp).trim();
        if (inner.length < 6 || inner[0] !== '(') return code;
        const castCp = matchParen(inner, 0);
        if (castCp <= 2 || castCp + 1 >= inner.length) return code;
        const rawCast = inner.slice(1, castCp).trim();
        if (rawCast.length < 2 || !rawCast.endsWith('*') || rawCast.includes('**') || rawCast.includes('(')) return code;
        lhsTy = rawCast.slice(0, -1).trim();
        arrName = stripAllOuterParens(inner.slice(castCp + 1));
      } else if (lhs[0] === '*') {
        let p = 1;
        while (p < lhs.length && /\s/.test(lhs[p])) p++;
        if (p >= lhs.length || lhs[p] !== '(') return code;
        const outerCp = matchParen(lhs, p);
        if (outerCp <= p + 2) return code;
        if (outerCp + 1 === lhs.length) {
          const inner = lhs.slice(p + 1, outerCp).trim();
          if (inner.length < 6 || inner[0] !== '(') return code;
          const castCp = matchParen(inner, 0);
          if (castCp <= 2 || castCp + 1 >= inner.length) return code;
          const rawCast = inner.slice(1, castCp).trim();
          if (rawCast.length < 2 || !rawCast.endsWith('*') || rawCast.includes('**') || rawCast.includes('(')) return code;
          lhsTy = rawCast.slice(0, -1).trim();
          const rest = inner.slice(castCp + 1).trim();
          let plusPos = -1;
          let rdp = 0;
          for (let k = 0; k < rest.length; k++) {
            const ch = rest[k];
            if (ch === '(' || ch === '[') rdp++;
            else if (ch === ')' || ch === ']') rdp--;
            else if (rdp === 0 && ch === '+') {
              if (plusPos >= 0) return code;
              plusPos = k;
            } else if (rdp === 0 && (ch === '-' || ch === '?' || ch === ',')) {
              return code;
            }
          }
          if (plusPos <= 0) return code;
          arrName = stripAllOuterParens(rest.slice(0, plusPos));
          const parsedIdx = parseNonnegU64LitPost(stripAllOuterParens(rest.slice(plusPos + 1)));
          if (parsedIdx === null) return code;
          idxVal = parsedIdx;
        } else {
          const rawCast = lhs.slice(p + 1, outerCp).trim();
          if (rawCast.length < 2 || !rawCast.endsWith('*') || rawCast.includes('**') || rawCast.includes('(')) return code;
          lhsTy = rawCast.slice(0, -1).trim();
          arrName = stripAllOuterParens(lhs.slice(outerCp + 1));
          idxVal = 0n;
        }
      } else {
        return code;
      }

      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(arrName) || isConstQualified(lhsTy) || constVars.has(arrName)) return code;
      const arrE = arrTypes.get(arrName) ?? '';
      if (!arrE || isConstQualified(arrE)) return code;
      const eSz = knownTypeSizePost(arrE);
      const tSz = knownTypeSizePost(lhsTy);
      if (eSz === 0n || tSz < 4n) return code;
      if (idxVal > 0x0FFFFFFFFFFFFFFFn) return code;
      const byteOff = idxVal * tSz;
      if (byteOff % eSz !== 0n) return code;
      const elemIdx = byteOff / eSz;

      // Zero-literal RHS (`sizeof(T) >= 8`, integer type `T`, `elemIdx < N`) -> `memset(&arr[elemIdx], 0, sizeof(T));`
      if (tSz >= 8n && stripQualPrefix(lhsTy) !== 'double' && isIntZeroLitPost(rhs)) {
        const arrNVal = arrCounts.get(arrName);
        if (arrNVal !== undefined && elemIdx < arrNVal) {
          return `memset(&${arrName}[${elemIdx.toString()}], 0, ${tSz.toString()});`;
        }
      }

      if (rhs.length < 8 || rhs[0] !== '*') return code;
      let rp = 1;
      while (rp < rhs.length && /\s/.test(rhs[rp])) rp++;
      if (rp >= rhs.length || rhs[rp] !== '(') return code;
      const rcp = matchParen(rhs, rp);
      if (rcp <= rp + 2 || rcp + 1 >= rhs.length) return code;
      const rhsCast = rhs.slice(rp + 1, rcp).trim();
      if (rhsCast.length < 2 || !rhsCast.endsWith('*') || rhsCast.includes('**') || rhsCast.includes('(')) return code;
      const rhsTy = rhsCast.slice(0, -1).trim();
      if (knownTypeSizePost(rhsTy) !== tSz) return code;
      const lFloat = FLOAT_TYPES.has(stripQualPrefix(lhsTy));
      const rFloat = FLOAT_TYPES.has(stripQualPrefix(rhsTy));
      if (lFloat !== rFloat) return code;
      if (lFloat && stripQualPrefix(lhsTy) !== stripQualPrefix(rhsTy)) return code;

      const rawAfterCast = rhs.slice(rcp + 1).trim();
      if (!rawAfterCast.startsWith('(')) {
        let topD = 0;
        for (let k = 0; k < rawAfterCast.length; k++) {
          const ch = rawAfterCast[k];
          if (ch === '(' || ch === '[') topD++;
          else if (ch === ')' || ch === ']') topD--;
          else if (topD === 0 && (ch === '+' || ch === '-')) return code;
        }
      }
      const srcWrapped = rawAfterCast.length >= 2 && rawAfterCast[0] === '(' && matchParen(rawAfterCast, 0) === rawAfterCast.length - 1;
      const srcExpr = stripAllOuterParens(rawAfterCast);
      const vRes = validateBulkCopySrcPtrPost(srcExpr, arrName, srcWrapped);
      if (!vRes) return code;
      return `${vRes.distinct ? 'memcpy' : 'memmove'}(&${arrName}[${elemIdx.toString()}], ${vRes.cleanSrc}, ${tSz.toString()});`;
    };

    // 1. Strip redundant casts on all live lines (uintptr_t also on decl-init lines)
    for (let i = 0; i < body.length; i++) {
      const r = body[i];
      if (r.removed || r.blank) continue;
      if (r.code.includes('(uintptr_t)')) {
        const next = stripPtrCastUintptrPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (r.kind === 'decl') continue;
      if (r.code.includes('(uint32_t)')) {
        const next = stripAssignU32CastPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (r.code.includes('(void *)') || r.code.includes('(void*)')) {
        const next = stripReexecCallVoidPtrPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (r.code.includes('return') && (r.code.includes('(void *)') || r.code.includes('(void*)'))) {
        const next = stripReturnVoidPtrPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (r.code.includes('(uint32_t)') || r.code.includes('(uint32)') || r.code.includes('(int32_t)') || r.code.includes('(int)')) {
        const next = stripRedundantU32I32CastsPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (r.code.includes('(int32_t)') || r.code.includes('(int)')) {
        const next = stripRedundantI32VarCastPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (r.code.includes('*(') || r.code.includes('* (')) {
        const next = rewriteArrAndBytePtrDerefsPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (arrTypes.size > 0 && (r.code.includes('*(') || r.code.includes('* (') || r.code.includes('*)'))) {
        const next = rewriteTypedArrCopyPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (reexecutable && r.code.includes('128')) {
        const next = rewriteU128LvalueLoadPost(r.code);
        if (next !== r.code) r.code = next;
      }
      if (r.code.includes('__builtin_alloca')) {
        const am = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*__builtin_alloca\s*\(/.exec(r.code);
        if (am) {
          const openP = am[0].length - 1;
          const closeP = matchParen(r.code, openP);
          if (closeP > openP && r.code.slice(closeP + 1).trim() === ';') {
            const ident = am[2];
            const dt = (types.get(ident) ?? '').trim();
            if (dt && !dt.includes('*') && !arrTypes.has(ident) && intInfo(stripQualPrefix(dt)) != null) {
              r.code = `${am[1]}${ident} = (uintptr_t)__builtin_alloca${r.code.slice(openP, closeP + 1)};`;
            }
          }
        }
      }
    }

    // 2. Collect address-taken variables and goto/label presence across body
    const addrTaken = new Set();
    let hasGotoOrLabel = false;
    for (let i = 0; i < body.length; i++) {
      const r = body[i];
      if (r.removed || r.blank) continue;
      const c = r.code;
      if (r.kind !== 'decl' && (LABEL_RE.test(c) || /^goto\b/.test(c))) hasGotoOrLabel = true;
      if (!c.includes('&')) continue;
      for (let k = 0; k < c.length; k++) {
        if (c[k] !== '&') continue;
        if (k + 1 < c.length && c[k + 1] === '&') { k++; continue; }
        let q = k + 1;
        while (q < c.length && (/\s/.test(c[q]) || c[q] === '(')) q++;
        if (q < c.length && /[A-Za-z_]/.test(c[q])) {
          const ns = q;
          while (q < c.length && /[A-Za-z0-9_]/.test(c[q])) q++;
          let a2 = q;
          while (a2 < c.length && /\s/.test(c[a2])) a2++;
          if (a2 >= c.length || (c[a2] !== '&' && c[a2] !== '=')) addrTaken.add(c.slice(ns, q));
        }
      }
    }

    // 2.5. Strip dead return-value assignment on `v = (uintptr_t)(memcpy|memmove|memset)(...);`
    //      when `v` is a non-param, non-static/volatile, non-addr-taken local with 0 reads after line `i`
    //      (and not read earlier in an enclosing loop).
    {
      const matchMemCallRhs = (rhs) => {
        let t = rhs.trim();
        if (t.startsWith('(uintptr_t)')) t = t.slice(11).trim();
        if (!t.startsWith('memcpy') && !t.startsWith('memmove') && !t.startsWith('memset')) return '';
        const fnLen = t.startsWith('memmove') ? 7 : 6;
        let p = fnLen;
        while (p < t.length && /\s/.test(t[p])) p++;
        if (p >= t.length || t[p] !== '(') return '';
        const cp = matchParen(t, p);
        if (cp < 0 || cp + 1 !== t.length) return '';
        return t;
      };

      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank || r.kind === 'decl') continue;
        const tr = r.code.trim();
        if (tr.includes('{') || tr.includes('}')) continue;
        if (LABEL_RE.test(tr) || /^(?:case|default)\b/.test(tr)) continue;
        const ap = parseAssign(tr);
        if (!ap) continue;
        const v = ap.lhs;
        if (!localVars.has(v) || paramVars.has(v) || staticVolatileVars.has(v) || addrTaken.has(v)) continue;
        if (v.startsWith('global_') || v.startsWith('g_') || v === 'sp' || v.startsWith('__')) continue;
        const callExpr = matchMemCallRhs(ap.rhs);
        if (!callExpr) continue;

        let readInLoop = false;
        if (hasGotoOrLabel) {
          for (let li = 0; li < i; li++) {
            const lr = body[li];
            if (lr.removed || lr.blank) continue;
            if (lr.kind === 'decl') {
              const pd = parseDecl(lr.code);
              if (pd && pd.name === v && (pd.init == null || !containsWordPost(pd.init, v))) continue;
            }
            if (containsWordPost(lr.code, v)) {
              readInLoop = true;
              break;
            }
          }
        } else if (i > 0) {
          let curInd = r.indent;
          for (let bi = i - 1; bi >= 0; bi--) {
            const br = body[bi];
            if (br.removed || br.blank) continue;
            if (br.indent < curInd) {
              const btr = br.code.trim();
              if (/^(?:while|for|do)\b/.test(btr)) {
                for (let li = bi; li < i; li++) {
                  if (!body[li].removed && !body[li].blank && containsWordPost(body[li].code, v)) {
                    readInLoop = true;
                    break;
                  }
                }
                if (readInLoop) break;
              }
              curInd = br.indent;
            }
          }
        }
        if (readInLoop) continue;

        let liveAfter = false;
        for (let k = i + 1; k < body.length; k++) {
          const kr = body[k];
          if (kr.removed || kr.blank) continue;
          if (!containsWordPost(kr.code, v)) continue;
          if (!hasGotoOrLabel && kr.indent <= r.indent) {
            const kap = parseAssign(kr.code.trim());
            if (kap && kap.lhs === v && !containsWordPost(kap.rhs, v)) {
              let ctrlBetween = false;
              for (let m = i + 1; m < k; m++) {
                const mr = body[m];
                if (mr.removed || mr.blank) continue;
                const mtr = mr.code.trim();
                if (mr.indent < r.indent || mr.code.includes('{') || mr.code.includes('}') ||
                    /^(?:return|break|continue|if|else)\b/.test(mtr)) {
                  ctrlBetween = true;
                  break;
                }
              }
              if (!ctrlBetween) break;
            }
          }
          liveAfter = true;
          break;
        }
        if (liveAfter) continue;

        r.code = `${callExpr};`;
      }
    }

    const isDeadAfterLoopSafe = (curIdxList, defCurIdx, useCurIdx, name) => {
      const defBi = curIdxList[defCurIdx];
      const useBi = curIdxList[useCurIdx];
      let mentionedElsewhere = false;
      let mentionedAfter = false;
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        if (bi === defBi || bi === useBi) continue;
        if (r.kind === 'decl') {
          const d = parseDecl(r.code);
          if (d && d.name === name) {
            if (d.init != null && countIdent(d.init, name) > 0) mentionedElsewhere = true;
            continue;
          }
          if (countIdent(r.code, name) > 0) mentionedElsewhere = true;
          continue;
        }
        if (countIdent(r.code, name) > 0) {
          mentionedElsewhere = true;
          if (bi > useBi) mentionedAfter = true;
        }
      }
      if (!mentionedElsewhere) return true;
      const ind = body[useBi].indent;
      if (!hasGotoOrLabel && ind === bodyIndent && !mentionedAfter) return true;
      for (let k = useCurIdx + 1; k < curIdxList.length; k++) {
        const n = body[curIdxList[k]];
        if (n.removed || n.blank) continue;
        if (n.indent !== ind) return false;
        if (LABEL_RE.test(n.code) || /^(?:case\b|default\s*:)/.test(n.code)) return false;
        if (n.code.includes('{') || n.code.includes('}')) return false;
        if (/^return\b/.test(n.code)) return countIdent(n.code, name) === 0;
        if (!isSimpleStmt(n)) return false;
        const ap = parseAssign(n.code);
        if (ap && ap.lhs === name) return countIdent(ap.rhs, name) === 0;
        if (countIdent(n.code, name) > 0) return false;
      }
      return !hasGotoOrLabel && ind === bodyIndent;
    };

    const immFitsTypePost = (rhsStr, vt) => {
      const vi = intInfo(stripQualPrefix(vt));
      if (!vi) return false;
      const m = /^(-?)(?:0[xX]([0-9A-Fa-f]+)|([0-9]+))([uUlL]*)$/.exec(rhsStr.trim());
      if (!m) return false;
      const neg = m[1] === '-';
      const suf = m[4] || '';
      const sufUnsigned = suf.includes('u') || suf.includes('U');
      if (neg && !vi.s) return false;
      if (neg && sufUnsigned) return false;
      const val = BigInt(m[2] ? `0x${m[2]}` : m[3]);
      if (val > 0xFFFFFFFFFFFFFFFFn) return false;
      if (!vi.s) {
        if (vi.w === 8 && val > 0xFFn) return false;
        if (vi.w === 16 && val > 0xFFFFn) return false;
        if (vi.w === 32 && val > 0xFFFFFFFFn) return false;
        if (val > 2147483647n && !sufUnsigned) return false;
        if (vi.w === 64 && val >= 0x80000000n && !suf.includes('ll') && !suf.includes('LL')) return false;
        if (vi.w === 32 && (suf.includes('ll') || suf.includes('LL'))) return false;
      } else {
        if (!neg) {
          if (vi.w === 8 && val > 127n) return false;
          if (vi.w === 16 && val > 32767n) return false;
          if (vi.w === 32 && val > 2147483647n) return false;
          if (vi.w === 64 && val > 9223372036854775807n) return false;
        } else {
          if (vi.w === 8 && val > 128n) return false;
          if (vi.w === 16 && val > 32768n) return false;
          if (vi.w === 32 && val > 2147483648n) return false;
          if (vi.w === 64 && val > 9223372036854775807n) return false;
        }
      }
      return true;
    };

    const matchSimpleIfEqV = (code, v) => {
      if (!/^if\b/.test(code)) return null;
      let p = 2;
      while (p < code.length && /\s/.test(code[p])) p++;
      if (p >= code.length || code[p] !== '(') return null;
      const cp = matchParen(code, p);
      if (cp < 0) return null;
      const condS = p + 1;
      const condE = cp;
      const cond = code.slice(condS, condE);
      if (countIdent(cond, v) !== 1) return null;
      if (cond.includes('&&') || cond.includes('||') || cond.includes('?') || cond.includes(',')) return null;
      let opPos = -1;
      let cd = 0;
      for (let k = 0; k + 1 < cond.length; k++) {
        if (cond[k] === '(') cd++;
        else if (cond[k] === ')') cd--;
        else if (cd === 0 && (cond[k] === '=' || cond[k] === '!') && cond[k + 1] === '=') {
          if (opPos >= 0) return null;
          opPos = k;
          k++;
        }
      }
      if (opPos < 0) return null;
      const lhs = cond.slice(0, opPos).trim();
      const rhs = cond.slice(opPos + 2).trim();
      if (rhs === v && lhs) {
        let rs = condS + opPos + 2;
        while (rs < condE && /\s/.test(code[rs])) rs++;
        return { prefix: code.slice(0, rs), suffix: code.slice(rs + v.length) };
      }
      if (lhs === v && rhs) {
        let ls = condS;
        while (ls < condE && /\s/.test(code[ls])) ls++;
        return { prefix: code.slice(0, ls), suffix: code.slice(ls + v.length) };
      }
      return null;
    };

    // 2b. Lane 3 parity (1:1 with ida_style_opt.cpp fold_readonly_ptr_shadows_opt)
    if (activeSig?.params && activeSig.params.size > 0) {
      const parseScalarIntPtrElemPost = (rawPtrTy) => {
        const nt = normType(rawPtrTy);
        if (!nt || isConstQualified(nt)) return null;
        const firstStar = nt.indexOf('*');
        if (firstStar <= 0 || firstStar !== nt.lastIndexOf('*') || firstStar + 1 !== nt.length) return null;
        const e = nt.slice(0, firstStar).trim();
        if (e === 'char') return { w: 8, s: true, isChar: true };
        if (e === 'int8_t' || e === 'signed char' || e === '__int8') return { w: 8, s: true, isChar: false };
        if (e === 'uint8_t' || e === 'unsigned char' || e === 'unsigned __int8' || e === 'uint8' || e === '_BYTE') return { w: 8, s: false, isChar: false };
        if (e === 'int16_t' || e === 'short' || e === 'signed short' || e === '__int16') return { w: 16, s: true, isChar: false };
        if (e === 'uint16_t' || e === 'unsigned short' || e === 'unsigned __int16' || e === 'uint16' || e === '_WORD') return { w: 16, s: false, isChar: false };
        if (e === 'int32_t' || e === 'int' || e === 'signed int' || e === 'signed' || e === '__int32') return { w: 32, s: true, isChar: false };
        if (e === 'uint32_t' || e === 'unsigned int' || e === 'unsigned' || e === 'unsigned __int32' || e === 'uint32' || e === '_DWORD') return { w: 32, s: false, isChar: false };
        if (e === 'int64_t' || e === 'long' || e === 'long long' || e === 'signed long' || e === 'signed long long' || e === '__int64') return { w: 64, s: true, isChar: false };
        if (e === 'uint64_t' || e === 'uint64' || e === 'unsigned long' || e === 'unsigned long long' || e === 'unsigned __int64' || e === 'size_t' || e === 'uintptr_t' || e === '_QWORD') return { w: 64, s: false, isChar: false };
        return null;
      };
      const scalarIntWidthPost = (rawTy) => {
        const e = String(rawTy ?? '').trim();
        if (!e || e.includes('*')) return 0;
        if (e === 'int8_t' || e === 'uint8_t' || e === 'char' || e === 'signed char' || e === 'unsigned char' || e === 'uint8' || e === '_BYTE' || e === '__int8' || e === 'unsigned __int8') return 8;
        if (e === 'int16_t' || e === 'uint16_t' || e === 'short' || e === 'unsigned short' || e === 'uint16' || e === '_WORD' || e === '__int16' || e === 'unsigned __int16') return 16;
        if (e === 'int32_t' || e === 'uint32_t' || e === 'int' || e === 'unsigned int' || e === 'unsigned' || e === 'signed' || e === 'uint32' || e === '_DWORD' || e === '__int32' || e === 'unsigned __int32') return 32;
        if (e === 'int64_t' || e === 'uint64_t' || e === 'uint64' || e === 'long' || e === 'long long' || e === 'unsigned long' || e === 'unsigned long long' || e === 'size_t' || e === 'uintptr_t' || e === '_QWORD' || e === '__int64' || e === 'unsigned __int64') return 64;
        return 0;
      };
      const isZeroOrNullTokPost = (tok) => /^(?:NULL|0(?:[uU]|[lL]{1,2}|[uU][lL]{1,2})?)$/.test(tok.trim());
      const isRingExprSafePost = (expr) => {
        let brk = 0;
        for (let i = 0; i < expr.length; i++) {
          const c = expr[i];
          if (c === '"' || c === "'") return false;
          if (c === '[') { brk++; continue; }
          if (c === ']') { if (brk === 0) return false; brk--; continue; }
          if (brk > 0) continue;
          if ('/%<>=?:!,;'.includes(c)) return false;
          if (c === '(') {
            let p = i - 1;
            while (p >= 0 && /\s/.test(expr[p])) p--;
            if (p >= 0 && /[A-Za-z0-9_]/.test(expr[p])) return false;
            let d = 1;
            let k = i + 1;
            while (k < expr.length && d > 0) {
              if (expr[k] === '(') d++;
              else if (expr[k] === ')') d--;
              k++;
            }
            if (d !== 0) return false;
            let a = k;
            while (a < expr.length && /\s/.test(expr[a])) a++;
            if (a < expr.length && (/[A-Za-z0-9_]/.test(expr[a]) || expr[a] === '(' || expr[a] === '~')) return false;
          }
        }
        return brk === 0;
      };
      const shadowPtrTypes = new Map();
      const shadowScalarTypes = new Map();
      const retW = scalarIntWidthPost(normType(activeSig.ret ?? ''));
      for (const [pk, pv] of activeSig.params) {
        const pty = normType(pv);
        if (pty.includes('*') && !pty.includes('(*)')) shadowPtrTypes.set(pk, pty);
        else shadowScalarTypes.set(pk, pty);
      }
      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank || r.indent !== bodyIndent || r.kind !== 'decl') continue;
        const d = parseDecl(r.code);
        if (d && !d.isArray && d.name && d.type && !d.type.includes('*')) {
          shadowScalarTypes.set(d.name, normType(d.type));
        }
      }
      const sameWidthPtrUsesSafePost = (skipIdx, name, elemW, sameSign) => {
        for (let i = 0; i < body.length; i++) {
          if (i === skipIdx) continue;
          const r = body[i];
          if (r.removed || r.blank) continue;
          let s = r.code;
          const cmtAt = s.indexOf('//');
          if (cmtAt >= 0) s = s.slice(0, cmtAt);
          if (!s.includes(name)) continue;
          let pos = 0;
          while (pos + name.length <= s.length) {
            if (s[pos] === '"' || s[pos] === "'") {
              const q = s[pos++];
              while (pos < s.length) {
                if (s[pos] === '\\') { pos += 2; continue; }
                if (s[pos] === q) { pos++; break; }
                pos++;
              }
              continue;
            }
            if (s.startsWith(name, pos) &&
                (pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1])) &&
                (pos + name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + name.length]))) {
              let prev = pos - 1;
              while (prev >= 0 && /\s/.test(s[prev])) prev--;
              if (prev >= 0 && (s[prev] === '.' || (s[prev] === '>' && prev > 0 && s[prev - 1] === '-'))) {
                pos += name.length;
                continue;
              }
              let after = pos + name.length;
              while (after < s.length && /\s/.test(s[after])) after++;

              const isExprStartBefore = (p) => {
                if (p < 0) return true;
                const c = s[p];
                if (c === '(' || c === ',' || c === ';' || c === '?' || c === ':') return true;
                if (c === '&' && p > 0 && s[p - 1] === '&') return true;
                if (c === '|' && p > 0 && s[p - 1] === '|') return true;
                if (c === '=' && (p === 0 || !'=!<>+-*/%&|^'.includes(s[p - 1]))) return true;
                return false;
              };
              const isExprEndAfter = (p) => {
                if (p >= s.length) return true;
                const c = s[p];
                if (c === ';' || c === ')' || c === ',' || c === '?' || c === ':') return true;
                if (p + 1 < s.length && ((c === '&' && s[p + 1] === '&') || (c === '|' && s[p + 1] === '|'))) return true;
                return false;
              };

              // Case 1: NULL check (`!name`, `name == 0/NULL`, `name != 0/NULL`, `0/NULL == name`, `0/NULL != name`)
              let isNullChk = false;
              if (prev >= 0 && s[prev] === '!' && (prev === 0 || s[prev - 1] !== '!')) {
                let pp = prev - 1;
                while (pp >= 0 && /\s/.test(s[pp])) pp--;
                if (isExprStartBefore(pp) && isExprEndAfter(after)) isNullChk = true;
              }
              if (!isNullChk && isExprStartBefore(prev) && after + 1 < s.length &&
                  ((s[after] === '=' && s[after + 1] === '=') || (s[after] === '!' && s[after + 1] === '='))) {
                let rp = after + 2;
                while (rp < s.length && /\s/.test(s[rp])) rp++;
                let re = rp;
                while (re < s.length && /[A-Za-z0-9_]/.test(s[re])) re++;
                let ra = re;
                while (ra < s.length && /\s/.test(s[ra])) ra++;
                if (re > rp && isZeroOrNullTokPost(s.slice(rp, re)) && isExprEndAfter(ra)) isNullChk = true;
              }
              if (!isNullChk && isExprEndAfter(after) && prev >= 1 && s[prev] === '=' && (s[prev - 1] === '=' || s[prev - 1] === '!')) {
                let le = prev - 1;
                while (le > 0 && /\s/.test(s[le - 1])) le--;
                let ls = le;
                while (ls > 0 && /[A-Za-z0-9_]/.test(s[ls - 1])) ls--;
                let lp = ls - 1;
                while (lp >= 0 && /\s/.test(s[lp])) lp--;
                if (le > ls && isExprStartBefore(lp) && isZeroOrNullTokPost(s.slice(ls, le))) isNullChk = true;
              }
              if (isNullChk) { pos += name.length; continue; }

              // Case 2: Dereference (`*name` or `name[idx]`)
              let isDeref = false;
              let dStart = pos;
              let dEnd = pos + name.length;
              if (after < s.length && s[after] === '[') {
                let d = 1;
                let k = after + 1;
                while (k < s.length && d > 0) {
                  if (s[k] === '[') d++;
                  else if (s[k] === ']') d--;
                  k++;
                }
                if (d === 0) { isDeref = true; dEnd = k; }
              } else if (prev >= 0 && s[prev] === '*') {
                let pp = prev - 1;
                while (pp >= 0 && /\s/.test(s[pp])) pp--;
                if (pp < 0 || (!/[A-Za-z0-9_]/.test(s[pp]) && s[pp] !== ')' && s[pp] !== ']')) {
                  isDeref = true;
                  dStart = prev;
                }
              }
              if (!isDeref) return false;
              if (sameSign) { pos += name.length; continue; }

              let da = dEnd;
              while (da < s.length && /\s/.test(s[da])) da++;
              let dp = dStart - 1;
              while (dp >= 0 && /\s/.test(s[dp])) dp--;

              // 2a. Plain store LHS (`=`, `&=`, `|=`, `^=`)
              if (dp < 0 && da < s.length) {
                const isPlainStore = s[da] === '=' && (da + 1 >= s.length || s[da + 1] !== '=');
                const isBitStore = da + 1 < s.length && (s[da] === '&' || s[da] === '|' || s[da] === '^') && s[da + 1] === '=';
                if (isPlainStore || isBitStore) { pos += name.length; continue; }
              }
              // 2b. Explicit integer cast of width <= elemW, or enclosing `(T)( ... *name ... )` ring expr
              if (dp >= 0 && s[dp] === ')') {
                let d = 1;
                let lp = dp - 1;
                while (lp >= 0 && d > 0) {
                  if (s[lp] === ')') d++;
                  else if (s[lp] === '(') d--;
                  lp--;
                }
                if (d === 0) {
                  const cw = scalarIntWidthPost(s.slice(lp + 2, dp).trim());
                  if (cw > 0 && cw <= elemW) { pos += name.length; continue; }
                }
              }
              {
                let dBack = 0;
                let encL = dStart - 1;
                while (encL >= 0) {
                  if (s[encL] === ')') dBack++;
                  else if (s[encL] === '(') {
                    if (dBack === 0) break;
                    dBack--;
                  }
                  encL--;
                }
                if (encL >= 2) {
                  let cp = encL - 1;
                  while (cp >= 0 && /\s/.test(s[cp])) cp--;
                  if (cp >= 0 && s[cp] === ')') {
                    let cd = 1;
                    let clp = cp - 1;
                    while (clp >= 0 && cd > 0) {
                      if (s[clp] === ')') cd++;
                      else if (s[clp] === '(') cd--;
                      clp--;
                    }
                    if (cd === 0) {
                      const cw = scalarIntWidthPost(s.slice(clp + 2, cp).trim());
                      if (cw > 0 && cw <= elemW) {
                        let dFwd = 1;
                        let encR = encL + 1;
                        while (encR < s.length && dFwd > 0) {
                          if (s[encR] === '(') dFwd++;
                          else if (s[encR] === ')') dFwd--;
                          encR++;
                        }
                        if (dFwd === 0 && encR >= dEnd && isRingExprSafePost(s.slice(encL + 1, encR - 1))) {
                          pos += name.length;
                          continue;
                        }
                      }
                    }
                  }
                }
              }
              // 2c. RHS of `lhs = <ringExpr>;` or `lhs OP= <ringExpr>;` (`+=`, `-=`, `&=`, `|=`, `^=`)
              {
                let eqPos = -1;
                let lhsEnd = -1;
                let depth = 0;
                let brk = 0;
                for (let k = dStart - 1; k >= 0; k--) {
                  const c = s[k];
                  if (c === ')') depth++;
                  else if (c === '(') { if (depth > 0) depth--; else break; }
                  else if (c === ']') brk++;
                  else if (c === '[') { if (brk > 0) brk--; else break; }
                  else if (depth === 0 && brk === 0 && c === '=') {
                    if (k > 0 && '=!<>'.includes(s[k - 1])) break;
                    if (k > 0 && '+-&|^'.includes(s[k - 1])) {
                      eqPos = k;
                      lhsEnd = k - 1;
                    } else if (k === 0 || !'*/%'.includes(s[k - 1])) {
                      eqPos = k;
                      lhsEnd = k;
                    }
                    break;
                  }
                }
                if (eqPos > 0 && lhsEnd > 0) {
                  let semi = -1;
                  for (let k = dEnd; k < s.length; k++) {
                    if (s[k] === ';') { semi = k; break; }
                  }
                  if (semi > eqPos) {
                    const lhsPart = s.slice(0, lhsEnd).trim();
                    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhsPart)) {
                      const lw = scalarIntWidthPost(shadowScalarTypes.get(lhsPart));
                      if (lw > 0 && lw <= elemW && isRingExprSafePost(s.slice(eqPos + 1, semi))) {
                        pos += name.length;
                        continue;
                      }
                    }
                  }
                }
              }
              // 2d. Standalone `return *name;` with retW <= elemW
              if (da < s.length && s[da] === ';' && dp >= 5 && retW > 0 && retW <= elemW) {
                if (s.slice(0, dp + 1).trim() === 'return') { pos += name.length; continue; }
              }
              // 2e. Standalone `== 0/NULL` / `!= 0/NULL`, or `== var` / `!= var` for 32/64-bit same-width scalar `var`
              if (isExprStartBefore(dp) && da + 1 < s.length &&
                  ((s[da] === '=' && s[da + 1] === '=') || (s[da] === '!' && s[da + 1] === '='))) {
                let rp = da + 2;
                while (rp < s.length && /\s/.test(s[rp])) rp++;
                let re = rp;
                while (re < s.length && /[A-Za-z0-9_]/.test(s[re])) re++;
                let ra = re;
                while (ra < s.length && /\s/.test(s[ra])) ra++;
                if (re > rp && isExprEndAfter(ra)) {
                  const rtok = s.slice(rp, re);
                  if (isZeroOrNullTokPost(rtok) ||
                      ((elemW === 32 || elemW === 64) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rtok) &&
                       scalarIntWidthPost(shadowScalarTypes.get(rtok)) === elemW)) {
                    pos += name.length;
                    continue;
                  }
                }
              }
              if (isExprEndAfter(da) && dp >= 1 && s[dp] === '=' && (s[dp - 1] === '=' || s[dp - 1] === '!') &&
                  (elemW === 32 || elemW === 64)) {
                let le = dp - 1;
                while (le > 0 && /\s/.test(s[le - 1])) le--;
                let ls = le;
                while (ls > 0 && /[A-Za-z0-9_]/.test(s[ls - 1])) ls--;
                let lp = ls - 1;
                while (lp >= 0 && /\s/.test(s[lp])) lp--;
                if (le > ls && isExprStartBefore(lp)) {
                  const ltok = s.slice(ls, le);
                  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ltok) && scalarIntWidthPost(shadowScalarTypes.get(ltok)) === elemW) {
                    pos += name.length;
                    continue;
                  }
                }
              }
              return false;
            }
            pos++;
          }
        }
        return true;
      };
      const hasInnerShadowDeclPost = (nm) => {
        for (let k = 0; k < body.length; k++) {
          const bk = body[k];
          if (bk.removed || bk.blank || bk.indent === bodyIndent || (bk.kind !== 'decl' && bk.kind !== 'stmt')) continue;
          const dk = parseDecl(bk.code);
          if (dk && dk.name === nm) return true;
        }
        return false;
      };
      const identMutOrAddrOrSizeofPost = (skipIdx, nm) => {
        const esc = nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:\\b${esc}\\s*(?:[+\\-*/%&|^]|<<|>>)?=(?!=)|\\b${esc}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${esc}\\b|&\\s*(?:\\(\\s*)?${esc}\\b|\\bsizeof\\s*\\(\\s*${esc}\\s*\\))`);
        for (let k = 0; k < body.length; k++) {
          if (k === skipIdx) continue;
          const bk = body[k];
          if (bk.removed || bk.blank) continue;
          if (re.test(bk.code)) return true;
        }
        return false;
      };

      for (let pass = 0; pass < 4; pass++) {
        let anyFolded = false;
        if (pass > 0) {
          shadowPtrTypes.clear();
          for (const [pk, pv] of activeSig.params) {
            const pty = normType(pv);
            if (pty.includes('*') && !pty.includes('(*)')) shadowPtrTypes.set(pk, pty);
          }
        }
        for (let i = 0; i < body.length; i++) {
          const r = body[i];
          if (r.removed || r.blank || r.indent !== bodyIndent || r.kind !== 'decl') continue;
          if (/\b(?:static|volatile)\b/.test(r.code)) continue;
          const d = parseDecl(r.code);
          if (!d || d.isArray || !d.name) continue;
          const dty = normType(d.type ?? '');
          if (!dty.includes('*') || dty.includes('(*)')) continue;

          let folded = false;
          if (d.init != null && d.init.trim()) {
            const init = d.init.trim();
            let srcIdent = '';
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(init)) {
              srcIdent = init;
            } else if (init.startsWith('(')) {
              const cl = matchParen(init, 0);
              if (cl > 2 && cl + 1 < init.length) {
                const castTy = normType(init.slice(1, cl));
                const rest = stripAllOuterParens(init.slice(cl + 1));
                if (castTy === dty && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rest)) srcIdent = rest;
              }
            }
            if (srcIdent && srcIdent !== d.name && shadowPtrTypes.has(srcIdent)) {
              const srcTy = shadowPtrTypes.get(srcIdent);
              const exactMatch = srcTy === dty;
              let safeVoidShadow = false;
              if (!exactMatch && srcTy === 'void *' && !isConstQualified(dty)) {
                const esc = d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const badVoidRe = new RegExp(`(?:\\*\\s*${esc}\\b|\\b${esc}\\s*\\[|\\b${esc}\\s*[+-]|[+-]\\s*${esc}\\b)`);
                safeVoidShadow = !body.some((bk, bi) => bi !== i && !bk.removed && !bk.blank && badVoidRe.test(bk.code));
              }
              let safeSameWidth = false;
              if (!exactMatch && !safeVoidShadow) {
                const si = parseScalarIntPtrElemPost(srcTy);
                const di = parseScalarIntPtrElemPost(dty);
                if (si && di && si.w === di.w &&
                    sameWidthPtrUsesSafePost(i, d.name, di.w, (si.s === di.s) && (si.isChar === di.isChar))) {
                  safeSameWidth = true;
                }
              }
              if ((exactMatch || safeVoidShadow || safeSameWidth) &&
                  !hasInnerShadowDeclPost(d.name) && !hasInnerShadowDeclPost(srcIdent) &&
                  !identMutOrAddrOrSizeofPost(i, d.name) && !identMutOrAddrOrSizeofPost(i, srcIdent)) {
                const vEsc = d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const vRepRe = new RegExp(`\\b${vEsc}\\b`, 'g');
                for (let k = 0; k < body.length; k++) {
                  if (k === i) continue;
                  const rk = body[k];
                  if (rk.removed || rk.blank) continue;
                  if (rk.code.includes(d.name)) rk.code = rk.code.replace(vRepRe, srcIdent);
                }
                r.removed = true;
                folded = true;
                anyFolded = true;
              }
            }
          }
          if (!folded) shadowPtrTypes.set(d.name, dty);
        }
        if (!anyFolded) break;
      }
    }

    // 2.6. Dead `(uintptr_t)__hexlitN__` / `(uintptr_t)&global_XXXX` store elimination (reexecutable mode)
    if (reexecutable) {
      const paramVars26 = new Set(activeSig ? activeSig.params.keys() : []);
      const staticVolatile26 = new Set();
      for (const r of body) {
        if (r.removed || r.blank || (r.kind !== 'decl' && !looksLikeBodyDeclLine(r.code))) continue;
        if (/\b(?:static|volatile)\b/.test(r.code)) {
          const d = parseDecl(r.code);
          if (d?.name) staticVolatile26.add(d.name);
        }
      }
      const isDeadConstAddrRhs = (r, rhsStr) => {
        const um = /^\(\s*uintptr_t\s*\)\s*(.+)$/.exec(String(rhsStr ?? '').trim());
        if (!um) return false;
        const rest = um[1].trim();
        const hm = /^__hexlit(\d+)__$/.exec(rest);
        if (hm) {
          const litIdx = Number(hm[1]);
          return Array.isArray(r.lits) && litIdx < r.lits.length && String(r.lits[litIdx] ?? '').startsWith('"');
        }
        return /^&\s*global_[0-9A-Fa-f]+$/.test(rest);
      };
      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank) continue;
        const tr = r.code.trim();
        if (!tr.includes('(uintptr_t)') || /^for\b/.test(tr)) continue;
        if (tr.includes('{') || tr.includes('}') || LABEL_RE.test(tr) || /^(?:case\b|default\s*:)/.test(tr)) continue;

        let v = '';
        let isDeclInit = false;
        let declHead = '';
        let declTailCmt = '';
        const pd26 = (r.kind === 'decl' || (!tr.includes(',') && parseDecl(tr) != null));
        if (pd26) {
          if (r.indent !== bodyIndent || tr.includes(',') || /\b(?:const|static|volatile)\b/.test(tr)) continue;
          const dm = /^(.+?\b([A-Za-z_][A-Za-z0-9_]*))\s*=\s*([^;]+);(\s*(?:\/\/.*)?)?$/.exec(tr);
          if (!dm) continue;
          v = dm[2];
          if (!isDeadConstAddrRhs(r, dm[3])) continue;
          isDeclInit = true;
          declHead = dm[1].trimEnd();
          declTailCmt = dm[4] ?? '';
        } else {
          const ap = parseAssign(tr);
          if (!ap) continue;
          v = ap.lhs;
          if (!isDeadConstAddrRhs(r, ap.rhs)) continue;
        }
        if (!localVars.has(v) || paramVars26.has(v) || staticVolatile26.has(v) || addrTaken.has(v)) continue;
        if (v.startsWith('global_') || v.startsWith('g_') || v === 'sp' || v.startsWith('__')) continue;

        let prevLive = null;
        for (let pi = i - 1; pi >= 0; pi--) {
          if (!body[pi].removed && !body[pi].blank) { prevLive = body[pi]; break; }
        }
        if (prevLive && BRACELESS_HEAD_RE.test(prevLive.code)) continue;
        let nextLive = null;
        for (let ni = i + 1; ni < body.length; ni++) {
          if (!body[ni].removed && !body[ni].blank) { nextLive = body[ni]; break; }
        }
        if (prevLive && nextLive && nextLive.code.trim() === '}' &&
            (LABEL_RE.test(prevLive.code) || /^(?:case\b|default\s*:)/.test(prevLive.code))) {
          continue;
        }

        let dead = false;
        for (let k = i + 1; k < body.length; k++) {
          const nr = body[k];
          if (nr.removed || nr.blank) continue;
          if (nr.indent !== r.indent) break;
          const nt = nr.code.trim();
          if (nr.kind === 'decl') {
            if (countIdent(nt, v) > 0) break;
            continue;
          }
          if (/^for\s*\(/.test(nt)) {
            const lp = nt.indexOf('(');
            const semi = nt.indexOf(';', lp + 1);
            if (semi > lp + 1) {
              const initClause = nt.slice(lp + 1, semi).trim();
              if (!initClause.includes(',') && !initClause.includes('++') && !initClause.includes('--') && !parseDecl(initClause + ';')) {
                const fap = parseAssign(initClause + ';');
                if (fap && fap.lhs === v && countIdent(fap.rhs, v) === 0) dead = true;
              }
            }
            break;
          }
          if (nt.includes('{') || nt.includes('}') || LABEL_RE.test(nt) ||
              /^(?:case|default|if|else|while|do|switch|goto|return|break|continue|try|catch|__try|__except|__finally|setjmp|longjmp)\b/.test(nt)) {
            break;
          }
          const nap = parseAssign(nt);
          if (nap && nap.lhs === v) {
            if (!nt.includes('++') && !nt.includes('--') && countIdent(nap.rhs, v) === 0) {
              dead = true;
            }
            break;
          }
          if (countIdent(nt, v) > 0) break;
        }
        if (dead) {
          if (isDeclInit) r.code = `${declHead};${declTailCmt}`;
          else r.removed = true;
        }
      }
    }

    // 3. Safe immediate single-use forward substitution (up to 2 passes)
    const retNorm = activeSig?.ret ? normType(activeSig.ret) : '';
    for (let pass = 0; pass < 2; pass++) {
      let touched = false;
      const curIdxList = [];
      for (let i = 0; i < body.length; i++) {
        if (!body[i].removed && !body[i].blank && body[i].kind !== 'decl') curIdxList.push(i);
      }
      for (let i = 0; i + 1 < curIdxList.length; i++) {
        const r1 = body[curIdxList[i]];
        const r2 = body[curIdxList[i + 1]];
        if (r1.removed || r2.removed) continue;
        if (r1.indent !== r2.indent) continue;
        if (i > 0 && BRACELESS_HEAD_RE.test(body[curIdxList[i - 1]].code)) continue;
        if (LABEL_RE.test(r1.code) || /^(?:case\b|default\s*:)/.test(r1.code)) continue;
        if (r1.code.includes('{') || r1.code.includes('}')) continue;

        const ap = parseAssign(r1.code);
        if (!ap) continue;
        const v = ap.lhs;
        if (!localVars.has(v) || addrTaken.has(v)) continue;
        if (v.startsWith('global_') || v.startsWith('g_') || v === 'sp' || v.startsWith('__')) continue;

        // Pattern A: `v = pure_expr; return v;` -> `return pure_expr;`
        const retM = /^return\s+(.+);$/.exec(r2.code);
        if (retM && !hasDistinctLiteralNotes(r1, r2) && retM[1].trim() === v && isPureExpr(ap.rhs)) {
          const vt = types.get(v) ?? '';
          const retTypeOk = Boolean(vt && retNorm && sameType(normType(vt), retNorm));
          if (retTypeOk && splitTop(ap.rhs, ',').length === 1) {
            const r1Lits = Array.isArray(r1.lits) ? r1.lits : [];
            const r2Lits = Array.isArray(r2.lits) ? r2.lits : [];
            const rhsS = (r1Lits.length > 0 && r2Lits.length > 0)
              ? ap.rhs.replace(/__hexlit(\d+)__/g, (_, idx) => `__hexlit${Number(idx) + r2Lits.length}__`)
              : ap.rhs;
            r2.code = `return ${rhsS};`;
            if (r1Lits.length > 0) r2.lits = [...r2Lits, ...r1Lits];
            r1.removed = true;
            touched = true;
            continue;
          }
        }

        // Pattern B: `t = x + 1u; x = t;` -> `++x;`
        if (!(Array.isArray(r1.lits) && r1.lits.length > 0) && isSimpleStmt(r2)) {
          const ap2 = parseAssign(r2.code);
          if (ap2 && ap2.rhs === v && ap2.lhs !== v) {
            const x = ap2.lhs;
            const rhsT = ap.rhs.trim();
            const isXPlusOne = new RegExp(`^(?:${x}\\s*\\+\\s*1[uU]?|1[uU]?\\s*\\+\\s*${x})$`).test(rhsT);
            if (isXPlusOne) {
              const vi = intInfo(stripQualPrefix(types.get(v)));
              const xi = intInfo(stripQualPrefix(types.get(x)));
              if (vi && xi && !vi.s && !xi.s && vi.w === xi.w && countIdent(ap.rhs, v) === 0 &&
                  isDeadAfterLoopSafe(curIdxList, i, i + 1, v)) {
                r2.code = `++${x};`;
                r1.removed = true;
                touched = true;
                continue;
              }
            }
          }
        }

        // Pattern C: `v = IMM; if (a == v)` -> `if (a == IMM)`
        if (!(Array.isArray(r1.lits) && r1.lits.length > 0) && /^if\b/.test(r2.code)) {
          if (immFitsTypePost(ap.rhs, types.get(v))) {
            const im = matchSimpleIfEqV(r2.code, v);
            if (im && isDeadAfterLoopSafe(curIdxList, i, i + 1, v)) {
              r2.code = `${im.prefix}${ap.rhs.trim()}${im.suffix}`;
              r1.removed = true;
              touched = true;
              continue;
            }
          }
        }
      }
      if (!touched) break;
    }

  // Round 10 Lane 3: Strip (void *) in mem*/free/bzero, redundant (uint32_t)(expr), and ((T *)stack_buf)[idx] (1:1 with C++ ida_style_opt.cpp)
    const curSigR10 = parseSignature(sigRec.code) ?? sig;
    const scalarElemSize = (ty) => {
      const t = String(ty ?? '').trim().replace(/^(?:(?:const|register|volatile)\s+)+/, '').trim();
      if (['uint8_t', 'uint8', 'int8_t', 'int8', 'char', 'unsigned char', 'signed char'].includes(t)) return 1;
      if (['uint16_t', 'uint16', 'int16_t', 'int16', 'short', 'unsigned short'].includes(t)) return 2;
      if (['uint32_t', 'uint32', 'int32_t', 'int32', 'int', 'unsigned int', 'signed int'].includes(t)) return 4;
      if (['uint64', 'uint64_t', 'int64_t', 'int64', 'long', 'unsigned long'].includes(t)) return 8;
      if (['uint128', '__uint128_t'].includes(t)) return 16;
      return 0;
    };
    const isU32ExactType = (ty) => /^(?:(?:const|register)\s+)*(?:uint32_t|uint32|unsigned\s+int)$/.test(String(ty ?? '').trim());
    const isLe32IntType = (ty) => /^(?:(?:const|register)\s+)*(?:uint32_t|uint32|unsigned\s+int|int32_t|int32|int|signed\s+int|uint16_t|int16_t|short|unsigned\s+short|uint8_t|int8_t|char|signed\s+char|unsigned\s+char)$/.test(String(ty ?? '').trim());
    const parseNonnegU32NoLong = (tok) => {
      const t = tok.trim();
      if (!t || t.includes('.')) return null;
      const m = /^(0[xX][0-9A-Fa-f]+|[0-9]+)([uUlL]*)$/.exec(t);
      if (!m || (m[2] && /[lL]/.test(m[2]))) return null;
      try {
        const v = BigInt(m[1]);
        const isHex = /^0[xX]/.test(m[1]);
        const isOct = !isHex && m[1].length > 1 && m[1][0] === '0';
        const hasU = Boolean(m[2] && /[uU]/.test(m[2]));
        if (!isHex && !isOct && !hasU) return v <= 0x7FFFFFFFn ? v : null;
        return v <= 0xFFFFFFFFn ? v : null;
      } catch { return null; }
    };
    const stripOuterParens = (s) => {
      let t = s.trim();
      while (t.startsWith('(') && t.endsWith(')')) {
        let d = 0, matchEnd = true;
        for (let i = 0; i < t.length; i++) {
          if (t[i] === '(') d++;
          else if (t[i] === ')') { d--; if (d === 0 && i + 1 < t.length) { matchEnd = false; break; } }
        }
        if (!matchEnd || d !== 0) break;
        t = t.slice(1, -1).trim();
      }
      return t;
    };
    const collectVarTypes = () => {
      const varTypes = new Map();
      const ptrArr = new Set();
      const constPtr = new Set();
      const ambiguous = new Set();
      const sigCur = parseSignature(sigRec.code) ?? activeSig ?? curSigR10;
      for (const [pk, pv] of sigCur.params) {
        const v = String(pv ?? '').trim();
        varTypes.set(pk, v);
        if (v.includes('*') && !v.includes('(*)')) {
          ptrArr.add(pk);
          if (/\bconst\b/.test(v)) constPtr.add(pk);
        }
      }
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || (r.kind !== 'decl' && !declRecs.has(r))) continue;
        const rc = r.code.trim();
        if (!rc.endsWith(';')) continue;
        const parts = splitTop(rc.slice(0, -1).trim(), ',');
        if (!parts.length) continue;
        const p0 = parts[0].trim();
        let eq0 = -1;
        for (let k = 0, dp = 0; k < p0.length; k++) {
          if (p0[k] === '(' || p0[k] === '[') dp++;
          else if (p0[k] === ')' || p0[k] === ']') dp--;
          else if (dp === 0 && p0[k] === '=') { eq0 = k; break; }
        }
        const lhs0 = (eq0 >= 0 ? p0.slice(0, eq0) : p0).trim();
        const lm0 = /^(.+?)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(lhs0);
        if (!lm0) continue;
        const baseTy = lm0[1].replace(/\*+\s*$/, '').trim();
        for (const rawPart of parts) {
          const part = rawPart.trim();
          let eqp = -1;
          for (let k = 0, dp = 0; k < part.length; k++) {
            if (part[k] === '(' || part[k] === '[') dp++;
            else if (part[k] === ')' || part[k] === ']') dp--;
            else if (dp === 0 && part[k] === '=') { eqp = k; break; }
          }
          const dl = (eqp >= 0 ? part.slice(0, eqp) : part).trim();
          const isArr = dl.includes('[');
          const isPtr = (dl.includes('*') || baseTy.includes('*')) && !dl.includes('(*)') && !baseTy.includes('(*)');
          const dlNoArr = isArr ? dl.slice(0, dl.indexOf('[')).trim() : dl;
          const vm = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(dlNoArr);
          if (!vm) continue;
          const vname = vm[1];
          const recTy = (isPtr || isArr) ? '__ptr_or_arr__' : baseTy;
          if (varTypes.has(vname)) {
            if (varTypes.get(vname) !== recTy) ambiguous.add(vname);
          } else {
            varTypes.set(vname, recTy);
          }
          if (/\bconst\b/.test(baseTy)) constPtr.add(vname);
          if (isPtr || isArr) ptrArr.add(vname);
        }
      }
      return { varTypes, ptrArr, constPtr, ambiguous };
    };

    // 1. Strip redundant (void *) / (const void *) / (const char *) arg in known stdlib/POSIX calls
    const stripRedundantVoidPtrCallArgsPost = () => {
      const { varTypes, ptrArr, constPtr, ambiguous } = collectVarTypes();
      const isStrictPlainCharBaseR19 = (raw) => {
        const cleaned = String(raw ?? '').trim()
          .replace(/^(?:(?:const|static|register)\s+)+/, '')
          .trim();
        return cleaned === 'char';
      };
      const isStrictCharPtrParamR19 = (raw) => {
        const t = String(raw ?? '').trim();
        if (t.includes('(*') || t.includes('( *')) return false;
        const stars = t.match(/\*/g);
        if (!stars || stars.length !== 1) return false;
        const starPos = t.indexOf('*');
        if (starPos <= 0) return false;
        const after = t.slice(starPos + 1).trim();
        if (after && !/^(?:(?:const|restrict|volatile)(?:\s+|$))+$/.test(after)) return false;
        return isStrictPlainCharBaseR19(t.slice(0, starPos));
      };
      const charPtrArr = new Set();
      const nonCharPtrArr = new Set();
      const sigCur = parseSignature(sigRec.code) ?? activeSig ?? curSigR10;
      for (const [pk, pv] of sigCur.params) {
        if (isStrictCharPtrParamR19(pv)) charPtrArr.add(pk);
        else nonCharPtrArr.add(pk);
      }
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        let rc = r.code.trim();
        const hasAlignas = rc.startsWith('_Alignas(');
        if (r.kind !== 'decl' && !declRecs.has(r) && !hasAlignas) continue;
        if (hasAlignas) {
          const ac = matchParen(rc, 8);
          if (ac <= 8 || ac + 1 >= rc.length) continue;
          rc = rc.slice(ac + 1).trim();
        }
        if (!rc.endsWith(';')) continue;
        const parts = splitTop(rc.slice(0, -1).trim(), ',');
        if (!parts.length) continue;
        const p0 = parts[0].trim();
        let eq0 = -1;
        for (let k = 0, dp = 0; k < p0.length; k++) {
          if (p0[k] === '(' || p0[k] === '[') dp++;
          else if (p0[k] === ')' || p0[k] === ']') dp--;
          else if (dp === 0 && p0[k] === '=') { eq0 = k; break; }
        }
        const lhs0 = (eq0 >= 0 ? p0.slice(0, eq0) : p0).trim();
        let sp = -1;
        for (let k = lhs0.length - 1; k >= 0; k--) {
          if (/\s/.test(lhs0[k])) { sp = k; break; }
        }
        if (sp <= 0) continue;
        const baseRaw = lhs0.slice(0, sp).trim();
        let baseStars = 0;
        let baseTy = baseRaw;
        while (baseTy.endsWith('*')) { baseStars++; baseTy = baseTy.slice(0, -1).trim(); }
        const baseIsChar = isStrictPlainCharBaseR19(baseTy);
        for (let pi = 0; pi < parts.length; pi++) {
          const part = parts[pi].trim();
          let eqp = -1;
          for (let k = 0, dp = 0; k < part.length; k++) {
            if (part[k] === '(' || part[k] === '[') dp++;
            else if (part[k] === ')' || part[k] === ']') dp--;
            else if (dp === 0 && part[k] === '=') { eqp = k; break; }
          }
          const dl = (eqp >= 0 ? part.slice(0, eqp) : part).trim();
          let brkCnt = 0;
          for (let k = 0; k < dl.length; k++) if (dl[k] === '[') brkCnt++;
          const firstLb = dl.indexOf('[');
          const scanEnd = firstLb >= 0 ? firstLb : dl.length;
          let starCnt = pi === 0 ? baseStars : 0;
          for (let k = (pi === 0 ? sp : 0); k < scanEnd; k++) if (dl[k] === '*') starCnt++;
          const dlNoArr = dl.slice(0, scanEnd).trim();
          const vm = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(dlNoArr);
          if (!vm) continue;
          const vname = vm[1];
          const hasFnPtr = dl.includes('(*') || dl.includes('( *') || baseRaw.includes('(*') || baseRaw.includes('( *');
          const okCharPa = baseIsChar && !hasFnPtr && ((starCnt === 1 && brkCnt === 0) || (starCnt === 0 && brkCnt === 1));
          if (okCharPa) charPtrArr.add(vname);
          else nonCharPtrArr.add(vname);
        }
      }
      const kFns = [
        'memcpy', 'memmove', 'memset', 'memcmp', 'free', 'bzero', 'realloc',
        'munmap', 'mprotect', 'qsort', 'fread', 'shmdt', 'fwrite', 'memchr', 'bsearch',
        'strlen', 'puts', 'strchr', 'strrchr', 'stat', 'open',
        'strcmp', 'strncmp', 'strstr', 'fopen',
        'strcpy', 'strncpy', 'strcat', 'strncat',
      ];
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || (!r.code.includes('void') && !r.code.includes('char'))) continue;
        const s = r.code;
        let outS = '', copied = 0, anyRep = false;
        for (let pos = 0; pos < s.length; pos++) {
          if (s[pos] === '"' || s[pos] === "'") {
            const qch = s[pos++];
            while (pos < s.length && s[pos] !== qch) {
              if (s[pos] === '\\' && pos + 1 < s.length) pos++;
              pos++;
            }
            continue;
          }
          let matchedFn = -1;
          for (let fi = 0; fi < kFns.length; fi++) {
            const fn = kFns[fi];
            if (s.startsWith(fn, pos) &&
                (pos === 0 || (!/[A-Za-z0-9_]/.test(s[pos - 1]) && s[pos - 1] !== '.' &&
                               !(pos >= 2 && s[pos - 2] === '-' && s[pos - 1] === '>')))) {
              let lp = pos + fn.length;
              while (lp < s.length && /\s/.test(s[lp])) lp++;
              if (lp < s.length && s[lp] === '(') { matchedFn = fi; break; }
            }
          }
          if (matchedFn < 0) continue;
          let lp = pos + kFns[matchedFn].length;
          while (lp < s.length && /\s/.test(s[lp])) lp++;
          let d = 0, rp = lp, foundRp = false, inStr = false;
          for (; rp < s.length; rp++) {
            const ch = s[rp];
            if (ch === '"' && (rp === 0 || s[rp - 1] !== '\\')) inStr = !inStr;
            if (inStr) continue;
            if (ch === '(') d++;
            else if (ch === ')') { d--; if (d === 0) { foundRp = true; break; } }
          }
          if (!foundRp) continue;
          // Never strip inside sizeof(...)
          {
            let szD = 0, inSz = false;
            for (let szp = pos - 1; szp >= 0; szp--) {
              const c = s[szp];
              if (c === ')') szD++;
              else if (c === '(') {
                if (szD > 0) szD--;
                else {
                  let sk = szp;
                  while (sk > 0 && /\s/.test(s[sk - 1])) sk--;
                  if (sk >= 6 && s.slice(sk - 6, sk) === 'sizeof' && (sk === 6 || !/[A-Za-z0-9_]/.test(s[sk - 7]))) {
                    inSz = true;
                    break;
                  }
                }
              }
            }
            if (inSz) { pos = rp; continue; }
          }
          const args = splitTop(s.slice(lp + 1, rp), ',');
          if (!args.length) continue;
          let callChanged = false;
          const outArgs = [];
          for (let ai = 0; ai < args.length; ai++) {
            const arg = args[ai].trim();
            if (matchedFn < 15) {
              const vm = /^\(\s*(?:const\s+)?void\s*\*\s*\)\s*(.+)$/.exec(arg);
              if (vm) {
                const rest = vm[1].trim();
                const inner = stripOuterParens(rest);
                const posOk = (matchedFn <= 1 || matchedFn === 3 || matchedFn === 14) ? (ai <= 1) : (ai === 0);
                if (!posOk) { outArgs.push(arg); continue; }
                const allowConst = (matchedFn === 3 || matchedFn >= 11) || (ai === 1 && (matchedFn === 0 || matchedFn === 1));
                let badFnPtr = false;
                if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
                  const ivt = varTypes.get(inner) ?? '';
                  if (ivt.includes('(*)') || ivt.includes('(* ')) badFnPtr = true;
                }
                if (badFnPtr) { outArgs.push(arg); continue; }
                let isAddr = false;
                if (inner.length >= 2 && inner[0] === '&' && inner[1] !== '&') {
                  const tgt = inner.slice(1).trim();
                  const bm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(tgt);
                  if (bm) {
                    let ti = bm[1].length;
                    let okTgt = true;
                    while (ti < tgt.length) {
                      while (ti < tgt.length && /\s/.test(tgt[ti])) ti++;
                      if (ti >= tgt.length) break;
                      if (tgt[ti] === '[') {
                        let brk = 1;
                        ti++;
                        while (ti < tgt.length && brk > 0) {
                          if (tgt[ti] === '[') brk++;
                          else if (tgt[ti] === ']') brk--;
                          ti++;
                        }
                        if (brk !== 0) { okTgt = false; break; }
                      } else if (tgt[ti] === '.') {
                        ti++;
                        while (ti < tgt.length && /\s/.test(tgt[ti])) ti++;
                        const fm = /^[A-Za-z_][A-Za-z0-9_]*/.exec(tgt.slice(ti));
                        if (!fm) { okTgt = false; break; }
                        ti += fm[0].length;
                      } else {
                        okTgt = false; break;
                      }
                    }
                    if (okTgt && (allowConst || (!ambiguous.has(bm[1]) && !constPtr.has(bm[1])))) {
                      isAddr = true;
                    }
                  }
                }
                const isStr = inner.length >= 2 && inner[0] === '"' && inner[inner.length - 1] === '"';
                let isPtrVar = /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && !ambiguous.has(inner) && ptrArr.has(inner);
                if (isPtrVar && !allowConst && constPtr.has(inner)) isPtrVar = false;
                if (isAddr || isStr || isPtrVar) {
                  outArgs.push(rest);
                  callChanged = true;
                  continue;
                }
              }
            } else {
              const posOk = (matchedFn <= 20) ? (ai === 0) : (matchedFn <= 24 ? (ai <= 1) : (ai === 1));
              if (posOk) {
                const cm = /^\(\s*const\s+char\s*\*\s*\)\s*(.+)$/.exec(arg);
                if (cm) {
                  const rest = cm[1].trim();
                  const inner = stripOuterParens(rest);
                  const isStr = inner.length >= 2 && inner[0] === '"' && inner[inner.length - 1] === '"';
                  const isCharVar = /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && !ambiguous.has(inner) &&
                    charPtrArr.has(inner) && !nonCharPtrArr.has(inner);
                  if (isStr || isCharVar) {
                    outArgs.push(rest);
                    callChanged = true;
                    continue;
                  }
                }
              }
            }
            outArgs.push(arg);
          }
          if (callChanged) {
            outS += s.slice(copied, pos) + s.slice(pos, lp + 1) + outArgs.join(', ') + ')';
            copied = rp + 1;
            pos = copied - 1;
            anyRep = true;
          }
        }
        if (anyRep) r.code = outS + s.slice(copied);
      }
    };
    stripRedundantVoidPtrCallArgsPost();

    // 2. Strip redundant (uint32_t)(expr) on 32-bit expressions
    {
      const { varTypes, ambiguous } = collectVarTypes();
      const isExprU32Guaranteed = (expr) => {
        const e = stripOuterParens(expr);
        if (!e) return false;
        let dp = 0, brk = 0, opPos = -1, opLen = 0, isShift = false;
        for (let i = 0; i < e.length; i++) {
          const c = e[i];
          if (c === '(') dp++;
          else if (c === ')') dp--;
          else if (c === '[') brk++;
          else if (c === ']') brk--;
          else if (dp === 0 && brk === 0) {
            if ((c === '<' && e[i + 1] === '<') || (c === '>' && e[i + 1] === '>')) {
              opPos = i; opLen = 2; isShift = true; break;
            }
            if ('+-*/%&|^'.includes(c)) {
              if ((c === '+' || c === '-') && i === 0) continue;
              if ((c === '&' && e[i + 1] === '&') || (c === '|' && e[i + 1] === '|')) return false;
              opPos = i; opLen = 1; isShift = false; break;
            }
          }
        }
        if (opPos <= 0) return false;
        const lhs = stripOuterParens(e.slice(0, opPos));
        const rhs = stripOuterParens(e.slice(opPos + opLen));
        if (!lhs || !rhs) return false;
        const isU32Id = (id) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(id) && !ambiguous.has(id) && isU32ExactType(varTypes.get(id));
        const lu = isU32Id(lhs), ru = isU32Id(rhs);
        const ll = parseNonnegU32NoLong(lhs) !== null, rl = parseNonnegU32NoLong(rhs) !== null;
        if (isShift) return lu && (ru || rl);
        return (lu && ru) || (lu && rl) || (ll && ru);
      };
      const isAllLe32Tokens = (expr) => {
        const e = expr.trim();
        if (!e) return false;
        for (let i = 0; i < e.length; i++) {
          const c = e[i];
          if (c === '"' || c === '.' || c === '[' || c === ']') return false;
          if (c === '-' && e[i + 1] === '>') return false;
          if (c === '&') {
            if (e[i + 1] === '&') { i++; continue; }
            let p = i;
            while (p > 0 && /\s/.test(e[p - 1])) p--;
            if (p === 0 || (!/[A-Za-z0-9_]/.test(e[p - 1]) && e[p - 1] !== ')')) return false;
          }
          if (/[A-Za-z0-9_]/.test(c)) {
            const st = i;
            while (i < e.length && /[A-Za-z0-9_]/.test(e[i])) i++;
            const tok = e.slice(st, i);
            let aft = i;
            while (aft < e.length && /\s/.test(e[aft])) aft++;
            if (aft < e.length && e[aft] === '(') return false;
            if (/[0-9]/.test(tok[0])) {
              if (parseNonnegU32NoLong(tok) === null) return false;
            } else {
              if (ambiguous.has(tok) || !isLe32IntType(varTypes.get(tok))) return false;
            }
            i--;
          }
        }
        return true;
      };

      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || !r.code.includes('uint32_t')) continue;
        if (r.kind !== 'decl') {
          const rc = r.code.trim();
          if (rc.length > 1 && rc.endsWith(';')) {
            const ws = rc.slice(0, -1).trim();
            let eqp = -1;
            for (let k = 0, dp = 0; k < ws.length; k++) {
              if (ws[k] === '(' || ws[k] === '[') dp++;
              else if (ws[k] === ')' || ws[k] === ']') dp--;
              else if (dp === 0 && ws[k] === '=' &&
                       (k === 0 || !'!<>'.includes(ws[k - 1])) && ws[k + 1] !== '=') {
                eqp = k; break;
              }
            }
            if (eqp > 0) {
              const lhs = ws.slice(0, eqp).trim();
              const rhs = ws.slice(eqp + 1).trim();
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs) && !ambiguous.has(lhs) &&
                  isU32ExactType(varTypes.get(lhs)) && rhs.startsWith('(')) {
                let d = 0, cl = -1;
                for (let k = 0; k < rhs.length; k++) {
                  if (rhs[k] === '(') d++;
                  else if (rhs[k] === ')') { d--; if (d === 0) { cl = k; break; } }
                }
                if (cl > 1 && cl + 1 < rhs.length && rhs.slice(1, cl).trim() === 'uint32_t') {
                  const rest = rhs.slice(cl + 1).trim();
                  if (rest.startsWith('(')) {
                    let rd = 0, rcl = -1;
                    for (let k = 0; k < rest.length; k++) {
                      if (rest[k] === '(') rd++;
                      else if (rest[k] === ')') { rd--; if (rd === 0) { rcl = k; break; } }
                    }
                    if (rcl + 1 === rest.length) {
                      const inner = stripOuterParens(rest);
                      if (isAllLe32Tokens(inner)) {
                        r.code = `${lhs} = ${inner};`;
                        continue;
                      }
                    }
                  }
                }
              }
            }
          }
        }

        const s = r.code;
        let outS = '', copied = 0, anyRep = false;
        for (let pos = 0; pos + 11 <= s.length; pos++) {
          if (s[pos] !== '(') continue;
          let q = pos;
          while (q > 0 && /\s/.test(s[q - 1])) q--;
          if (q > 0 && /[A-Za-z0-9_*]/.test(s[q - 1])) continue;
          let k = pos + 1;
          while (k < s.length && /\s/.test(s[k])) k++;
          if (!s.startsWith('uint32_t', k)) continue;
          k += 8;
          while (k < s.length && /\s/.test(s[k])) k++;
          if (s[k] !== ')') continue;
          k++;
          while (k < s.length && /\s/.test(s[k])) k++;
          if (s[k] !== '(') continue;
          let ed = 0, ecl = k, foundEcl = false;
          for (; ecl < s.length; ecl++) {
            if (s[ecl] === '(') ed++;
            else if (s[ecl] === ')') { ed--; if (ed === 0) { foundEcl = true; break; } }
          }
          if (!foundEcl) continue;
          let aft = ecl + 1;
          while (aft < s.length && /\s/.test(s[aft])) aft++;
          if (aft < s.length && (s[aft] === '[' || s[aft] === '(' || s[aft] === '.' || s.slice(aft, aft + 2) === '->')) {
            continue;
          }
          const expr = s.slice(k, ecl + 1);
          if (!isExprU32Guaranteed(expr)) continue;
          outS += s.slice(copied, pos) + expr;
          copied = ecl + 1;
          pos = copied - 1;
          anyRep = true;
        }
        if (anyRep) r.code = outS + s.slice(copied);
      }
    }

    // 3. Stack buffer ((T *)stack_buf)[idx] re-promotion / typed pointer alias
    {
      const sbSuffix = (ty) => {
        if (ty === 'uint32_t') return 'u32';
        if (ty === 'int32_t') return 'i32';
        if (ty === 'uint64' || ty === 'uint64_t') return 'u64';
        if (ty === 'uint16_t') return 'u16';
        if (ty === 'uint8_t') return 'u8';
        if (ty === 'uint128') return 'u128';
        return '';
      };
      const allIdents = new Set();
      for (const [pk] of curSigR10.params) allIdents.add(pk);
      for (const r of body) {
        if (r.removed || r.blank) continue;
        for (const m of r.code.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) allIdents.add(m[0]);
      }
      const { varTypes: sbVarTypes, ptrArr: sbPtrArr, ambiguous: sbAmbiguous } = collectVarTypes();
      const sbs = [];
      const shadowed = new Set();
      const parseStackBufArrDecl = (code) => {
        let rc = String(code ?? '').trim();
        if (!rc.endsWith(';') || rc.includes(',') || /\bconst\b/.test(rc)) return null;
        let alignPrefix = '';
        const am = /^(_Alignas\s*\(\s*\d+\s*\)\s+)/.exec(rc);
        if (am) {
          alignPrefix = am[1];
          rc = rc.slice(am[0].length).trim();
        }
        const dm = /^([A-Za-z_][A-Za-z0-9_\s]*?)\s+(stack_buf[A-Za-z0-9_]*)\s*\[\s*(\d+)\s*\]\s*(?:=\s*\{\s*0\s*\})?\s*;$/.exec(rc);
        if (!dm) return null;
        const ty = dm[1].replace(/\s+/g, ' ').trim();
        if (ty.includes('*')) return null;
        const esz = scalarElemSize(ty);
        if (!esz) return null;
        const cnt = Number(dm[3]);
        if (!Number.isInteger(cnt) || cnt <= 0 || cnt > 65536) return null;
        return { alignPrefix, origTy: ty, name: dm[2], elemSz: esz, count: cnt };
      };
      const isSimpleNonnegIdxExpr = (expr, sbName) => {
        const s = expr.trim();
        if (!s) return false;
        if (new RegExp(`\\b${sbName}\\b`).test(s)) return false;
        if (/\+\+|--|=|,|\?|;|"|'|\[|\]|\.|->|-/.test(s)) return false;
        let dp = 0;
        for (let i = 0; i < s.length; i++) {
          if (s[i] === '(') dp++;
          else if (s[i] === ')') { dp--; if (dp < 0) return false; }
        }
        if (dp !== 0) return false;
        for (let pos = 0; pos < s.length; pos++) {
          if (/[A-Za-z_]/.test(s[pos])) {
            const st = pos;
            while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
            const id = s.slice(st, pos);
            let aft = pos;
            while (aft < s.length && /\s/.test(s[aft])) aft++;
            if (aft < s.length && s[aft] === '(') return false;
            if (sbPtrArr.has(id) || sbAmbiguous.has(id)) return false;
            const vt = sbVarTypes.get(id) ?? '';
            if (vt && (FLOAT_TYPES.has(vt) || vt.includes('*') || vt === '__ptr_or_arr__')) return false;
            pos--;
          }
        }
        return true;
      };
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        const sd = parseStackBufArrDecl(r.code);
        if (!sd) continue;
        if (r.indent !== bodyIndent) { shadowed.add(sd.name); continue; }
        if (sbs.some((x) => x.name === sd.name)) shadowed.add(sd.name);
        sbs.push({ name: sd.name, origTy: sd.origTy, alignPrefix: sd.alignPrefix, elemSz: sd.elemSz, count: sd.count, declBi: bi });
      }

      for (let si = 0; si < sbs.length; si++) {
        const sbInfo = sbs[si];
        if (shadowed.has(sbInfo.name)) continue;
        const hasBadPrefixOrPostfix = (s, ms, me) => {
          let bef = ms;
          while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
          if (bef > 0) {
            if (s[bef - 1] === '&' && !(bef >= 2 && s[bef - 2] === '&')) return true;
            if (s[bef - 1] === '(') {
              let sp = bef - 1;
              while (sp > 0 && /\s/.test(s[sp - 1])) sp--;
              if (sp >= 6 && s.slice(sp - 6, sp) === 'sizeof' && (sp === 6 || !/[A-Za-z0-9_]/.test(s[sp - 7]))) return true;
            } else if (bef >= 6 && s.slice(bef - 6, bef) === 'sizeof' && (bef === 6 || !/[A-Za-z0-9_]/.test(s[bef - 7]))) {
              return true;
            }
          }
          let aft = me;
          while (aft < s.length && /\s/.test(s[aft])) aft++;
          if (aft < s.length && (s[aft] === '[' || s[aft] === '(' || s[aft] === '.' || s.slice(aft, aft + 2) === '->')) return true;
          return false;
        };

        const matchTypedSb = (s, pos) => {
          // Form 1: `((T *)stack_buf)[idx]`
          let rp = pos;
          while (rp > 0 && /\s/.test(s[rp - 1])) rp--;
          if (rp > 0 && s[rp - 1] === ')') {
            let lp = rp - 1, d = 1;
            while (lp > 0 && d > 0) {
              lp--;
              if (s[lp] === ')') d++;
              else if (s[lp] === '(') d--;
            }
            if (d === 0 && lp > 0) {
              let outerLp = lp;
              while (outerLp > 0 && /\s/.test(s[outerLp - 1])) outerLp--;
              if (outerLp > 0 && s[outerLp - 1] === '(') {
                outerLp--;
                if (outerLp === 0 || !/[A-Za-z0-9_*]/.test(s[outerLp - 1])) {
                  const innerTy = s.slice(lp + 1, rp - 1).trim();
                  if (innerTy.endsWith('*')) {
                    const elemTy = innerTy.slice(0, -1).trim();
                    if (sbSuffix(elemTy)) {
                      let aft = pos + sbInfo.name.length;
                      while (aft < s.length && /\s/.test(s[aft])) aft++;
                      if (aft < s.length && s[aft] === ')') {
                        let lb = aft + 1;
                        while (lb < s.length && /\s/.test(s[lb])) lb++;
                        if (lb < s.length && s[lb] === '[') {
                          let brk = 0, rb = lb, foundRb = false;
                          for (; rb < s.length; rb++) {
                            if (s[rb] === '[') brk++;
                            else if (s[rb] === ']') { brk--; if (brk === 0) { foundRb = true; break; } }
                          }
                          if (foundRb && !hasBadPrefixOrPostfix(s, outerLp, rb + 1)) {
                            return { ms: outerLp, elemTy, idxExpr: s.slice(lb + 1, rb).trim(), me: rb + 1, isZeroDeref: false };
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
          // Form 2: `*(T *)stack_buf` & Form 3: `*(T *)(stack_buf + idx)`
          if (rp > 0 && s[rp - 1] === '(') {
            let castEnd = rp - 1;
            while (castEnd > 0 && /\s/.test(s[castEnd - 1])) castEnd--;
            if (castEnd > 0 && s[castEnd - 1] === ')') {
              let clp = castEnd - 1, d = 1;
              while (clp > 0 && d > 0) {
                clp--;
                if (s[clp] === ')') d++;
                else if (s[clp] === '(') d--;
              }
              if (d === 0 && clp > 0) {
                let starPos = clp;
                while (starPos > 0 && /\s/.test(s[starPos - 1])) starPos--;
                if (starPos > 0 && s[starPos - 1] === '*') {
                  starPos--;
                  if (starPos === 0 || !/[A-Za-z0-9_)]/.test(s[starPos - 1])) {
                    const innerTy = s.slice(clp + 1, castEnd - 1).trim();
                    if (innerTy.endsWith('*')) {
                      const elemTy = innerTy.slice(0, -1).trim();
                      const tEsz = scalarElemSize(elemTy);
                      if (sbSuffix(elemTy) && tEsz > 0 && sbInfo.elemSz >= tEsz && (sbInfo.elemSz % tEsz) === 0 && (totalBytes % tEsz) === 0) {
                        const addParenClose = matchParen(s, rp - 1);
                        if (addParenClose > pos + sbInfo.name.length) {
                          const afterName = s.slice(pos + sbInfo.name.length, addParenClose).trim();
                          if (afterName.startsWith('+')) {
                            const rawIdx = afterName.slice(1).trim();
                            if (isSimpleNonnegIdxExpr(rawIdx, sbInfo.name)) {
                              const scale = sbInfo.elemSz / tEsz;
                              const idxVal = parseNonnegU32NoLong(rawIdx);
                              const newCnt = BigInt(totalBytes / tEsz);
                              const oob = idxVal !== null && (idxVal * BigInt(scale) >= newCnt);
                              if (!oob && !hasBadPrefixOrPostfix(s, starPos, addParenClose + 1)) {
                                const idxExpr = scale === 1 ? rawIdx : `((${rawIdx}) * ${scale})`;
                                return { ms: starPos, elemTy, idxExpr, me: addParenClose + 1, isZeroDeref: false };
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          } else if (rp > 0 && s[rp - 1] === ')') {
            let clp = rp - 1, d = 1;
            while (clp > 0 && d > 0) {
              clp--;
              if (s[clp] === ')') d++;
              else if (s[clp] === '(') d--;
            }
            if (d === 0 && clp > 0) {
              let starPos = clp;
              while (starPos > 0 && /\s/.test(s[starPos - 1])) starPos--;
              if (starPos > 0 && s[starPos - 1] === '*') {
                starPos--;
                if (starPos === 0 || !/[A-Za-z0-9_)]/.test(s[starPos - 1])) {
                  const innerTy = s.slice(clp + 1, rp - 1).trim();
                  if (innerTy.endsWith('*')) {
                    const elemTy = innerTy.slice(0, -1).trim();
                    const tEsz = scalarElemSize(elemTy);
                    if (sbSuffix(elemTy) && tEsz > 0 && (totalBytes % tEsz) === 0) {
                      const me = pos + sbInfo.name.length;
                      if (!hasBadPrefixOrPostfix(s, starPos, me)) {
                        return { ms: starPos, elemTy, idxExpr: '0', me, isZeroDeref: true };
                      }
                    }
                  }
                }
              }
            }
          }
          return null;
        };

        const totalBytes = sbInfo.count * sbInfo.elemSz;
        let allTypedIdx = true;
        let singleT = '';
        let constIdxOob = false;
        let totalHits = 0;
        const castCounts = new Map();

        for (let bi = 0; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || bi === sbInfo.declBi) continue;
          const s = r.code;
          if (!s.includes(sbInfo.name)) continue;
          for (let pos = 0; pos + sbInfo.name.length <= s.length; pos++) {
            if (!s.startsWith(sbInfo.name, pos)) continue;
            const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
            const rb = pos + sbInfo.name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + sbInfo.name.length]);
            if (!lb || !rb) continue;
            const m = matchTypedSb(s, pos);
            if (m) {
              totalHits++;
              if (!singleT) singleT = m.elemTy;
              else if (singleT !== m.elemTy) allTypedIdx = false;
              const newEsz = scalarElemSize(m.elemTy);
              if (!newEsz || (totalBytes % newEsz) !== 0) {
                constIdxOob = true;
              } else {
                const idxVal = parseNonnegU32NoLong(m.idxExpr);
                if (idxVal !== null && idxVal >= BigInt(totalBytes / newEsz)) constIdxOob = true;
              }
              if (!(m.isZeroDeref && m.elemTy === sbInfo.origTy)) {
                castCounts.set(m.elemTy, (castCounts.get(m.elemTy) ?? 0) + 1);
              }
              pos = m.me - 1;
            } else {
              allTypedIdx = false;
            }
          }
        }

        if (totalHits === 0) continue;

        const singleEsz = singleT ? scalarElemSize(singleT) : 0;
        if (allTypedIdx && !constIdxOob && singleEsz > 0 && (totalBytes % singleEsz) === 0) {
          const newCnt = totalBytes / singleEsz;
          body[sbInfo.declBi].code = `${sbInfo.alignPrefix}${singleT} ${sbInfo.name}[${newCnt}] = {0};`;
          for (let bi = 0; bi < body.length; bi++) {
            const r = body[bi];
            if (r.removed || r.blank || bi === sbInfo.declBi || !r.code.includes(sbInfo.name)) continue;
            const s = r.code;
            let outS = '', copied = 0, anyRep = false;
            for (let pos = 0; pos + sbInfo.name.length <= s.length; pos++) {
              if (!s.startsWith(sbInfo.name, pos)) continue;
              const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
              const rb = pos + sbInfo.name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + sbInfo.name.length]);
              if (!lb || !rb) continue;
              const m = matchTypedSb(s, pos);
              if (m) {
                outS += s.slice(copied, m.ms) + `${sbInfo.name}[${m.idxExpr}]`;
                copied = m.me;
                pos = m.me - 1;
                anyRep = true;
              }
            }
            if (anyRep) r.code = outS + s.slice(copied);
          }
          continue;
        }

        const aliases = [];
        for (const [mty, cnt] of castCounts.entries()) {
          if (cnt < 2) continue;
          const suf = sbSuffix(mty);
          if (!suf) continue;
          const aname = `${sbInfo.name}_${suf}`;
          if (allIdents.has(aname)) continue;
          allIdents.add(aname);
          aliases.push({ elemTy: mty, aname });
        }
        if (!aliases.length) continue;

        const aliasMap = new Map(aliases.map((a) => [a.elemTy, a.aname]));
        for (let bi = 0; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || bi === sbInfo.declBi || !r.code.includes(sbInfo.name)) continue;
          const s = r.code;
          let outS = '', copied = 0, anyRep = false;
          for (let pos = 0; pos + sbInfo.name.length <= s.length; pos++) {
            if (!s.startsWith(sbInfo.name, pos)) continue;
            const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
            const rb = pos + sbInfo.name.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + sbInfo.name.length]);
            if (!lb || !rb) continue;
            const m = matchTypedSb(s, pos);
            if (m && aliasMap.has(m.elemTy)) {
              outS += s.slice(copied, m.ms) + `${aliasMap.get(m.elemTy)}[${m.idxExpr}]`;
              copied = m.me;
              pos = m.me - 1;
              anyRep = true;
            }
          }
          if (anyRep) r.code = outS + s.slice(copied);
        }

        let insAt = sbInfo.declBi + 1;
        for (const al of aliases) {
          body.splice(insAt, 0, {
            indent: body[sbInfo.declBi].indent,
            code: `${al.elemTy} *${al.aname} = (${al.elemTy} *)${sbInfo.name};`,
            cmt: '',
            kind: 'decl',
            blank: false,
            removed: false,
            lits: [],
          });
          insAt++;
          for (let sj = si + 1; sj < sbs.length; sj++) {
            if (sbs[sj].declBi >= sbInfo.declBi + 1) sbs[sj].declBi++;
          }
        }
      }
    }
    // 3b. Strip redundant (uint64_t)/(uint64) in `uint64_t x = (uint64_t)<ident_or_bool>;` and `(uint64_t)(u64_a op u64_b)`
    const runRedundantU64CastsPost = () => {
      const { varTypes, ambiguous } = collectVarTypes();
      const isU64ExactType = (ty) => /^(?:(?:const|register)\s+)*(?:uint64|uint64_t)$/.test(String(ty ?? '').trim());
      const isScalarIntOrBool = (ty) => {
        const t = String(ty ?? '').trim().replace(/^(?:(?:const|register)\s+)+/, '').trim();
        return isLe32IntType(t) || ['bool', '_Bool', 'uint64', 'uint64_t', 'int64_t', 'int64', 'long', 'unsigned long', 'uintptr_t', 'intptr_t', 'size_t'].includes(t);
      };
      const isExprU64Guaranteed = (expr) => {
        const e = stripOuterParens(expr);
        if (!e) return false;
        let dp = 0, brk = 0, opPos = -1, opLen = 0, isShift = false;
        for (let i = 0; i < e.length; i++) {
          const c = e[i];
          if (c === '(') dp++;
          else if (c === ')') dp--;
          else if (c === '[') brk++;
          else if (c === ']') brk--;
          else if (dp === 0 && brk === 0) {
            if ((c === '<' && e[i + 1] === '<') || (c === '>' && e[i + 1] === '>')) {
              opPos = i; opLen = 2; isShift = true; break;
            }
            if ('+-*/%&|^'.includes(c)) {
              if ((c === '+' || c === '-') && i === 0) continue;
              if ((c === '&' && e[i + 1] === '&') || (c === '|' && e[i + 1] === '|')) return false;
              opPos = i; opLen = 1; isShift = false; break;
            }
          }
        }
        if (opPos <= 0) return false;
        const lhs = stripOuterParens(e.slice(0, opPos));
        const rhs = stripOuterParens(e.slice(opPos + opLen));
        if (!lhs || !rhs) return false;
        const isU64Id = (id) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(id) && !ambiguous.has(id) && isU64ExactType(varTypes.get(id));
        const isLit = (t) => /^(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(t);
        const lu = isU64Id(lhs), ru = isU64Id(rhs);
        const ll = isLit(lhs), rl = isLit(rhs);
        if (isShift) return lu && (ru || rl);
        return (lu && ru) || (lu && rl) || (ll && ru);
      };

      const isPureCmpOrBoolExpr = (expr) => {
        const e = stripOuterParens(expr).trim();
        if (!e) return false;
        if (e === 'true' || e === 'false' || /^__cc_\d+$/.test(e)) return true;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e) && !ambiguous.has(e)) {
          const vt = String(varTypes.get(e) ?? '').trim();
          return vt === 'bool' || vt === '_Bool';
        }
        if (/\+\+|--|,|\?|;|"|'/.test(e)) return false;
        let dp = 0, brk = 0, hasCmp = false;
        for (let i = 0; i < e.length; i++) {
          const c = e[i];
          if (c === '(') dp++;
          else if (c === ')') dp--;
          else if (c === '[') brk++;
          else if (c === ']') brk--;
          else if (c === '=' && (i === 0 || !'!<>='.includes(e[i - 1])) && e[i + 1] !== '=') return false;
          else if (dp === 0 && brk === 0) {
            if (((c === '=' || c === '!') && e[i + 1] === '=') ||
                ((c === '<' || c === '>') && e[i + 1] !== c)) {
              hasCmp = true;
              if (e[i + 1] === '=') i++;
            }
          }
        }
        if (!hasCmp || dp !== 0 || brk !== 0) return false;
        for (let i = 0; i < e.length; i++) {
          if (/[A-Za-z_]/.test(e[i])) {
            while (i < e.length && /[A-Za-z0-9_]/.test(e[i])) i++;
            let aft = i;
            while (aft < e.length && /\s/.test(e[aft])) aft++;
            if (aft < e.length && e[aft] === '(') return false;
            i--;
          }
        }
        return true;
      };

      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || !r.code.includes('uint64')) continue;
        if (r.code.trim().startsWith('{') && /\b(?:uint64_t|uint64)\b/.test(r.code)) {
          const sc = r.code;
          const cinRe = /(,\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*)\(\s*(?:uint64_t|uint64)\s*\)\s*/g;
          let cm, changedM = false, outM = '', lastM = 0;
          while ((cm = cinRe.exec(sc)) !== null) {
            const afterCast = cm.index + cm[0].length;
            let ed = 0, brk = 0, endPos = -1;
            for (let k = afterCast; k < sc.length; k++) {
              const ch = sc[k];
              if (ch === '(') ed++;
              else if (ch === ')') ed--;
              else if (ch === '[') brk++;
              else if (ch === ']') brk--;
              else if (ed === 0 && brk === 0 && (ch === ';' || ch === ',')) { endPos = k; break; }
            }
            if (endPos > afterCast) {
              const eqPos = cm.index + cm[1].lastIndexOf('=');
              let stmtSt = eqPos;
              while (stmtSt > 0 && sc[stmtSt - 1] !== ';' && sc[stmtSt - 1] !== '{') stmtSt--;
              const stmtHead = sc.slice(stmtSt, eqPos).trim();
              if (!/\b(?:uint64_t|uint64)\b/.test(stmtHead) || stmtHead.includes('*')) continue;
              const expr = sc.slice(afterCast, endPos).trim();
              if (isPureCmpOrBoolExpr(expr)) {
                outM += sc.slice(lastM, cm.index) + cm[1] + stripOuterParens(expr).trim();
                lastM = endPos;
                cinRe.lastIndex = endPos;
                changedM = true;
              }
            }
          }
          if (changedM) r.code = outM + sc.slice(lastM);
        }
        const rc = r.code.trim();
        if (rc.length > 1 && rc.endsWith(';')) {
          const ws = rc.slice(0, -1).trim();
          let eqp = -1;
          for (let k = 0, dp = 0; k < ws.length; k++) {
            if (ws[k] === '(' || ws[k] === '[') dp++;
            else if (ws[k] === ')' || ws[k] === ']') dp--;
            else if (dp === 0 && ws[k] === '=' &&
                     (k === 0 || !'!<>'.includes(ws[k - 1])) && ws[k + 1] !== '=') {
              eqp = k; break;
            }
          }
          if (eqp > 0) {
            const lhsPart = ws.slice(0, eqp).trim();
            const rhs = ws.slice(eqp + 1).trim();
            let lhsIsU64 = false;
            if (r.kind === 'decl') {
              const lm = /^(.+?)\s+[A-Za-z_][A-Za-z0-9_]*$/.exec(lhsPart);
              if (lm && !lhsPart.includes('*') && !lhsPart.includes('[') && !lhsPart.includes(',') &&
                  isU64ExactType(lm[1])) {
                lhsIsU64 = true;
              }
            } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhsPart) && !ambiguous.has(lhsPart) &&
                       isU64ExactType(varTypes.get(lhsPart))) {
              lhsIsU64 = true;
            }
            if (lhsIsU64 && rhs.startsWith('(')) {
              let d = 0, cl = -1;
              for (let k = 0; k < rhs.length; k++) {
                if (rhs[k] === '(') d++;
                else if (rhs[k] === ')') { d--; if (d === 0) { cl = k; break; } }
              }
              if (cl > 1 && cl + 1 < rhs.length) {
                const cty = rhs.slice(1, cl).trim();
                if (cty === 'uint64_t' || cty === 'uint64') {
                  const rest = rhs.slice(cl + 1).trim();
                  const inner = stripOuterParens(rest);
                  const okInner = (inner === 'true' || inner === 'false') ||
                    (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && !ambiguous.has(inner) && isScalarIntOrBool(varTypes.get(inner)));
                  if (okInner) {
                    r.code = `${lhsPart} = ${inner};`;
                    continue;
                  }
                }
              }
            }
          }
        }

        const s = r.code;
        let outS = '', copied = 0, anyRep = false;
        for (let pos = 0; pos + 9 <= s.length; pos++) {
          if (s[pos] !== '(') continue;
          let q = pos;
          while (q > 0 && /\s/.test(s[q - 1])) q--;
          if (q > 0 && /[A-Za-z0-9_*]/.test(s[q - 1])) continue;
          let k = pos + 1;
          while (k < s.length && /\s/.test(s[k])) k++;
          if (!s.startsWith('uint64', k)) continue;
          k += 6;
          if (s.startsWith('_t', k)) k += 2;
          while (k < s.length && /\s/.test(s[k])) k++;
          if (s[k] !== ')') continue;
          k++;
          while (k < s.length && /\s/.test(s[k])) k++;
          if (s[k] !== '(') continue;
          let ed = 0, ecl = k, foundEcl = false;
          for (; ecl < s.length; ecl++) {
            if (s[ecl] === '(') ed++;
            else if (s[ecl] === ')') { ed--; if (ed === 0) { foundEcl = true; break; } }
          }
          if (!foundEcl) continue;
          let aft = ecl + 1;
          while (aft < s.length && /\s/.test(s[aft])) aft++;
          if (aft < s.length && (s[aft] === '[' || s[aft] === '(' || s[aft] === '.' || s.slice(aft, aft + 2) === '->')) {
            continue;
          }
          const expr = s.slice(k, ecl + 1);
          if (!isExprU64Guaranteed(expr)) continue;
          outS += s.slice(copied, pos) + expr;
          copied = ecl + 1;
          pos = copied - 1;
          anyRep = true;
        }
        if (anyRep) r.code = outS + s.slice(copied);
      }
    };
    runRedundantU64CastsPost();

    const stripQualPrefixR14 = (t) => String(t ?? '').trim().replace(/^(?:(?:const|volatile|register|static)\s+)+/, '').trim();
    const parseNonnegU64LitR14 = (s) => {
      const t = String(s ?? '').trim();
      if (!t || t.startsWith('-')) return null;
      const m = /^(?:0[xX]([0-9A-Fa-f]+)|([0-9]+))[uUlL]*$/.exec(t);
      if (!m) return null;
      const v = BigInt(m[1] ? `0x${m[1]}` : m[2]);
      return v <= 0xFFFFFFFFFFFFFFFFn ? v : null;
    };
    const isConstQualifiedR14 = (t) => /\bconst\b/.test(String(t ?? ''));
    const isNonConstObjPtrTypeR14 = (t) => {
      const s = String(t ?? '');
      if (!s || !s.includes('*')) return false;
      if (s.includes('(*)') || s.includes('(* ')) return false;
      return !isConstQualifiedR14(s);
    };
    const VARIADIC_R14_FNS = new Set([
      'printf', 'fprintf', 'sprintf', 'snprintf', 'vprintf', 'vfprintf', 'vsprintf', 'vsnprintf',
      '__printf_chk', '__fprintf_chk', '__sprintf_chk', '__snprintf_chk',
      'scanf', 'fscanf', 'sscanf', 'open', 'fcntl', 'ioctl', 'syslog', 'execl', 'execlp', 'execle',
    ]);
    const isKeywordOrTypeWordR14 = (tok) => (
      /^(?:if|else|for|while|do|switch|case|default|break|continue|return|goto|sizeof|typeof|_Alignof|const|volatile|restrict|static|extern|register|auto|inline|typedef|struct|union|enum|void|char|short|int|long|float|double|signed|unsigned|bool|_Bool|int8_t|uint8_t|int16_t|uint16_t|int32_t|uint32_t|int64_t|uint64_t|intptr_t|uintptr_t|size_t|ssize_t|ptrdiff_t|__int8|__int16|__int32|__int64|uint64|uint32|uint128)$/.test(tok)
    );
    const stripAllOuterParensR14 = (s) => {
      let t = String(s ?? '').trim();
      while (t.startsWith('(') && t.endsWith(')') && matchParen(t, 0) === t.length - 1) {
        t = t.slice(1, -1).trim();
      }
      return t;
    };

    const isSafe32BitRhsExprR13Post = (expr, varTypes, ptrArr, ambiguousSet, floatSet) => {
      const e = String(expr ?? '').trim();
      if (!e) return false;
      let dp = 0, brk = 0;
      for (let i = 0; i < e.length; i++) {
        const c = e[i];
        if (c === '"') return false;
        if (c === "'") {
          i++;
          while (i < e.length && e[i] !== "'") {
            if (e[i] === '\\' && i + 1 < e.length) i++;
            i++;
          }
          continue;
        }
        if (c === '(') dp++;
        else if (c === ')') { dp--; if (dp < 0) return false; }
        else if (c === '[') brk++;
        else if (c === ']') { brk--; if (brk < 0) return false; }
        else if (dp === 0 && brk === 0 && (c === ',' || c === '?' || c === ':')) return false;
        if (c === '<' && i + 1 < e.length && e[i + 1] === '<') return false;
        if (c === '&' && (i + 1 >= e.length || e[i + 1] !== '&')) {
          let p = i + 1;
          while (p < e.length && /\s/.test(e[p])) p++;
          if (p < e.length && (/[A-Za-z_]/.test(e[p]) || e[p] === '(')) {
            let b = i;
            while (b > 0 && /\s/.test(e[b - 1])) b--;
            if (b === 0 || (!/[A-Za-z0-9_]/.test(e[b - 1]) && e[b - 1] !== ')' && e[b - 1] !== ']')) {
              return false;
            }
          }
        }
        if (/[0-9]/.test(c) && (i === 0 || !/[A-Za-z0-9_]/.test(e[i - 1]))) {
          const isHexL = i + 1 < e.length && c === '0' && (e[i + 1] === 'x' || e[i + 1] === 'X');
          while (i < e.length && (/[A-Za-z0-9_]/.test(e[i]) || e[i] === '.')) {
            if (e[i] === '.') return false;
            if ((e[i] === 'L' || e[i] === 'l') && i + 1 < e.length && (e[i + 1] === 'L' || e[i + 1] === 'l')) return false;
            if (!isHexL && (e[i] === 'e' || e[i] === 'E' || e[i] === 'f' || e[i] === 'F')) return false;
            if (isHexL && (e[i] === 'p' || e[i] === 'P')) return false;
            i++;
          }
          i--;
          continue;
        }
        if (/[A-Za-z_]/.test(e[i])) {
          const st = i;
          while (i < e.length && /[A-Za-z0-9_]/.test(e[i])) i++;
          const id = e.slice(st, i);
          let q = i;
          while (q < e.length && /\s/.test(e[q])) q++;
          if (q < e.length && e[q] === '(') return false;
          if (floatSet.has(id) || ptrArr.has(id) || ambiguousSet.has(id)) return false;
          const vt = varTypes.get(id) ?? '';
          if (vt && (vt.includes('*') || vt === '__ptr_or_arr__' || FLOAT_TYPES.has(vt))) return false;
          i--;
        }
      }
      return dp === 0 && brk === 0;
    };

    const collectR14StatePost = () => {
      const sigNow = parseSignature(sigRec.code) ?? sig;
      const rTypes = new Map();
      const rArrTypes = new Map();
      const rFloats = new Set(renamedFloatNames);
      const rParams = new Set();
      const rConst = new Set();
      const rStaticVolatile = new Set();
      const rAmbiguous = new Set();
      const rAddrTaken = new Set();
      const rPtrArr = new Set();
      let rHasGotoOrLabel = false;

      if (sigNow?.params) {
        for (const [pk, pv] of sigNow.params) {
          rTypes.set(pk, pv);
          rParams.add(pk);
          if (FLOAT_TYPES.has(pv)) rFloats.add(pk);
          if (isConstQualifiedR14(pv)) rConst.add(pk);
          if (pv.includes('*') || pv.includes('[')) rPtrArr.add(pk);
        }
      }
      if (sigRec.code) {
        const openP = sigRec.code.indexOf('(');
        const closeP = openP >= 0 ? matchParen(sigRec.code, openP) : -1;
        if (openP >= 0 && closeP > openP) {
          for (const p of splitTop(sigRec.code.slice(openP + 1, closeP), ',')) {
            const pt = p.trim();
            if (!/\bconst\b/.test(pt)) continue;
            const pm = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*$/.exec(pt);
            if (pm) rConst.add(pm[1]);
          }
        }
      }

      const addVar = (name, ty, isArr, hasStaticVolatile, isConst) => {
        if (!name) return;
        if (hasStaticVolatile) rStaticVolatile.add(name);
        if (isConst || isConstQualifiedR14(ty)) rConst.add(name);
        if (isArr) {
          if (rTypes.has(name)) rAmbiguous.add(name);
          rArrTypes.set(name, normType(ty));
          rPtrArr.add(name);
          return;
        }
        if (rArrTypes.has(name) || (rTypes.has(name) && normType(rTypes.get(name)) !== normType(ty))) {
          rAmbiguous.add(name);
        }
        rTypes.set(name, ty);
        if (FLOAT_TYPES.has(stripQualPrefixR14(ty))) rFloats.add(name);
        if (ty.includes('*')) rPtrArr.add(name);
      };

      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank) continue;
        const c = r.code;
        if (r.kind !== 'decl' && (LABEL_RE.test(c.trim()) || /^goto\b/.test(c.trim()))) {
          rHasGotoOrLabel = true;
        }
        if (c.includes('&')) {
          let p = 0;
          while (p < c.length) {
            if (c[p] === '"' || c[p] === "'") {
              const qch = c[p++];
              while (p < c.length) {
                if (c[p] === '\\') { p += 2; continue; }
                if (c[p] === qch) { p++; break; }
                p++;
              }
              continue;
            }
            if (c[p] === '&') {
              if (p + 1 < c.length && c[p + 1] === '&') { p += 2; continue; }
              let q = p + 1;
              while (q < c.length && (/\s/.test(c[q]) || c[q] === '(')) q++;
              if (q < c.length && /[A-Za-z_]/.test(c[q])) {
                const ns = q;
                while (q < c.length && /[A-Za-z0-9_]/.test(c[q])) q++;
                let a2 = q;
                while (a2 < c.length && /\s/.test(c[a2])) a2++;
                if (a2 >= c.length || (c[a2] !== '&' && c[a2] !== '=')) rAddrTaken.add(c.slice(ns, q));
              }
            }
            p++;
          }
        }
        if (r.kind === 'decl') {
          const d = parseDecl(c);
          if (d) {
            addVar(d.name, d.type, false, /\b(?:static|volatile)\b/.test(c), isConstQualifiedR14(c));
            continue;
          }
        }
        const arrDeclCode = c.trim().replace(/^_Alignas\(\s*\d+\s*\)\s+/, '');
        const am = /^((?:const\s+|static\s+|volatile\s+)*[A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[([^\]]+)\]\s*(?:=[^;]*)?;/.exec(arrDeclCode);
        if (am && !/^(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b/.test(am[1].trim())) {
          addVar(am[2], am[1].trim(), true, /\b(?:static|volatile)\b/.test(arrDeclCode), isConstQualifiedR14(am[1]));
          continue;
        }
        const cmtAt = c.indexOf('//');
        let s = (cmtAt >= 0 ? c.slice(0, cmtAt) : c).trim();
        const hadAlignasR15 = /\b_Alignas\b/.test(s);
        if (s.startsWith('_Alignas(')) {
          const ac = matchParen(s, 8);
          if (ac > 8) s = s.slice(ac + 1).trim();
        }
        if (s.length >= 3 && s.endsWith(';')) {
          s = s.slice(0, -1).trim();
          if (!/^(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b/.test(s)) {
            let pos = 0, typeEnd = 0, tokCnt = 0, sawStruct = false;
            while (pos < s.length) {
              while (pos < s.length && /\s/.test(s[pos])) pos++;
              if (pos >= s.length || !/[A-Za-z_]/.test(s[pos])) break;
              const ts = pos;
              while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
              const tok = s.slice(ts, pos);
              let isTy = isKeywordOrTypeWordR14(tok) || tok.startsWith('hex_s_');
              if (sawStruct) { isTy = true; sawStruct = false; }
              else if (tok === 'struct' || tok === 'union' || tok === 'enum') { sawStruct = true; }
              if (!isTy) { pos = ts; break; }
              typeEnd = pos;
              tokCnt++;
            }
            if (tokCnt > 0 && typeEnd < s.length) {
              const baseT = s.slice(0, typeEnd).trim();
              const rest = s.slice(typeEnd).trim();
              if (rest) {
                const hasSV = hadAlignasR15 || /\b(?:static|volatile)\b/.test(baseT);
                const baseConst = isConstQualifiedR14(baseT);
                for (const rawItem of splitTop(rest, ',')) {
                  let item = rawItem.trim();
                  if (!item) continue;
                  let depth = 0;
                  for (let k = 0; k < item.length; k++) {
                    const ch = item[k];
                    if (ch === '(' || ch === '[' || ch === '{') depth++;
                    else if (ch === ')' || ch === ']' || ch === '}') depth--;
                    else if (ch === '=' && depth === 0) { item = item.slice(0, k).trim(); break; }
                  }
                  let stars = 0, q = 0;
                  while (q < item.length) {
                    while (q < item.length && /\s/.test(item[q])) q++;
                    if (q < item.length && item[q] === '*') { stars++; q++; continue; }
                    if (item.slice(q).startsWith('const') && (q + 5 === item.length || !/[A-Za-z0-9_]/.test(item[q + 5]))) { q += 5; continue; }
                    break;
                  }
                  if (q >= item.length || !/[A-Za-z_]/.test(item[q])) continue;
                  const ns = q;
                  while (q < item.length && /[A-Za-z0-9_]/.test(item[q])) q++;
                  const name = item.slice(ns, q);
                  while (q < item.length && /\s/.test(item[q])) q++;
                  const isArr = q < item.length && item[q] === '[';
                  const fullT = stars > 0 ? `${baseT} ${'*'.repeat(stars)}` : baseT;
                  addVar(name, fullT, isArr, hasSV, baseConst);
                }
              }
            }
          }
        }
      }

      return { sigNow, rTypes, rArrTypes, rFloats, rParams, rConst, rStaticVolatile, rAmbiguous, rAddrTaken, rPtrArr, rHasGotoOrLabel };
    };

    // Round 18 Component 2: Shared binary multiplication `*` disambiguator (1:1 with C++ is_pure_int_expr_r14_post)
    const isBinaryMulStarR18 = (s, i) => {
      let nx = i + 1;
      while (nx < s.length && /\s/.test(s[nx])) nx++;
      if (nx >= s.length || s[nx] === ')' || s[nx] === '*' || s[nx] === ',' || s[nx] === ';' || s[nx] === '=') {
        return false;
      }
      let pv = i;
      while (pv > 0 && /\s/.test(s[pv - 1])) pv--;
      if (pv === 0) return false;
      const pc = s[pv - 1];
      if (pc === ']') return true;
      if (pc === ')') {
        let md = 0, mp = -1;
        for (let bk = pv - 1; bk >= 0; bk--) {
          if (s[bk] === ')') md++;
          else if (s[bk] === '(') { md--; if (md === 0) { mp = bk; break; } }
        }
        if (mp < 0) return false;
        const ins = s.slice(mp + 1, pv - 1).trim();
        if (!ins) return false;
        let allTypeToks = true, ti = 0;
        while (ti < ins.length) {
          while (ti < ins.length && /\s/.test(ins[ti])) ti++;
          if (ti >= ins.length) break;
          if (ins[ti] === '*') { ti++; continue; }
          if (!/[A-Za-z_]/.test(ins[ti])) { allTypeToks = false; break; }
          const ts = ti;
          while (ti < ins.length && /[A-Za-z0-9_]/.test(ins[ti])) ti++;
          const tk = ins.slice(ts, ti);
          if (!isKeywordOrTypeWordR14(tk) && !tk.startsWith('hex_s_')) {
            allTypeToks = false;
            break;
          }
        }
        return !allTypeToks;
      }
      if (/[A-Za-z0-9_]/.test(pc)) {
        let ts = pv;
        while (ts > 0 && /[A-Za-z0-9_]/.test(s[ts - 1])) ts--;
        const tk = s.slice(ts, pv);
        if (!/[0-9]/.test(tk[0]) && (isKeywordOrTypeWordR14(tk) || tk.startsWith('hex_s_'))) {
          return false;
        }
        return true;
      }
      return false;
    };

    // Round 14 Pass C: Strip redundant `(size_t)` casts on known `size_t` library call arguments
    const stripRedundantSizeTCallArgsPost = () => {
      const SIZE_T_ARG_POS = new Map([
        ['malloc', [0]],
        ['__builtin_alloca', [0]],
        ['calloc', [0, 1]],
        ['realloc', [1]],
        ['memcpy', [2]],
        ['memmove', [2]],
        ['memset', [2]],
        ['memcmp', [2]],
        ['strncpy', [2]],
        ['strncmp', [2]],
        ['write', [2]],
        ['read', [2]],
        ['snprintf', [1]],
        ['vsnprintf', [1]],
        ['fread', [1, 2]],
        ['fwrite', [1, 2]],
        ['mmap', [1]],
        ['munmap', [1]],
      ]);
      const { rTypes, rArrTypes, rFloats, rAmbiguous, rPtrArr } = collectR14StatePost();
      const isU128Name = (t) => /^(?:uint128|uint128_t|__uint128_t|__int128|int128|unsigned\s+__int128|_OWORD)$/.test(stripQualPrefixR14(t));
      const isPureIntInner = (inner) => {
        const s = inner.trim();
        if (!s) return false;
        let i = 0;
        while (i < s.length) {
          const ch = s[i];
          if (/\s/.test(ch)) { i++; continue; }
          if (ch === '"' || ch === "'" || ch === '.' || ch === '&') return false;
          if (ch === '*') { if (!isBinaryMulStarR18(s, i)) return false; i++; continue; }
          if (ch === '-' && i + 1 < s.length && s[i + 1] === '>') return false;
          if (ch === ')') {
            let q = i + 1;
            while (q < s.length && /\s/.test(s[q])) q++;
            if (q < s.length && s[q] === '(') return false;
          }
          if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1]))) {
            const isHex = i + 1 < s.length && ch === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X');
            while (i < s.length && (/[A-Za-z0-9_]/.test(s[i]) || s[i] === '.')) {
              if (s[i] === '.') return false;
              if (!isHex && (s[i] === 'e' || s[i] === 'E' || s[i] === 'f' || s[i] === 'F')) return false;
              if (isHex && (s[i] === 'p' || s[i] === 'P')) return false;
              i++;
            }
            continue;
          }
          if (/[A-Za-z_]/.test(ch)) {
            const st = i;
            while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) i++;
            const tok = s.slice(st, i);
            if (tok === 'uint128' || tok === 'uint128_t' || tok === '__uint128_t' || tok === '__int128' ||
                tok === 'int128' || tok === 'float' || tok === 'double' || tok === 'NULL') {
              return false;
            }
            if (rFloats.has(tok)) return false;
            let q = i;
            while (q < s.length && /\s/.test(s[q])) q++;
            if (q < s.length && s[q] === '(') {
              if (tok !== 'sizeof') return false;
              const scp = matchParen(s, q);
              if (scp < 0) return false;
              i = scp + 1;
              continue;
            }
            if (!isKeywordOrTypeWordR14(tok)) {
              if (rPtrArr.has(tok) || rArrTypes.has(tok) || rAmbiguous.has(tok)) return false;
              const vt = rTypes.get(tok) ?? '';
              if (!vt || vt.includes('*') || vt.includes('[') || vt === '__ptr_or_arr__' ||
                  FLOAT_TYPES.has(stripQualPrefixR14(vt)) || isU128Name(vt)) {
                return false;
              }
            }
            continue;
          }
          i++;
        }
        return true;
      };
      const isKnownIntIdent = (id) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id) || isKeywordOrTypeWordR14(id)) return false;
        if (rFloats.has(id) || rArrTypes.has(id) || rAmbiguous.has(id)) return false;
        const vt = rTypes.get(id) ?? '';
        if (!vt || vt.includes('*') || vt.includes('[')) return false;
        const qvt = stripQualPrefixR14(vt);
        if (FLOAT_TYPES.has(qvt) || isU128Name(qvt)) return false;
        const ii = intInfo(qvt);
        if (ii && ii.w <= 64) return true;
        return /^(?:bool|_Bool|char|short|long|unsigned\s+(?:char|short|int|long(?:\s+long)?)|signed\s+(?:char|short|int|long(?:\s+long)?)|long\s+long|ssize_t|ptrdiff_t)$/.test(qvt);
      };

      const rewriteStr = (s) => {
        let out = '', copied = 0, i = 0;
        while (i < s.length) {
          if (s[i] === '"' || s[i] === "'") {
            const qch = s[i++];
            while (i < s.length) {
              if (s[i] === '\\') { i += 2; continue; }
              if (s[i] === qch) { i++; break; }
              i++;
            }
            continue;
          }
          if (/[A-Za-z_]/.test(s[i])) {
            const st = i;
            while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) i++;
            const fn = s.slice(st, i);
            if (!isKeywordOrTypeWordR14(fn) && SIZE_T_ARG_POS.has(fn)) {
              let b = st;
              while (b > 0 && /\s/.test(s[b - 1])) b--;
              const isMember = (b > 0 && s[b - 1] === '.') || (b >= 2 && s.slice(b - 2, b) === '->');
              if (!isMember) {
                let q = i;
                while (q < s.length && /\s/.test(s[q])) q++;
                if (q < s.length && s[q] === '(') {
                  const cp = matchParen(s, q);
                  if (cp > q) {
                    const positions = SIZE_T_ARG_POS.get(fn);
                    const rawArgs = splitTop(s.slice(q + 1, cp), ',');
                    let argsChanged = false;
                    const newArgs = rawArgs.map((rawArg, ai) => {
                      const rewrittenArg = rewriteStr(rawArg);
                      if (rewrittenArg !== rawArg) argsChanged = true;
                      if (!positions.includes(ai)) return rewrittenArg;
                      const arg = rewrittenArg.trim();
                      if (!arg.startsWith('(')) return rewrittenArg;
                      const cCp = matchParen(arg, 0);
                      if (cCp <= 1 || arg.slice(1, cCp).trim() !== 'size_t') return rewrittenArg;
                      const rest = arg.slice(cCp + 1).trim();
                      if (!rest) return rewrittenArg;
                      let rep = '';
                      if (rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1) {
                        const inner = rest.slice(1, -1).trim();
                        if (inner && splitTop(inner, ',').length === 1 && isPureIntInner(inner)) {
                          rep = inner;
                        }
                      } else if (parseNonnegU64LitR14(rest) !== null || isKnownIntIdent(rest) ||
                                 (/^strlen\s*\(/.test(rest) && matchParen(rest, rest.indexOf('(')) === rest.length - 1)) {
                        rep = rest;
                      }
                      if (!rep) return rewrittenArg;
                      argsChanged = true;
                      return (ai > 0 ? ' ' : '') + rep;
                    });
                    if (argsChanged) {
                      out += s.slice(copied, q + 1) + newArgs.join(',') + ')';
                      copied = cp + 1;
                    }
                    i = cp + 1;
                    continue;
                  }
                }
              }
            }
            continue;
          }
          i++;
        }
        return copied === 0 ? s : out + s.slice(copied);
      };

      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || !r.code.includes('size_t')) continue;
        const next = rewriteStr(r.code);
        if (next !== r.code) r.code = next;
      }
    };

    // Round 14 Pass D: Strip redundant `(uint32_t)`/`(uint32)` on `uint64` ring/low-32 locals
    const isStrict32BitIntTypeR17 = (rawTy) =>
      /^(?:int|signed\s+int|unsigned\s+int|int32_t|uint32_t|int32|uint32)$/.test(stripQualPrefixR14(rawTy ?? ''));

    const isU128NameR17 = (t) =>
      /^(?:uint128|uint128_t|__uint128_t|__int128|int128|unsigned\s+__int128|_OWORD)$/.test(stripQualPrefixR14(t));

    const isPureIntExprR17 = (expr, rTypes, rArrTypes, rFloats, rPtrArr, rAmbiguous) => {
      const s = expr.trim();
      if (!s) return false;
      let i = 0;
      while (i < s.length) {
        const ch = s[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === '"' || ch === "'" || ch === '.' || ch === '&') return false;
        if (ch === '*') { if (!isBinaryMulStarR18(s, i)) return false; i++; continue; }
        if (ch === '-' && i + 1 < s.length && s[i + 1] === '>') return false;
        if (ch === ')') {
          let q = i + 1;
          while (q < s.length && /\s/.test(s[q])) q++;
          if (q < s.length && s[q] === '(') return false;
        }
        if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1]))) {
          const isHex = i + 1 < s.length && ch === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X');
          while (i < s.length && (/[A-Za-z0-9_]/.test(s[i]) || s[i] === '.')) {
            if (s[i] === '.') return false;
            if (!isHex && (s[i] === 'e' || s[i] === 'E' || s[i] === 'f' || s[i] === 'F')) return false;
            if (isHex && (s[i] === 'p' || s[i] === 'P')) return false;
            i++;
          }
          continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
          const st = i;
          while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) i++;
          const tok = s.slice(st, i);
          if (tok === 'uint128' || tok === 'uint128_t' || tok === '__uint128_t' || tok === '__int128' ||
              tok === 'int128' || tok === 'float' || tok === 'double' || tok === 'NULL') {
            return false;
          }
          if (rFloats.has(tok)) return false;
          let q = i;
          while (q < s.length && /\s/.test(s[q])) q++;
          if (q < s.length && s[q] === '(') {
            if (tok !== 'sizeof') return false;
            const scp = matchParen(s, q);
            if (scp < 0) return false;
            i = scp + 1;
            continue;
          }
          if (!isKeywordOrTypeWordR14(tok)) {
            if (rPtrArr.has(tok) || rArrTypes.has(tok) || rAmbiguous.has(tok)) return false;
            const vt = rTypes.get(tok) ?? '';
            if (!vt || vt.includes('*') || vt.includes('[') || vt === '__ptr_or_arr__' ||
                FLOAT_TYPES.has(stripQualPrefixR14(vt)) || isU128NameR17(vt)) {
              return false;
            }
          }
          continue;
        }
        i++;
      }
      return true;
    };

    const parseAddSubAssignR17 = (stmt) => {
      const c = stmt.trim();
      if (c.length < 5 || !c.endsWith(';')) return null;
      let opPos = -1;
      for (let k = 0, dp = 0; k + 2 < c.length; k++) {
        const ch = c[k];
        if (ch === '"' || ch === "'") {
          const q = ch; k++;
          while (k < c.length && c[k] !== q) { if (c[k] === '\\' && k + 1 < c.length) k++; k++; }
          continue;
        }
        if (ch === '(' || ch === '[') dp++;
        else if ((ch === ')' || ch === ']') && dp > 0) dp--;
        else if (dp === 0 && (ch === '+' || ch === '-') && c[k + 1] === '=' && c[k + 2] !== '=') {
          opPos = k;
          break;
        }
      }
      if (opPos <= 0) return null;
      const lhs = c.slice(0, opPos).trim();
      const rhs = c.slice(opPos + 2, -1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs) || !rhs) return null;
      return { lhs, rhs };
    };

    const isPureNoTrapIntExprR17 = (expr, rTypes, rArrTypes, rFloats, rPtrArr, rAmbiguous) => {
      if (!isPureIntExprR17(expr, rTypes, rArrTypes, rFloats, rPtrArr, rAmbiguous)) return false;
      const s = expr.trim();
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if ('/%*[]&.=,'.includes(ch)) return false;
        if (i + 1 < s.length && ((ch === '+' && s[i + 1] === '+') ||
            (ch === '-' && s[i + 1] === '-') || (ch === '-' && s[i + 1] === '>'))) {
          return false;
        }
        if (/[A-Za-z_]/.test(ch)) {
          const st = i;
          while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) i++;
          const id = s.slice(st, i);
          let q = i;
          while (q < s.length && /\s/.test(s[q])) q++;
          if (q < s.length && s[q] === '(' && id !== 'sizeof') return false;
          i--;
        }
      }
      return true;
    };

    // Component 5: Eliminate dead pure `v = (uint32_t|int32_t)(expr);` local assignments.
    const stripDeadU32AssignPost = () => {
      if (overBudget()) return;
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        const c = r.code.trim();
        if (LABEL_RE.test(c) || /^(?:goto|switch|case|default)\b/.test(c)) return;
      }

      const { rTypes, rArrTypes, rFloats, rParams, rStaticVolatile, rAmbiguous, rAddrTaken, rPtrArr } = collectR14StatePost();
      const localDeclNames = new Set();
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || (r.kind !== 'decl' && !declRecs.has(r))) continue;
        const md = parseMultiDeclR15Post(r.code);
        if (md) {
          for (const it of md.items) localDeclNames.add(it.name);
        } else {
          const pd = parseDecl(r.code);
          if (pd && pd.name) localDeclNames.add(pd.name);
        }
      }

      const prevIsBraceless = (idx) => {
        for (let pb = idx - 1; pb >= 0; pb--) {
          const pr = body[pb];
          if (pr.removed || pr.blank) continue;
          const pc = pr.code.trim();
          return BRACELESS_HEAD_RE.test(pc) || /^do\s*$/.test(pc) ||
            /^(?:case\b|default\s*:)/.test(pc) || LABEL_RE.test(pc);
        }
        return false;
      };

      const isLoopHeadLine = (idx) => {
        const c = body[idx].code.trim();
        if (/^(?:for|while|do)\b/.test(c)) return true;
        if (c === '{') {
          for (let pb = idx - 1; pb >= 0; pb--) {
            const pr = body[pb];
            if (pr.removed || pr.blank) continue;
            return /^(?:for|while|do)\b/.test(pr.code.trim());
          }
        }
        return false;
      };

      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || r.kind === 'decl') continue;
        const ap = parseAssign(r.code.trim());
        if (!ap || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ap.lhs)) continue;
        const v = ap.lhs;
        if (!localDeclNames.has(v) || rParams.has(v) || rStaticVolatile.has(v) ||
            rAddrTaken.has(v) || rAmbiguous.has(v) || rPtrArr.has(v) || rFloats.has(v) ||
            v.startsWith('global_') || v.startsWith('g_')) {
          continue;
        }
        const rhs = ap.rhs.trim();
        if (rhs.length < 8 || rhs[0] !== '(') continue;
        const cp = matchParen(rhs, 0);
        if (cp <= 1 || cp + 1 >= rhs.length) continue;
        const cty = rhs.slice(1, cp).trim();
        if (cty !== 'uint32_t' && cty !== 'uint32' && cty !== 'int32_t' && cty !== 'int32') continue;
        const rest = rhs.slice(cp + 1).trim();
        if (!rest) continue;
        let inner = '';
        if (rest[0] === '(' && matchParen(rest, 0) === rest.length - 1) {
          inner = rest.slice(1, -1).trim();
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest) || parseNonnegU64LitR14(rest) !== null) {
          inner = rest;
        } else {
          continue;
        }
        if (!inner || !isPureNoTrapIntExprR17(inner, rTypes, rArrTypes, rFloats, rPtrArr, rAmbiguous)) continue;
        if (prevIsBraceless(bi)) continue;

        const kMaxEncDepth = 64;
        const encIsLoop = [];
        let encOverflow = false;
        let encD = 0;
        let minEncD = 0;
        for (let pbi = bi - 1; pbi >= 0; pbi--) {
          const pr = body[pbi];
          if (pr.removed || pr.blank) continue;
          const ps = pr.code;
          let netOpen = 0;
          for (let k = 0; k < ps.length; k++) {
            const ch = ps[k];
            if (ch === '"' || ch === "'") {
              const q = ch; k++;
              while (k < ps.length && ps[k] !== q) { if (ps[k] === '\\' && k + 1 < ps.length) k++; k++; }
              continue;
            }
            if (ch === '{') netOpen++;
            else if (ch === '}') netOpen--;
          }
          encD -= netOpen;
          while (encD < minEncD) {
            minEncD--;
            if (encIsLoop.length >= kMaxEncDepth) { encOverflow = true; break; }
            encIsLoop.push(isLoopHeadLine(pbi));
          }
          if (encOverflow) break;
        }
        if (encOverflow) continue;
        const inAnyLoop = encIsLoop.some(Boolean);
        const directInLoop = encIsLoop.length > 0 && encIsLoop[0];

        const nextLiveIdx = (from) => {
          for (let k = from; k < body.length; k++) {
            if (!body[k].removed && !body[k].blank && body[k].code.trim()) return k;
          }
          return body.length;
        };

        const isKilledFrom = (startJ, encIdx, curInAnyLoop, allowLoopBreak) => {
          let d = 0;
          let killedDepth = -1;
          let dead = false;
          let aborted = false;
          let needPostLoopCheck = false;
          let postLoopStart = body.length;

          for (let j = startJ; j < body.length; j++) {
            const rj = body[j];
            if (rj.removed || rj.blank) continue;
            const c = rj.code.trim();
            if (!c) continue;

            let scanPos = 0;
            let exitedNonloopIf = false;
            while (scanPos < c.length && (/\s/.test(c[scanPos]) || c[scanPos] === '}')) {
              if (c[scanPos] === '}') {
                d--;
                if (d < 0) {
                  if (encIdx < encIsLoop.length && !encIsLoop[encIdx]) {
                    encIdx++;
                    d = 0;
                    killedDepth = -1;
                    exitedNonloopIf = true;
                  } else {
                    aborted = true;
                    break;
                  }
                }
                if (killedDepth !== -1 && d < killedDepth) killedDepth = -1;
              }
              scanPos++;
            }
            if (aborted) break;

            let cRem = c.slice(scanPos).trim();
            if (exitedNonloopIf) {
              if (!cRem) {
                const nxt = nextLiveIdx(j + 1);
                if (nxt < body.length && /^else\b/.test(body[nxt].code.trim())) {
                  j = nxt;
                  cRem = body[j].code.trim();
                }
              }
              while (/^else\b/.test(cRem)) {
                if (!cRem.includes('{')) { aborted = true; break; }
                let ed = 0;
                let closedElse = false;
                let ej = j;
                let ec = cRem;
                for (; ej < body.length; ej++) {
                  if (ej > j) {
                    if (body[ej].removed || body[ej].blank) continue;
                    ec = body[ej].code.trim();
                  }
                  for (let k = 0; k < ec.length; k++) {
                    const ch = ec[k];
                    if (ch === '"' || ch === "'") {
                      const q = ch; k++;
                      while (k < ec.length && ec[k] !== q) { if (ec[k] === '\\' && k + 1 < ec.length) k++; k++; }
                      continue;
                    }
                    if (ch === '{') { ed++; if (ed > kMaxEncDepth) { aborted = true; break; } }
                    else if (ch === '}') {
                      ed--;
                      if (ed === 0) {
                        closedElse = true;
                        cRem = ec.slice(k + 1).trim();
                        break;
                      }
                    }
                  }
                  if (aborted || closedElse) break;
                }
                if (aborted || !closedElse) { aborted = true; break; }
                j = ej;
                if (!cRem) {
                  const nxt = nextLiveIdx(j + 1);
                  if (nxt < body.length && /^else\b/.test(body[nxt].code.trim())) {
                    j = nxt;
                    cRem = body[j].code.trim();
                    continue;
                  }
                  break;
                }
              }
              if (aborted) break;
              if (!cRem) continue;
            }

            if (/^(?:switch|goto|continue)\b/.test(cRem) || LABEL_RE.test(cRem)) {
              aborted = true;
              break;
            }

            // (3b) Unconditional entry into `while ( 1 ) {` or `do {` at d == 0
            if (d === 0 && /^(?:while|do)\b/.test(cRem)) {
              let isUncondLoop = false;
              if (/^do\b/.test(cRem) && cRem.slice(2).trim() === '{') {
                isUncondLoop = true;
              } else if (/^while\b/.test(cRem)) {
                const lp = cRem.indexOf('(');
                const rp = lp >= 0 ? matchParen(cRem, lp) : -1;
                if (lp >= 0 && rp > lp && cRem.slice(rp + 1).trim() === '{') {
                  const wcond = cRem.slice(lp + 1, rp).trim();
                  if (wcond === '1' || wcond === 'true') isUncondLoop = true;
                }
              }
              if (isUncondLoop) {
                const nxt = nextLiveIdx(j + 1);
                if (nxt < body.length && body[nxt].kind !== 'decl') {
                  const nap = parseAssign(body[nxt].code.trim());
                  if (nap && nap.lhs === v && countIdent(nap.rhs, v) === 0) {
                    dead = true;
                    break;
                  }
                }
              }
              aborted = true;
              break;
            }
            if (/^(?:for|while|do)\b/.test(cRem)) {
              aborted = true;
              break;
            }

            // (3c) `if ( cond ) break;` at d == 0 inside directly-enclosing loop
            if (d === 0 && allowLoopBreak &&
                /^if\b/.test(cRem) && countIdent(cRem, v) === 0) {
              const lp = cRem.indexOf('(');
              const rp = lp >= 0 ? matchParen(cRem, lp) : -1;
              if (lp >= 0 && rp > lp) {
                const afterIf = cRem.slice(rp + 1).trim();
                let breakEndJ = j;
                let isIfBreak = false;
                if (afterIf === 'break;') {
                  isIfBreak = true;
                } else if (!afterIf) {
                  const nxt = nextLiveIdx(j + 1);
                  if (nxt < body.length && body[nxt].code.trim() === 'break;') {
                    isIfBreak = true;
                    breakEndJ = nxt;
                  }
                } else if (afterIf === '{') {
                  const nxt1 = nextLiveIdx(j + 1);
                  const nxt2 = nxt1 < body.length ? nextLiveIdx(nxt1 + 1) : body.length;
                  if (nxt1 < body.length && nxt2 < body.length &&
                      body[nxt1].code.trim() === 'break;' && body[nxt2].code.trim() === '}') {
                    isIfBreak = true;
                    breakEndJ = nxt2;
                  }
                }
                if (isIfBreak) {
                  const aft = nextLiveIdx(breakEndJ + 1);
                  if (aft < body.length && /^else\b/.test(body[aft].code.trim())) {
                    aborted = true;
                    break;
                  }
                  let ld = 0;
                  let loopCloseJ = body.length;
                  let loopCloseK = 0;
                  for (let lj = breakEndJ + 1; lj < body.length; lj++) {
                    if (body[lj].removed || body[lj].blank) continue;
                    const lc = body[lj].code.trim();
                    for (let lk = 0; lk < lc.length; lk++) {
                      const ch = lc[lk];
                      if (ch === '"' || ch === "'") {
                        const q = ch; lk++;
                        while (lk < lc.length && lc[lk] !== q) { if (lc[lk] === '\\' && lk + 1 < lc.length) lk++; lk++; }
                        continue;
                      }
                      if (ch === '{') ld++;
                      else if (ch === '}') {
                        ld--;
                        if (ld < 0) { loopCloseJ = lj; loopCloseK = lk; break; }
                      }
                    }
                    if (loopCloseJ < body.length) break;
                  }
                  if (loopCloseJ < body.length) {
                    const lcLine = body[loopCloseJ].code.trim();
                    const afterClose = lcLine.slice(loopCloseK + 1).trim();
                    const tailOk = !afterClose ||
                      (/^while\b/.test(afterClose) && afterClose.endsWith(';') &&
                       !afterClose.includes('{') && !afterClose.includes('}'));
                    if (!tailOk || countIdent(lcLine, v) > 0) { aborted = true; break; }
                    if (needPostLoopCheck && postLoopStart !== loopCloseJ + 1) { aborted = true; break; }
                    needPostLoopCheck = true;
                    postLoopStart = loopCloseJ + 1;
                    j = breakEndJ;
                    continue;
                  }
                  aborted = true;
                  break;
                }
              }
            }
            if (countIdent(cRem, 'break') > 0 || countIdent(cRem, 'continue') > 0 || countIdent(cRem, 'goto') > 0) {
              aborted = true;
              break;
            }

            if (cRem) {
              if (d === 0) {
                if (rj.kind !== 'decl' && !prevIsBraceless(j)) {
                  const ap2 = parseAssign(cRem);
                  if (ap2 && ap2.lhs === v && countIdent(ap2.rhs, v) === 0) {
                    dead = true;
                    break;
                  }
                  if (/^return\b/.test(cRem) && cRem.endsWith(';')) {
                    const retE = cRem.slice(6, -1).trim();
                    if (countIdent(retE, v) === 0) {
                      dead = true;
                      break;
                    }
                  }
                }
                if (countIdent(cRem, v) > 0) {
                  aborted = true;
                  break;
                }
              } else if (killedDepth === -1) {
                let isNestedKill = false;
                if (rj.kind !== 'decl' && !prevIsBraceless(j)) {
                  const ap2 = parseAssign(cRem);
                  if (ap2 && ap2.lhs === v && countIdent(ap2.rhs, v) === 0) {
                    killedDepth = d;
                    isNestedKill = true;
                  }
                }
                if (!isNestedKill && countIdent(cRem, v) > 0) {
                  aborted = true;
                  break;
                }
              }
            }

            for (let k = 0; k < cRem.length; k++) {
              const ch = cRem[k];
              if (ch === '"' || ch === "'") {
                const q = ch; k++;
                while (k < cRem.length && cRem[k] !== q) { if (cRem[k] === '\\' && k + 1 < cRem.length) k++; k++; }
                continue;
              }
              if (ch === '{') {
                d++;
                if (d > kMaxEncDepth) { aborted = true; break; }
              } else if (ch === '}') {
                d--;
                if (d < 0) { aborted = true; break; }
                if (killedDepth !== -1 && d < killedDepth) killedDepth = -1;
              }
            }
            if (aborted) break;
          }

          if (aborted) return false;
          if (!dead) {
            if (curInAnyLoop || d !== 0) return false;
          }
          if (needPostLoopCheck) {
            let outerInLoop = false;
            for (let ei = encIdx + 1; ei < encIsLoop.length; ei++) {
              if (encIsLoop[ei]) { outerInLoop = true; break; }
            }
            return isKilledFrom(postLoopStart, encIdx + 1, outerInLoop, false);
          }
          return true;
        };

        if (isKilledFrom(bi + 1, 0, inAnyLoop, directInLoop)) {
          r.removed = true;
        }
      }
    };

    const stripRingLow32U32AssignPost = () => {
      const { sigNow, rTypes, rArrTypes, rFloats, rParams, rStaticVolatile, rAmbiguous, rAddrTaken, rPtrArr } = collectR14StatePost();
      const retIs32BitInt = isStrict32BitIntTypeR17(sigNow?.ret ?? '');
      const isU64Local = (v) => {
        if (!v || rParams.has(v) || rStaticVolatile.has(v) || rAmbiguous.has(v) || rAddrTaken.has(v) || rArrTypes.has(v)) return false;
        if (v.startsWith('global_') || v.startsWith('g_')) return false;
        const vt = stripQualPrefixR14(rTypes.get(v) ?? '');
        return vt === 'uint64' || vt === 'uint64_t';
      };
      const allMentionsAre32Cast = (codeStr, v) => {
        let pos = 0;
        while (pos < codeStr.length) {
          if (codeStr[pos] === '"' || codeStr[pos] === "'") {
            const qch = codeStr[pos++];
            while (pos < codeStr.length) {
              if (codeStr[pos] === '\\') { pos += 2; continue; }
              if (codeStr[pos] === qch) { pos++; break; }
              pos++;
            }
            continue;
          }
          if (/[A-Za-z_]/.test(codeStr[pos])) {
            const st = pos;
            while (pos < codeStr.length && /[A-Za-z0-9_]/.test(codeStr[pos])) pos++;
            if (codeStr.slice(st, pos) === v) {
              let aft = pos;
              while (aft < codeStr.length && /\s/.test(codeStr[aft])) aft++;
              if (aft < codeStr.length && (
                codeStr[aft] === '[' || codeStr[aft] === '(' || codeStr[aft] === '.' ||
                codeStr.slice(aft, aft + 2) === '->' || codeStr.slice(aft, aft + 2) === '++' || codeStr.slice(aft, aft + 2) === '--'
              )) {
                return false;
              }
              let bef = st;
              while (bef > 0 && /\s/.test(codeStr[bef - 1])) bef--;
              if (bef <= 0 || codeStr[bef - 1] !== ')') return false;
              const lp = matchParenBackward(codeStr, bef - 1);
              if (lp < 0) return false;
              let q = lp;
              while (q > 0 && /\s/.test(codeStr[q - 1])) q--;
              if (q > 0 && /[A-Za-z0-9_*]/.test(codeStr[q - 1])) return false;
              const cty = codeStr.slice(lp + 1, bef - 1).trim();
              if (cty !== 'uint32_t' && cty !== 'uint32' && cty !== 'int32_t' && cty !== 'int32') return false;
            }
            continue;
          }
          pos++;
        }
        return true;
      };
      const hasDisallowedMod32Ops = (s) => {
        let p = 0;
        while (p < s.length) {
          if (s[p] === '"' || s[p] === "'") {
            const qch = s[p++];
            while (p < s.length) {
              if (s[p] === '\\') { p += 2; continue; }
              if (s[p] === qch) { p++; break; }
              p++;
            }
            continue;
          }
          const ch = s[p];
          if (ch === '/' || ch === '%' || ch === '<' || ch === '>' || ch === '!' || ch === '?' || ch === ':' || ch === ',') return true;
          if (ch === '=' && p + 1 < s.length && s[p + 1] === '=') return true;
          if (ch === '&' && p + 1 < s.length && s[p + 1] === '&') return true;
          if (ch === '|' && p + 1 < s.length && s[p + 1] === '|') return true;
          if (/[A-Za-z_]/.test(ch)) {
            let ep = p + 1;
            while (ep < s.length && /[A-Za-z0-9_]/.test(s[ep])) ep++;
            let qp = ep;
            while (qp < s.length && /\s/.test(s[qp])) qp++;
            if (qp < s.length && s[qp] === '(') return true;
            p = ep;
            continue;
          }
          p++;
        }
        return false;
      };
      const isStrictMod32SinkRhs = (expr) => {
        if (!isPureIntExprR17(expr, rTypes, rArrTypes, rFloats, rPtrArr, rAmbiguous)) return false;
        if (hasDisallowedMod32Ops(expr)) return false;
        const s = expr.trim();
        for (let k = 0; k < s.length; k++) {
          const ch = s[k];
          if (ch === '[' || ch === ']' || ch === '.' || ch === '=') return false;
          if (k + 1 < s.length && ((ch === '+' && s[k + 1] === '+') || (ch === '-' && s[k + 1] === '-'))) return false;
          if (/[A-Za-z_]/.test(ch)) {
            const st = k;
            while (k < s.length && /[A-Za-z0-9_]/.test(s[k])) k++;
            const id = s.slice(st, k);
            if (id === 'uint64_t' || id === 'int64_t' || id === 'uint64' || id === 'int64' ||
                id === 'size_t' || id === 'uintptr_t' || id === 'intptr_t' || id === 'long' ||
                id === 'bool' || id === '_Bool' || id === 'BOOL' || id === 'float' || id === 'double') {
              return false;
            }
            k--;
          }
        }
        return true;
      };

      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank || r.kind === 'decl') continue;
        const s = r.code.trim();
        if (!s.endsWith(';')) continue;
        const am = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*\(\s*(?:uint32_t|uint32)\s*\)\s*(\(.*)$/.exec(s);
        if (!am) continue;
        const v = am[1];
        if (!isU64Local(v)) continue;
        const afterCast = am[2];
        const cp = matchParen(afterCast, 0);
        if (cp <= 0 || afterCast.slice(cp + 1).trim() !== ';') continue;
        const expr = afterCast.slice(1, cp).trim();
        if (!expr || /ULL|LL|<</.test(expr)) continue;
        if (!isSafe32BitRhsExprR13Post(expr, rTypes, rArrTypes, rAmbiguous, rFloats)) continue;

        let closed = false;
        for (let j = i + 1; j < body.length; j++) {
          const rj = body[j];
          if (rj.removed || rj.blank) continue;
          if (rj.kind === 'decl') {
            if (countIdent(rj.code, v) > 0) {
              const dChk = parseDecl(rj.code);
              if (dChk && dChk.name === v) break;
              if (!allMentionsAre32Cast(rj.code, v)) break;
            }
            continue;
          }
          if (rj.indent !== r.indent) break;
          const c = rj.code.trim();
          if (/^(?:if|else|for|while|do|switch|case|default|goto)\b/.test(c) || c.startsWith('{') || c.startsWith('}') || LABEL_RE.test(c)) {
            break;
          }
          if (c === 'return;') {
            closed = true;
            break;
          }
          const rm = /^return\s+(.+);$/.exec(c);
          if (rm) {
            const retExpr = rm[1].trim();
            if (countIdent(retExpr, v) === 0 ||
                (retIs32BitInt && (stripAllOuterParensR14(retExpr) === v || isStrictMod32SinkRhs(retExpr))) ||
                allMentionsAre32Cast(retExpr, v)) {
              closed = true;
            }
            break;
          }
          const storeM = /^\*\s*\(\s*(?:uint32_t|uint32|int32_t|int32)\s*\*\s*\)\s*(.+?)\s*=\s*(.+);$/.exec(c);
          if (storeM && countIdent(storeM[1], v) === 0 && stripAllOuterParensR14(storeM[2]) === v) {
            continue;
          }
          const ap = parseAssign(c);
          if (ap && ap.lhs === v) {
            if (countIdent(ap.rhs, v) === 0) {
              closed = true;
              break;
            }
            const rhs2 = ap.rhs.trim();
            const cm2 = /^\(\s*(?:uint32_t|uint32)\s*\)\s*(\(.*)$/.exec(rhs2);
            if (cm2) {
              const cp2 = matchParen(cm2[1], 0);
              if (cp2 > 0 && cp2 === cm2[1].length - 1) {
                const mod32Rhs = cm2[1].slice(1, cp2).trim();
                if (mod32Rhs && !hasDisallowedMod32Ops(mod32Rhs)) continue;
              }
            }
            break;
          }
          if (ap && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ap.lhs) && ap.lhs !== v &&
              !rAmbiguous.has(ap.lhs) && !rPtrArr.has(ap.lhs) && !rFloats.has(ap.lhs) &&
              isStrict32BitIntTypeR17(rTypes.get(ap.lhs))) {
            if (stripAllOuterParensR14(ap.rhs) === v || isStrictMod32SinkRhs(ap.rhs)) continue;
          }
          const asa = parseAddSubAssignR17(c);
          if (asa && asa.lhs !== v &&
              !rAmbiguous.has(asa.lhs) && !rPtrArr.has(asa.lhs) && !rFloats.has(asa.lhs) &&
              isStrict32BitIntTypeR17(rTypes.get(asa.lhs))) {
            if (stripAllOuterParensR14(asa.rhs) === v || isStrictMod32SinkRhs(asa.rhs)) continue;
          }
          if (countIdent(c, v) > 0 && !allMentionsAre32Cast(c, v)) break;
        }
        if (closed) {
          r.code = `${v} = ${expr};`;
        }
      }
    };

    const parseMultiDeclR15Post = (rawCode) => {
      let cmtPos = -1;
      for (let i = 0; i + 1 < rawCode.length; i++) {
        const ch = rawCode[i];
        if (ch === '"' || ch === "'") {
          i++;
          while (i < rawCode.length) {
            if (rawCode[i] === '\\') { i += 2; continue; }
            if (rawCode[i] === ch) break;
            i++;
          }
          continue;
        }
        if (ch === '/' && rawCode[i + 1] === '/') { cmtPos = i; break; }
      }
      const codeNoCmt = cmtPos >= 0 ? rawCode.slice(0, cmtPos) : rawCode;
      const cmt = cmtPos >= 0 ? rawCode.slice(cmtPos) : '';
      const tr = codeNoCmt.trim();
      if (tr.length < 3 || !tr.endsWith(';')) return null;
      const bodyS = tr.slice(0, -1).trim();
      if (!bodyS) return null;
      if (/^(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b/.test(bodyS)) return null;
      const hasExclQual = /\b(?:static|volatile|const|_Alignas)\b/.test(bodyS) || bodyS.startsWith('_Alignas(');
      const parts = splitTop(bodyS, ',');
      if (!parts.length) return null;

      const findTopEq = (s) => {
        for (let k = 0, dp = 0, brk = 0, brc = 0; k < s.length; k++) {
          const ch = s[k];
          if (ch === '"' || ch === "'") {
            k++;
            while (k < s.length) {
              if (s[k] === '\\') { k += 2; continue; }
              if (s[k] === ch) break;
              k++;
            }
            continue;
          }
          if (ch === '(') dp++;
          else if (ch === ')' && dp > 0) dp--;
          else if (ch === '[') brk++;
          else if (ch === ']' && brk > 0) brk--;
          else if (ch === '{') brc++;
          else if (ch === '}' && brc > 0) brc--;
          else if (dp === 0 && brk === 0 && brc === 0 && ch === '=') return k;
        }
        return -1;
      };

      const p0 = parts[0].trim();
      const eq0 = findTopEq(p0);
      const lhs0 = (eq0 >= 0 ? p0.slice(0, eq0) : p0).trim();
      if (lhs0.includes('(*)') || lhs0.includes('(* ')) return null;
      const lb0 = lhs0.indexOf('[');
      let end0 = lb0 >= 0 ? lb0 : lhs0.length;
      while (end0 > 0 && /\s/.test(lhs0[end0 - 1])) end0--;
      let st0 = end0;
      while (st0 > 0 && /[A-Za-z0-9_]/.test(lhs0[st0 - 1])) st0--;
      const name0 = lhs0.slice(st0, end0);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name0) || isKeywordOrTypeWordR14(name0)) return null;

      let stars0 = 0, baseEnd = st0;
      while (baseEnd > 0) {
        while (baseEnd > 0 && /\s/.test(lhs0[baseEnd - 1])) baseEnd--;
        if (baseEnd > 0 && lhs0[baseEnd - 1] === '*') { stars0++; baseEnd--; continue; }
        break;
      }
      const baseTy = lhs0.slice(0, baseEnd).trim();
      if (!baseTy) return null;
      if (!hasExclQual && (baseTy.includes('(') || baseTy.includes(';'))) return null;

      const items = [{
        name: name0,
        stars: stars0,
        isArr: lb0 >= 0,
        arrSuffix: lb0 >= 0 ? lhs0.slice(lb0).trim() : '',
        hasInit: eq0 >= 0,
        init: eq0 >= 0 ? p0.slice(eq0 + 1).trim() : '',
        rawPart: p0,
      }];

      for (let pi = 1; pi < parts.length; pi++) {
        const part = parts[pi].trim();
        if (!part) return null;
        const eqp = findTopEq(part);
        const dl = (eqp >= 0 ? part.slice(0, eqp) : part).trim();
        if (dl.includes('(*)') || dl.includes('(* ')) return null;
        let stars = 0, q = 0;
        while (q < dl.length) {
          while (q < dl.length && /\s/.test(dl[q])) q++;
          if (q < dl.length && dl[q] === '*') { stars++; q++; continue; }
          break;
        }
        while (q < dl.length && /\s/.test(dl[q])) q++;
        if (q >= dl.length || !/[A-Za-z_]/.test(dl[q])) return null;
        const ns = q;
        while (q < dl.length && /[A-Za-z0-9_]/.test(dl[q])) q++;
        const nm = dl.slice(ns, q);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(nm) || isKeywordOrTypeWordR14(nm)) return null;
        while (q < dl.length && /\s/.test(dl[q])) q++;
        let isArr = false, arrSuffix = '';
        if (q < dl.length) {
          if (dl[q] !== '[') return null;
          isArr = true;
          arrSuffix = dl.slice(q).trim();
        }
        items.push({
          name: nm,
          stars,
          isArr,
          arrSuffix,
          hasInit: eqp >= 0,
          init: eqp >= 0 ? part.slice(eqp + 1).trim() : '',
          rawPart: part,
        });
      }
      return { baseTy, items, cmt, hasExclQual };
    };

    const buildMultiDeclWithoutR15 = (baseTy, items, skipIdx) => {
      const chunks = [];
      for (let i = 0; i < items.length; i++) {
        if (i === skipIdx) continue;
        const it = items[i];
        let s = '*'.repeat(it.stars) + it.name;
        if (it.isArr && it.arrSuffix) s += it.arrSuffix;
        if (it.hasInit) s += ` = ${it.init}`;
        chunks.push(s);
      }
      return `${baseTy} ${chunks.join(', ')};`;
    };

    // Round 15 Pass H: Promote `uint64`/`uint64_t` locals with 32-bit-bounded writes & reads to `uint32_t`
    const EXACT_SAME_SCALAR_INT_R16 = new Set([
      'uint8_t', 'int8_t', 'uint16_t', 'int16_t',
      'uint32_t', 'int32_t', 'uint64_t', 'int64_t',
      'uint64', 'int',
    ]);

    const stripRedundantSameScalarDeclInitPost = () => {
      const { rTypes, rArrTypes, rFloats, rPtrArr, rAmbiguous } = collectR14StatePost();
      const isU128NameR16 = (t) => /^(?:uint128|uint128_t|__uint128_t|__int128|int128|unsigned\s+__int128|_OWORD)$/.test(stripQualPrefixR14(t));
      const isPureIntExprR16 = (expr) => {
        const s = expr.trim();
        if (!s) return false;
        let i = 0;
        while (i < s.length) {
          const ch = s[i];
          if (/\s/.test(ch)) { i++; continue; }
          if (ch === '"' || ch === "'" || ch === '.' || ch === '&') return false;
          if (ch === '*') { if (!isBinaryMulStarR18(s, i)) return false; i++; continue; }
          if (ch === '-' && i + 1 < s.length && s[i + 1] === '>') return false;
          if (ch === ')') {
            let q = i + 1;
            while (q < s.length && /\s/.test(s[q])) q++;
            if (q < s.length && s[q] === '(') return false;
          }
          if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1]))) {
            const isHex = i + 1 < s.length && ch === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X');
            while (i < s.length && (/[A-Za-z0-9_]/.test(s[i]) || s[i] === '.')) {
              if (s[i] === '.') return false;
              if (!isHex && (s[i] === 'e' || s[i] === 'E' || s[i] === 'f' || s[i] === 'F')) return false;
              if (isHex && (s[i] === 'p' || s[i] === 'P')) return false;
              i++;
            }
            continue;
          }
          if (/[A-Za-z_]/.test(ch)) {
            const st = i;
            while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) i++;
            const tok = s.slice(st, i);
            if (tok === 'uint128' || tok === 'uint128_t' || tok === '__uint128_t' || tok === '__int128' ||
                tok === 'int128' || tok === 'float' || tok === 'double' || tok === 'NULL') {
              return false;
            }
            if (rFloats.has(tok)) return false;
            let q = i;
            while (q < s.length && /\s/.test(s[q])) q++;
            if (q < s.length && s[q] === '(') {
              if (tok !== 'sizeof') return false;
              const scp = matchParen(s, q);
              if (scp < 0) return false;
              i = scp + 1;
              continue;
            }
            if (!isKeywordOrTypeWordR14(tok)) {
              if (rPtrArr.has(tok) || rArrTypes.has(tok) || rAmbiguous.has(tok)) return false;
              const vt = rTypes.get(tok) ?? '';
              if (!vt || vt.includes('*') || vt.includes('[') || vt === '__ptr_or_arr__' ||
                  FLOAT_TYPES.has(stripQualPrefixR14(vt)) || isU128NameR16(vt)) {
                return false;
              }
            }
            continue;
          }
          i++;
        }
        return true;
      };

      for (let di = 0; di < body.length; di++) {
        const r = body[di];
        if (r.removed || r.blank || (r.indent ?? 0) !== bodyIndent) continue;
        const md = parseMultiDeclR15Post(r.code);
        if (!md || md.hasExclQual) continue;
        const normBase = normType(md.baseTy);
        if (!EXACT_SAME_SCALAR_INT_R16.has(normBase)) continue;

        let changed = false;
        for (const it of md.items) {
          if (it.stars !== 0 || it.isArr || !it.hasInit) continue;
          const init = it.init.trim();
          if (init.length < 4 || init[0] !== '(') continue;
          const cp = matchParen(init, 0);
          if (cp <= 1 || cp + 1 >= init.length) continue;
          const cty = normType(init.slice(1, cp).trim());
          if (cty !== normBase) continue;
          const rest = init.slice(cp + 1).trim();
          if (!rest) continue;

          let repl = null;
          if (rest[0] === '(' && matchParen(rest, 0) === rest.length - 1) {
            const inner = rest.slice(1, -1).trim();
            if (!inner) continue;
            if (splitTop(inner, ',').length !== 1) continue;
            if (!isPureIntExprR16(inner)) continue;
            repl = inner;
          } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest) || parseNonnegU64LitR14(rest) !== null) {
            if (!isPureIntExprR16(rest)) continue;
            repl = rest;
          } else {
            continue;
          }
          it.init = repl;
          changed = true;
        }

        if (changed) {
          const parts = md.items.map((it) => {
            let p = '*'.repeat(it.stars) + it.name;
            if (it.isArr) p += it.arrSuffix;
            if (it.hasInit) p += ` = ${it.init}`;
            return p;
          });
          r.code = `${md.baseTy} ${parts.join(', ')};${md.cmt ? ' ' + md.cmt : ''}`;
        }
      }

      // Round 17 Component 4: Same-scalar assignment `v = (T)expr;`
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || r.kind === 'decl') continue;
        const ap = parseAssign(r.code.trim());
        if (!ap || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ap.lhs)) continue;
        const v = ap.lhs;
        if (rAmbiguous.has(v) || rPtrArr.has(v) || rFloats.has(v)) continue;
        const rawVt = rTypes.get(v) ?? '';
        if (!rawVt) continue;
        const normVt = normType(rawVt);
        if (!EXACT_SAME_SCALAR_INT_R16.has(normVt)) continue;

        const rhs = ap.rhs.trim();
        if (rhs.length < 4 || rhs[0] !== '(') continue;
        const cp = matchParen(rhs, 0);
        if (cp <= 1 || cp + 1 >= rhs.length) continue;
        const cty = normType(rhs.slice(1, cp).trim());
        if (cty !== normVt) continue;
        const rest = rhs.slice(cp + 1).trim();
        if (!rest) continue;

        let repl = null;
        if (rest[0] === '(' && matchParen(rest, 0) === rest.length - 1) {
          const inner = rest.slice(1, -1).trim();
          if (!inner) continue;
          if (splitTop(inner, ',').length !== 1) continue;
          if (!isPureIntExprR16(inner)) continue;
          repl = inner;
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest) || parseNonnegU64LitR14(rest) !== null) {
          if (!isPureIntExprR16(rest)) continue;
          repl = rest;
        } else {
          continue;
        }
        r.code = `${v} = ${repl};`;
      }
    };

    const promoteU64ToU32Post = () => {
      const { sigNow, rTypes, rArrTypes, rFloats, rParams, rConst, rStaticVolatile, rAmbiguous, rAddrTaken, rPtrArr } = collectR14StatePost();
      const retT = stripQualPrefixR14(sigNow?.ret ?? '');
      const retIs32Bit = /^(?:int|signed\s+int|unsigned\s+int|int32_t|uint32_t|int32|uint32|BOOL|bool|_Bool)$/.test(retT);
      const isU32VarType = (ty) => /^(?:uint32_t|uint32|unsigned\s+int)$/.test(stripQualPrefixR14(ty ?? ''));
      const is64IntType = (ty) => /^(?:uint64|uint64_t|int64|int64_t|uintptr_t|size_t)$/.test(stripQualPrefixR14(ty ?? ''));
      const isNonnegU32Lit = (tok) => {
        const t = tok.trim();
        if (!t || t.includes('.')) return false;
        const isHex = t.startsWith('0x') || t.startsWith('0X');
        if (!isHex && /[lL]/.test(t)) return false;
        if (isHex && /[lL]$/.test(t)) return false;
        const m = /^(0[xX][0-9A-Fa-f]+|0[0-7]*|[1-9][0-9]*)(?:[uU]?[lL]{0,2})$/.exec(t);
        if (!m) return false;
        let v;
        try { v = BigInt(m[1]); } catch { return false; }
        const isOct = !isHex && t.length > 1 && t[0] === '0' && /[0-9]/.test(t[1]);
        const hasU = t.endsWith('u') || t.endsWith('U');
        if (!isHex && !isOct && !hasU) return v <= 0x7FFFFFFFn;
        return v <= 0xFFFFFFFFn;
      };
      const isU128Name = (t) => /^(?:uint128|uint128_t|__uint128_t|__int128|int128|unsigned\s+__int128|_OWORD)$/.test(stripQualPrefixR14(t ?? ''));
      const isPureIntExprR15 = (expr) => {
        const s = String(expr ?? '').trim();
        if (!s) return false;
        let dp = 0, brk = 0;
        for (let i = 0; i < s.length; i++) {
          const ch = s[i];
          if (ch === '"' || ch === "'" || ch === '.' || ch === '&') return false;
          if (ch === '*') { if (!isBinaryMulStarR18(s, i)) return false; continue; }
          if (ch === '-' && i + 1 < s.length && s[i + 1] === '>') return false;
          if (ch === '(') dp++;
          else if (ch === ')') {
            dp--;
            if (dp < 0) return false;
            let q = i + 1;
            while (q < s.length && /\s/.test(s[q])) q++;
            if (q < s.length && s[q] === '(') return false;
          } else if (ch === '[') brk++;
          else if (ch === ']') { brk--; if (brk < 0) return false; }
          else if (ch === ',' && dp === 0 && brk === 0) return false;
          else if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1]))) {
            const isHex = i + 1 < s.length && ch === '0' && (s[i + 1] === 'x' || s[i + 1] === 'X');
            while (i < s.length && (/[A-Za-z0-9_]/.test(s[i]) || s[i] === '.')) {
              if (s[i] === '.') return false;
              if (!isHex && (s[i] === 'e' || s[i] === 'E' || s[i] === 'f' || s[i] === 'F')) return false;
              if (isHex && (s[i] === 'p' || s[i] === 'P')) return false;
              i++;
            }
            i--;
          } else if (/[A-Za-z_]/.test(ch)) {
            const st = i;
            while (i < s.length && /[A-Za-z0-9_]/.test(s[i])) i++;
            const tok = s.slice(st, i);
            let q = i;
            while (q < s.length && /\s/.test(s[q])) q++;
            if (q < s.length && s[q] === '(') {
              if (tok !== 'sizeof') return false;
              const scp = matchParen(s, q);
              if (scp < 0) return false;
              i = scp;
              continue;
            }
            if (isU128Name(tok)) return false;
            if (tok !== 'sizeof' && !isKeywordOrTypeWordR14(tok)) {
              if (rFloats.has(tok) || rPtrArr.has(tok) || rArrTypes.has(tok) || rAmbiguous.has(tok)) return false;
              const vt = rTypes.get(tok) ?? '';
              if (!vt || vt.includes('*') || vt.includes('[') || vt === '__ptr_or_arr__' ||
                  FLOAT_TYPES.has(stripQualPrefixR14(vt)) || isU128Name(vt)) return false;
            }
            i--;
          }
        }
        return dp === 0 && brk === 0;
      };
      const isSingleIntAtomR15 = (rest) => {
        const t = rest.trim();
        if (!t) return false;
        if (LITERAL_RE.test(t)) return true;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t) || isKeywordOrTypeWordR14(t)) return false;
        if (rAmbiguous.has(t) || rPtrArr.has(t) || rArrTypes.has(t) || rFloats.has(t)) return false;
        const vt = rTypes.get(t) ?? '';
        if (!vt || vt.includes('*') || vt.includes('[') || vt === '__ptr_or_arr__' ||
            FLOAT_TYPES.has(stripQualPrefixR14(vt)) || isU128Name(vt)) return false;
        return is64IntType(vt) || intInfo(stripQualPrefixR14(vt)) != null;
      };
      const isPureU32SelfExpr = (expr, v) => {
        if (!isPureIntExprR15(expr)) return false;
        if (splitTop(expr.trim(), ',').length !== 1) return false;
        if (countIdent(expr, v) === 0) return true;
        const e = expr.trim();
        for (let i = 0; i < e.length; i++) {
          const c = e[i];
          if (c === '/' || c === '%' || c === '<' || c === '>' || c === '!' || c === '?') return false;
          if (c === '=' && e[i + 1] === '=') return false;
          if (/[0-9]/.test(c) && (i === 0 || !/[A-Za-z0-9_]/.test(e[i - 1]))) {
            while (i < e.length && /[A-Za-z0-9_]/.test(e[i])) {
              if (e[i] === 'l' || e[i] === 'L') return false;
              i++;
            }
            i--;
            continue;
          }
          if (/[A-Za-z_]/.test(c)) {
            const st = i;
            while (i < e.length && /[A-Za-z0-9_]/.test(e[i])) i++;
            const id = e.slice(st, i);
            if (id !== v && id !== 'sizeof' && !isKeywordOrTypeWordR14(id)) {
              if (is64IntType(rTypes.get(id))) return false;
            }
            i--;
          }
        }
        return true;
      };
      const validateU32WriteSrc = (rawRhs, v) => {
        const s = rawRhs.trim();
        if (!s) return null;
        if (s === '0' || s === '0u' || s === '0U' || s === '0UL' || s === '0ul' ||
            s === '0LL' || s === '0ll' || s === '0ULL' || s === '0ull') return { stripped: '0', wasU32Cast: false };
        if (isNonnegU32Lit(s)) return { stripped: s, wasU32Cast: false };
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !rAmbiguous.has(s) && !rPtrArr.has(s) && !rFloats.has(s) &&
            isU32VarType(rTypes.get(s))) {
          return { stripped: s, wasU32Cast: false };
        }
        if (s.startsWith('(')) {
          const cp = matchParen(s, 0);
          if (cp > 1 && cp + 1 < s.length) {
            const cty = s.slice(1, cp).trim();
            if (cty === 'uint32_t' || cty === 'uint32') {
              const rest = s.slice(cp + 1).trim();
              if (!rest) return null;
              if (rest.startsWith('(')) {
                const rcp = matchParen(rest, 0);
                if (rcp > 1 && rcp + 1 === rest.length) {
                  const inner = rest.slice(1, rcp).trim();
                  if (isPureU32SelfExpr(inner, v)) return { stripped: inner, wasU32Cast: true };
                }
              } else if (isSingleIntAtomR15(rest) && isPureU32SelfExpr(rest, v)) {
                return { stripped: rest, wasU32Cast: true };
              }
            }
          }
        }
        // Round 17 Component 3: `*(uint32_t *)<expr>` unsigned 32-bit load spanning entire RHS (never `*(int32_t *)`)
        if (s.startsWith('*')) {
          const afterStar = s.slice(1).trim();
          if (afterStar.length >= 10 && afterStar[0] === '(') {
            const cp = matchParen(afterStar, 0);
            if (cp > 1 && cp + 1 < afterStar.length) {
              const nct = normType(afterStar.slice(1, cp).trim());
              if (nct === 'uint32_t *' || nct === 'uint32 *') {
                const ptrE = afterStar.slice(cp + 1).trim();
                const fullAtom = /^[A-Za-z_][A-Za-z0-9_]*$/.test(ptrE) ||
                  (ptrE.length >= 3 && ptrE[0] === '(' && matchParen(ptrE, 0) === ptrE.length - 1 && ptrE.slice(1, -1).trim().length > 0);
                if (fullAtom && countIdent(ptrE, v) === 0) {
                  return { stripped: s, wasU32Cast: false };
                }
              }
            }
          }
        }
        return null;
      };
      const isU32CmpOp = (tok) => {
        const t = tok.trim();
        if (!t) return false;
        if (t === '0' || t === '0ULL' || t === '0ull' || isNonnegU32Lit(t)) return true;
        return /^[A-Za-z_][A-Za-z0-9_]*$/.test(t) && !rAmbiguous.has(t) && !rPtrArr.has(t) && !rFloats.has(t) &&
          isU32VarType(rTypes.get(t));
      };
      const isU32CastBefore = (s, pos) => {
        let bef = pos;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
        if (bef <= 0 || s[bef - 1] !== ')') return -1;
        const lp = matchParenBackward(s, bef - 1);
        if (lp < 0) return -1;
        let q = lp;
        while (q > 0 && /\s/.test(s[q - 1])) q--;
        if (q >= 6 && s.slice(q - 6, q) === 'sizeof' && (q === 6 || !/[A-Za-z0-9_]/.test(s[q - 7]))) return -1;
        if (q > 0 && /[A-Za-z0-9_]/.test(s[q - 1])) return -1;
        const cty = s.slice(lp + 1, bef - 1).trim();
        return (cty === 'uint32_t' || cty === 'uint32') ? lp : -1;
      };
      const isI32CastBefore = (s, pos) => {
        let bef = pos;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
        if (bef <= 0 || s[bef - 1] !== ')') return false;
        const lp = matchParenBackward(s, bef - 1);
        if (lp < 0) return false;
        let q = lp;
        while (q > 0 && /\s/.test(s[q - 1])) q--;
        if (q >= 6 && s.slice(q - 6, q) === 'sizeof' && (q === 6 || !/[A-Za-z0-9_]/.test(s[q - 7]))) return false;
        if (q > 0 && /[A-Za-z0-9_]/.test(s[q - 1])) return false;
        const cty = s.slice(lp + 1, bef - 1).trim();
        return cty === 'int32_t' || cty === 'int32';
      };
      const isPostfixAfterCast = (s, castLp, vEnd) => {
        let aft = vEnd;
        while (aft < s.length && /\s/.test(s[aft])) aft++;
        if (aft < s.length && (s[aft] === '[' || s[aft] === '.' || s.slice(aft, aft + 2) === '->')) return true;
        let bLp = castLp;
        while (bLp > 0 && /\s/.test(s[bLp - 1])) bLp--;
        if (bLp > 0 && s[bLp - 1] === '(' && aft < s.length && s[aft] === ')') {
          let a2 = aft + 1;
          while (a2 < s.length && /\s/.test(s[a2])) a2++;
          if (a2 < s.length && (s[a2] === '[' || s[a2] === '.' || s.slice(a2, a2 + 2) === '->')) return true;
        }
        return false;
      };
      const isAllowedNullCheckU32 = (s, st, end) => {
        let aft = end;
        while (aft < s.length && /\s/.test(s[aft])) aft++;
        let bef = st;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
        if (bef > 0 && s[bef - 1] === '!' && (bef < 2 || s[bef - 2] !== '!')) {
          if (aft >= s.length || ')|&;,?:'.includes(s[aft])) return true;
        }
        if (bef > 0 && s[bef - 1] === '(' && aft < s.length && s[aft] === ')') {
          let kwEnd = bef - 1;
          while (kwEnd > 0 && /\s/.test(s[kwEnd - 1])) kwEnd--;
          let kwStart = kwEnd;
          while (kwStart > 0 && /[A-Za-z0-9_]/.test(s[kwStart - 1])) kwStart--;
          const kw = s.slice(kwStart, kwEnd);
          if ((kw === 'if' || kw === 'while') && (kwStart === 0 || !/[A-Za-z0-9_]/.test(s[kwStart - 1]))) return true;
        }
        if (s.slice(aft, aft + 2) === '==' || s.slice(aft, aft + 2) === '!=') {
          const rest = s.slice(aft + 2).trimStart();
          const lm = /^(0ULL|0ull|0)\b/.exec(rest);
          if (lm) {
            const afterLit = rest.slice(lm[1].length).trimStart();
            if (!afterLit || /^[)|&;,?:]/.test(afterLit)) return true;
          }
        }
        if (bef >= 2 && (s.slice(bef - 2, bef) === '==' || s.slice(bef - 2, bef) === '!=')) {
          const pre = s.slice(0, bef - 2).trimEnd();
          if (/(?:^|[(|&;,?:!\s])(0ULL|0ull|0)$/.test(pre)) return true;
        }
        return false;
      };
      const isAllowedU32Cmp = (s, st, end) => {
        let bef = st;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
        let aft = end;
        while (aft < s.length && /\s/.test(s[aft])) aft++;
        const isDelim = (ch) => '()&|;,?:'.includes(ch);
        let cmpLen = 0;
        if (['==', '!=', '<=', '>='].includes(s.slice(aft, aft + 2))) cmpLen = 2;
        else if ((s[aft] === '<' && s[aft + 1] !== '<') || (s[aft] === '>' && s[aft + 1] !== '>')) cmpLen = 1;
        if (cmpLen > 0 && (bef === 0 || isDelim(s[bef - 1]))) {
          let rs = aft + cmpLen;
          while (rs < s.length && /\s/.test(s[rs])) rs++;
          let re = rs;
          while (re < s.length && /[A-Za-z0-9_]/.test(s[re])) re++;
          if (re > rs) {
            let ra = re;
            while (ra < s.length && /\s/.test(s[ra])) ra++;
            if (ra >= s.length || isDelim(s[ra])) {
              if (isU32CmpOp(s.slice(rs, re))) return true;
            }
          }
        }
        let lcmpLen = 0;
        if (bef >= 2 && ['==', '!=', '<=', '>='].includes(s.slice(bef - 2, bef))) lcmpLen = 2;
        else if (bef >= 1 && ((s[bef - 1] === '<' && (bef < 2 || s[bef - 2] !== '<')) || (s[bef - 1] === '>' && (bef < 2 || s[bef - 2] !== '>')))) lcmpLen = 1;
        if (lcmpLen > 0 && (aft >= s.length || isDelim(s[aft]))) {
          let le = bef - lcmpLen;
          while (le > 0 && /\s/.test(s[le - 1])) le--;
          let ls = le;
          while (ls > 0 && /[A-Za-z0-9_]/.test(s[ls - 1])) ls--;
          if (le > ls) {
            let lb = ls;
            while (lb > 0 && /\s/.test(s[lb - 1])) lb--;
            if (lb === 0 || isDelim(s[lb - 1]) || s[lb - 1] === '!') {
              if (isU32CmpOp(s.slice(ls, le))) return true;
            }
          }
        }
        return false;
      };

      const phCands = [];
      for (let di = 0; di < body.length; di++) {
        const dr = body[di];
        if (dr.removed || dr.blank || (dr.kind !== 'decl' && !declRecs.has(dr)) || dr.indent !== bodyIndent) continue;
        const dcode = dr.code.trim();
        if (/\b(?:static|volatile|const|_Alignas)\b/.test(dcode) || dcode.startsWith('_Alignas(')) continue;
        const noCmt = dcode.replace(/\/\/.*$/, '').trim();
        const isMulti = splitTop(noCmt.replace(/;$/, ''), ',').length > 1;
        if (!isMulti) {
          const pd = parseDecl(dcode);
          if (!pd || pd.isArray) continue;
          const qdt = stripQualPrefixR14(pd.type);
          if (qdt !== 'uint64' && qdt !== 'uint64_t') continue;
          const v = pd.name;
          if (rParams.has(v) || rStaticVolatile.has(v) || rConst.has(v) || rAmbiguous.has(v) ||
              rAddrTaken.has(v) || rArrTypes.has(v) || rFloats.has(v)) continue;
          if (v.startsWith('global_') || v.startsWith('g_') || v.startsWith('sp') || v.startsWith('__')) continue;
          phCands.push({ declIdx: di, isMulti: false, v, hasInit: pd.init != null, init: pd.init ?? '' });
        } else {
          const md = parseMultiDeclR15Post(dr.code);
          if (!md || md.hasExclQual) continue;
          const qdt = stripQualPrefixR14(md.baseTy);
          if (qdt !== 'uint64' && qdt !== 'uint64_t') continue;
          for (let ii = 0; ii < md.items.length; ii++) {
            const it = md.items[ii];
            if (it.stars > 0 || it.isArr || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(it.name)) continue;
            const v = it.name;
            if (rParams.has(v) || rStaticVolatile.has(v) || rConst.has(v) || rAmbiguous.has(v) ||
                rAddrTaken.has(v) || rArrTypes.has(v) || rFloats.has(v)) continue;
            if (v.startsWith('global_') || v.startsWith('g_') || v.startsWith('sp') || v.startsWith('__')) continue;
            let siblingRef = false;
            const itNonLit = it.hasInit && parseNonnegU64LitR14(it.init.trim()) === null;
            const vRe = new RegExp(`\\b${v}\\b`);
            for (let oj = 0; oj < md.items.length; oj++) {
              if (oj === ii) continue;
              const oRe = new RegExp(`\\b${md.items[oj].name}\\b`);
              if (it.hasInit && oRe.test(it.init)) { siblingRef = true; break; }
              if (vRe.test(md.items[oj].rawPart)) { siblingRef = true; break; }
              if (itNonLit && oj > ii && md.items[oj].hasInit &&
                  (md.items[oj].init.includes('(') || md.items[oj].init.includes('++') || md.items[oj].init.includes('--'))) {
                siblingRef = true; break;
              }
            }
            if (siblingRef) continue;
            phCands.push({ declIdx: di, isMulti: true, v, hasInit: it.hasInit, init: it.init });
          }
        }
      }

      for (let ci = 0; ci < phCands.length; ci++) {
        const di = phCands[ci].declIdx;
        const isMultiCand = phCands[ci].isMulti;
        const v = phCands[ci].v;
        const candHasInit = phCands[ci].hasInit;
        const candInit = phCands[ci].init;

        let ok = true;
        let evidenceCnt = 0;
        let declInitStripped = '';
        if (candHasInit) {
          const wInfo = validateU32WriteSrc(candInit, v);
          if (!wInfo) continue;
          declInitStripped = wInfo.stripped;
          if (wInfo.wasU32Cast) evidenceCnt++;
        }

        for (let bi = 0; bi < body.length && ok; bi++) {
          if (bi === di) continue;
          const r = body[bi];
          if (r.removed || r.blank || !r.code.includes(v)) continue;
          const s = r.code;
          const tr = s.trim();
          let lhsAssignSkipPos = -1;
          let is32StoreLine = false;
          let isRetVLine = false;

          if (r.kind !== 'decl') {
            const ap = parseAssign(tr);
            if (ap && ap.lhs === v) {
              const wInfo = validateU32WriteSrc(ap.rhs, v);
              if (!wInfo) { ok = false; break; }
              if (wInfo.wasU32Cast) evidenceCnt++;
              lhsAssignSkipPos = s.indexOf(v);
            } else if (ap && ap.rhs.trim() === v) {
              const storeM = /^\*\s*\(\s*(?:uint32_t|uint32|int32_t|int32)\s*\*\s*\)\s*(.+)$/.exec(ap.lhs.trim());
              if (storeM && countIdent(storeM[1], v) === 0) is32StoreLine = true;
            } else if (retIs32Bit && /^return\b/.test(tr) && tr.endsWith(';')) {
              if (stripAllOuterParensR14(tr.slice(6, -1).trim()) === v) isRetVLine = true;
            }
            if (lhsAssignSkipPos < 0 && !is32StoreLine && !isRetVLine) {
              if (ap && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ap.lhs) && ap.lhs !== v &&
                  stripAllOuterParensR14(ap.rhs) === v &&
                  !rAmbiguous.has(ap.lhs) && !rPtrArr.has(ap.lhs) && !rFloats.has(ap.lhs) &&
                  isStrict32BitIntTypeR17(rTypes.get(ap.lhs))) {
                is32StoreLine = true;
              } else {
                const asa = parseAddSubAssignR17(tr);
                if (asa && asa.lhs !== v &&
                    stripAllOuterParensR14(asa.rhs) === v &&
                    !rAmbiguous.has(asa.lhs) && !rPtrArr.has(asa.lhs) && !rFloats.has(asa.lhs) &&
                    isStrict32BitIntTypeR17(rTypes.get(asa.lhs))) {
                  is32StoreLine = true;
                }
              }
            }
          }
          if (is32StoreLine || isRetVLine) continue;

          const callStack = [];
          let pos = 0;
          while (pos < s.length && ok) {
            if (s[pos] === '"' || s[pos] === "'") {
              const qch = s[pos++];
              while (pos < s.length) {
                if (s[pos] === '\\') { pos += 2; continue; }
                if (s[pos] === qch) { pos++; break; }
                pos++;
              }
              continue;
            }
            if (s[pos] === '(') {
              let b = pos;
              while (b > 0 && /\s/.test(s[b - 1])) b--;
              let fn = '';
              if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
                let fs = b;
                while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
                const cand = s.slice(fs, b);
                if (!isKeywordOrTypeWordR14(cand)) fn = cand;
              }
              callStack.push(fn);
              pos++;
              continue;
            }
            if (s[pos] === ')' && callStack.length > 0) {
              callStack.pop();
              pos++;
              continue;
            }
            if (/[A-Za-z_]/.test(s[pos])) {
              const st = pos;
              while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
              if (s.slice(st, pos) === v && st !== lhsAssignSkipPos) {
                let aft = pos;
                while (aft < s.length && /\s/.test(s[aft])) aft++;
                let bef = st;
                while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
                if (bef > 0 && ((s[bef - 1] === '&' && (bef < 2 || s[bef - 2] !== '&')) ||
                    s.slice(bef - 2, bef) === '++' || s.slice(bef - 2, bef) === '--')) {
                  ok = false; break;
                }
                if (aft < s.length && (
                  s[aft] === '(' || s[aft] === '[' || s[aft] === '.' ||
                  s.slice(aft, aft + 2) === '->' || s.slice(aft, aft + 2) === '++' || s.slice(aft, aft + 2) === '--' ||
                  (s[aft] === '=' && s[aft + 1] !== '=') ||
                  (aft + 1 < s.length && s[aft + 1] === '=' && '+-*/%&|^'.includes(s[aft])) ||
                  (aft + 2 < s.length && s[aft + 2] === '=' && (s.slice(aft, aft + 2) === '<<' || s.slice(aft, aft + 2) === '>>'))
                )) {
                  ok = false; break;
                }
                const castLp = isU32CastBefore(s, st);
                if (castLp >= 0) {
                  const inVar = callStack.some((f) => f && VARIADIC_R14_FNS.has(f));
                  if (!inVar && !isPostfixAfterCast(s, castLp, pos)) evidenceCnt++;
                  continue;
                }
                if (isI32CastBefore(s, st)) continue;
                if (bef > 0 && s[bef - 1] === '(' && aft < s.length && s[aft] === ')') {
                  let kwEnd = bef - 1;
                  while (kwEnd > 0 && /\s/.test(s[kwEnd - 1])) kwEnd--;
                  let kwStart = kwEnd;
                  while (kwStart > 0 && /[A-Za-z0-9_]/.test(s[kwStart - 1])) kwStart--;
                  if (s.slice(kwStart, kwEnd) === 'switch') { ok = false; break; }
                }
                if (isAllowedNullCheckU32(s, st, pos)) continue;
                if (isAllowedU32Cmp(s, st, pos)) continue;
                ok = false;
              }
              continue;
            }
            pos++;
          }
        }

        if (!ok || evidenceCnt < 2) continue;

        let skipDeclBi = di;
        const newDeclCode = candHasInit ? `uint32_t ${v} = ${declInitStripped};` : `uint32_t ${v};`;
        if (!isMultiCand) {
          body[di].code = newDeclCode;
        } else {
          const curMd = parseMultiDeclR15Post(body[di].code);
          const hitIi = curMd ? curMd.items.findIndex((x) => x.name === v) : -1;
          if (!curMd || hitIi < 0) continue;
          if (curMd.items.length <= 1) {
            body[di].code = newDeclCode;
          } else {
            body[di].code = buildMultiDeclWithoutR15(curMd.baseTy, curMd.items, hitIi);
            const insRec = {
              indent: bodyIndent,
              code: newDeclCode,
              cmt: '',
              kind: 'decl',
              blank: false,
              removed: false,
              lits: [],
            };
            body.splice(di + 1, 0, insRec);
            declRecs.add(insRec);
            skipDeclBi = di + 1;
            for (let k = ci + 1; k < phCands.length; k++) {
              if (phCands[k].declIdx > di) phCands[k].declIdx++;
            }
          }
        }
        rTypes.set(v, 'uint32_t');

        const rewriteU32Line = (s) => {
          const callStack = [];
          let out = '', copied = 0, pos = 0;
          while (pos < s.length) {
            if (s[pos] === '"' || s[pos] === "'") {
              const qch = s[pos++];
              while (pos < s.length) {
                if (s[pos] === '\\') { pos += 2; continue; }
                if (s[pos] === qch) { pos++; break; }
                pos++;
              }
              continue;
            }
            if (s[pos] === '(') {
              let b = pos;
              while (b > 0 && /\s/.test(s[b - 1])) b--;
              let fn = '';
              if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
                let fs = b;
                while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
                const cand = s.slice(fs, b);
                if (!isKeywordOrTypeWordR14(cand)) fn = cand;
              }
              if (!fn) {
                const cp = matchParen(s, pos);
                if (cp > pos + 1) {
                  const cty = s.slice(pos + 1, cp).trim();
                  const inVar = callStack.some((f) => f && VARIADIC_R14_FNS.has(f));
                  if (!inVar && (cty === 'uint32_t' || cty === 'uint32')) {
                    let q = cp + 1;
                    while (q < s.length && /\s/.test(s[q])) q++;
                    if (s.startsWith(v, q) && (q + v.length === s.length || !/[A-Za-z0-9_]/.test(s[q + v.length]))) {
                      const vEnd = q + v.length;
                      if (!isPostfixAfterCast(s, pos, vEnd)) {
                        out += s.slice(copied, pos) + v;
                        copied = vEnd;
                        pos = copied;
                        continue;
                      }
                    }
                  }
                }
              }
              callStack.push(fn);
              pos++;
              continue;
            }
            if (s[pos] === ')' && callStack.length > 0) {
              callStack.pop();
              pos++;
              continue;
            }
            if ((s.startsWith('0ULL', pos) || s.startsWith('0ull', pos)) &&
                (pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1])) &&
                (pos + 4 === s.length || !/[A-Za-z0-9_]/.test(s[pos + 4]))) {
              let befZ = pos;
              while (befZ > 0 && /\s/.test(s[befZ - 1])) befZ--;
              let aftZ = pos + 4;
              while (aftZ < s.length && /\s/.test(s[aftZ])) aftZ++;
              let matchesV = false;
              if (befZ >= 2 && (s.slice(befZ - 2, befZ) === '==' || s.slice(befZ - 2, befZ) === '!=')) {
                let b2 = befZ - 2;
                while (b2 > 0 && /\s/.test(s[b2 - 1])) b2--;
                if (b2 >= v.length && s.slice(b2 - v.length, b2) === v && (b2 === v.length || !/[A-Za-z0-9_]/.test(s[b2 - v.length - 1]))) {
                  matchesV = true;
                }
              } else if (aftZ + 2 <= s.length && (s.slice(aftZ, aftZ + 2) === '==' || s.slice(aftZ, aftZ + 2) === '!=')) {
                let a2 = aftZ + 2;
                while (a2 < s.length && /\s/.test(s[a2])) a2++;
                if (s.startsWith(v, a2) && (a2 + v.length === s.length || !/[A-Za-z0-9_]/.test(s[a2 + v.length]))) {
                  matchesV = true;
                }
              }
              if (matchesV) {
                out += s.slice(copied, pos) + '0';
                copied = pos + 4;
                pos = copied;
                continue;
              }
            }
            pos++;
          }
          return copied === 0 ? s : out + s.slice(copied);
        };

        for (let bi = 0; bi < body.length; bi++) {
          if (bi === skipDeclBi || bi === di) continue;
          const r = body[bi];
          if (r.removed || r.blank || !r.code.includes(v)) continue;
          if (r.kind !== 'decl') {
            const ap = parseAssign(r.code.trim());
            if (ap && ap.lhs === v) {
              const wInfo = validateU32WriteSrc(ap.rhs, v);
              if (wInfo) {
                r.code = `${v} = ${rewriteU32Line(wInfo.stripped)};`;
                continue;
              }
            }
          }
          const next = rewriteU32Line(r.code);
          if (next !== r.code) r.code = next;
        }
      }
    };

    // Round 14 Pass A: Promote `uint64`/`uint64_t` locals used solely as pointers/NULL-checked to `T *` or `void *`
    const promoteU64PtrLocalsPost = () => {
      const VOID_PTR_CALLS = new Set(['malloc', 'calloc', 'realloc', 'memcpy', 'memmove', 'memset', 'mmap', 'shmat', '__builtin_alloca', '__builtin_thread_pointer']);
      const isNullLit = (s) => s === '0' || s === '0ULL' || s === '0ull' || s === 'NULL';
      const scanWithCallStack = (s, fnCallback) => {
        const callStack = [];
        let pos = 0;
        while (pos < s.length) {
          if (s[pos] === '"' || s[pos] === "'") {
            const qch = s[pos++];
            while (pos < s.length) {
              if (s[pos] === '\\') { pos += 2; continue; }
              if (s[pos] === qch) { pos++; break; }
              pos++;
            }
            continue;
          }
          if (s[pos] === '(') {
            let b = pos;
            while (b > 0 && /\s/.test(s[b - 1])) b--;
            let fn = '';
            if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
              let fs = b;
              while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
              const cand = s.slice(fs, b);
              if (!isKeywordOrTypeWordR14(cand)) fn = cand;
            }
            callStack.push(fn);
            pos++;
            continue;
          }
          if (s[pos] === ')' && callStack.length > 0) {
            callStack.pop();
            pos++;
            continue;
          }
          if (/[A-Za-z_]/.test(s[pos])) {
            const st = pos;
            while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
            const tok = s.slice(st, pos);
            fnCallback(tok, st, pos, callStack);
            continue;
          }
          pos++;
        }
      };

      const classifyPtrSrc = (rawSrc, rTypes, rArrTypes, rConst, rAmbiguous) => {
        const s0 = rawSrc.trim();
        if (!s0 || /["']/.test(s0) || /\bconst\b/.test(s0)) return null;
        if (/&\s*(?:global_|g_)/.test(s0)) return null;
        let hasUintptrCast = false;
        let inner = s0;
        if (inner.startsWith('(')) {
          const cp = matchParen(inner, 0);
          if (cp > 0 && inner.slice(1, cp).trim() === 'uintptr_t') {
            hasUintptrCast = true;
            inner = inner.slice(cp + 1).trim();
          }
        }
        const stripped = stripAllOuterParensR14(inner);
        if (!stripped) return null;
        if (isNullLit(stripped)) {
          return { kind: 'null', ptrType: 'null', hasUintptrCast, isVoidPtrCall: false, stripped: stripped === '0ULL' || stripped === '0ull' ? '0' : stripped };
        }
        const callM = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(stripped);
        if (callM) {
          const fn = callM[1];
          const lp = stripped.indexOf('(');
          if (matchParen(stripped, lp) !== stripped.length - 1) return null;
          if (VOID_PTR_CALLS.has(fn)) {
            return { kind: 'void_ptr_call', ptrType: 'void *', hasUintptrCast, isVoidPtrCall: true, stripped };
          }
          return null;
        }
        if (stripped.startsWith('(')) {
          const cCp = matchParen(stripped, 0);
          if (cCp > 0 && cCp + 1 < stripped.length) {
            const cty = stripped.slice(1, cCp).trim();
            const restCast = stripped.slice(cCp + 1).trim();
            let topBadOp = !restCast;
            for (let k = 0, dp = 0, brk = 0; k < restCast.length && !topBadOp; k++) {
              const rk = restCast[k];
              if (rk === '(') dp++;
              else if (rk === ')') { if (dp > 0) dp--; }
              else if (rk === '[') brk++;
              else if (rk === ']') { if (brk > 0) brk--; }
              else if (dp === 0 && brk === 0 && '+-*/%=<>?:,|'.includes(rk)) {
                if (!(rk === '-' && restCast[k + 1] === '>')) topBadOp = true;
              }
            }
            if (!topBadOp && isNonConstObjPtrTypeR14(cty) && !/\bsub_[0-9A-Fa-f]+\s*\(/.test(restCast)) {
              return { kind: 'ptr_expr', ptrType: normType(cty), hasUintptrCast, isVoidPtrCall: false, stripped };
            }
          }
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(stripped) && !rConst.has(stripped) && !rAmbiguous.has(stripped)) {
          if (rArrTypes.has(stripped) && !isConstQualifiedR14(rArrTypes.get(stripped))) {
            return { kind: 'ptr_expr', ptrType: normType(`${rArrTypes.get(stripped)} *`), hasUintptrCast, isVoidPtrCall: false, stripped };
          }
          const vt = rTypes.get(stripped) ?? '';
          if (vt && isNonConstObjPtrTypeR14(vt)) {
            return { kind: 'ptr_expr', ptrType: normType(vt), hasUintptrCast, isVoidPtrCall: false, stripped };
          }
        }
        if (stripped.startsWith('&') && !stripped.startsWith('&&')) {
          const bm = /^&\s*([A-Za-z_][A-Za-z0-9_]*)(\s*\[[^\]]*\])?$/.exec(stripped);
          if (bm) {
            const base = bm[1];
            const hasIdx = Boolean(bm[2]);
            if (!base.startsWith('global_') && !base.startsWith('g_') && !rConst.has(base) && !rAmbiguous.has(base)) {
              const at = rArrTypes.get(base);
              if (at && !isConstQualifiedR14(at)) {
                return { kind: 'ptr_expr', ptrType: hasIdx ? normType(`${at} *`) : '__other_ptr__', hasUintptrCast, isVoidPtrCall: false, stripped };
              }
              const vt = rTypes.get(base);
              if (vt && !isConstQualifiedR14(vt) && !vt.includes('(*)')) {
                return { kind: 'ptr_expr', ptrType: normType(`${vt} *`), hasUintptrCast, isVoidPtrCall: false, stripped };
              }
            }
          }
        }
        const pm = !hasUintptrCast ? /^([A-Za-z_][A-Za-z0-9_]*)\s*([+-])(?!\2)(.*)$/.exec(stripped) : null;
        if (pm) {
          const base = pm[1];
          if (!rConst.has(base) && !rAmbiguous.has(base) && !base.startsWith('global_') && !base.startsWith('g_')) {
            const rhsStr = stripAllOuterParensR14(pm[3]);
            const rhsOk = LITERAL_RE.test(rhsStr) ||
              (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhsStr) && !rArrTypes.has(rhsStr) &&
               !(rTypes.get(rhsStr) ?? '').includes('*'));
            if (rhsOk) {
              const at = rArrTypes.get(base);
              if (at && !isConstQualifiedR14(at)) {
                return { kind: 'ptr_expr', ptrType: normType(`${at} *`), hasUintptrCast, isVoidPtrCall: false, stripped };
              }
              const vt = rTypes.get(base);
              if (vt && isNonConstObjPtrTypeR14(vt)) {
                return { kind: 'ptr_expr', ptrType: normType(vt), hasUintptrCast, isVoidPtrCall: false, stripped };
              }
            }
          }
        }
        return null;
      };

      const isAllowedNullCheck = (s, st, end) => {
        let aft = end;
        while (aft < s.length && /\s/.test(s[aft])) aft++;
        let bef = st;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;

        if (bef > 0 && s[bef - 1] === '!' && (bef < 2 || s[bef - 2] !== '!')) {
          if (aft >= s.length || s[aft] === ')' || s[aft] === '&' || s[aft] === '|' || s[aft] === ';' || s[aft] === ',' || s[aft] === '?' || s[aft] === ':') {
            return true;
          }
        }
        if (bef > 0 && s[bef - 1] === '(' && aft < s.length && s[aft] === ')') {
          let kwEnd = bef - 1;
          while (kwEnd > 0 && /\s/.test(s[kwEnd - 1])) kwEnd--;
          let kwStart = kwEnd;
          while (kwStart > 0 && /[A-Za-z0-9_]/.test(s[kwStart - 1])) kwStart--;
          const kw = s.slice(kwStart, kwEnd);
          if ((kw === 'if' || kw === 'while') && (kwStart === 0 || !/[A-Za-z0-9_]/.test(s[kwStart - 1]))) {
            return true;
          }
        }
        if (s.slice(aft, aft + 2) === '==' || s.slice(aft, aft + 2) === '!=') {
          const rest = s.slice(aft + 2).trimStart();
          const lm = /^(0ULL|0ull|0|NULL)\b/.exec(rest);
          if (lm) {
            const afterLit = rest.slice(lm[1].length).trimStart();
            if (!afterLit || /^[)|&;,?:]/.test(afterLit)) return true;
          }
        }
        if (bef >= 2 && (s.slice(bef - 2, bef) === '==' || s.slice(bef - 2, bef) === '!=')) {
          const pre = s.slice(0, bef - 2).trimEnd();
          const lm = /(?:^|[(|&;,?:!\s])(0ULL|0ull|0|NULL)$/.exec(pre);
          if (lm) return true;
        }
        return false;
      };

      const { rTypes, rArrTypes, rFloats, rParams, rConst, rStaticVolatile, rAmbiguous, rAddrTaken, rPtrArr } = collectR14StatePost();
      const candidates = [];
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank || r.indent !== bodyIndent) continue;
        const tr = r.code.trim();
        if (/\b(?:static|volatile|const|_Alignas)\b/.test(tr) || tr.startsWith('_Alignas(')) continue;
        const noCmt = tr.replace(/\/\/.*$/, '').trim();
        if (splitTop(noCmt.replace(/;$/, ''), ',').length === 1) {
          const d = parseDecl(r.code);
          if (!d) continue;
          const qdt = stripQualPrefixR14(d.type);
          if (qdt !== 'uint64' && qdt !== 'uint64_t') continue;
          const v = d.name;
          if (rParams.has(v) || rStaticVolatile.has(v) || rAmbiguous.has(v) || rAddrTaken.has(v) || rArrTypes.has(v) || rConst.has(v) || rFloats.has(v)) continue;
          if (v.startsWith('global_') || v.startsWith('g_') || v.startsWith('sp') || v.startsWith('__')) continue;
          candidates.push({ declIdx: bi, isMulti: false, decl: d, v });
        } else if (r.kind === 'decl') {
          const md = parseMultiDeclR15Post(r.code);
          if (!md || md.hasExclQual) continue;
          const qdt = stripQualPrefixR14(md.baseTy);
          if (qdt !== 'uint64' && qdt !== 'uint64_t') continue;
          for (let ii = 0; ii < md.items.length; ii++) {
            const it = md.items[ii];
            if (it.stars > 0 || it.isArr) continue;
            const v = it.name;
            if (rParams.has(v) || rStaticVolatile.has(v) || rAmbiguous.has(v) || rAddrTaken.has(v) || rArrTypes.has(v) || rConst.has(v) || rFloats.has(v)) continue;
            if (v.startsWith('global_') || v.startsWith('g_') || v.startsWith('sp') || v.startsWith('__')) continue;
            let siblingRef = false;
            for (let oj = 0; oj < md.items.length; oj++) {
              if (oj === ii) continue;
              if (it.hasInit && countIdent(it.init, md.items[oj].name) > 0) { siblingRef = true; break; }
              if (countIdent(md.items[oj].rawPart, v) > 0) { siblingRef = true; break; }
            }
            if (siblingRef) continue;
            candidates.push({ declIdx: bi, isMulti: true, decl: { name: v, init: it.hasInit ? it.init : null }, v });
          }
        }
      }

      for (let ci = 0; ci < candidates.length; ci++) {
        const cand = candidates[ci];
        const { declIdx, isMulti, decl, v } = cand;
        const writeInfos = [];
        let ok = true;
        if (decl.init != null) {
          const info = classifyPtrSrc(decl.init, rTypes, rArrTypes, rConst, rAmbiguous);
          if (!info) ok = false;
          else writeInfos.push(info);
        }

        let ptrCastCount = 0;
        let voidPtrCallWriteCount = writeInfos.filter((w) => w.isVoidPtrCall && w.hasUintptrCast).length;
        let hasVoidCast = false;
        const nonVoidCastTypes = new Set();

        for (let bi = 0; bi < body.length && ok; bi++) {
          if (bi === declIdx) continue;
          const r = body[bi];
          if (r.removed || r.blank) continue;
          if (!r.code.includes(v)) continue;
          const s = r.code;
          let lhsAssignSkipPos = -1;
          if (r.kind !== 'decl') {
            const ap = parseAssign(s.trim());
            if (ap && ap.lhs === v) {
              const info = classifyPtrSrc(ap.rhs, rTypes, rArrTypes, rConst, rAmbiguous);
              if (!info) { ok = false; break; }
              writeInfos.push(info);
              if (info.isVoidPtrCall && info.hasUintptrCast) voidPtrCallWriteCount++;
              lhsAssignSkipPos = s.indexOf(v);
            }
          }

          scanWithCallStack(s, (tok, st, end, callStack) => {
            if (!ok || tok !== v) return;
            if (st === lhsAssignSkipPos) return;
            let aft = end;
            while (aft < s.length && /\s/.test(s[aft])) aft++;
            if (aft < s.length && (
              s[aft] === '(' || s[aft] === '[' || s[aft] === '.' || s[aft] === '+' || s[aft] === '-' ||
              s.slice(aft, aft + 2) === '->' || s.slice(aft, aft + 2) === '++' || s.slice(aft, aft + 2) === '--' ||
              (s[aft] === '=' && s[aft + 1] !== '=') ||
              (aft + 1 < s.length && s[aft + 1] === '=' && '+-*/%&|^'.includes(s[aft])) ||
              (aft + 2 < s.length && s[aft + 2] === '=' && (s.slice(aft, aft + 2) === '<<' || s.slice(aft, aft + 2) === '>>'))
            )) {
              ok = false;
              return;
            }
            let bef = st;
            while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
            if (bef > 0 && ((s[bef - 1] === '&' && (bef < 2 || s[bef - 2] !== '&')) ||
                s.slice(bef - 2, bef) === '++' || s.slice(bef - 2, bef) === '--')) {
              ok = false;
              return;
            }
            if (bef > 0 && s[bef - 1] === ')') {
              const lp = matchParenBackward(s, bef - 1);
              if (lp >= 0) {
                let q = lp;
                while (q > 0 && /\s/.test(s[q - 1])) q--;
                const isSizeof = q >= 6 && s.slice(q - 6, q) === 'sizeof' && (q === 6 || !/[A-Za-z0-9_]/.test(s[q - 7]));
                if (!isSizeof && (q === 0 || !/[A-Za-z0-9_]/.test(s[q - 1]))) {
                  const castTy = s.slice(lp + 1, bef - 1).trim();
                  const normCast = normType(castTy);
                  const inVariadic = callStack.some((f) => f && VARIADIC_R14_FNS.has(f));
                  if (normCast === 'void *' || normCast === 'const void *') {
                    if (inVariadic && normCast !== 'void *') { ok = false; return; }
                    hasVoidCast = true;
                    ptrCastCount++;
                    return;
                  }
                  if (isNonConstObjPtrTypeR14(castTy)) {
                    nonVoidCastTypes.add(normCast);
                    ptrCastCount++;
                    return;
                  }
                }
              }
            }
            if (isAllowedNullCheck(s, st, end)) return;
            ok = false;
          });
        }

        const okMain = ok && (ptrCastCount + voidPtrCallWriteCount >= 2 || (hasVoidCast && nonVoidCastTypes.size === 0 && ptrCastCount + voidPtrCallWriteCount >= 1));
        if (!okMain) {
          // Component 3b: Try `const char *` promotion
          const validateConstCharSrc = (rec, rawSrc) => {
            let s = String(rawSrc ?? '').trim();
            if (!s) return null;
            if (s === '0' || s === '0ULL' || s === '0ull' || s === 'NULL') return '0';
            if (s.startsWith('(')) {
              const cp = matchParen(s, 0);
              if (cp > 1 && cp + 1 < s.length && s.slice(1, cp).trim() === 'uintptr_t') {
                s = s.slice(cp + 1).trim();
              }
            }
            const check = stripAllOuterParensR14(s);
            if (!check) return null;
            const lm = /^__hexlit(\d+)__$/.exec(check);
            if (lm) {
              const idx = Number(lm[1]);
              const lit = rec && Array.isArray(rec.lits) ? rec.lits[idx] : null;
              if (typeof lit === 'string' && lit.length >= 2 && lit[0] === '"') return check;
              return null;
            }
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(check) && !rAmbiguous.has(check) && !rFloats.has(check)) {
              const vt = normType(rTypes.get(check) ?? '');
              if (vt === 'char *' || vt === 'const char *') return check;
            }
            return null;
          };

          let okCc = true;
          let ccCnt = 0;
          let ccInitStripped = '';
          if (decl.init != null) {
            const si = validateConstCharSrc(body[declIdx], decl.init);
            if (si == null) okCc = false;
            else ccInitStripped = si;
          }
          for (let bi = 0; bi < body.length && okCc; bi++) {
            if (bi === declIdx) continue;
            const r = body[bi];
            if (r.removed || r.blank || !r.code.includes(v)) continue;
            const s = r.code;
            let assignLhsEnd = 0;
            let isVAssign = false;
            if (r.kind !== 'decl') {
              const ap = parseAssign(s.trim());
              if (ap && ap.lhs === v) {
                if (validateConstCharSrc(r, ap.rhs) == null) { okCc = false; break; }
                isVAssign = true;
                const eqPos = s.indexOf('=');
                if (eqPos >= 0) assignLhsEnd = eqPos + 1;
              }
            }
            const callStack = [];
            let pos = 0;
            while (pos < s.length && okCc) {
              const ch = s[pos];
              if (ch === '"' || ch === "'") {
                const qch = s[pos++];
                while (pos < s.length) { if (s[pos] === '\\') { pos += 2; continue; } if (s[pos] === qch) { pos++; break; } pos++; }
                continue;
              }
              if (ch === '(') {
                let b = pos; while (b > 0 && /\s/.test(s[b - 1])) b--;
                let fn = '';
                if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
                  let fs = b; while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
                  const cand = s.slice(fs, b);
                  if (!isKeywordOrTypeWordR14(cand)) fn = cand;
                }
                callStack.push(fn); pos++; continue;
              }
              if (ch === ')' && callStack.length > 0) { callStack.pop(); pos++; continue; }
              if (/[A-Za-z_]/.test(ch)) {
                const st = pos;
                while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos])) pos++;
                const end = pos;
                if (s.slice(st, end) !== v) continue;
                if (isVAssign && st < assignLhsEnd) continue;
                let aft = end; while (aft < s.length && /\s/.test(s[aft])) aft++;
                if (aft < s.length) {
                  const ac = s[aft];
                  if (ac === '[' || ac === '(' || ac === '.' || ac === '+' || ac === '-') { okCc = false; break; }
                  if (ac === '=' && s[aft + 1] !== '=') { okCc = false; break; }
                  if (s[aft + 1] === '=' && '+-*/%&|^'.includes(ac)) { okCc = false; break; }
                  if (s[aft + 2] === '=' && ((ac === '<' && s[aft + 1] === '<') || (ac === '>' && s[aft + 1] === '>'))) { okCc = false; break; }
                }
                let bef = st; while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
                if (bef > 0 && s[bef - 1] === ')') {
                  const lp = matchParenBackward(s, bef - 1);
                  if (lp >= 0) {
                    let q = lp; while (q > 0 && /\s/.test(s[q - 1])) q--;
                    const isSizeof = q >= 6 && s.slice(q - 6, q) === 'sizeof' && (q === 6 || !/[A-Za-z0-9_]/.test(s[q - 7]));
                    if (!isSizeof && (q === 0 || !/[A-Za-z0-9_]/.test(s[q - 1]))) {
                      const castTy = s.slice(lp + 1, bef - 1).trim();
                      const normCast = normType(castTy);
                      const inVariadic = callStack.some((f) => f && VARIADIC_R14_FNS.has(f));
                      if (normCast === 'const char *') { ccCnt++; continue; }
                      if (normCast === 'const void *') { continue; }
                      okCc = false; break;
                    }
                  }
                }
                if (isAllowedNullCheck(s, st, end)) continue;
                okCc = false;
                continue;
              }
              pos++;
            }
          }
          if (!okCc || ccCnt < 1) continue;

          const newDeclCode = decl.init != null ? `const char *${v} = ${ccInitStripped};` : `const char *${v};`;
          let promotedDeclIdx = declIdx;
          if (!isMulti) {
            body[declIdx].code = newDeclCode;
          } else {
            const curMd = parseMultiDeclR15Post(body[declIdx].code);
            const matchIi = curMd ? curMd.items.findIndex((it) => it.name === v) : -1;
            if (matchIi < 0) continue;
            if (curMd.items.length <= 1) {
              body[declIdx].code = newDeclCode;
            } else {
              body[declIdx].code = buildMultiDeclWithoutR15(curMd.baseTy, curMd.items, matchIi);
              const newDeclRec = {
                indent: bodyIndent,
                code: newDeclCode,
                cmt: '',
                kind: 'decl',
                blank: false,
                removed: false,
                lits: Array.isArray(body[declIdx].lits) ? [...body[declIdx].lits] : [],
              };
              const insAt = declIdx + 1;
              body.splice(insAt, 0, newDeclRec);
              declRecs.add(newDeclRec);
              promotedDeclIdx = insAt;
              for (let k = ci + 1; k < candidates.length; k++) {
                if (candidates[k].declIdx > declIdx) candidates[k].declIdx++;
              }
            }
          }
          rTypes.set(v, 'const char *');
          rPtrArr.add(v);
          rConst.add(v);

          for (let bi = 0; bi < body.length; bi++) {
            if (bi === declIdx || bi === promotedDeclIdx) continue;
            const r = body[bi];
            if (r.removed || r.blank || !r.code.includes(v)) continue;
            if (r.kind !== 'decl') {
              const ap = parseAssign(r.code.trim());
              if (ap && ap.lhs === v) {
                const newSrc = validateConstCharSrc(r, ap.rhs);
                if (newSrc != null && newSrc !== ap.rhs.trim()) {
                  r.code = `${v} = ${newSrc};`;
                }
              }
            }
            const s = r.code;
            const callStack = [];
            let out = '', copied = 0, pos = 0;
            while (pos < s.length) {
              if (s[pos] === '"' || s[pos] === "'") {
                const qch = s[pos++];
                while (pos < s.length) { if (s[pos] === '\\') { pos += 2; continue; } if (s[pos] === qch) { pos++; break; } pos++; }
                continue;
              }
              if (s[pos] === '(') {
                let b = pos; while (b > 0 && /\s/.test(s[b - 1])) b--;
                let fn = '';
                if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
                  let fs = b; while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
                  const cand = s.slice(fs, b);
                  if (!isKeywordOrTypeWordR14(cand)) fn = cand;
                }
                if (!fn) {
                  const cp = matchParen(s, pos);
                  if (cp > pos + 1) {
                    const normCast = normType(s.slice(pos + 1, cp).trim());
                    if (normCast === 'const char *') {
                      let q = cp + 1; while (q < s.length && /\s/.test(s[q])) q++;
                      if (s.startsWith(v, q) && (q + v.length === s.length || !/[A-Za-z0-9_]/.test(s[q + v.length]))) {
                        out += s.slice(copied, pos) + v;
                        copied = q + v.length;
                        pos = copied;
                        continue;
                      }
                    }
                  }
                }
                callStack.push(fn); pos++; continue;
              }
              if (s[pos] === ')' && callStack.length > 0) { callStack.pop(); pos++; continue; }
              if ((s.startsWith('0ULL', pos) || s.startsWith('0ull', pos)) &&
                  (pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1])) &&
                  (pos + 4 === s.length || !/[A-Za-z0-9_]/.test(s[pos + 4]))) {
                let befZ = pos; while (befZ > 0 && /\s/.test(s[befZ - 1])) befZ--;
                let aftZ = pos + 4; while (aftZ < s.length && /\s/.test(s[aftZ])) aftZ++;
                let matchesV = false;
                if (befZ >= 2 && (s.slice(befZ - 2, befZ) === '==' || s.slice(befZ - 2, befZ) === '!=')) {
                  let b2 = befZ - 2; while (b2 > 0 && /\s/.test(s[b2 - 1])) b2--;
                  if (b2 >= v.length && s.slice(b2 - v.length, b2) === v && (b2 === v.length || !/[A-Za-z0-9_]/.test(s[b2 - v.length - 1]))) matchesV = true;
                } else if (aftZ + 2 <= s.length && (s.slice(aftZ, aftZ + 2) === '==' || s.slice(aftZ, aftZ + 2) === '!=')) {
                  let a2 = aftZ + 2; while (a2 < s.length && /\s/.test(s[a2])) a2++;
                  if (s.startsWith(v, a2) && (a2 + v.length === s.length || !/[A-Za-z0-9_]/.test(s[a2 + v.length]))) matchesV = true;
                }
                if (matchesV) { out += s.slice(copied, pos) + '0'; copied = pos + 4; pos = copied; continue; }
              }
              pos++;
            }
            if (copied > 0) r.code = out + s.slice(copied);
          }
          continue;
        }

        let targetType = 'void *';
        if (nonVoidCastTypes.size === 1) {
          const singleT = [...nonVoidCastTypes][0];
          const allSrcCompat = writeInfos.every((w) => w.kind === 'null' || w.ptrType === 'void *' || w.ptrType === singleT);
          if (allSrcCompat) targetType = singleT;
        }

        const newDeclCode = decl.init != null
          ? `${targetType}${v} = ${writeInfos[0].stripped};`
          : `${targetType}${v};`;
        let promotedDeclIdx = declIdx;
        if (!isMulti) {
          body[declIdx].code = newDeclCode;
        } else {
          const curMd = parseMultiDeclR15Post(body[declIdx].code);
          const matchIi = curMd ? curMd.items.findIndex((it) => it.name === v) : -1;
          if (matchIi < 0) continue;
          if (curMd.items.length <= 1) {
            body[declIdx].code = newDeclCode;
          } else {
            body[declIdx].code = buildMultiDeclWithoutR15(curMd.baseTy, curMd.items, matchIi);
            const newDeclRec = {
              indent: bodyIndent,
              code: newDeclCode,
              cmt: '',
              kind: 'decl',
              blank: false,
              removed: false,
              lits: [],
            };
            const insAt = declIdx + 1;
            body.splice(insAt, 0, newDeclRec);
            declRecs.add(newDeclRec);
            promotedDeclIdx = insAt;
            for (let k = ci + 1; k < candidates.length; k++) {
              if (candidates[k].declIdx > declIdx) candidates[k].declIdx++;
            }
          }
        }
        rTypes.set(v, targetType);
        rPtrArr.add(v);

        const rewriteLine = (s) => {
          const callStack = [];
          let out = '', copied = 0, pos = 0;
          while (pos < s.length) {
            if (s[pos] === '"' || s[pos] === "'") {
              const qch = s[pos++];
              while (pos < s.length) {
                if (s[pos] === '\\') { pos += 2; continue; }
                if (s[pos] === qch) { pos++; break; }
                pos++;
              }
              continue;
            }
            if (s[pos] === '(') {
              let b = pos;
              while (b > 0 && /\s/.test(s[b - 1])) b--;
              let fn = '';
              if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
                let fs = b;
                while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
                const cand = s.slice(fs, b);
                if (!isKeywordOrTypeWordR14(cand)) fn = cand;
              }
              if (!fn) {
                const cp = matchParen(s, pos);
                if (cp > pos + 1) {
                  const castTy = s.slice(pos + 1, cp).trim();
                  const normCast = normType(castTy);
                  const inVariadic = callStack.some((f) => f && VARIADIC_R14_FNS.has(f));
                  const shouldStrip = ((normCast === 'void *' || normCast === 'const void *') && (!inVariadic || (targetType === 'void *' && normCast === 'void *'))) ||
                    (targetType !== 'void *' && normCast === targetType);
                  if (shouldStrip) {
                    let q = cp + 1;
                    while (q < s.length && /\s/.test(s[q])) q++;
                    if (s.startsWith(v, q) && (q + v.length === s.length || !/[A-Za-z0-9_]/.test(s[q + v.length]))) {
                      const vEnd = q + v.length;
                      let b2 = pos - 1;
                      while (b2 >= 0 && /\s/.test(s[b2])) b2--;
                      let a2 = vEnd;
                      while (a2 < s.length && /\s/.test(s[a2])) a2++;
                      if (b2 >= copied && s[b2] === '(' && a2 < s.length && s[a2] === ')') {
                        let a3 = a2 + 1;
                        while (a3 < s.length && /\s/.test(s[a3])) a3++;
                        if (a3 < s.length && s[a3] === '[') {
                          out += s.slice(copied, b2) + v;
                          copied = a2 + 1;
                          pos = copied;
                          continue;
                        }
                      }
                      out += s.slice(copied, pos) + v;
                      copied = vEnd;
                      pos = copied;
                      continue;
                    }
                  }
                }
              }
              callStack.push(fn);
              pos++;
              continue;
            }
            if (s[pos] === ')' && callStack.length > 0) {
              callStack.pop();
              pos++;
              continue;
            }
            if ((s.startsWith('0ULL', pos) || s.startsWith('0ull', pos)) &&
                (pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1])) &&
                (pos + 4 === s.length || !/[A-Za-z0-9_]/.test(s[pos + 4]))) {
              let befZ = pos;
              while (befZ > 0 && /\s/.test(s[befZ - 1])) befZ--;
              let aftZ = pos + 4;
              while (aftZ < s.length && /\s/.test(s[aftZ])) aftZ++;
              let matchesV = false;
              if (befZ >= 2 && (s.slice(befZ - 2, befZ) === '==' || s.slice(befZ - 2, befZ) === '!=')) {
                let b2 = befZ - 2;
                while (b2 > 0 && /\s/.test(s[b2 - 1])) b2--;
                if (b2 >= v.length && s.slice(b2 - v.length, b2) === v && (b2 === v.length || !/[A-Za-z0-9_]/.test(s[b2 - v.length - 1]))) {
                  matchesV = true;
                }
              } else if (aftZ + 2 <= s.length && (s.slice(aftZ, aftZ + 2) === '==' || s.slice(aftZ, aftZ + 2) === '!=')) {
                let a2 = aftZ + 2;
                while (a2 < s.length && /\s/.test(s[a2])) a2++;
                if (s.startsWith(v, a2) && (a2 + v.length === s.length || !/[A-Za-z0-9_]/.test(s[a2 + v.length]))) {
                  matchesV = true;
                }
              }
              if (matchesV) {
                out += s.slice(copied, pos) + '0';
                copied = pos + 4;
                pos = copied;
                continue;
              }
            }
            pos++;
          }
          return copied === 0 ? s : out + s.slice(copied);
        };

        for (let bi = 0; bi < body.length; bi++) {
          if (bi === declIdx || bi === promotedDeclIdx) continue;
          const r = body[bi];
          if (r.removed || r.blank || !r.code.includes(v)) continue;
          if (r.kind !== 'decl') {
            const ap = parseAssign(r.code.trim());
            if (ap && ap.lhs === v) {
              const info = classifyPtrSrc(ap.rhs, rTypes, rArrTypes, rConst, rAmbiguous);
              if (info) {
                r.code = `${v} = ${rewriteLine(info.stripped)};`;
                continue;
              }
            }
          }
          const next = rewriteLine(r.code);
          if (next !== r.code) r.code = next;
        }
      }
    };

    // Round 14 Pass B: Alias variables cast to the same non-void* T* >= 2 times
    const aliasMultiPtrCastLocalsPost = () => {
      const { rTypes, rArrTypes, rFloats, rParams, rConst, rStaticVolatile, rAmbiguous, rAddrTaken, rHasGotoOrLabel } = collectR14StatePost();
      const allIdents = new Set();
      if (sigRec.code) {
        for (const m of sigRec.code.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) allIdents.add(m[0]);
      }
      const forInitVars = new Set();
      const multiDeclVars = new Set();
      for (const r of body) {
        if (r.removed || r.blank) continue;
        for (const m of r.code.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) allIdents.add(m[0]);
        const tr = r.code.trim();
        const fm = /^for\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_\s*]+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(tr);
        if (fm && !isKeywordOrTypeWordR14(fm[1])) forInitVars.add(fm[1]);
        if (r.kind === 'decl') {
          const noCmt = tr.replace(/\/\/.*$/, '').replace(/;$/, '').trim();
          const items = splitTop(noCmt, ',');
          if (items.length > 1) {
            const md = parseMultiDeclR15Post(r.code);
            if (md && r.indent === bodyIndent && !md.hasExclQual) {
              for (const it of md.items) {
                if (it.isArr) multiDeclVars.add(it.name);
              }
            } else {
              for (const it of items) {
                const nm = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*(?:=.*)?$/.exec(it.trim());
                if (nm) multiDeclVars.add(nm[1]);
              }
            }
          }
        }
      }

      const is64Int = (vt) => /^(?:(?:const|register)\s+)*(?:uint64|uint64_t|int64_t|int64|uintptr_t|size_t)$/.test(String(vt ?? '').trim());
      const candidates = [];
      const seenCand = new Set();
      const addCand = (x) => {
        if (seenCand.has(x)) return;
        seenCand.add(x);
        if (rStaticVolatile.has(x) || rAmbiguous.has(x) || rConst.has(x) || rFloats.has(x) ||
            forInitVars.has(x) || multiDeclVars.has(x)) return;
        if (x.startsWith('global_') || x.startsWith('g_')) return;
        if (rArrTypes.has(x)) {
          const at = rArrTypes.get(x);
          if (!isConstQualifiedR14(at)) candidates.push({ x, xTypeNorm: normType(`${at} *`) });
          return;
        }
        if (rAddrTaken.has(x)) return;
        const vt = rTypes.get(x) ?? '';
        if (is64Int(vt) || isNonConstObjPtrTypeR14(vt)) {
          candidates.push({ x, xTypeNorm: normType(vt) });
        }
      };
      for (const pk of rParams) addCand(pk);
      for (const ak of rArrTypes.keys()) addCand(ak);
      for (const vk of rTypes.keys()) addCand(vk);

      const ptrElemSzR17 = (ty) => {
        if (!ty || !ty.endsWith(' *')) return 0;
        const b = ty.slice(0, -2).trim();
        if (b === 'uint8_t' || b === 'int8_t' || b === 'char' || b === 'unsigned char' || b === 'signed char') return 1;
        if (b === 'uint16_t' || b === 'int16_t') return 2;
        if (b === 'uint32_t' || b === 'int32_t' || b === 'uint32' || b === 'int32' || b === 'float') return 4;
        if (b === 'uint64' || b === 'uint64_t' || b === 'int64_t' || b === 'int64' || b === 'double') return 8;
        if (b === 'uint128') return 16;
        return 0;
      };
      const isInSizeofR14 = (s, pos) => {
        let d = 0;
        for (let i = pos - 1; i >= 0; i--) {
          const c = s[i];
          if (c === ')') d++;
          else if (c === '(') {
            if (d > 0) d--;
            else {
              let k = i;
              while (k > 0 && /\s/.test(s[k - 1])) k--;
              if (k >= 6 && s.slice(k - 6, k) === 'sizeof' && (k === 6 || !/[A-Za-z0-9_]/.test(s[k - 7]))) {
                return true;
              }
            }
          }
        }
        return false;
      };

      for (const { x, xTypeNorm } of candidates) {
        // Round 17 Component 1: Direct same-type `((T *)x)[k]` -> `x[k]` when x already has exact non-const non-void type `T *`
        if (ptrElemSzR17(xTypeNorm) > 0) {
          for (let bi = 0; bi < body.length; bi++) {
            const r = body[bi];
            if (r.removed || r.blank || r.kind === 'decl' || !r.code.includes(x)) continue;
            const s = r.code;
            const callStack = [];
            let out = '', copied = 0, pos = 0;
            while (pos < s.length) {
              if (s[pos] === '"' || s[pos] === "'") {
                const qch = s[pos++];
                while (pos < s.length) { if (s[pos] === '\\') { pos += 2; continue; } if (s[pos] === qch) { pos++; break; } pos++; }
                continue;
              }
              if (s[pos] === '(') {
                let b = pos; while (b > 0 && /\s/.test(s[b - 1])) b--;
                let fn = '';
                if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
                  let fs = b; while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
                  const cand = s.slice(fs, b);
                  if (!isKeywordOrTypeWordR14(cand)) fn = cand;
                }
                if (!fn) {
                  const cp = matchParen(s, pos);
                  if (cp > pos + 1) {
                    const castTy = s.slice(pos + 1, cp).trim();
                    const normCast = normType(castTy);
                    const inVariadic = callStack.some((f) => f && VARIADIC_R14_FNS.has(f));
                    if (!inVariadic && normCast === xTypeNorm && isNonConstObjPtrTypeR14(castTy)) {
                      let q = cp + 1; while (q < s.length && /\s/.test(s[q])) q++;
                      if (s.startsWith(x, q) && (q + x.length === s.length || !/[A-Za-z0-9_]/.test(s[q + x.length]))) {
                        let bLp = pos - 1; while (bLp >= 0 && /\s/.test(s[bLp])) bLp--;
                        let aft = q + x.length; while (aft < s.length && /\s/.test(s[aft])) aft++;
                        if (bLp >= copied && s[bLp] === '(' && aft < s.length && s[aft] === ')') {
                          let bOuter = bLp - 1; while (bOuter >= 0 && /\s/.test(s[bOuter])) bOuter--;
                          const badBeforeOuter = bOuter >= 0 && (/[A-Za-z0-9_.]/.test(s[bOuter]) || (bOuter >= 1 && s[bOuter - 1] === '-' && s[bOuter] === '>'));
                          let aRp = aft + 1; while (aRp < s.length && /\s/.test(s[aRp])) aRp++;
                          const inSz = isInSizeofR14(s, bLp);
                          if (!badBeforeOuter && !inSz && aRp < s.length && s[aRp] === '[') {
                            out += s.slice(copied, bLp) + x;
                            copied = aft + 1;
                            pos = copied;
                            continue;
                          }
                        }
                      }
                    }
                  }
                }
                callStack.push(fn); pos++; continue;
              }
              if (s[pos] === ')' && callStack.length > 0) { callStack.pop(); pos++; continue; }
              pos++;
            }
            if (copied > 0) r.code = out + s.slice(copied);
          }
        }

        let lastDeclIdx = -1;
        let pastTopDecls = false;
        let declIdx = -1;
        let declHasInit = false;
        const writeIndices = [];

        for (let bi = 0; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank) continue;
          const isArrTopRec = /^(?:_Alignas\(\s*\d+\s*\)\s+)?(?!(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b)(?:[A-Za-z_][A-Za-z0-9_\s]*?)\s+[A-Za-z_][A-Za-z0-9_]*\s*\[[^\]]+\]\s*(?:=[^;]*)?;/.test(r.code.trim());
          const isDeclRec = r.kind === 'decl' || isArrTopRec || (parseDecl(r.code) != null && !/^return\b/.test(r.code.trim()));
          if (!pastTopDecls && isDeclRec && r.indent === bodyIndent) {
            lastDeclIdx = bi;
          } else if (!isDeclRec) {
            pastTopDecls = true;
          }
          const md = parseMultiDeclR15Post(r.code);
          if (isDeclRec || md) {
            const d = parseDecl(r.code);
            if (d && d.name === x) {
              declIdx = bi;
              declHasInit = d.init != null;
              continue;
            }
            if (md) {
              const foundIt = md.items.find((it) => it.name === x);
              if (foundIt) {
                declIdx = bi;
                declHasInit = foundIt.hasInit;
                continue;
              }
            }
            const arrM = /^(?:_Alignas\(\s*\d+\s*\)\s+)?(?!(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b)(?:[A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\]\s*(?:=[^;]*)?;/.exec(r.code.trim());
            if (arrM && arrM[1] === x) {
              declIdx = bi;
              continue;
            }
          }
          if (!rArrTypes.has(x) && writesAnywhere(r.code, x)) {
            writeIndices.push(bi);
          }
        }

        let insBi = -1;
        let minCastBi = 0;
        if (rParams.has(x) || rArrTypes.has(x)) {
          if (writeIndices.length !== 0) continue;
          if (rArrTypes.has(x) && (declIdx < 0 || body[declIdx].indent !== bodyIndent || declIdx > lastDeclIdx)) continue;
          insBi = lastDeclIdx + 1;
          minCastBi = insBi;
        } else if (declIdx >= 0 && body[declIdx].indent === bodyIndent && declHasInit && writeIndices.length === 0) {
          insBi = declIdx + 1;
          minCastBi = insBi;
        } else if (writeIndices.length === 1) {
          const wIdx = writeIndices[0];
          if (declIdx >= 0 && wIdx <= declIdx) continue;
          let firstCfBi = body.length;
          for (let cbi = 0; cbi < body.length; cbi++) {
            const cr = body[cbi];
            if (cr.removed || cr.blank) continue;
            const crc = cr.code.trim();
            if (LABEL_RE.test(crc) || /^(?:case\b|default\s*:|switch\b|if\b|else\b|for\b|while\b|do\b)/.test(crc) || countIdent(cr.code, 'goto') > 0) {
              firstCfBi = cbi;
              break;
            }
          }
          if (wIdx >= firstCfBi) continue;
          const wr = body[wIdx];
          if (wr.indent !== bodyIndent || wr.kind === 'decl' || declRecs.has(wr)) continue;
          const ap = parseAssign(wr.code.trim());
          const isUptrCallRhsR20 = (rhs) => {
            const t = rhs.trim();
            if (!t.startsWith('(uintptr_t)')) return false;
            const r2 = t.slice(11).trim();
            const cm = /^[A-Za-z_][A-Za-z0-9_]*\s*\(/.exec(r2);
            if (!cm) return false;
            const lp0 = r2.indexOf('(');
            return lp0 > 0 && matchParen(r2, lp0) === r2.length - 1;
          };
          if (!ap || ap.lhs !== x || (countIdent(ap.rhs, x) > 0 && !isUptrCallRhsR20(ap.rhs))) continue;
          let prevIdx = wIdx - 1;
          while (prevIdx >= 0 && (body[prevIdx].removed || body[prevIdx].blank)) prevIdx--;
          if (prevIdx >= 0) {
            const pc = body[prevIdx].code.trim();
            if (BRACELESS_HEAD_RE.test(pc) || /^do\s*$/.test(pc) || /^(?:case\b|default\s*:)/.test(pc)) continue;
          }
          insBi = wIdx + 1;
          minCastBi = wIdx + 1;
        } else {
          continue;
        }

        const occsByType = new Map();
        for (let bi = minCastBi; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || !r.code.includes(x)) continue;
          const s = r.code;
          const callStack = [];
          let pos = 0;
          while (pos < s.length) {
            if (s[pos] === '"' || s[pos] === "'") {
              const qch = s[pos++];
              while (pos < s.length) {
                if (s[pos] === '\\') { pos += 2; continue; }
                if (s[pos] === qch) { pos++; break; }
                pos++;
              }
              continue;
            }
            if (s[pos] === '(') {
              let b = pos;
              while (b > 0 && /\s/.test(s[b - 1])) b--;
              let fn = '';
              if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
                let fs = b;
                while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
                const cand = s.slice(fs, b);
                if (!isKeywordOrTypeWordR14(cand)) fn = cand;
              }
              if (!fn) {
                const cp = matchParen(s, pos);
                if (cp > pos + 1) {
                  const castTy = s.slice(pos + 1, cp).trim();
                  const normCast = normType(castTy);
                  const inVariadic = callStack.some((f) => f && VARIADIC_R14_FNS.has(f));
                  const ptrElemSz = (nt) => {
                    if (nt === 'uint8_t *' || nt === 'int8_t *' || nt === 'char *' || nt === 'unsigned char *' || nt === 'signed char *') return 1;
                    if (nt === 'uint16_t *' || nt === 'int16_t *') return 2;
                    if (nt === 'uint32_t *' || nt === 'int32_t *' || nt === 'uint32 *' || nt === 'int32 *' || nt === 'float *') return 4;
                    if (nt === 'uint64 *' || nt === 'uint64_t *' || nt === 'int64_t *' || nt === 'int64 *' || nt === 'double *') return 8;
                    if (nt === 'uint128 *') return 16;
                    return 0;
                  };
                  const isSimpleIdx = (kStr) => {
                    const ks = kStr.trim();
                    if (!ks) return false;
                    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ks) || parseNonnegU64LitR14(ks) !== null) return true;
                    if (ks[0] === '(' && matchParen(ks, 0) === ks.length - 1) {
                      if (!ks.slice(1, -1).trim()) return false;
                      for (let ii = 1, dp = 0; ii + 1 < ks.length; ii++) {
                        if (ks[ii] === '(' || ks[ii] === '[') dp++;
                        else if ((ks[ii] === ')' || ks[ii] === ']') && dp > 0) dp--;
                        else if (dp === 0 && (ks[ii] === ',' || ks[ii] === ';' || ks[ii] === '=')) return false;
                      }
                      return true;
                    }
                    return false;
                  };
                  const parseScaledOff = (offStr, elemSz) => {
                    const o = offStr.trim();
                    if (!o || elemSz === 0) return null;
                    if (elemSz === 1) {
                      if (!isSimpleIdx(o)) return null;
                      return o;
                    }
                    const cval = parseNonnegU64LitR14(o);
                    if (cval !== null) {
                      if (cval % BigInt(elemSz) !== 0n) return null;
                      const q = cval / BigInt(elemSz);
                      if (q > 0xFFFFFFFFn) return null;
                      return String(q);
                    }
                    let mulPos = -1;
                    for (let ii = 0, dp = 0, brk = 0; ii < o.length; ii++) {
                      const ch = o[ii];
                      if (ch === '"' || ch === "'") return null;
                      if (ch === '(') dp++;
                      else if (ch === ')' && dp > 0) dp--;
                      else if (ch === '[') brk++;
                      else if (ch === ']' && brk > 0) brk--;
                      else if (dp === 0 && brk === 0) {
                        if (ch === '*') {
                          if (mulPos >= 0) return null;
                          mulPos = ii;
                        } else if ('+-/%,?:=&|^<>;'.includes(ch)) {
                          return null;
                        }
                      }
                    }
                    if (mulPos <= 0 || mulPos + 1 >= o.length) return null;
                    const lhs = o.slice(0, mulPos).trim();
                    const rhs = o.slice(mulPos + 1).trim();
                    const rv = parseNonnegU64LitR14(rhs);
                    if (rv !== null && rv === BigInt(elemSz) && isSimpleIdx(lhs)) {
                      return (lhs[0] === '(' && matchParen(lhs, 0) === lhs.length - 1) ? lhs.slice(1, -1).trim() : lhs;
                    }
                    const lv = parseNonnegU64LitR14(lhs);
                    if (lv !== null && lv === BigInt(elemSz) && isSimpleIdx(rhs)) {
                      return (rhs[0] === '(' && matchParen(rhs, 0) === rhs.length - 1) ? rhs.slice(1, -1).trim() : rhs;
                    }
                    return null;
                  };
                  const isInSizeofAt = (idxPos) => isInSizeofR14(s, idxPos);

                  const isCCharR20 = normCast === 'const char *' && xTypeNorm !== 'char *' && xTypeNorm !== 'const char *';
                  if (!inVariadic && normCast !== 'void *' && normCast !== xTypeNorm && (isNonConstObjPtrTypeR14(castTy) || isCCharR20)) {
                    let q = cp + 1;
                    while (q < s.length && /\s/.test(s[q])) q++;
                    const xIsByteStride = /^(?:uint64|uint64_t|int64|int64_t|uintptr_t|size_t|unsigned long long|long long|unsigned long|long)$/.test(stripQualPrefixR14(xTypeNorm ?? '')) || ptrElemSz(xTypeNorm) === 1;
                    if (s.startsWith(x, q) && (q + x.length === s.length || !/[A-Za-z0-9_]/.test(s[q + x.length]))) {
                      const xEnd = q + x.length;
                      let aft = xEnd;
                      while (aft < s.length && /\s/.test(s[aft])) aft++;
                      let prev = pos - 1;
                      while (prev >= 0 && /\s/.test(s[prev])) prev--;
                      const isDeref = prev >= 0 && s[prev] === '*';

                      // Subcase 1b: `*((T *)x + k)`
                      let matched1b = false;
                      if (!isCCharR20 && !isDeref && prev >= 0 && s[prev] === '(' && aft < s.length && s[aft] === '+' && s[aft + 1] !== '+') {
                        const outerLp = prev;
                        let bOuter = outerLp - 1;
                        while (bOuter >= 0 && /\s/.test(s[bOuter])) bOuter--;
                        if (bOuter >= 0 && s[bOuter] === '*' && ptrElemSz(normCast) > 0) {
                          const outerRp = matchParen(s, outerLp);
                          if (outerRp > aft && !isInSizeofAt(bOuter)) {
                            const kExpr = s.slice(aft + 1, outerRp).trim();
                            if (isSimpleIdx(kExpr)) {
                              const idxStr = (kExpr[0] === '(' && matchParen(kExpr, 0) === kExpr.length - 1) ? kExpr.slice(1, -1).trim() : kExpr;
                              if (!occsByType.has(normCast)) occsByType.set(normCast, []);
                              occsByType.get(normCast).push({ bi, start: bOuter, end: outerRp + 1, idxExpr: idxStr });
                              matched1b = true;
                            }
                          }
                        }
                      }

                      if (!matched1b) {
                        const badAft = aft < s.length && (
                          (!isDeref && (s[aft] === '+' || s[aft] === '-')) ||
                          s[aft] === '[' || s[aft] === '(' ||
                          s[aft] === '.' || s.slice(aft, aft + 2) === '->' ||
                          s.slice(aft, aft + 2) === '++' || s.slice(aft, aft + 2) === '--'
                        );
                        let badPrev = false;
                        if (prev >= 0) {
                          if (s[prev] === '&' && (prev === 0 || s[prev - 1] !== '&')) badPrev = true;
                          if (isInSizeofAt(pos)) badPrev = true;
                        }
                        let matched1c = false;
                        if (!isCCharR20 && !isDeref && prev >= 0 && s[prev] === '(' && aft < s.length && s[aft] === ')' && ptrElemSz(normCast) > 0) {
                          const outerLp = prev;
                          let bOuter = outerLp - 1;
                          while (bOuter >= 0 && /\s/.test(s[bOuter])) bOuter--;
                          const badBeforeOuter = bOuter >= 0 && (/[A-Za-z0-9_.]/.test(s[bOuter]) || (bOuter >= 1 && s[bOuter - 1] === '-' && s[bOuter] === '>'));
                          let aRp = aft + 1;
                          while (aRp < s.length && /\s/.test(s[aRp])) aRp++;
                          if (!badBeforeOuter && aRp < s.length && s[aRp] === '[' && !isInSizeofAt(outerLp)) {
                            if (!occsByType.has(normCast)) occsByType.set(normCast, []);
                            occsByType.get(normCast).push({ bi, start: outerLp, end: aft + 1, idxExpr: null });
                            matched1c = true;
                          }
                        }
                        if (!matched1c && !badAft && !badPrev && !(isCCharR20 && isDeref)) {
                          if (!occsByType.has(normCast)) occsByType.set(normCast, []);
                          occsByType.get(normCast).push({ bi, start: pos, end: xEnd, idxExpr: null });
                        }
                      }
                    } else if (!isCCharR20 && xIsByteStride && q < s.length && s[q] === '(') {
                      // Case 2: `*(T *)(x + off)` strictly when x has 1-byte stride
                      let prev = pos - 1;
                      while (prev >= 0 && /\s/.test(s[prev])) prev--;
                      const elemSz = ptrElemSz(normCast);
                      if (prev >= 0 && s[prev] === '*' && elemSz > 0 && !isInSizeofAt(prev)) {
                        const exprRp = matchParen(s, q);
                        if (exprRp > q + 1) {
                          let xPos = q + 1;
                          while (xPos < exprRp && /\s/.test(s[xPos])) xPos++;
                          if (s.startsWith(x, xPos) && (xPos + x.length >= exprRp || !/[A-Za-z0-9_]/.test(s[xPos + x.length]))) {
                            let aft = xPos + x.length;
                            while (aft < exprRp && /\s/.test(s[aft])) aft++;
                            if (aft < exprRp && s[aft] === '+' && s[aft + 1] !== '+') {
                              const offStr = s.slice(aft + 1, exprRp).trim();
                              const idxStr = parseScaledOff(offStr, elemSz);
                              if (idxStr) {
                                if (!occsByType.has(normCast)) occsByType.set(normCast, []);
                                occsByType.get(normCast).push({ bi, start: prev, end: exprRp + 1, idxExpr: idxStr });
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
              callStack.push(fn);
              pos++;
              continue;
            }
            if (s[pos] === ')' && callStack.length > 0) {
              callStack.pop();
              pos++;
              continue;
            }
            pos++;
          }
        }

        let bestType = '';
        let bestOccs = null;
        for (const [ty, occs] of occsByType.entries()) {
          if (!bestOccs || occs.length > bestOccs.length) {
            bestType = ty;
            bestOccs = occs;
          }
        }
        const bestCnt = bestOccs ? bestOccs.length : 0;

        // Round 20 Component 1b: Count exact full-arg `(void *)x` / `(const void *)x` in stdlib void* calls
        const kStdlibVoidFnsR20 = [
          'memcpy', 'memmove', 'memset', 'memcmp', 'free', 'bzero', 'realloc',
          'munmap', 'mprotect', 'qsort', 'fread', 'shmdt', 'fwrite', 'memchr', 'bsearch',
        ];
        let voidCallCnt = 0;
        if (!rArrTypes.has(x) && !xTypeNorm.includes('*') && !rConst.has(x)) {
          for (let bi = minCastBi; bi < body.length; bi++) {
            const r = body[bi];
            if (r.removed || r.blank || !r.code.includes('void') || countIdent(r.code, x) === 0) continue;
            const s = r.code;
            for (let pos = 0; pos < s.length; pos++) {
              const ch = s[pos];
              if (ch === '"' || ch === "'") {
                const q = ch; pos++;
                while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
                continue;
              }
              if (ch === '/' && s[pos + 1] === '/') break;
              if (ch === '/' && s[pos + 1] === '*') {
                pos += 2;
                while (pos + 1 < s.length && !(s[pos] === '*' && s[pos + 1] === '/')) pos++;
                pos++;
                continue;
              }
              let matchedFn = -1;
              for (let fi = 0; fi < kStdlibVoidFnsR20.length; fi++) {
                const fn = kStdlibVoidFnsR20[fi];
                if (s.startsWith(fn, pos) && (pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]))) {
                  let bp = pos;
                  while (bp > 0 && /\s/.test(s[bp - 1])) bp--;
                  if (bp > 0 && (s[bp - 1] === '.' || (bp >= 2 && s[bp - 2] === '-' && s[bp - 1] === '>'))) continue;
                  let lp = pos + fn.length;
                  while (lp < s.length && /\s/.test(s[lp])) lp++;
                  if (lp < s.length && s[lp] === '(') { matchedFn = fi; break; }
                }
              }
              if (matchedFn < 0) continue;
              let lp = pos + kStdlibVoidFnsR20[matchedFn].length;
              while (lp < s.length && /\s/.test(s[lp])) lp++;
              const rp = matchParen(s, lp);
              if (rp < 0) continue;
              if (isInSizeofR14(s, pos)) { pos = rp; continue; }
              const args = splitTop(s.slice(lp + 1, rp), ',');
              for (let ai = 0; ai < args.length; ai++) {
                const arg = args[ai].trim();
                const posOk = (matchedFn <= 1 || matchedFn === 3 || matchedFn === 14) ? (ai <= 1) : (ai === 0);
                if (!posOk) continue;
                const vm = /^\(\s*(?:const\s+)?void\s*\*\s*\)\s*(.+)$/.exec(arg);
                if (vm && stripOuterParens(vm[1].trim()) === x) voidCallCnt++;
              }
              pos = rp;
            }
          }
        }

        let totalCnt = bestCnt;
        if (bestCnt >= 1 && !/\bconst\b/.test(bestType) && (bestCnt + voidCallCnt >= 2)) {
          totalCnt = bestCnt + voidCallCnt;
        } else if (bestCnt === 0 && voidCallCnt >= 2) {
          bestType = 'void *';
          bestOccs = [];
          totalCnt = voidCallCnt;
        } else if (bestCnt >= 2 && bestType) {
          totalCnt = bestCnt;
        } else {
          continue;
        }

        const aliasName = `${x}_p${totalCnt}`;
        if (allIdents.has(aliasName) || aliasName.startsWith('hex_s_')) continue;
        allIdents.add(aliasName);

        const occsByLine = new Map();
        for (const o of bestOccs) {
          if (!occsByLine.has(o.bi)) occsByLine.set(o.bi, []);
          occsByLine.get(o.bi).push(o);
        }
        for (const [bi, list] of occsByLine.entries()) {
          list.sort((a, b) => a.start - b.start);
          const s = body[bi].code;
          let out = '', copied = 0;
          for (const o of list) {
            if (o.start < copied) continue;
            out += s.slice(copied, o.start) + aliasName + (o.idxExpr != null ? `[${o.idxExpr}]` : '');
            copied = o.end;
          }
          body[bi].code = out + s.slice(copied);
        }

        // Round 18 Component 5a: For 64-bit integer `x` already aliased to non-const `T *aliasName`,
        // also replace full-arg `(void *)x` / `(const void *)x` in exact stdlib mem-call positions.
        if (!rArrTypes.has(x) && !xTypeNorm.includes('*') && !/\bconst\b/.test(bestType)) {
          const kStdlibVoidFns = [
            'memcpy', 'memmove', 'memset', 'memcmp', 'free', 'bzero', 'realloc',
            'munmap', 'mprotect', 'qsort', 'fread', 'shmdt', 'fwrite', 'memchr', 'bsearch',
          ];
          for (let bi = minCastBi; bi < body.length; bi++) {
            const r = body[bi];
            if (r.removed || r.blank || !r.code.includes('void') || countIdent(r.code, x) === 0) continue;
            const s = r.code;
            let outS = '', copied = 0, anyRep = false;
            for (let pos = 0; pos < s.length; pos++) {
              const ch = s[pos];
              if (ch === '"' || ch === "'") {
                const q = ch; pos++;
                while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
                continue;
              }
              if (ch === '/' && s[pos + 1] === '/') break;
              if (ch === '/' && s[pos + 1] === '*') {
                pos += 2;
                while (pos + 1 < s.length && !(s[pos] === '*' && s[pos + 1] === '/')) pos++;
                pos++;
                continue;
              }
              let matchedFn = -1;
              for (let fi = 0; fi < kStdlibVoidFns.length; fi++) {
                const fn = kStdlibVoidFns[fi];
                if (s.startsWith(fn, pos) && (pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]))) {
                  let bp = pos;
                  while (bp > 0 && /\s/.test(s[bp - 1])) bp--;
                  if (bp > 0 && (s[bp - 1] === '.' || (bp >= 2 && s[bp - 2] === '-' && s[bp - 1] === '>'))) continue;
                  let lp = pos + fn.length;
                  while (lp < s.length && /\s/.test(s[lp])) lp++;
                  if (lp < s.length && s[lp] === '(') { matchedFn = fi; break; }
                }
              }
              if (matchedFn < 0) continue;
              let lp = pos + kStdlibVoidFns[matchedFn].length;
              while (lp < s.length && /\s/.test(s[lp])) lp++;
              const rp = matchParen(s, lp);
              if (rp < 0) continue;
              // Skip if inside sizeof(...)
              let inSz = false;
              for (let szp = pos; szp >= 0; szp--) {
                const sm = s.slice(szp).match(/^sizeof\s*\(/);
                if (sm && (szp === 0 || !/[A-Za-z0-9_]/.test(s[szp - 1]))) {
                  const szLp = s.indexOf('(', szp);
                  const szRp = matchParen(s, szLp);
                  if (szRp > pos) { inSz = true; break; }
                }
              }
              if (inSz) { pos = rp; continue; }
              const args = splitTop(s.slice(lp + 1, rp), ',');
              if (!args.length) continue;
              let callChanged = false;
              const outArgs = [];
              for (let ai = 0; ai < args.length; ai++) {
                const arg = args[ai].trim();
                const posOk = (matchedFn <= 1 || matchedFn === 3 || matchedFn === 14) ? (ai <= 1) : (ai === 0);
                let replacedArg = false;
                if (posOk) {
                  const vm = /^\(\s*(?:const\s+)?void\s*\*\s*\)\s*(.+)$/.exec(arg);
                  if (vm) {
                    const rest = stripOuterParens(vm[1].trim());
                    if (rest === x) {
                      outArgs.push(aliasName);
                      callChanged = true;
                      replacedArg = true;
                    }
                  }
                }
                if (!replacedArg) outArgs.push(arg);
              }
              if (callChanged) {
                outS += s.slice(copied, pos) + s.slice(pos, lp + 1) + outArgs.join(', ') + ')';
                copied = rp + 1;
                pos = rp;
                anyRep = true;
              }
            }
            if (anyRep) r.code = outS + s.slice(copied);
          }
        }

        const newDeclRec = {
          indent: bodyIndent,
          code: `${bestType}${aliasName} = (${bestType})${x};`,
          cmt: '',
          kind: 'decl',
          blank: false,
          removed: false,
          lits: [],
        };
        body.splice(insBi, 0, newDeclRec);
        declRecs.add(newDeclRec);
      }
    };

    // Round 18 Component 5b: Promote copy/load-only `uint32_t` locals whose signedness is only
    // observed via `(int32_t)v` to `int32_t`, using a strict read/write whitelist.
    const promoteU32ToI32SignedCmpPost = () => {
      if (overBudget()) return;
      const { sigNow, rTypes, rArrTypes, rFloats, rParams, rStaticVolatile, rAmbiguous, rAddrTaken, rPtrArr } = collectR14StatePost();
      const fnRetStrict32 = isStrict32BitIntTypeR17(sigNow?.ret ?? '');
      const isSmallSigned32Lit = (s) => {
        const t = s.trim();
        if (!t || /[uUlL]/.test(t)) return false;
        const val = parseNonnegU64LitR14(t);
        return val !== null && val <= 0x7FFFFFFFn;
      };
      const cands = [];
      for (let di = 0; di < body.length; di++) {
        const dr = body[di];
        if (dr.removed || dr.blank || (dr.kind !== 'decl' && !declRecs.has(dr)) || dr.indent !== bodyIndent) continue;
        const mParsed = parseMultiDeclR15Post(dr.code);
        if (mParsed) {
          if (mParsed.hasExclQual) continue;
          const mb = stripQualPrefixR14(mParsed.baseTy);
          if (mb !== 'uint32_t' && mb !== 'uint32') continue;
          for (let ii = 0; ii < mParsed.items.length; ii++) {
            const it = mParsed.items[ii];
            if (it.stars > 0 || it.isArr) continue;
            let sibRef = false;
            let itNonLit = it.hasInit && it.init.length > 0;
            if (itNonLit && parseNonnegU64LitR14(it.init) !== null) itNonLit = false;
            for (let oj = 0; oj < mParsed.items.length; oj++) {
              if (oj === ii) continue;
              const oit = mParsed.items[oj];
              if ((oit.hasInit && countIdent(oit.init, it.name) > 0) ||
                  (it.hasInit && countIdent(it.init, oit.name) > 0)) {
                sibRef = true; break;
              }
              if (oj > ii && itNonLit && oit.hasInit &&
                  (oit.init.includes('(') || oit.init.includes('++') || oit.init.includes('--'))) {
                sibRef = true; break;
              }
            }
            if (sibRef) continue;
            cands.push({ declIdx: di, name: it.name, isMulti: true, itemIdx: ii });
          }
          continue;
        }
        const pd = parseDecl(dr.code);
        if (!pd || !pd.name) continue;
        const pt = stripQualPrefixR14(pd.type);
        if (pt !== 'uint32_t' && pt !== 'uint32') continue;
        cands.push({ declIdx: di, name: pd.name, isMulti: false, itemIdx: 0 });
      }

      const isInSizeofAt = (s, pos) => {
        for (let szp = pos; szp >= 0; szp--) {
          if (s.startsWith('sizeof', szp) && (szp === 0 || !/[A-Za-z0-9_]/.test(s[szp - 1]))) {
            let lp = szp + 6;
            while (lp < s.length && /\s/.test(s[lp])) lp++;
            if (lp < s.length && s[lp] === '(') {
              const rp = matchParen(s, lp);
              if (rp > pos) return true;
            }
          }
        }
        return false;
      };

      for (let ci = 0; ci < cands.length; ci++) {
        const di = cands[ci].declIdx;
        const v = cands[ci].name;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v) || rParams.has(v) || rStaticVolatile.has(v) ||
            rAddrTaken.has(v) || rAmbiguous.has(v) || rPtrArr.has(v) || rArrTypes.has(v) || rFloats.has(v) ||
            v.startsWith('global_') || v.startsWith('g_') || v.startsWith('sp') || v.startsWith('__')) {
          continue;
        }

        let declInit = '';
        let hasDeclInit = false;
        if (cands[ci].isMulti) {
          const mp = parseMultiDeclR15Post(body[di].code);
          if (mp) {
            const found = mp.items.find((it) => it.name === v);
            if (found) { hasDeclInit = found.hasInit; declInit = found.init; }
          } else {
            const pd = parseDecl(body[di].code);
            if (pd && pd.name === v) { hasDeclInit = !!pd.init; declInit = pd.init ?? ''; }
          }
        } else {
          const pd = parseDecl(body[di].code);
          if (!pd || pd.name !== v) continue;
          hasDeclInit = !!pd.init;
          declInit = pd.init ?? '';
        }

        const validWriteRhs = (rhs) => {
          const rt = rhs.trim();
          if (!rt || countIdent(rt, v) > 0) return false;
          if (isSmallSigned32Lit(rt)) return true;
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rt) && !isKeywordOrTypeWordR14(rt) &&
              !rAmbiguous.has(rt) && !rPtrArr.has(rt) && !rArrTypes.has(rt) && !rFloats.has(rt)) {
            return isStrict32BitIntTypeR17(rTypes.get(rt) ?? '');
          }
          if (rt.startsWith('*(')) {
            const cp = matchParen(rt, 1);
            if (cp > 2 && cp + 1 < rt.length) {
              const cty = rt.slice(2, cp).trim();
              if (cty === 'uint32_t *' || cty === 'uint32 *' || cty === 'int32_t *' || cty === 'int32 *') {
                const pe = rt.slice(cp + 1).trim();
                if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(pe) ||
                    (pe.length >= 3 && pe[0] === '(' && matchParen(pe, 0) === pe.length - 1)) {
                  return true;
                }
              }
            }
          }
          return false;
        };

        if (hasDeclInit && !validWriteRhs(declInit)) continue;

        let ok = true;
        let i32CastCnt = 0;
        for (let bi = 0; bi < body.length && ok; bi++) {
          if (bi === di) continue;
          const r = body[bi];
          if (r.removed || r.blank || countIdent(r.code, v) === 0) continue;
          if (r.kind === 'decl' || declRecs.has(r)) { ok = false; break; }
          const s = r.code.trim();
          if (s.startsWith('switch') || s.startsWith('for')) { ok = false; break; }

          const ap = parseAssign(s);
          if (ap && ap.lhs === v) {
            if (!validWriteRhs(ap.rhs)) { ok = false; break; }
            continue;
          }
          if (ap && ap.rhs.trim() === v && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ap.lhs) && ap.lhs !== v &&
              !rAmbiguous.has(ap.lhs) && !rPtrArr.has(ap.lhs) && !rArrTypes.has(ap.lhs) && !rFloats.has(ap.lhs) &&
              isStrict32BitIntTypeR17(rTypes.get(ap.lhs) ?? '')) {
            continue;
          }
          if (fnRetStrict32 && /^return\b/.test(s) && s.endsWith(';')) {
            const re = s.slice(6, -1).trim();
            if (re === v) continue;
          }

          for (let pos = 0; pos + v.length <= s.length; pos++) {
            const ch = s[pos];
            if (ch === '"' || ch === "'") {
              const q = ch; pos++;
              while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
              continue;
            }
            if (ch === '/' && pos + 1 < s.length && s[pos + 1] === '/') break;
            if (!s.startsWith(v, pos)) continue;
            if ((pos > 0 && /[A-Za-z0-9_]/.test(s[pos - 1])) ||
                (pos + v.length < s.length && /[A-Za-z0-9_]/.test(s[pos + v.length]))) continue;

            let bef = pos;
            while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
            if (bef > 0 && s[bef - 1] === '.') continue;
            if (bef >= 2 && s[bef - 2] === '-' && s[bef - 1] === '>') continue;

            if (isInSizeofAt(s, pos)) { ok = false; break; }
            let aft = pos + v.length;
            while (aft < s.length && /\s/.test(s[aft])) aft++;
            if (aft < s.length && (s[aft] === '(' || s[aft] === '[' || s[aft] === '.' ||
                (aft + 1 < s.length && ((s[aft] === '-' && s[aft + 1] === '>') ||
                                        (s[aft] === '+' && s[aft + 1] === '+') ||
                                        (s[aft] === '-' && s[aft + 1] === '-'))))) {
              ok = false; break;
            }
            if (bef > 0 && (s[bef - 1] === '&' || s[bef - 1] === '~')) { ok = false; break; }
            if (bef >= 2 && ((s[bef - 2] === '+' && s[bef - 1] === '+') ||
                             (s[bef - 2] === '-' && s[bef - 1] === '-'))) {
              ok = false; break;
            }

            if (bef > 0 && s[bef - 1] === ')') {
              let md = 0, lp = -1;
              for (let bk = bef - 1; bk >= 0; bk--) {
                if (s[bk] === ')') md++;
                else if (s[bk] === '(') { md--; if (md === 0) { lp = bk; break; } }
              }
              if (lp >= 0) {
                const cty = s.slice(lp + 1, bef - 1).trim();
                if (cty === 'int32_t' || cty === 'int32') {
                  i32CastCnt++;
                  continue;
                }
                if (cty === 'uint32_t' || cty === 'uint32') {
                  continue;
                }
              }
            }
            if (bef > 0 && s[bef - 1] === '!' && (bef < 2 || s[bef - 2] !== '=')) {
              if (aft >= s.length || s[aft] === ')' || s[aft] === ';' || s[aft] === '&' || s[aft] === '|') {
                continue;
              }
            }
            if (aft + 1 < s.length && ((s[aft] === '=' && s[aft + 1] === '=') ||
                                       (s[aft] === '!' && s[aft + 1] === '='))) {
              let befOk = (bef === 0);
              if (!befOk) {
                const bc = s[bef - 1];
                if (bc === '(' || bc === ';' || bc === ',' || bc === '?' || bc === ':' || bc === '!') {
                  befOk = true;
                } else if (bc === '=' && (bef < 2 || (s[bef - 2] !== '=' && s[bef - 2] !== '!' &&
                                                      s[bef - 2] !== '<' && s[bef - 2] !== '>'))) {
                  befOk = true;
                } else if ((bc === '&' || bc === '|') && bef >= 2 && s[bef - 2] === bc) {
                  befOk = true;
                }
              }
              if (!befOk) { ok = false; break; }
              let rs = aft + 2;
              while (rs < s.length && /\s/.test(s[rs])) rs++;
              let re = rs;
              while (re < s.length && /[A-Za-z0-9_]/.test(s[re])) re++;
              if (re > rs && isSmallSigned32Lit(s.slice(rs, re))) {
                let afterLit = re;
                while (afterLit < s.length && /\s/.test(s[afterLit])) afterLit++;
                if (afterLit >= s.length || s[afterLit] === ')' || s[afterLit] === ';' ||
                    s[afterLit] === '&' || s[afterLit] === '|' || s[afterLit] === '?') {
                  continue;
                }
              }
            }
            ok = false;
            break;
          }
        }
        if (!ok || i32CastCnt === 0) continue;

        if (cands[ci].isMulti) {
          const mp = parseMultiDeclR15Post(body[di].code);
          if (mp) {
            const matchIi = mp.items.findIndex((it) => it.name === v);
            if (matchIi < 0) continue;
            const it = mp.items[matchIi];
            const newDeclCode = `int32_t ${v}${it.hasInit ? ` = ${it.init}` : ''};`;
            if (mp.items.length <= 1) {
              body[di].code = newDeclCode;
            } else {
              const newBase = buildMultiDeclWithoutR15(mp.baseTy, mp.items, matchIi);
              body[di].code = newBase;
              const insRec = {
                indent: body[di].indent,
                code: newDeclCode,
                cmt: '',
                kind: 'decl',
                blank: false,
                removed: false,
                lits: [],
              };
              body.splice(di + 1, 0, insRec);
              declRecs.add(insRec);
              for (let k = ci + 1; k < cands.length; k++) {
                if (cands[k].declIdx > di) cands[k].declIdx++;
              }
            }
          } else {
            const pd = parseDecl(body[di].code);
            if (!pd || pd.name !== v) continue;
            body[di].code = `int32_t ${v}${pd.init ? ` = ${pd.init}` : ''};`;
          }
        } else {
          const pd = parseDecl(body[di].code);
          if (!pd || pd.name !== v) continue;
          body[di].code = `int32_t ${v}${pd.init ? ` = ${pd.init}` : ''};`;
        }
        rTypes.set(v, 'int32_t');

        for (let bi = 0; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || r.kind === 'decl' || declRecs.has(r) || countIdent(r.code, v) === 0) continue;
          const s = r.code;
          if (!s.includes('int32')) continue;
          let outS = '', copied = 0, anyRep = false;
          for (let pos = 0; pos + v.length <= s.length; pos++) {
            const ch = s[pos];
            if (ch === '"' || ch === "'") {
              const q = ch; pos++;
              while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
              continue;
            }
            if (ch === '/' && pos + 1 < s.length && s[pos + 1] === '/') break;
            if (!s.startsWith(v, pos)) continue;
            if ((pos > 0 && /[A-Za-z0-9_]/.test(s[pos - 1])) ||
                (pos + v.length < s.length && /[A-Za-z0-9_]/.test(s[pos + v.length]))) continue;
            let bef = pos;
            while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
            if (bef === 0 || s[bef - 1] !== ')') continue;
            let md = 0, lp = -1;
            for (let bk = bef - 1; bk >= 0; bk--) {
              if (s[bk] === ')') md++;
              else if (s[bk] === '(') { md--; if (md === 0) { lp = bk; break; } }
            }
            if (lp < 0) continue;
            const cty = s.slice(lp + 1, bef - 1).trim();
            if (cty !== 'int32_t' && cty !== 'int32') continue;
            if (lp >= copied) {
              outS += s.slice(copied, lp);
              if (lp > 0 && /[A-Za-z0-9_]/.test(s[lp - 1])) outS += ' ';
              outS += v;
              copied = pos + v.length;
              pos = copied - 1;
              anyRep = true;
            }
          }
          if (anyRep) r.code = outS + s.slice(copied);
        }
      }
    };

    // 4. uint64 parameter 32-bit local shadow (reexecutable mode)
    if (reexecutable) {
      const isU64ExactType = (ty) => /^(?:(?:const|register)\s+)*(?:uint64|uint64_t)$/.test(String(ty ?? '').trim());
      const allIdents = new Set();
      const localDeclNames = new Set();
      for (const [pk] of curSigR10.params) allIdents.add(pk);
      let insBi = 0;
      let pastTopDecls = false;
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        const isDeclR = declRecs.has(r) || r.kind === 'decl';
        if (!pastTopDecls && isDeclR && r.indent === bodyIndent) {
          insBi = bi + 1;
        } else if (!isDeclR) {
          pastTopDecls = true;
        }
        if (isDeclR) {
          const d = parseDecl(r.code);
          if (d?.name) localDeclNames.add(d.name);
        }
        for (const m of r.code.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) allIdents.add(m[0]);
      }

      for (const [p, pty] of curSigR10.params) {
        if (!isU64ExactType(pty) || localDeclNames.has(p)) continue;
        let mutated = false;
        let cntU32 = 0, cntI32 = 0;
        for (let bi = 0; bi < body.length && !mutated; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || !r.code.includes(p)) continue;
          const s = r.code;
          for (let pos = 0; pos + p.length <= s.length; pos++) {
            if (!s.startsWith(p, pos)) continue;
            const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
            const rb = pos + p.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + p.length]);
            if (!lb || !rb) continue;
            let aft = pos + p.length;
            while (aft < s.length && /\s/.test(s[aft])) aft++;
            let bef = pos;
            while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
            if (bef > 0 && (s[bef - 1] === '&' || s.slice(bef - 2, bef) === '++' || s.slice(bef - 2, bef) === '--')) {
              if (!(bef >= 2 && s.slice(bef - 2, bef) === '&&')) { mutated = true; break; }
            }
            if (aft < s.length && (s.slice(aft, aft + 2) === '++' || s.slice(aft, aft + 2) === '--')) {
              mutated = true; break;
            }
            if (aft < s.length && s[aft] === '=' && s[aft + 1] !== '=') { mutated = true; break; }
            if (aft + 1 < s.length && s[aft + 1] === '=' && '+-*/%&|^'.includes(s[aft])) { mutated = true; break; }
            if (aft + 2 < s.length && s[aft + 2] === '=' && (s.slice(aft, aft + 2) === '<<' || s.slice(aft, aft + 2) === '>>')) {
              mutated = true; break;
            }
            if ((declRecs.has(r) || r.kind === 'decl') && bi < insBi) continue;
            if (aft < s.length && (s[aft] === '(' || s[aft] === '[' || s[aft] === '.' || s.slice(aft, aft + 2) === '->')) {
              continue;
            }
            if (bef > 0 && s[bef - 1] === ')') {
              let lp = bef - 1, d = 1;
              while (lp > 0 && d > 0) {
                lp--;
                if (s[lp] === ')') d++;
                else if (s[lp] === '(') d--;
              }
              if (d === 0) {
                let q = lp;
                while (q > 0 && /\s/.test(s[q - 1])) q--;
                if (q === 0 || !/[A-Za-z0-9_*]/.test(s[q - 1])) {
                  const inner = s.slice(lp + 1, bef - 1).trim();
                  if (inner === 'uint32_t') cntU32++;
                  else if (inner === 'int32_t') cntI32++;
                }
              }
            }
          }
        }
        if (mutated) continue;
        const doU32 = cntU32 >= 2;
        const doI32 = cntI32 >= 2;
        if (!doU32 && !doI32) continue;
        for (let passK = 0; passK < 2; passK++) {
          if (passK === 0 && !doU32) continue;
          if (passK === 1 && !doI32) continue;
          const shadowName = `${p}${passK === 0 ? '_u32' : '_i32'}`;
          if (allIdents.has(shadowName)) continue;
          allIdents.add(shadowName);
          const targetCast = passK === 0 ? 'uint32_t' : 'int32_t';

          for (let bi = insBi; bi < body.length; bi++) {
            const r = body[bi];
            if (r.removed || r.blank || !r.code.includes(p)) continue;
            const s = r.code;
            let outS = '', copied = 0, anyRep = false;
            for (let pos = 0; pos + p.length <= s.length; pos++) {
              if (!s.startsWith(p, pos)) continue;
              const lb = pos === 0 || !/[A-Za-z0-9_]/.test(s[pos - 1]);
              const rb = pos + p.length === s.length || !/[A-Za-z0-9_]/.test(s[pos + p.length]);
              if (!lb || !rb) continue;
              let aft = pos + p.length;
              while (aft < s.length && /\s/.test(s[aft])) aft++;
              if (aft < s.length && (s[aft] === '(' || s[aft] === '[' || s[aft] === '.' ||
                  s.slice(aft, aft + 2) === '->' || s.slice(aft, aft + 2) === '++' || s.slice(aft, aft + 2) === '--')) {
                continue;
              }
              let bef = pos;
              while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
              if (bef > 0 && s[bef - 1] === ')') {
                let lp = bef - 1, d = 1;
                while (lp > 0 && d > 0) {
                  lp--;
                  if (s[lp] === ')') d++;
                  else if (s[lp] === '(') d--;
                }
                if (d === 0) {
                  let q = lp;
                  while (q > 0 && /\s/.test(s[q - 1])) q--;
                  if ((q === 0 || !/[A-Za-z0-9_*]/.test(s[q - 1])) &&
                      s.slice(lp + 1, bef - 1).trim() === targetCast) {
                    outS += s.slice(copied, lp) + shadowName;
                    copied = pos + p.length;
                    pos = copied - 1;
                    anyRep = true;
                  }
                }
              }
            }
            if (anyRep) r.code = outS + s.slice(copied);
          }

          const newShadowRec = {
            indent: bodyIndent,
            code: `${targetCast} ${shadowName} = ${p};`,
            cmt: '',
            kind: 'decl',
            blank: false,
            removed: false,
            lits: [],
          };
          body.splice(insBi, 0, newShadowRec);
          declRecs.add(newShadowRec);
          insBi++;
        }
      }
      stripDeadU32AssignPost();
      stripRedundantSizeTCallArgsPost();
      promoteU64ToU32Post();
      promoteU32ToI32SignedCmpPost();
      stripRingLow32U32AssignPost();
      promoteU64PtrLocalsPost();
      stripRedundantVoidPtrCallArgsPost();
      stripRedundantSameScalarDeclInitPost();
    }

    // =========================================================================
    // Round 20 Components 4, 3, 2 (1:1 parity with cpp/src/decompiler/ida_style_post.cpp)
    // =========================================================================
    const isR20LeftCmpDelim = (s, pos) => {
      let b = pos;
      while (b > 0 && /\s/.test(s[b - 1])) b--;
      if (b === 0) return true;
      const c = s[b - 1];
      if (c === '(' || c === '?' || c === ':' || c === ',' || c === ';') return true;
      if (c === '=' && (b < 2 || !'=!<>&|^+-*/%'.includes(s[b - 2]))) return true;
      if (b >= 2 && ((s[b - 2] === '&' && c === '&') || (s[b - 2] === '|' && c === '|'))) return true;
      if (/[A-Za-z0-9_]/.test(c)) {
        let ws = b;
        while (ws > 0 && /[A-Za-z0-9_]/.test(s[ws - 1])) ws--;
        if (s.slice(ws, b) === 'return') return true;
      }
      return false;
    };

    const isR20RightCmpDelim = (s, pos) => {
      let a = pos;
      while (a < s.length && /\s/.test(s[a])) a++;
      if (a >= s.length) return true;
      const c = s[a];
      if (c === ')' || c === ';' || c === ',' || c === '?' || c === ':' || c === ']' || c === '}') return true;
      if (a + 1 < s.length && ((c === '&' && s[a + 1] === '&') || (c === '|' && s[a + 1] === '|'))) return true;
      if (c === '/' && a + 1 < s.length && (s[a + 1] === '/' || s[a + 1] === '*')) return true;
      return false;
    };

    const parseR20NonnegIntLitAt = (s, start, allowUlSuffix, maxVal) => {
      let p = start;
      while (p < s.length && /\s/.test(s[p])) p++;
      if (p >= s.length || !/[0-9]/.test(s[p])) return null;
      const litStart = p;
      if (s[p] === '0' && p + 1 < s.length && (s[p + 1] === 'x' || s[p + 1] === 'X')) {
        p += 2;
        if (p >= s.length || !/[0-9A-Fa-f]/.test(s[p])) return null;
        while (p < s.length && /[0-9A-Fa-f]/.test(s[p])) p++;
      } else {
        while (p < s.length && /[0-9]/.test(s[p])) p++;
      }
      if (p < s.length && '.eEpP'.includes(s[p])) return null;
      const numEnd = p;
      while (p < s.length && 'uUlL'.includes(s[p])) {
        if (!allowUlSuffix) return null;
        p++;
      }
      if (p < s.length && (/[A-Za-z0-9_]/.test(s[p]) || s[p] === '.')) return null;
      const val = parseNonnegU64LitR14(s.slice(litStart, numEnd));
      if (val === null || val > maxVal) return null;
      return { end: p, val };
    };

    const hasPostfixAfterR20 = (s, pos) => {
      let p = pos;
      while (p < s.length && /\s/.test(s[p])) p++;
      if (p >= s.length) return false;
      const c = s[p];
      if (c === '[' || c === '(' || c === '.') return true;
      if (c === '-' && s[p + 1] === '>') return true;
      if ((c === '+' && s[p + 1] === '+') || (c === '-' && s[p + 1] === '-')) return true;
      return false;
    };

    const isInSizeofR20 = (s, pos) => {
      for (let i = 0; i < pos; i++) {
        if (s[i] === '"' || s[i] === "'") {
          const q = s[i++];
          while (i < s.length && s[i] !== q) { if (s[i] === '\\' && i + 1 < s.length) i++; i++; }
          continue;
        }
        if (s.startsWith('sizeof', i) && (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1])) &&
            (i + 6 >= s.length || !/[A-Za-z0-9_]/.test(s[i + 6]))) {
          let lp = i + 6;
          while (lp < s.length && /\s/.test(s[lp])) lp++;
          if (lp < s.length && s[lp] === '(') {
            const rp = matchParen(s, lp);
            if (rp > pos) return true;
          }
        }
      }
      return false;
    };

    const isInVariadicCallArgR20 = (s, pos) => {
      const stack = [];
      for (let i = 0; i < pos; i++) {
        const ch = s[i];
        if (ch === '"' || ch === "'") {
          const q = ch; i++;
          while (i < s.length && s[i] !== q) { if (s[i] === '\\' && i + 1 < s.length) i++; i++; }
          continue;
        }
        if (ch === '(') {
          let b = i;
          while (b > 0 && /\s/.test(s[b - 1])) b--;
          let fn = '';
          if (b > 0 && /[A-Za-z0-9_]/.test(s[b - 1])) {
            let fs = b;
            while (fs > 0 && /[A-Za-z0-9_]/.test(s[fs - 1])) fs--;
            const cand = s.slice(fs, b);
            if (!isKeywordOrTypeWordR14(cand)) fn = cand;
          }
          stack.push(fn);
        } else if (ch === ')' && stack.length > 0) {
          stack.pop();
        }
      }
      return stack.some((f) => f && VARIADIC_R14_FNS.has(f));
    };

    const hasVarMutationR20 = (s, v) => {
      for (let pos = 0; pos + v.length <= s.length; pos++) {
        const ch = s[pos];
        if (ch === '"' || ch === "'") {
          const q = ch; pos++;
          while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
          continue;
        }
        if (ch === '/' && s[pos + 1] === '/') break;
        if (ch === '/' && s[pos + 1] === '*') {
          pos += 2;
          while (pos + 1 < s.length && !(s[pos] === '*' && s[pos + 1] === '/')) pos++;
          pos++;
          continue;
        }
        if (!s.startsWith(v, pos)) continue;
        if ((pos > 0 && /[A-Za-z0-9_]/.test(s[pos - 1])) || (pos + v.length < s.length && /[A-Za-z0-9_]/.test(s[pos + v.length]))) continue;
        let bef = pos;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
        if (bef > 0 && (s[bef - 1] === '.' || (bef >= 2 && s[bef - 2] === '-' && s[bef - 1] === '>'))) continue;
        let aft = pos + v.length;
        while (aft < s.length && /\s/.test(s[aft])) aft++;
        if (bef >= 2 && ((s[bef - 2] === '+' && s[bef - 1] === '+') || (s[bef - 2] === '-' && s[bef - 1] === '-'))) return true;
        if (aft + 1 < s.length && ((s[aft] === '+' && s[aft + 1] === '+') || (s[aft] === '-' && s[aft + 1] === '-'))) return true;
        if (aft < s.length && s[aft] === '=' && s[aft + 1] !== '=') return true;
        if (aft + 1 < s.length && s[aft + 1] === '=' && '+-*/%&|^'.includes(s[aft])) return true;
        if (aft + 2 < s.length && s[aft + 2] === '=' && ((s[aft] === '<' && s[aft + 1] === '<') || (s[aft] === '>' && s[aft + 1] === '>'))) return true;
      }
      return false;
    };

    const collectDupDeclsR20 = (sigArg) => {
      const seen = new Set();
      const dup = new Set();
      if (sigArg?.params) {
        for (const [pk] of sigArg.params.entries()) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(pk)) seen.add(pk);
        }
      }
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        const rc = r.code.trim();
        const arrD = /^(?:_Alignas\(\s*\d+\s*\)\s+)?(?!(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b)(?:[A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\]\s*(?:=[^;]*)?;/.exec(rc);
        if (arrD) {
          if (seen.has(arrD[1])) dup.add(arrD[1]);
          else seen.add(arrD[1]);
          continue;
        }
        if (!(r.kind === 'decl' || declRecs.has(r))) continue;
        let hasTc = false;
        for (let k = 0, dp = 0; k < rc.length; k++) {
          if (rc[k] === '(' || rc[k] === '[') dp++;
          else if (rc[k] === ')' || rc[k] === ']') dp--;
          else if (dp === 0 && rc[k] === ',') { hasTc = true; break; }
        }
        if (hasTc) {
          const mp = parseMultiDeclR15Post(r.code);
          if (mp) {
            for (const it of mp.items) {
              if (seen.has(it.name)) dup.add(it.name);
              else seen.add(it.name);
            }
          }
        } else {
          const pd = parseDecl(rc);
          if (pd && /^[A-Za-z_][A-Za-z0-9_]*$/.test(pd.name)) {
            if (seen.has(pd.name)) dup.add(pd.name);
            else seen.add(pd.name);
          }
        }
      }
      return { seen, dup };
    };

    const collectAddrTakenAndSvR20 = () => {
      const sv = new Set();
      const at = new Set();
      for (const r of body) {
        if (r.removed || r.blank) continue;
        const rc = r.code.trim();
        if (/\b(?:static|volatile)\b/.test(rc)) {
          const pd = parseDecl(rc);
          if (pd) sv.add(pd.name);
          const mp = parseMultiDeclR15Post(r.code);
          if (mp) for (const it of mp.items) sv.add(it.name);
        }
        const s = r.code;
        for (let i = 0; i < s.length; i++) {
          const ch = s[i];
          if (ch === '"' || ch === "'") {
            const q = ch; i++;
            while (i < s.length && s[i] !== q) { if (s[i] === '\\' && i + 1 < s.length) i++; i++; }
            continue;
          }
          if (ch === '&' && (i === 0 || s[i - 1] !== '&') && s[i + 1] !== '&' && s[i + 1] !== '=') {
            let j = i + 1;
            while (j < s.length && (/\s/.test(s[j]) || s[j] === '(')) j++;
            if (j < s.length && /[A-Za-z_]/.test(s[j])) {
              let e = j;
              while (e < s.length && /[A-Za-z0-9_]/.test(s[e])) e++;
              at.add(s.slice(j, e));
            }
          }
        }
      }
      return { sv, at };
    };

    // Round 20 Component 4: stripKnownU32CastPost
    const stripKnownU32CastPost = (activeSig) => {
      if (overBudget()) return;
      const sigNow = parseSignature(sigRec.code) ?? activeSig ?? sig;
      const { varTypes: rTypes, ptrArr: rPtrArr, ambiguous: rAmbig } = collectVarTypes();
      const { sv: rSv, at: rAt } = collectAddrTakenAndSvR20();
      const { dup: rDup } = collectDupDeclsR20(sigNow);
      const rFloats = new Set();
      const rArrTypes = new Set();
      if (sigNow?.params) {
        for (const [k, v] of sigNow.params.entries()) {
          if (FLOAT_TYPES.has(v)) rFloats.add(k);
        }
      }
      for (const r of body) {
        if (r.removed || r.blank) continue;
        const arrM = /^(?:_Alignas\(\s*\d+\s*\)\s+)?(?!(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b)(?:[A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\]\s*(?:=[^;]*)?;/.exec(r.code.trim());
        if (arrM) rArrTypes.add(arrM[1]);
        if (r.kind === 'decl' || declRecs.has(r)) {
          const pd = parseDecl(r.code.trim());
          if (pd && FLOAT_TYPES.has(pd.type)) rFloats.add(pd.name);
        }
      }

      const isEligU64 = (v) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) return false;
        if (rAt.has(v) || rSv.has(v) || rAmbig.has(v) || rPtrArr.has(v) || rArrTypes.has(v) ||
            rFloats.has(v) || rDup.has(v) || v.startsWith('global_') || v.startsWith('g_')) return false;
        const vt = stripQualPrefixR14(rTypes.get(v) ?? '');
        return vt === 'uint64' || vt === 'uint64_t';
      };

      const isWholeU32Rhs = (rhs) => {
        let t = rhs.trim();
        while (t.length >= 2 && t[0] === '(' && matchParen(t, 0) === t.length - 1) t = t.slice(1, -1).trim();
        if (!t) return false;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) {
          if (rFloats.has(t) || rAmbig.has(t) || rPtrArr.has(t)) return false;
          const nvt = stripQualPrefixR14(rTypes.get(t) ?? '');
          return nvt === 'uint32_t' || nvt === 'uint32' || nvt === 'unsigned int' ||
                 nvt === 'uint16_t' || nvt === 'uint16' || nvt === 'unsigned short' ||
                 nvt === 'uint8_t' || nvt === 'uint8' || nvt === 'unsigned char';
        }
        const lv = parseNonnegU64LitR14(t);
        if (lv !== null && lv <= 0xFFFFFFFFn) return true;
        if (t.startsWith('(uint32_t)') || t.startsWith('(uint32)')) {
          const rest = t.slice(t.startsWith('(uint32_t)') ? 10 : 8).trim();
          if (!rest) return false;
          if (rest[0] === '(') return matchParen(rest, 0) === rest.length - 1;
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest)) return true;
          if (parseNonnegU64LitR14(rest) !== null) return true;
          return false;
        }
        if (t.startsWith('*(uint32_t *)') || t.startsWith('*(uint32 *)')) {
          const rest = t.slice(t.startsWith('*(uint32_t *)') ? 13 : 11).trim();
          if (!rest) return false;
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest)) return true;
          if (rest[0] === '(' && matchParen(rest, 0) === rest.length - 1) return true;
        }
        return false;
      };

      const knownU32 = new Set();
      let prevIsBraceless = false;
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        let rc = r.code.trim();
        if (rc.startsWith('}') || LABEL_RE.test(rc) ||
            /^(?:else\b|case\b|default\s*:|for\b|while\b|do\b|switch\b|goto\b)/.test(rc)) {
          knownU32.clear();
        }
        const isDeclRec = r.kind === 'decl' || declRecs.has(r);
        if (knownU32.size > 0 && !isDeclRec && r.code.includes('(uint32_t)')) {
          const s = r.code;
          const apLine = parseAssign(rc);
          let outS = '', copied = 0, anyRep = false;
          for (let pos = 0; pos + 10 < s.length; pos++) {
            const ch = s[pos];
            if (ch === '"' || ch === "'") {
              const q = ch; pos++;
              while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
              continue;
            }
            if (ch === '/' && s[pos + 1] === '/') break;
            if (ch === '/' && s[pos + 1] === '*') {
              pos += 2;
              while (pos + 1 < s.length && !(s[pos] === '*' && s[pos + 1] === '/')) pos++;
              pos++;
              continue;
            }
            if (!s.startsWith('(uint32_t)', pos)) continue;
            if (!isR20LeftCmpDelim(s, pos)) continue;
            if (isInSizeofR20(s, pos) || isInVariadicCallArgR20(s, pos)) continue;
            let vp = pos + 10;
            while (vp < s.length && /\s/.test(s[vp])) vp++;
            if (vp >= s.length || !/[A-Za-z_]/.test(s[vp])) continue;
            let ve = vp;
            while (ve < s.length && /[A-Za-z0-9_]/.test(s[ve])) ve++;
            const vn = s.slice(vp, ve);
            if (!knownU32.has(vn)) continue;
            const safeOv = apLine && apLine.lhs === vn && !hasVarMutationR20(apLine.rhs, vn);
            if (!safeOv && hasVarMutationR20(s, vn)) continue;
            if (hasPostfixAfterR20(s, ve)) continue;
            let opP = ve;
            while (opP < s.length && /\s/.test(s[opP])) opP++;
            let opEnd = opP;
            if (opP + 1 < s.length && (s.slice(opP, opP + 2) === '==' || s.slice(opP, opP + 2) === '!=' ||
                                       s.slice(opP, opP + 2) === '<=' || s.slice(opP, opP + 2) === '>=')) {
              opEnd = opP + 2;
            } else if (opP < s.length && (s[opP] === '<' || s[opP] === '>') && s[opP + 1] !== s[opP] && s[opP + 1] !== '=') {
              opEnd = opP + 1;
            } else {
              continue;
            }
            const lit = parseR20NonnegIntLitAt(s, opEnd, true, 0xFFFFFFFFn);
            if (!lit || !isR20RightCmpDelim(s, lit.end)) continue;
            if (pos >= copied) {
              outS += s.slice(copied, pos);
              if (pos > 0 && /[A-Za-z0-9_]/.test(s[pos - 1])) outS += ' ';
              outS += vn;
              copied = ve;
              pos = ve - 1;
              anyRep = true;
            }
          }
          if (anyRep) {
            r.code = outS + s.slice(copied);
            rc = r.code.trim();
          }
        }
        if (isDeclRec) {
          const pd = parseDecl(rc);
          if (pd && /^[A-Za-z_][A-Za-z0-9_]*$/.test(pd.name)) {
            knownU32.delete(pd.name);
            if (r.indent === bodyIndent && pd.init != null && isEligU64(pd.name) && isWholeU32Rhs(pd.init)) knownU32.add(pd.name);
          }
        } else {
          for (const kv of [...knownU32]) {
            if (countIdent(r.code, kv) > 0 && hasVarMutationR20(r.code, kv)) knownU32.delete(kv);
          }
          if (!prevIsBraceless) {
            const ap = parseAssign(rc);
            if (ap && isEligU64(ap.lhs) && !hasVarMutationR20(ap.rhs, ap.lhs) && isWholeU32Rhs(ap.rhs)) {
              knownU32.add(ap.lhs);
            }
          }
        }
        if (rc.includes('}') || countIdent(rc, 'goto') > 0) knownU32.clear();
        prevIsBraceless = BRACELESS_HEAD_RE.test(rc) || (/^do\b/.test(rc) && !rc.includes('{'));
      }
    };

    // Round 20 Component 3: shadowRwU64ParamToU32Post
    const shadowRwU64ParamToU32Post = (activeSig) => {
      if (overBudget()) return;
      const sigNow = parseSignature(sigRec.code) ?? activeSig ?? sig;
      if (!sigNow?.params || sigNow.params.size === 0) return;
      const retIs32Bit = isStrict32BitIntTypeR17(sigNow.ret ?? '');
      const { varTypes: rTypes, ptrArr: rPtrArr, ambiguous: rAmbig } = collectVarTypes();
      const { sv: rSv, at: rAt } = collectAddrTakenAndSvR20();
      const rFloats = new Set();
      const rArrTypes = new Set();
      const localDeclNames = new Set();
      const allIdents = new Set();
      for (const [k, v] of sigNow.params.entries()) {
        allIdents.add(k);
        if (FLOAT_TYPES.has(v)) rFloats.add(k);
      }
      let lastTopDeclBi = 0, hasTopDecl = false, pastTopDecls = false;
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        const rc = r.code.trim();
        const arrM = /^(?:_Alignas\(\s*\d+\s*\)\s+)?(?!(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b)(?:[A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\]\s*(?:=[^;]*)?;/.exec(rc);
        const isDeclR = r.kind === 'decl' || declRecs.has(r);
        if (!pastTopDecls && r.indent === bodyIndent && (isDeclR || arrM)) {
          lastTopDeclBi = bi; hasTopDecl = true;
        } else {
          pastTopDecls = true;
        }
        if (arrM) { localDeclNames.add(arrM[1]); rArrTypes.add(arrM[1]); }
        else if (isDeclR) {
          const mp = parseMultiDeclR15Post(r.code);
          if (mp && mp.items.length > 1) {
            for (const it of mp.items) localDeclNames.add(it.name);
          } else {
            const pd = parseDecl(rc);
            if (pd) localDeclNames.add(pd.name);
          }
        }
        for (const m of rc.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) allIdents.add(m[1]);
      }

      const isPureU32SelfExprR20 = (expr, v) => {
        const e = expr.trim();
        if (!isPureIntExprR17(e, rTypes, rArrTypes, rFloats, rPtrArr, rAmbig)) return false;
        if (splitTop(e, ',').length !== 1) return false;
        if (countIdent(e, v) === 0) return true;
        if (/[\/%<>!?]|==/.test(e)) return false;
        for (const m of e.matchAll(/\b(\d+[A-Za-z0-9_]*)\b/g)) {
          if (/[lL]/.test(m[1])) return false;
        }
        for (const m of e.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
          const id = m[1];
          if (id === v || id === 'sizeof' || isKeywordOrTypeWordR14(id)) continue;
          const vt = stripQualPrefixR14(rTypes.get(id) ?? '');
          if (vt === 'uint64' || vt === 'uint64_t' || vt === 'int64_t' || vt === 'int64' || vt === 'uintptr_t' || vt === 'intptr_t' || vt === 'size_t' || vt === 'ssize_t') return false;
        }
        return true;
      };
      const isSingleIntAtomR20 = (rest) => {
        const t = rest.trim();
        if (!t) return false;
        if (parseNonnegU64LitR14(t) !== null) return true;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t) || isKeywordOrTypeWordR14(t)) return false;
        if (rAmbig.has(t) || rPtrArr.has(t) || rArrTypes.has(t) || rFloats.has(t)) return false;
        const vt = stripQualPrefixR14(rTypes.get(t) ?? '');
        return !!vt && !vt.includes('*') && !vt.includes('[') && vt !== '__ptr_or_arr__' && !FLOAT_TYPES.has(vt) && !isU128NameR17(vt);
      };
      const validateU32WriteSrcR20 = (rawRhs, v) => {
        const rhs = rawRhs.trim();
        if (!rhs) return { ok: false, stripped: rhs, wasU32Cast: false };
        if (/^0(?:[uU]|[uU][lL]|[lL][lL]|[uU][lL][lL])?$/.test(rhs)) return { ok: true, stripped: '0', wasU32Cast: false };
        if (!/[lL]/.test(rhs)) {
          const lv = parseNonnegU64LitR14(rhs);
          if (lv !== null && lv <= 0xFFFFFFFFn) return { ok: true, stripped: rhs, wasU32Cast: false };
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs) && !rPtrArr.has(rhs) && !rAmbig.has(rhs) && !rFloats.has(rhs)) {
          const rt = stripQualPrefixR14(rTypes.get(rhs) ?? '');
          if (rt === 'uint32_t' || rt === 'uint32' || rt === 'unsigned int') return { ok: true, stripped: rhs, wasU32Cast: false };
        }
        if (rhs[0] === '(') {
          const cp = matchParen(rhs, 0);
          if (cp > 1 && cp + 1 < rhs.length) {
            const cty = rhs.slice(1, cp).trim();
            if (cty === 'uint32_t' || cty === 'uint32') {
              const rest = rhs.slice(cp + 1).trim();
              if (rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1) {
                const inner = rest.slice(1, -1).trim();
                if (isPureU32SelfExprR20(inner, v)) return { ok: true, stripped: inner, wasU32Cast: true };
              } else if (isSingleIntAtomR20(rest) && isPureU32SelfExprR20(rest, v)) {
                return { ok: true, stripped: rest, wasU32Cast: true };
              }
            }
          }
        }
        if (rhs.startsWith('*(')) {
          const cp = matchParen(rhs, 1);
          if (cp > 2 && cp + 1 < rhs.length) {
            const cty = rhs.slice(2, cp).trim();
            if (cty === 'uint32_t *' || cty === 'uint32 *' || cty === 'uint32_t*' || cty === 'uint32*') {
              const rest = rhs.slice(cp + 1).trim();
              if ((/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest) || (rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1)) && countIdent(rest, v) === 0) {
                return { ok: true, stripped: rhs, wasU32Cast: false };
              }
            }
          }
        }
        return { ok: false, stripped: rhs, wasU32Cast: false };
      };
      const isPostfixAfterCastR20 = (s, castLp, vEnd) => {
        if (hasPostfixAfterR20(s, vEnd)) return true;
        let bLp = castLp;
        while (bLp > 0 && /\s/.test(s[bLp - 1])) bLp--;
        let aft = vEnd;
        while (aft < s.length && /\s/.test(s[aft])) aft++;
        if (bLp > 0 && s[bLp - 1] === '(' && aft < s.length && s[aft] === ')') {
          let a2 = aft + 1;
          while (a2 < s.length && /\s/.test(s[a2])) a2++;
          if (a2 < s.length && (s[a2] === '[' || s[a2] === '.' || (s[a2] === '-' && s[a2 + 1] === '>'))) return true;
        }
        return false;
      };
      const isU32CastBeforeR20 = (s, pos) => {
        let bef = pos;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
        if (bef === 0 || s[bef - 1] !== ')') return -1;
        const rp = bef - 1;
        let lp = rp - 1;
        while (lp >= 0 && s[lp] !== '(' && s[lp] !== ')' && s[lp] !== ';' && s[lp] !== ',') lp--;
        if (lp < 0 || s[lp] !== '(') return -1;
        let q = lp;
        while (q > 0 && /\s/.test(s[q - 1])) q--;
        if (q > 0 && /[A-Za-z0-9_]/.test(s[q - 1])) return -1;
        const inner = s.slice(lp + 1, rp).trim();
        return (inner === 'uint32_t' || inner === 'uint32') ? lp : -1;
      };
      const isI32CastBeforeR20 = (s, pos) => {
        let bef = pos;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
        if (bef === 0 || s[bef - 1] !== ')') return false;
        const rp = bef - 1;
        let lp = rp - 1;
        while (lp >= 0 && s[lp] !== '(' && s[lp] !== ')' && s[lp] !== ';' && s[lp] !== ',') lp--;
        if (lp < 0 || s[lp] !== '(') return false;
        let q = lp;
        while (q > 0 && /\s/.test(s[q - 1])) q--;
        if (q > 0 && /[A-Za-z0-9_]/.test(s[q - 1])) return false;
        const inner = s.slice(lp + 1, rp).trim();
        return inner === 'int32_t' || inner === 'int32';
      };

      for (const [p, pty] of sigNow.params.entries()) {
        const npty = stripQualPrefixR14(pty ?? '');
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p) || (npty !== 'uint64' && npty !== 'uint64_t')) continue;
        if (localDeclNames.has(p) || rAt.has(p) || rSv.has(p) || rAmbig.has(p) || rFloats.has(p) ||
            rPtrArr.has(p) || p.startsWith('global_') || p.startsWith('g_')) continue;
        const insBi = hasTopDecl ? (lastTopDeclBi + 1) : 0;
        let preMut = false;
        for (let bi = 0; bi < insBi && bi < body.length; bi++) {
          const r = body[bi];
          if (!r.removed && !r.blank && countIdent(r.code, p) > 0 && hasVarMutationR20(r.code, p)) { preMut = true; break; }
        }
        if (preMut) continue;

        let ok = true, writeCnt = 0, evidenceCnt = 0;
        for (let bi = insBi; bi < body.length && ok; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || countIdent(r.code, p) === 0) continue;
          const s = r.code;
          const tr = s.trim();
          let assignLhsEnd = 0, isPAssign = false, is32Store = false, isRetP = false;
          if (!(r.kind === 'decl' || declRecs.has(r))) {
            const ap = parseAssign(tr);
            if (ap && ap.lhs === p) {
              const wi = validateU32WriteSrcR20(ap.rhs, p);
              if (!wi.ok) { ok = false; break; }
              if (wi.wasU32Cast) evidenceCnt++;
              writeCnt++;
              isPAssign = true;
              const eqp = s.indexOf('=');
              if (eqp > 0) assignLhsEnd = eqp;
            } else if (ap && /^\*\(\s*u?int32(?:_t)?\s*\*\s*\)/.test(ap.lhs.trim()) && countIdent(ap.lhs, p) === 0 && stripOuterParens(ap.rhs.trim()) === p) {
              is32Store = true;
            } else if (ap && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ap.lhs) && ap.lhs !== p &&
                       stripOuterParens(ap.rhs.trim()) === p && isStrict32BitIntTypeR17(rTypes.get(ap.lhs) ?? '') &&
                       !rPtrArr.has(ap.lhs) && !rAmbig.has(ap.lhs) && !rFloats.has(ap.lhs)) {
              is32Store = true;
            } else {
              const asm = /^([A-Za-z_][A-Za-z0-9_]*)\s*[+-]=\s*(.+);$/.exec(tr);
              if (asm && asm[1] !== p && stripOuterParens(asm[2].trim()) === p &&
                  isStrict32BitIntTypeR17(rTypes.get(asm[1]) ?? '') &&
                  !rPtrArr.has(asm[1]) && !rAmbig.has(asm[1]) && !rFloats.has(asm[1])) {
                is32Store = true;
              }
            }
            if (retIs32Bit && /^return\b/.test(tr) && tr.endsWith(';')) {
              if (stripOuterParens(tr.slice(6, -1).trim()) === p) isRetP = true;
            }
          }
          for (let pos = 0; pos + p.length <= s.length && ok; pos++) {
            const ch = s[pos];
            if (ch === '"' || ch === "'") {
              const q = ch; pos++;
              while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
              continue;
            }
            if (ch === '/' && s[pos + 1] === '/') break;
            if (ch === '/' && s[pos + 1] === '*') {
              pos += 2;
              while (pos + 1 < s.length && !(s[pos] === '*' && s[pos + 1] === '/')) pos++;
              pos++;
              continue;
            }
            if (!s.startsWith(p, pos)) continue;
            if ((pos > 0 && /[A-Za-z0-9_]/.test(s[pos - 1])) || (pos + p.length < s.length && /[A-Za-z0-9_]/.test(s[pos + p.length]))) continue;
            let bef = pos;
            while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
            if (bef > 0 && (s[bef - 1] === '.' || (bef >= 2 && s[bef - 2] === '-' && s[bef - 1] === '>'))) continue;
            if (isPAssign && pos < assignLhsEnd) continue;
            if (isInSizeofR20(s, pos) || isInVariadicCallArgR20(s, pos)) { ok = false; break; }
            if (bef > 0 && s[bef - 1] === '&' && (bef < 2 || s[bef - 2] !== '&')) { ok = false; break; }
            if (hasPostfixAfterR20(s, pos + p.length)) { ok = false; break; }
            const u32Lp = isU32CastBeforeR20(s, pos);
            if (u32Lp >= 0) {
              if (isPostfixAfterCastR20(s, u32Lp, pos + p.length)) { ok = false; break; }
              evidenceCnt++;
              continue;
            }
            if (isI32CastBeforeR20(s, pos)) continue;
            if (is32Store || isRetP || isPAssign) continue;
            ok = false; break;
          }
        }
        if (!ok || writeCnt === 0 || evidenceCnt < 2) continue;
        const shName = `${p}_u32`;
        if (allIdents.has(shName) || shName.startsWith('hex_s_')) continue;
        allIdents.add(shName);

        const rewriteExprP = (str) => {
          let out = '', copied = 0, anyRep = false;
          for (let pos = 0; pos + p.length <= str.length; pos++) {
            const ch = str[pos];
            if (ch === '"' || ch === "'") {
              const q = ch; pos++;
              while (pos < str.length && str[pos] !== q) { if (str[pos] === '\\' && pos + 1 < str.length) pos++; pos++; }
              continue;
            }
            if (ch === '/' && str[pos + 1] === '/') break;
            if (ch === '/' && str[pos + 1] === '*') {
              pos += 2;
              while (pos + 1 < str.length && !(str[pos] === '*' && str[pos + 1] === '/')) pos++;
              pos++;
              continue;
            }
            if (!str.startsWith(p, pos)) continue;
            if ((pos > 0 && /[A-Za-z0-9_]/.test(str[pos - 1])) || (pos + p.length < str.length && /[A-Za-z0-9_]/.test(str[pos + p.length]))) continue;
            let bef = pos;
            while (bef > 0 && /\s/.test(str[bef - 1])) bef--;
            if (bef > 0 && (str[bef - 1] === '.' || (bef >= 2 && str[bef - 2] === '-' && str[bef - 1] === '>'))) continue;
            const u32Lp = isU32CastBeforeR20(str, pos);
            const repStart = u32Lp >= 0 ? u32Lp : pos;
            if (repStart >= copied) {
              out += str.slice(copied, repStart);
              if (repStart > 0 && /[A-Za-z0-9_]/.test(str[repStart - 1])) out += ' ';
              out += shName;
              copied = pos + p.length;
              pos = copied - 1;
              anyRep = true;
            }
          }
          return anyRep ? out + str.slice(copied) : str;
        };

        for (let bi = insBi; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || countIdent(r.code, p) === 0) continue;
          const tr = r.code.trim();
          if (!(r.kind === 'decl' || declRecs.has(r))) {
            const ap = parseAssign(tr);
            if (ap && ap.lhs === p) {
              const wi = validateU32WriteSrcR20(ap.rhs, p);
              if (wi.ok) {
                r.code = `${shName} = ${rewriteExprP(wi.stripped)};`;
                continue;
              }
            }
          }
          r.code = rewriteExprP(r.code);
        }
        const nr = { srcIdx: -1, indent: bodyIndent, code: `uint32_t ${shName} = ${p};`, cmt: '', kind: 'decl', removed: false, blank: false };
        declRecs.add(nr);
        body.splice(Math.min(insBi, body.length), 0, nr);
        if (hasTopDecl) lastTopDeclBi++;
        else { hasTopDecl = true; lastTopDeclBi = 0; }
      }
    };

    // Round 20 Component 2: aliasU64Scalar32Post
    const aliasU64Scalar32Post = (activeSig) => {
      if (overBudget()) return;
      const sigNow = parseSignature(sigRec.code) ?? activeSig ?? sig;
      const { varTypes: rTypes, ptrArr: rPtrArr, ambiguous: rAmbig } = collectVarTypes();
      const { sv: rSv, at: rAt } = collectAddrTakenAndSvR20();
      const { dup: rDup } = collectDupDeclsR20(sigNow);
      const rParams = new Set();
      const rFloats = new Set();
      const rArrTypes = new Set();
      const localDeclNames = new Set();
      const localDeclHasInit = new Set();
      const multiDeclNames = new Set();
      const forInitNames = new Set();
      const allIdents = new Set();

      if (sigNow?.params) {
        for (const [k, v] of sigNow.params.entries()) {
          rParams.add(k); allIdents.add(k);
          if (FLOAT_TYPES.has(v)) rFloats.add(k);
        }
      }
      for (let bi = 0; bi < body.length; bi++) {
        const r = body[bi];
        if (r.removed || r.blank) continue;
        const rc = r.code.trim();
        if (r.kind === 'decl' || declRecs.has(r)) {
          let hasTc = false;
          for (let k = 0, dp = 0; k < rc.length; k++) {
            if (rc[k] === '(' || rc[k] === '[') dp++;
            else if (rc[k] === ')' || rc[k] === ']') dp--;
            else if (dp === 0 && rc[k] === ',') { hasTc = true; break; }
          }
          if (hasTc) {
            const mp = parseMultiDeclR15Post(r.code);
            if (mp) {
              for (const it of mp.items) {
                localDeclNames.add(it.name);
                if (FLOAT_TYPES.has(mp.baseTy)) rFloats.add(it.name);
                if (r.indent === bodyIndent && !mp.hasExclQual && !it.isArr) {
                  if (it.hasInit) localDeclHasInit.add(it.name);
                } else {
                  multiDeclNames.add(it.name);
                }
              }
            }
          } else {
            const pd = parseDecl(rc);
            if (pd) {
              localDeclNames.add(pd.name);
              if (FLOAT_TYPES.has(pd.type)) rFloats.add(pd.name);
              if (r.indent === bodyIndent && pd.init != null) localDeclHasInit.add(pd.name);
            }
          }
        }
        if (/^for\b/.test(rc)) {
          const lp = rc.indexOf('(');
          if (lp >= 0) {
            const rp = matchParen(rc, lp);
            if (rp > lp) {
              const hdr = rc.slice(lp + 1, rp);
              const sc = hdr.indexOf(';');
              if (sc > 0) {
                const fap = parseAssign(hdr.slice(0, sc).trim());
                if (fap && /^[A-Za-z_][A-Za-z0-9_]*$/.test(fap.lhs)) forInitNames.add(fap.lhs);
              }
            }
          }
        }
        const arrM = /^(?:_Alignas\(\s*\d+\s*\)\s+)?(?!(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b)(?:[A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\]\s*(?:=[^;]*)?;/.exec(rc);
        if (arrM) rArrTypes.add(arrM[1]);
        for (const m of rc.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) allIdents.add(m[1]);
      }

      const cands = [...rParams, ...[...rTypes.keys()].filter((k) => !rParams.has(k))];
      const matchScalarCastR20 = (s, pos, x, isU64X, wantI32) => {
        if (isInSizeofR20(s, pos) || isInVariadicCallArgR20(s, pos)) return null;
        if (hasPostfixAfterR20(s, pos + x.length)) return null;
        let bef = pos;
        while (bef > 0 && /\s/.test(s[bef - 1])) bef--;
        if (bef === 0 || s[bef - 1] !== ')') return null;
        const rp = bef - 1;
        let lp = rp - 1;
        while (lp >= 0 && s[lp] !== '(' && s[lp] !== ')' && s[lp] !== ';' && s[lp] !== ',') lp--;
        if (lp < 0 || s[lp] !== '(') return null;
        if (isInSizeofR20(s, lp) || isInVariadicCallArgR20(s, lp)) return null;
        let blp = lp;
        while (blp > 0 && /\s/.test(s[blp - 1])) blp--;
        if (blp > 0 && (s[blp - 1] === '*' || s[blp - 1] === '.' ||
                        (s[blp - 1] === '&' && (blp < 2 || s[blp - 2] !== '&')) ||
                        (blp >= 2 && s[blp - 2] === '-' && s[blp - 1] === '>'))) return null;
        const inner = s.slice(lp + 1, rp).trim();
        if (wantI32) {
          if (inner === 'int32_t' || inner === 'int') return { start: lp, end: pos + x.length };
          if (isU64X && inner === 'uint32_t') {
            if (!isR20LeftCmpDelim(s, lp)) return null;
            let opP = pos + x.length;
            while (opP < s.length && /\s/.test(s[opP])) opP++;
            if (opP + 1 < s.length && (s.slice(opP, opP + 2) === '==' || s.slice(opP, opP + 2) === '!=')) {
              const lit = parseR20NonnegIntLitAt(s, opP + 2, false, 0x7FFFFFFFn);
              if (lit && isR20RightCmpDelim(s, lit.end)) return { start: lp, end: pos + x.length };
            }
          }
          return null;
        }
        if (isU64X && inner === 'uint32_t') return { start: lp, end: pos + x.length };
        return null;
      };

      for (const x of cands) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(x)) continue;
        if (rSv.has(x) || rAmbig.has(x) || rFloats.has(x) || rArrTypes.has(x) || rAt.has(x) ||
            multiDeclNames.has(x) || forInitNames.has(x) || rDup.has(x) || rPtrArr.has(x) ||
            x.startsWith('global_') || x.startsWith('g_')) continue;
        const nvt = stripQualPrefixR14(rTypes.get(x) ?? '');
        const isU64X = nvt === 'uint64' || nvt === 'uint64_t';
        const isU32X = nvt === 'uint32_t' || nvt === 'uint32' || nvt === 'unsigned int';
        if (!isU64X && !isU32X) continue;
        const isParam = rParams.has(x) && !localDeclNames.has(x);

        let curLastTopDecl = -1;
        for (let bi = 0; bi < body.length; bi++) {
          const rb = body[bi];
          if (rb.removed || rb.blank) continue;
          const isAt = /^(?:_Alignas\(\s*\d+\s*\)\s+)?(?!(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b)(?:[A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[[^\]]+\]\s*(?:=[^;]*)?;/.test(rb.code.trim());
          if (rb.indent === bodyIndent && (rb.kind === 'decl' || declRecs.has(rb) || isAt)) curLastTopDecl = bi;
          else break;
        }

        let declIdx = -1;
        if (!isParam) {
          for (let bi = 0; bi < body.length; bi++) {
            const rb = body[bi];
            if (rb.removed || rb.blank || !(rb.kind === 'decl' || declRecs.has(rb))) continue;
            const pd = parseDecl(rb.code.trim());
            if (pd && pd.name === x) { declIdx = bi; break; }
            const mp = parseMultiDeclR15Post(rb.code);
            if (mp && mp.items.some((it) => it.name === x)) { declIdx = bi; break; }
          }
          if (declIdx < 0 || body[declIdx].indent !== bodyIndent) continue;
        }

        let writeCnt = 0, writeBi = -1, unsafeWrite = false;
        for (let bi = 0; bi < body.length && !unsafeWrite; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || (r.kind === 'decl' || declRecs.has(r)) || countIdent(r.code, x) === 0) continue;
          if (hasVarMutationR20(r.code, x)) {
            const ap = parseAssign(r.code.trim());
            if (!ap || ap.lhs !== x || r.indent !== bodyIndent || hasVarMutationR20(ap.rhs, x)) {
              unsafeWrite = true; break;
            }
            writeCnt++; writeBi = bi;
          }
        }
        if (unsafeWrite) continue;

        let insBi = 0, minCastBi = 0;
        if (isParam) {
          if (writeCnt !== 0) continue;
          insBi = curLastTopDecl + 1; minCastBi = insBi;
        } else if (localDeclHasInit.has(x) && writeCnt === 0) {
          insBi = declIdx + 1; minCastBi = insBi;
        } else if (writeCnt === 1 && writeBi >= 0) {
          if (writeBi <= declIdx) continue;
          let firstCfBi = body.length;
          for (let cbi = 0; cbi < body.length; cbi++) {
            const cr = body[cbi];
            if (cr.removed || cr.blank) continue;
            const crc = cr.code.trim();
            if (LABEL_RE.test(crc) || /^(?:case\b|default\s*:|switch\b|if\b|else\b|for\b|while\b|do\b)/.test(crc) || countIdent(cr.code, 'goto') > 0) {
              firstCfBi = cbi; break;
            }
          }
          if (writeBi >= firstCfBi) continue;
          let pb = writeBi - 1;
          while (pb >= 0 && (body[pb].removed || body[pb].blank)) pb--;
          if (pb >= 0) {
            const pc = body[pb].code.trim();
            if (BRACELESS_HEAD_RE.test(pc) || /^do\s*$/.test(pc) || /^(?:case\b|default\s*:)/.test(pc)) continue;
          }
          insBi = writeBi + 1; minCastBi = insBi;
        } else {
          continue;
        }

        let i32Cnt = 0, u32Cnt = 0;
        for (let bi = minCastBi; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || countIdent(r.code, x) === 0) continue;
          const s = r.code;
          for (let pos = 0; pos + x.length <= s.length; pos++) {
            const ch = s[pos];
            if (ch === '"' || ch === "'") {
              const q = ch; pos++;
              while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
              continue;
            }
            if (ch === '/' && s[pos + 1] === '/') break;
            if (ch === '/' && s[pos + 1] === '*') {
              pos += 2;
              while (pos + 1 < s.length && !(s[pos] === '*' && s[pos + 1] === '/')) pos++;
              pos++;
              continue;
            }
            if (!s.startsWith(x, pos)) continue;
            if ((pos > 0 && /[A-Za-z0-9_]/.test(s[pos - 1])) || (pos + x.length < s.length && /[A-Za-z0-9_]/.test(s[pos + x.length]))) continue;
            if (matchScalarCastR20(s, pos, x, isU64X, true)) i32Cnt++;
            if (isU64X && matchScalarCastR20(s, pos, x, isU64X, false)) u32Cnt++;
          }
        }
        let useI32 = false;
        if (i32Cnt >= 2 && i32Cnt >= u32Cnt) useI32 = true;
        else if (isU64X && u32Cnt >= 2) useI32 = false;
        else continue;

        const aliasName = `${x}${useI32 ? '_i32' : '_u32'}`;
        if (allIdents.has(aliasName) || aliasName.startsWith('hex_s_')) continue;
        allIdents.add(aliasName);

        for (let bi = minCastBi; bi < body.length; bi++) {
          const r = body[bi];
          if (r.removed || r.blank || countIdent(r.code, x) === 0) continue;
          const s = r.code;
          let outS = '', copied = 0, anyRep = false;
          for (let pos = 0; pos + x.length <= s.length; pos++) {
            const ch = s[pos];
            if (ch === '"' || ch === "'") {
              const q = ch; pos++;
              while (pos < s.length && s[pos] !== q) { if (s[pos] === '\\' && pos + 1 < s.length) pos++; pos++; }
              continue;
            }
            if (ch === '/' && s[pos + 1] === '/') break;
            if (ch === '/' && s[pos + 1] === '*') {
              pos += 2;
              while (pos + 1 < s.length && !(s[pos] === '*' && s[pos + 1] === '/')) pos++;
              pos++;
              continue;
            }
            if (!s.startsWith(x, pos)) continue;
            if ((pos > 0 && /[A-Za-z0-9_]/.test(s[pos - 1])) || (pos + x.length < s.length && /[A-Za-z0-9_]/.test(s[pos + x.length]))) continue;
            const m = matchScalarCastR20(s, pos, x, isU64X, useI32);
            if (m && m.start >= copied) {
              outS += s.slice(copied, m.start);
              if (m.start > 0 && /[A-Za-z0-9_]/.test(s[m.start - 1])) outS += ' ';
              outS += aliasName;
              copied = m.end;
              pos = m.end - 1;
              anyRep = true;
            }
          }
          if (anyRep) r.code = outS + s.slice(copied);
        }
        const nr = { srcIdx: -1, indent: bodyIndent, code: `${useI32 ? 'int32_t' : 'uint32_t'} ${aliasName} = ${x};`, cmt: '', kind: 'decl', removed: false, blank: false };
        declRecs.add(nr);
        body.splice(Math.min(insBi, body.length), 0, nr);
      }
    };

    runPostAliasMultiPtrCastFn = (activeSig) => {
      stripKnownU32CastPost(activeSig);
      shadowRwU64ParamToU32Post(activeSig);
      aliasU64Scalar32Post(activeSig);
      aliasMultiPtrCastLocalsPost();
    };
    runPostPtrCastCleanupFn = (cleanSig) => {
      activeSig = cleanSig ?? activeSig;
      types.clear();
      arrTypes.clear();
      arrCounts.clear();
      floats.clear();
      for (const fn of renamedFloatNames) floats.add(fn);
      localVars.clear();
      constVars.clear();
      paramVars.clear();
      staticVolatileVars.clear();
      ambiguousVars.clear();
      collectConstVarsFromSig(sigRec.code);
      if (activeSig?.params) {
        for (const [k, v] of activeSig.params) {
          types.set(k, v);
          localVars.add(k);
          paramVars.add(k);
          if (FLOAT_TYPES.has(v)) floats.add(k);
          if (isConstQualified(v)) constVars.add(k);
        }
      }
      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank) continue;
        if (r.kind === 'decl') {
          const d = parseDecl(r.code);
          if (d) {
            if (types.has(d.name) && normType(types.get(d.name)) !== normType(d.type)) ambiguousVars.add(d.name);
            types.set(d.name, d.type);
            localVars.add(d.name);
            if (/\b(?:static|volatile)\b/.test(r.code)) staticVolatileVars.add(d.name);
            if (FLOAT_TYPES.has(d.type)) floats.add(d.name);
            if (isConstQualified(d.type)) constVars.add(d.name);
            continue;
          }
        }
        const arrDeclCode = r.code.trim().replace(/^_Alignas\(\s*\d+\s*\)\s+/, '');
        const am = /^([A-Za-z_][A-Za-z0-9_\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[([^\]]+)\]\s*(?:=[^;]*)?;/.exec(arrDeclCode);
        if (am && !/^(?:return|goto|if|while|for|switch|else|do|break|continue|case|default)\b/.test(am[1].trim())) {
          arrTypes.set(am[2], normType(am[1].trim()));
          if (isConstQualified(am[1])) constVars.add(am[2]);
          const cntVal = parseNonnegU64LitPost(am[3].trim());
          if (cntVal !== null && cntVal > 0n) arrCounts.set(am[2], cntVal);
          continue;
        }
        collectDeclLineTypesPost(r.code);
      }
      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank) continue;
        if (r.code.includes('(uintptr_t)')) {
          const next = stripPtrCastUintptrPost(r.code);
          if (next !== r.code) r.code = next;
        }
      }
      runRedundantU64CastsPost();
      for (let i = 0; i < body.length; i++) {
        const r = body[i];
        if (r.removed || r.blank || r.kind === 'decl') continue;
        if (r.code.includes('(uint32_t)') || r.code.includes('(uint32)') || r.code.includes('(unsigned int)') ||
            r.code.includes('(int32_t)') || r.code.includes('(int32)') || r.code.includes('(int)')) {
          const next = stripRedundantU32I32CastsPost(r.code);
          if (next !== r.code) r.code = next;
        }
        if (r.code.includes('(void *)') || r.code.includes('(void*)')) {
          let next = stripReexecCallVoidPtrPost(r.code);
          if (next !== r.code) r.code = next;
          next = stripReturnVoidPtrPost(r.code);
          if (next !== r.code) r.code = next;
        }
      }
      if (reexecutable) {
        stripDeadU32AssignPost();
        stripRedundantSizeTCallArgsPost();
        promoteU64ToU32Post();
        promoteU32ToI32SignedCmpPost();
        stripRingLow32U32AssignPost();
        promoteU64PtrLocalsPost();
        stripRedundantVoidPtrCallArgsPost();
        stripRedundantSameScalarDeclInitPost();
      }
    };
  }

  // Round 13 Item 1: If post_tidy modified body in reexecutable mode, re-run rewritePointers once (inferStructs: false) + runPostPtrCastCleanup
  if (reexecutable && prePostSnap && body.length <= 1500 && !overBudget()) {
    let postTidyModified = body.length !== prePostSnap.length;
    if (!postTidyModified) {
      for (let i = 0; i < body.length; i++) {
        if (`${body[i].removed ? 1 : 0}:${body[i].code}` !== prePostSnap[i]) {
          postTidyModified = true;
          break;
        }
      }
    }
    if (postTidyModified) {
      const nowSigPost = parseSignature(sigRec.code) ?? sig;
      const ptrRes2 = runStageHook(options, 'rewritePointers', {
        recs: live(),
        declRecs: [...decls.values()].filter((d) => !d.removed).map((d) => d.rec),
        sig: nowSigPost,
        sigRec,
        prelude,
        openRec: recs[open],
        closeRec: recs[close],
        bodyIndent,
        options: {
          ...options,
          reexecutable,
          inferStructs: false,
          skipPreludePush: true,
          ...(dwarfStackVars ? { dwarfStackVars } : {}),
        },
        makeRec,
      }, null);
      if (Array.isArray(ptrRes2) && ptrRes2.length > 0) {
        body = ptrRes2;
        declRecs.clear();
        for (const r of body) {
          if (!r.blank && !r.removed && r.indent === bodyIndent && (r.kind === 'decl' || parseDecl(r.code) != null) && !/^return\b/.test(r.code)) {
            declRecs.add(r);
          }
        }
        const reparsedSig2 = parseSignature(sigRec.code);
        if (reparsedSig2) sig = reparsedSig2;

        if (runPostPtrCastCleanupFn) runPostPtrCastCleanupFn(parseSignature(sigRec.code) ?? sig);
      }
    }
  }
  if (reexecutable && !overBudget() && runPostAliasMultiPtrCastFn) {
    runPostAliasMultiPtrCastFn(parseSignature(sigRec.code) ?? sig);
  }

  // `while (1) { if (c) break; ... }` -> `while (!c) { ... }`; a test at the end -> `do ... while`
  {
    const floats = new Set();
    const curSigForFloats = parseSignature(sigRec.code) ?? sig;
    if (curSigForFloats?.params) {
      for (const [pn, pt] of curSigForFloats.params) {
        if (FLOAT_TYPES.has(pt)) floats.add(pn);
      }
    }
    for (const r of live()) {
      const m = /^(?:float|double)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(r.code);
      if (m) floats.add(m[1]);
    }
    const neg = (c) => simplifyNegations(`!(${c})`, (n) => floats.has(n));
    let rs = live();
    for (let i = 0; i < rs.length; i++) {
      const h = rs[i];
      if (h.code !== 'while (1) {') continue;
      const ind = h.indent;
      let close = -1;
      for (let k = i + 1; k < rs.length; k++) {
        if (rs[k].indent < ind) break;
        if (rs[k].indent === ind) { close = k; break; }
      }
      if (close < 0 || rs[close].code !== '}') continue;
      const test = (k) => {
        const m = /^if\s*\((.*)\)\s*\{$/.exec(rs[k]?.code ?? '');
        return m && rs[k].indent === ind + 1 && rs[k + 1]?.code === 'break;' && rs[k + 1].indent === ind + 2
          && rs[k + 2]?.code === '}' && rs[k + 2].indent === ind + 1 ? m[1] : null;
      };
      const top = test(i + 1);
      if (top != null) {
        h.code = `while (${neg(top)}) {`;
        h.lits = rs[i + 1].lits;
        for (let k = i + 1; k <= i + 3; k++) rs[k].removed = true;
        rs = live();
        continue;
      }
      const tail = close - 3 > i ? test(close - 3) : null;
      const body = rs.slice(i + 1, close - 3);
      // a `continue` of this loop would skip the test in `do ... while`
      const loopLevelContinue = body.some((x, k) => {
        if (x.code !== 'continue;') return false;
        for (let y = k - 1; y >= 0; y--) {
          if (body[y].indent < x.indent && /^(?:while|for|do)\b.*\{$/.test(body[y].code)) {
            const end = body.findIndex((z, q) => q > y && z.indent === body[y].indent);
            if (end < 0 || end > k) return false;
          }
        }
        return true;
      });
      if (tail != null && body.length && !loopLevelContinue) {
        h.code = 'do {';
        const t = rs[close - 3];
        rs[close].code = `} while (${neg(tail)});`;
        rs[close].lits = t.lits;
        for (let k = close - 3; k < close; k++) rs[k].removed = true;
        rs = live();
      }
    }
  }

  if (!overBudget()) {
    coalesceContiguousMemCopiesJs(sig, body);
  }

  let out = live();
  // string literals: `(const char *)0x3B8` -> "text"; other string addresses get a comment
  if (!reexecutable && typeof options.stringAt === 'function') {
    applyStringAtToBody(out, options);
  }
  // §3 Stage 4 (L7): name annotation hook (bails cleanly on null)
  if (!overBudget()) out = runStageHook(options, 'annotateNames', {
    recs: out,
    sigRec,
    sig: parseSignature(sigRec.code) ?? sig,
    bodyIndent,
    options,
  }, out);
  // a trailing `return;` in a void function is implicit (unless directly preceded by a label, which is invalid C11 before `}`)
  if (out.length && out[out.length - 1].code === 'return;' && out[out.length - 1].indent === bodyIndent) {
    let prevNonBlank = out.length - 2;
    while (prevNonBlank >= 0 && (out[prevNonBlank].blank || out[prevNonBlank].removed)) prevNonBlank--;
    const afterLabel = prevNonBlank >= 0 && LABEL_RE.test(out[prevNonBlank].code);
    if (!afterLabel) {
      out[out.length - 1].removed = true;
      out = out.filter((r) => !r.removed);
    }
  }
  // compare chains on one value read like the switch they came from
  out = chainsToSwitch(flattenElseIf(out, !reexecutable), (n) => renamedFloatNames.has(n), !reexecutable);
  // push trailing `return v;` into exhaustive `if / else if / else` chains
  out = foldIfElseReturn(out, declRecs, !reexecutable);
  // drop redundant `else` blocks after a terminating `if` branch
  out = dropElseAfterTerminator(out, !reexecutable);
  // brace-less single statements
  for (let guard = 0; guard < 4; guard++) {
    let changed = false;
    for (let i = 0; i + 2 < out.length; i++) {
      const h = out[i];
      const s = out[i + 1];
      const c = out[i + 2];
      if (!/^(?:\}\s*)?(?:(?:else\s+)?if\s*\(.*\)|else|while\s*\(.*\))\s*\{$/.test(h.code)) continue;
      if (s.indent !== h.indent + 1 || c.indent !== h.indent) continue;
      if (/[{}]/.test(s.code) || LABEL_RE.test(s.code) || BRACELESS_HEAD_RE.test(s.code) || !/;$/.test(s.code) || s.kind === 'decl' || looksLikeBodyDeclLine(s.code)) continue;
      if (!/^\}(?:\s*else\b.*\{)?$/.test(c.code)) continue;
      if ((!reexecutable || h.cmt) && c.code === '}' && c.cmt) continue;
      h.code = h.code.replace(/\s*\{$/, '');
      if (c.code === '}') c.removed = true;
      else c.code = c.code.replace(/^\}\s*/, '');
      changed = true;
    }
    out = out.filter((r) => !r.removed);
    if (!changed) break;
  }
  // drop redundant `else` after a braceless terminating `if` (`if (c) return a; else return b;`)
  {
    const cleaned = [];
    const prevBranchIsPlainIf = (idx, ind) => {
      let h = idx - 2;
      while (h >= 0 && (out[h].blank || out[h].removed || out[h].indent > ind)) h--;
      return h >= 0 && out[h].indent === ind && /^if\s*\(/.test(out[h].code);
    };
    for (let i = 0; i < out.length; i++) {
      const r = out[i];
      if (r.code === 'else' && (reexecutable || !r.cmt) && i >= 2 && out[i - 1].indent === r.indent + 1
        && /^(?:return\b|break\s*;|continue\s*;|goto\b)/.test(out[i - 1].code)
        && prevBranchIsPlainIf(i, r.indent)
        && i + 1 < out.length && out[i + 1].indent === r.indent + 1
        && !/[{}]/.test(out[i + 1].code) && /;$/.test(out[i + 1].code)) {
        out[i + 1] = { ...out[i + 1], indent: r.indent };
        continue;
      }
      if (/^else\s+if\s*\(/.test(r.code) && i >= 2 && out[i - 1].indent === r.indent + 1
        && /^(?:return\b|break\s*;|continue\s*;|goto\b)/.test(out[i - 1].code)
        && prevBranchIsPlainIf(i, r.indent)) {
        cleaned.push({ ...r, code: r.code.replace(/^else\s+/, '') });
        continue;
      }
      cleaned.push(r);
    }
    out = cleaned;
  }
  out = foldIfReturnReturn(out);
  out = structureGuardedCountdownLoops(out);
  // `if ( cond )`
  for (const r of out) {
    const km = /^((?:\}\s*)?(?:else\s+if|if|while|for|switch))\s*\(/.exec(r.code);
    if (!km) continue;
    const o = km[0].length - 1;
    const cl = matchParen(r.code, o);
    if (cl < 0) continue;
    r.code = `${km[1]} ( ${r.code.slice(o + 1, cl).trim()} )${r.code.slice(cl + 1)}`;
  }
  // IDA puts block braces on their own lines
  if (options.allmanBraces !== false) {
    const laid = [];
    for (const r of out) {
      const clone = (code) => ({ ...r, code, cmt: '' });
      let code = r.code;
      if (/^\}\s*(?:else\b|while\b)/.test(code)) {
        laid.push({ ...clone('}'), synthetic: true });
        code = code.replace(/^\}\s*/, '');
      }
      if (/^(?:(?:else\s+)?if|while|for|switch)\s*\(.*\)\s*\{$|^(?:else|do)\s*\{$/.test(code)) {
        laid.push({ ...r, code: code.replace(/\s*\{$/, '') });
        laid.push({ ...clone('{'), synthetic: true });
        continue;
      }
      laid.push(code === r.code ? r : { ...r, code });
    }
    out = laid;
  }
  // blank line after the declarations
  let lastDecl = -1;
  for (let i = 0; i < out.length; i++) {
    // REG-PHASE15-ALIAS: a synthesized pointer alias can be cloned
    // after insertion. Its declaration kind survives the layout pass.
    if (declRecs.has(out[i]) || (out[i].kind === 'decl' && out[i].indent === bodyIndent)) lastDecl = i;
    else break;
  }
  if (lastDecl >= 0 && lastDecl + 1 < out.length) {
    out.splice(lastDecl + 1, 0, { src: null, indent: bodyIndent, code: '', lits: [], cmt: '', kind: 'blank', blank: true });
  }

  // §3 Stage 5 (L8): layout polish hook (bails cleanly on null)
  if (!overBudget()) out = runStageHook(options, 'polishLayout', {
    recs: out,
    sigRec,
    openRec: recs[open],
    closeRec: recs[close],
    sig: parseSignature(sigRec.code) ?? sig,
    bodyIndent,
    options,
  }, out);

  const all = [...prelude, sigRec, recs[open], ...out, recs[close], ...tail];
  let outJs = all.map((r) => recToLine(r, usesObjects));
  if (
    reexecutable
    && options?.inferStructs !== false
    && typeof idaPointersMod.inferParamStructsOnLines === 'function'
  ) {
    const infOut = idaPointersMod.inferParamStructsOnLines(outJs, options);
    if (Array.isArray(infOut)) outJs = infOut;
  }
  return outJs;
}

/**
 * Applies the IDA-style presentation to decompiler lines (objects or strings).
 * Returns the input unchanged when the function shape is not recognised.
 */
/**
 * Whole-unit touches after each function was rewritten:
 *  - `sub_10610` helpers get their symbol name (`push`) when the binary has one;
 *  - a helper parameter that became a pointer gets a matching cast at calls.
 */
// Standard POSIX / C argument counts. When the decompiler did not know a callee it
// passes every live argument register (`fork(x0, x1)`); a real `fork` takes none.
const POSIX_ARITY = new Map(Object.entries({
  fork: 0, vfork: 0, getpid: 0, getppid: 0, getuid: 0, geteuid: 0, getgid: 0, getegid: 0, setsid: 0, pause: 0,
  sched_yield: 0, pthread_self: 0, __errno_location: 0, clock: 0, abort: 0, getchar: 0, rand: 0,
  unlink: 1, rmdir: 1, chdir: 1, close: 1, dup: 1, pipe: 1, alarm: 1, sleep: 1, usleep: 1, raise: 1, wait: 1,
  sysconf: 1, shmdt: 1, rewind: 1, time: 1, pthread_exit: 1, pthread_mutex_lock: 1, pthread_mutex_unlock: 1,
  pthread_mutex_trylock: 1, pthread_mutex_destroy: 1, pthread_cond_signal: 1, pthread_cond_broadcast: 1,
  pthread_cond_destroy: 1, pthread_detach: 1, pthread_attr_init: 1, pthread_attr_destroy: 1, pthread_cancel: 1,
  pthread_rwlock_rdlock: 1, pthread_rwlock_wrlock: 1, pthread_rwlock_unlock: 1, pthread_rwlock_destroy: 1,
  pthread_spin_lock: 1, pthread_spin_unlock: 1, pthread_spin_destroy: 1, pthread_key_delete: 1, pthread_getspecific: 1,
  sem_wait: 1, sem_post: 1, sem_destroy: 1, sem_trywait: 1, closedir: 1, opendir: 1, readdir: 1, umask: 1,
  _setjmp: 1, setjmp: 1, pipe2: 2, shutdown: 2,
  kill: 2, signal: 2, dup2: 2, listen: 2, munmap: 2, ftok: 2, pthread_join: 2, pthread_mutex_init: 2,
  pthread_cond_wait: 2, pthread_cond_init: 2, pthread_rwlock_init: 2, pthread_key_create: 2, pthread_setspecific: 2,
  pthread_spin_init: 2, pthread_once: 2, nanosleep: 2, gettimeofday: 2, clock_gettime: 2, mkdir: 2, access: 2,
  stat: 2, fstat: 2, lstat: 2, getcwd: 2, execv: 2, execvp: 2, symlink: 2, link: 2, truncate: 2,
  ftruncate: 2, getrlimit: 2, setrlimit: 2, msgget: 2, mlock: 2, munlock: 2, sigemptyset: 1, sigfillset: 1,
  sigaddset: 2, sigdelset: 2,
  waitpid: 3, socket: 3, bind: 3, connect: 3, accept: 3, shmget: 3, shmat: 3, shmctl: 3, mprotect: 3,
  semget: 3, setitimer: 3, sigaction: 3, sigprocmask: 3, pthread_sigmask: 3, execve: 3, poll: 3, madvise: 3,
  msync: 3, posix_memalign: 3, readlink: 3, chown: 3, fchown: 3, sem_init: 3, pthread_cond_timedwait: 3,
  send: 4, recv: 4, pthread_create: 4, msgsnd: 4, socketpair: 4, pthread_attr_setstacksize: 2,
  setsockopt: 5, getsockopt: 5, select: 5, msgrcv: 5, mmap: 6, sendto: 6, recvfrom: 6,
}));

/** `fork(x0, x1)` -> `fork()`, with the unit's own declaration of fork changed to match. */
function fixPosixArity(recs) {
  const protos = new Map();
  const presentPosix = new Set();
  const recsByPosix = new Map();
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.blank || !r.code.includes('(')) continue;
    const m = /^extern\s+uint64\s+([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\);$/.exec(r.code);
    if (m && POSIX_ARITY.has(m[1])) {
      protos.set(m[1], { r, params: m[2].trim() === 'void' || m[2].trim() === '' ? [] : splitTop(m[2], ',').map((x) => x.trim()) });
      presentPosix.add(m[1]);
      continue;
    }
    IDENT_RE.lastIndex = 0;
    let im;
    let seen = null;
    while ((im = IDENT_RE.exec(r.code)) !== null) {
      const id = im[0];
      if (!POSIX_ARITY.has(id)) continue;
      if (!seen) seen = new Set();
      if (seen.has(id)) continue;
      seen.add(id);
      presentPosix.add(id);
      let list = recsByPosix.get(id);
      if (!list) { list = []; recsByPosix.set(id, list); }
      list.push(r);
    }
  }
  if (!presentPosix.size) return false;
  let touched = false;
  for (const name of presentPosix) {
    const arity = POSIX_ARITY.get(name);
    const proto = protos.get(name);
    if (proto && proto.params.length <= arity) continue;
    // every call must drop only arguments that do nothing
    const calls = [];
    let ok = true;
    for (const r of (recsByPosix.get(name) ?? [])) {
      if (r === proto?.r || r.blank) continue;
      for (let from = 0; ;) {
        const at = r.code.indexOf(`${name}(`, from);
        if (at < 0) break;
        from = at + 1;
        if (at > 0 && /[A-Za-z0-9_.>]/.test(r.code[at - 1])) continue;
        const open = at + name.length;
        const close = matchParen(r.code, open);
        if (close < 0) { ok = false; break; }
        const inner = r.code.slice(open + 1, close).trim();
        const args = inner ? splitTop(inner, ',') : [];
        if (args.length <= arity) continue;
        if (!args.slice(arity).every((a) => isPureExpr(a.trim()) && !/[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(a.replace(/\((?:const\s+)?(?:unsigned\s+)?[A-Za-z_][\w\s]*\**\)/g, '')))) { ok = false; break; }
        calls.push({ r, open, close, args });
      }
      if (!ok) break;
    }
    if (!ok || (!proto && !calls.length)) continue;
    // right to left inside each line keeps the earlier positions valid
    calls.sort((a, b) => b.open - a.open);
    for (const c of calls) {
      const kept = c.args.slice(0, arity).map((a, k) => (k ? ' ' : '') + a.trim()).join(',');
      c.r.code = c.r.code.slice(0, c.open + 1) + kept + c.r.code.slice(c.close);
    }
    if (proto) proto.r.code = `extern uint64 ${name}(${arity ? proto.params.slice(0, arity).join(', ') : 'void'});`;
    touched = true;
  }
  return touched;
}

function finishTranslationUnit(lines, options) {
  const recs = lines.map(recFromLine);
  const used = new Set();
  for (const r of recs) for (const id of identsOf(r.code)) used.add(id);
  const rename = new Map();
  if (typeof options.symbolFor === 'function') {
    for (const id of used) {
      const m = /^sub_([0-9A-Fa-f]+)$/.exec(id);
      if (!m) continue;
      let name = null;
      try { name = options.symbolFor(BigInt('0x' + m[1])); } catch { name = null; }
      if (typeof name !== 'string') continue;
      name = name.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || KEYWORDS.has(name) || TYPE_WORDS.has(name)) continue;
      if (used.has(name) || [...rename.values()].includes(name)) continue;
      rename.set(id, name);
    }
  }
  // pointer parameters and return types of functions defined in this unit
  const pointerParams = new Map();
  const registerCasts = new Map();
  const returnTypes = new Map();
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.blank || !/\)$/.test(r.code)) continue;
    let n = i + 1;
    while (n < recs.length && recs[n].blank) n++;
    if (recs[n]?.code !== '{') continue;
    const sig = /^((?:(?:static|inline|extern)\s+)*)([A-Za-z_][\w\s]*?\s*\**)\s*\b([A-Za-z_][A-Za-z0-9_]*)\s*\((.*)\)$/.exec(r.code);
    if (!sig || KEYWORDS.has(sig[3])) continue;
    const fname = rename.get(sig[3]) ?? sig[3];
    returnTypes.set(fname, sig[2].trim());
    const params = splitTop(sig[4], ',').map((p) => /^(.*?\*)\s*a\d+$/.exec(p.trim())?.[1]?.trim() ?? null);
    if (params.some(Boolean)) pointerParams.set(fname, params);
    // REG-IDA-REGISTER-ADDRESS (wasm-phase15-ida-style-full-parity):
    // after pointer inference "unsigned __int64 v1 = a1" for void *a1
    // fails C compilation. Retain the address conversion only in the
    // leading register declarations, before any block can shadow a1.
    if (sig[4].includes('void') && sig[4].includes('*')) {
      const ps = parseSignature(r.code)?.params;
      for (let j = n + 1; ps && j < recs.length; j++) {
        const decl = recs[j];
        if (decl.blank) continue;
        if (!/^(?:unsigned |__int|_\w+ |void |float |double )/.test(decl.code) ||
            !decl.code.endsWith(';') || /[{}]/.test(decl.code)) break;
        const init = /^unsigned __int64 (?:[vt]\d+, )*[vt]\d+ = (a\d+);$/.exec(decl.code);
        if (init && /^void\s*\*$/.test(ps.get(init[1]) ?? '')) registerCasts.set(j, init[1]);
      }
    }
  }
  if (!rename.size && (options._foldHelpers || !pointerParams.size) && !returnTypes.size) return lines;
  const returnTypeRegexes = [];
  for (const [fn, ret] of returnTypes) {
    returnTypeRegexes.push([fn, new RegExp(String.raw`\(\s*${ret.replace(/[*]/g, '\\*').replace(/\s+/g, '\\s*')}\s*\)\s*(?=${fn}\s*\()`, 'g')]);
  }
  const isAlreadyPtrArg = (arg, ptrNames) => {
    let a = arg.trim();
    while (a.startsWith('(') && a.endsWith(')') && matchParen(a, 0) === a.length - 1) a = a.slice(1, -1).trim();
    if (/^&\s*[A-Za-z_]/.test(a)) return true;
    if (/^\([^()]+\*\)\s*/.test(a)) return true;
    if (/^(?:malloc|calloc|realloc|memcpy|memmove|memset|memchr|strchr|strrchr|strstr|strdup)\s*\(/.test(a)) return true;
    const idm = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s*[+-]\s*[^,]+)?$/.exec(a);
    if (idm && ptrNames.has(idm[1])) return true;
    return false;
  };
  let curPtrNames = new Set();
  let touched = rename.size > 0;
  for (let ri = 0; ri < recs.length; ri++) {
    const r = recs[ri];
    if (r.blank) continue;
    let code = rename.size ? replaceIdents(r.code, rename) : r.code;
    if (registerCasts.has(ri)) {
      code = code.replace(' = ' + registerCasts.get(ri) + ';', ' = (uintptr_t)' + registerCasts.get(ri) + ';');
      touched = true;
    }
    // Track pointer/array variable names per function so we do not wrap pointer args in redundant casts
    if (!options._foldHelpers && pointerParams.size) {
    if (r.indent === 0 && /\)$/.test(code)) {
      let nx = ri + 1;
      while (nx < recs.length && recs[nx].blank) nx++;
      if (recs[nx]?.code === '{') {
        curPtrNames = new Set();
        const ps = parseSignature(code);
        if (ps) {
          for (const [pn, pt] of ps.params) if (pt.includes('*')) curPtrNames.add(pn);
        }
      }
    } else if (code.endsWith(';') && !code.startsWith('return ')) {
      const am = /^(?:(?:const|unsigned|signed|struct|union|volatile)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[/.exec(code);
      if (am) {
        curPtrNames.add(am[1]);
      } else if (code.includes('*') && !code.startsWith('*')) {
        const dm = /^(?:(?:const|unsigned|signed|struct|union|volatile)\s+)*[A-Za-z_][A-Za-z0-9_]*(?:\s+(?:int|long|char|short|__int\d+))*\s+(\*+\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*=[^,;]+)?(?:\s*,\s*\*+\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*=[^,;]+)?)*);$/.exec(code);
        if (dm) {
          for (const part of splitTop(dm[1], ',')) {
            const pm = /^\s*\*+\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
            if (pm) curPtrNames.add(pm[1]);
          }
        }
      }
    }
    }
    if (!options._foldHelpers && pointerParams.size && code.includes('(')) {
      for (const [fn, params] of pointerParams) {
        if (!code.includes(fn)) continue;
        let from = 0;
        for (;;) {
          const at = code.indexOf(`${fn}(`, from);
          if (at < 0) break;
          from = at + 1;
          if (at > 0 && /[A-Za-z0-9_]/.test(code[at - 1])) continue;
          // skip the definition itself
          if (/^[A-Za-z_][\w\s*]*$/.test(code.slice(0, at)) && /\)$/.test(code)) continue;
          const open = at + fn.length;
          const close = matchParen(code, open);
          if (close < 0) break;
          const args = splitTop(code.slice(open + 1, close), ',');
          let changed = false;
          params.forEach((ptype, k) => {
            if (!ptype || k >= args.length) return;
            const arg = args[k].trim();
            if (arg === '0' || arg.startsWith(`(${ptype})`) || /^__hexlit\d+__$/.test(arg) || isAlreadyPtrArg(arg, curPtrNames)) return;
            args[k] = `${k ? ' ' : ''}(${ptype})${isUnaryExpr(arg) ? arg : `(${arg})`}`;
            changed = true;
          });
          if (changed) { code = code.slice(0, open + 1) + args.join(',') + code.slice(close); touched = true; }
        }
      }
    }
    // `(unsigned __int64)push(...)` where push already returns that type
    if (returnTypeRegexes.length && code.includes('(')) {
      for (let ri = 0; ri < returnTypeRegexes.length; ri++) {
        const [fn, castRe] = returnTypeRegexes[ri];
        if (!code.includes(fn)) continue;
        const next = code.replace(castRe, '');
        if (next !== code) { code = next; touched = true; }
      }
    }
    r.code = code;
  }
  if (!touched) return lines;
  const usesObjects = lines.some((x) => x !== null && typeof x === 'object');
  return recs.map((r) => recToLine(r, usesObjects));
}

/** Splits a translation unit into one chunk per function definition. */
/*
 * REG-IDA-NESTED-DECL-KIND (found by using the app on a clang -O2 ARM64
 * `fact` whose IR-v2 output carries the `__hex_neon_tail_binop` helper).
 * A line kind of `decl` means a function-scope local declaration, and the
 * rewrite passes trust it without checking the indent.  The WASM line
 * classifier also tags block-scoped declarations (`uint64_t ua = ...;` inside an
 * `if`/`for`) and every helper line before the function as `decl`, so two
 * block-local `ua` in one helper were folded into one: the `op == 105u` branch
 * got the loop's `ua = (a >> i * esize) & mask` and lost `ub` (`i`/`ub`
 * undeclared, the helper no longer compiled).  Inside a function only the body
 * level can hold function-scope declarations; deeper `decl` lines are plain
 * statements of their block, exactly as untyped text lines are treated.
 * Regression: tests/reg-ida-nested-decl-kind.test.mjs.
 */
function countCodeBraces(text, state) {
  let open = 0;
  let close = 0;
  let leadingCloses = 0;
  let sawNonClose = false;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = i + 1 < s.length ? s[i + 1] : '';
    if (state.inBlockComment) {
      if (ch === '*' && next === '/') { state.inBlockComment = false; i++; }
      continue;
    }
    if (state.inString) {
      if (ch === '\\') { i++; continue; }
      if (ch === state.inString) state.inString = '';
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') { state.inBlockComment = true; i++; continue; }
    if (ch === '"' || ch === "'") { state.inString = ch; sawNonClose = true; continue; }
    if (ch === '}') {
      close++;
      if (!sawNonClose) leadingCloses++;
    } else if (ch === '{') {
      open++;
      sawNonClose = true;
    } else if (ch !== ' ' && ch !== '\t') {
      sawNonClose = true;
    }
  }
  return { open, close, leadingCloses };
}

function stripLineCommentsForDeclCheck(text) {
  let out = '';
  let inQuote = '';
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = i + 1 < text.length ? text[i + 1] : '';
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i++; }
      continue;
    }
    if (inQuote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) { out += text[++i]; continue; }
      if (ch === inQuote) inQuote = '';
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') { inBlock = true; i++; continue; }
    if (ch === '"' || ch === "'") inQuote = ch;
    out += ch;
  }
  return out.trim();
}

function looksLikeBodyDeclLine(trimmed) {
  if (looksLikeDeclarationStmt(trimmed)) return true;
  const code = stripLineCommentsForDeclCheck(trimmed);
  if (!code || !code.endsWith(';')) return false;
  if (/^(?:return|if|else|for|while|do|switch|case|default|break|continue|goto)\b/.test(code)) return false;
  const lhs = code.split('=')[0];
  if (/^(?:__|memset|memcpy|memmove)\b/.test(code) && /\(/.test(lhs)) return false;
  if (parseDecl(code) != null) return true;
  if (lhs.includes(',')) {
    const first = `${lhs.split(',')[0].trim()};`;
    if (parseDecl(first) != null) return true;
  }
  return false;
}

function demoteNestedDeclKinds(part, sigIndent) {
  if (!Array.isArray(part) || !part.length) return part;
  let out = null;
  const lexState = { inBlockComment: false, inString: '' };
  let depth = 0;
  let inFuncBody = false;
  let seenFuncSig = false;
  let inTypeDeclBlock = false;
  let pendingTypeDecl = false;
  for (let i = 0; i < part.length; i++) {
    const item = part[i];
    if (!item || typeof item !== 'object') continue;
    const rawText = String(item.text ?? '');
    const trimmed = rawText.trim();
    if (!lexState.inBlockComment && !lexState.inString && trimmed.startsWith('#')) continue;
    if (item.kind === 'sig') {
      seenFuncSig = true;
      inFuncBody = false;
      inTypeDeclBlock = false;
      pendingTypeDecl = false;
      depth = 0;
    }
    const { open, close, leadingCloses } = countCodeBraces(rawText, lexState);
    if (!seenFuncSig && depth === 0) {
      const code = stripLineCommentsForDeclCheck(trimmed);
      // REG-IDA-NESTED-DECL-KIND / A-NEW-7: also keep file-scope multi-line
      // array/struct initializer blocks (`static const uint8_t buf[4] = {\n...};`)
      // as `decl` rather than demoting their lines to `stmt`.
      const isPreludeDeclBlockHead = /^(?:typedef\s+)?(?:struct|union|enum)\b/.test(code)
        || (code.includes('=') && !/^\s*(?:if|for|while|switch)\b/.test(code));
      if (open > 0 && (pendingTypeDecl || isPreludeDeclBlockHead)) {
        inTypeDeclBlock = true;
        pendingTypeDecl = false;
      } else if (open === 0 && close === 0 && code && !code.endsWith(';') && isPreludeDeclBlockHead) {
        pendingTypeDecl = true;
      } else if (code && code.endsWith(';')) {
        pendingTypeDecl = false;
      }
    }
    const effectiveDepth = Math.max(0, depth - leadingCloses);
    const inAnyFunc = !inTypeDeclBlock && (inFuncBody || (seenFuncSig && depth > 0) || (!seenFuncSig && depth > 0));
    if (item.kind === 'decl' && inAnyFunc) {
      const balancedInit = open === close && (open === 0 || (leadingCloses === 0 && rawText.includes('=')));
      const isDirectDecl = effectiveDepth === 1 && balancedInit && looksLikeBodyDeclLine(trimmed);
      if (!isDirectDecl) {
        if (!out) out = part.slice();
        const isCtrl = trimmed === '{' || trimmed === '}' || /^(?:if|else|for|while|do|switch|case|default|break|continue|goto)\b/.test(trimmed) || trimmed.startsWith('} else');
        out[i] = { ...item, kind: isCtrl ? 'ctrl' : 'stmt' };
      }
    }
    depth = Math.max(0, depth + open - close);
    if (seenFuncSig && open > 0 && depth > 0) inFuncBody = true;
    if (depth === 0) {
      inFuncBody = false;
      inTypeDeclBlock = false;
      if (seenFuncSig && close > 0) seenFuncSig = false;
    }
  }
  return out ?? part;
}

function functionChunks(recs) {
  const chunks = [];
  let start = 0;
  while (start < recs.length) {
    const sigAt = findSignature(recs, start, recs.length);
    if (sigAt < 0) break;
    const isKnR = recs[sigAt].code.endsWith('{') && !recs[sigAt].code.endsWith(';{');
    let open = isKnR ? sigAt : sigAt + 1;
    if (!isKnR) while (open < recs.length && recs[open].blank) open++;
    let close = -1;
    for (let i = open + 1; i < recs.length; i++) {
      if (!recs[i].blank && recs[i].code === '}' && recs[i].indent === recs[sigAt].indent) { close = i; break; }
    }
    if (close < 0) break;
    chunks.push([start, close + 1]);
    start = close + 1;
  }
  return { chunks, tail: start };
}

// REG-IDA-ELSE-BREAK: the native clean view can coalesce terminating
// else branches in a binary search and leave unreachable sibling breaks.
// A bare, unconditional break already leaves the shared enclosing block;
// without an intervening label or directive the next bare break is dead.
function pruneDisplaySiblingBreaks(lines) {
  const isBreak = (line) => /^\s*break;\s*$/.test(lineText(line));
  if (!lines.some((line, i) => i > 0 && isBreak(line) && isBreak(lines[i - 1]))) return lines;
  const lex = { inBlockComment: false, inString: '' };
  const out = [];
  let continuation = false, prevCode = '', kept = null;
  for (const item of lines) {
    const text = lineText(item);
    const isDirective = continuation || /^\s*#/.test(text);
    continuation = /\\\s*$/.test(text);
    const inLiteral = lex.inBlockComment || Boolean(lex.inString);
    if (!isDirective) countCodeBraces(text, lex);
    const bare = !isDirective && !inLiteral && isBreak(item);
    const indent = item && typeof item === 'object' && item.indent != null
      ? item.indent : /^\s*/.exec(text)[0];
    if (bare && kept?.indent === indent) {
      if (typeof out[out.length - 1] === 'object') {
        out[out.length - 1] = mergeSourceObjects(out[out.length - 1], [item]);
      }
      continue;
    }
    out.push(item);
    kept = bare && (prevCode === '{' || prevCode === '}' || prevCode.endsWith(';'))
      ? { indent } : null;
    if (isDirective || inLiteral) prevCode = '';
    else {
      const code = mask(text.trim()).code.trim();
      if (code) prevCode = code;
    }
  }
  return out.length === lines.length ? lines : out;
}

export function idaStyleLines(lines, options = {}) {
  if (!Array.isArray(lines) || lines.length === 0) return { lines: Array.isArray(lines) ? lines.slice() : [], applied: false };
  try {
    // A translation unit may hold helper functions before the one asked for:
    // each function is rewritten on its own, never as one body.
    // standard POSIX calls get their real argument count first (`fork(x0, x1)` -> `fork()`)
    const usesObj = lines.some((x) => x !== null && typeof x === 'object');
    const indentUnitAll = usesObj ? 4 : detectIndentUnit(lines);
    const recsAll = lines.map((l) => recFromLine(l, indentUnitAll));
    if (options.reexecutable !== true && fixPosixArity(recsAll)) {
      lines = recsAll.map((r, i) => (r.blank ? lines[i] : recToLine(r, usesObj)));
    }
    const { chunks, tail } = functionChunks(recsAll);
    if (!chunks.length) return { lines: lines.slice(), applied: false };
    // the unit's globals: `#define global_1A2F (__hex_global_1A2F_buf[0])` is one byte
    if (!options.globalTypes) {
      const globalTypes = new Map();
      for (const item of lines) {
        const t = lineText(item).trim();
        if (!t.includes('global_')) continue;
        let m = /^#define\s+(global_[0-9A-Fa-f]+)\s+\(__hex_global_\1_buf\[0\]\)$/.exec(t);
        if (m) { globalTypes.set(m[1], 'unsigned __int8'); continue; }
        m = /^(?:extern|static)\s+(uint64|uint32_t|uint8_t|uint16_t|int32_t|int64_t)\s+(global_[0-9A-Fa-f]+)(?:\s*=\s*[^;]+)?;$/.exec(t);
        if (m) { globalTypes.set(m[2], m[1]); continue; }
        m = /^#define\s+(global_[0-9A-Fa-f]+)\s+\(\(uint64\)\(uintptr_t\)&[A-Za-z_][A-Za-z0-9_]*\)$/.exec(t);
        if (m) globalTypes.set(m[1], 'uint64');
      }
      if (globalTypes.size) options = { ...options, globalTypes };
    }
    let applied = false;
    // Helper functions emitted before the one being read (`static` bodies kept
    // for recompilation) are folded into one line, as IDA shows one function.
    // They are rewritten first, so the unit-wide pass still sees their types.
    const chunkSig = ([from, to]) => {
      const sigAt = findSignature(recsAll, from, to);
      return sigAt < 0 ? null : recsAll[sigAt];
    };
    const sigs = chunks.map(chunkSig);
    // the function being read comes last; everything before it is a helper
    let target = -1;
    for (let c = 0; c < sigs.length; c++) if (sigs[c]) target = c;
    const reexecutable = options.reexecutable === true;
    const foldHelpers = !reexecutable && options.hideHelpers !== false && chunks.length > 1 && target > 0;
    const repaired = repairClobberedHelperSignatures(lines, chunks, sigs, recsAll, target);
    if (repaired) {
      lines = repaired;
      const recsRep = lines.map(recFromLine);
      for (let c = 0; c < chunks.length; c++) {
        const [from, to] = chunks[c];
        const rel = findSignature(recsRep.slice(from, to));
        sigs[c] = rel < 0 ? null : recsRep[from + rel];
      }
      applied = true;
    }
    const targetName = target >= 0 ? parseSignature(sigs[target].code)?.name : null;
    const segments = [];
    for (let c = 0; c < chunks.length; c++) {
      const [from, to] = chunks[c];
      const part = demoteNestedDeclKinds(lines.slice(from, to), sigs[c]?.indent);
      const chunkOpts = reexecutable
        ? { ...options, reexecutable: true, hideCompilePrelude: false, hideHelpers: false }
        : (from === 0 ? options : { ...options, hideCompilePrelude: true });
      let done = idaStyleCore(part, chunkOpts);
      if (done && !reexecutable) {
        // REG-IDA-CALL-ARGUMENT-LOSS: Folding t = f(/* arguments unknown */)
        // into return t can render f() in the native style core. Reuse the
        // existing JS style core on that chunk, or keep the raw chunk if
        // neither style path retains the evidence.
        const originalNotes = callArgumentLossNoteCounts(part);
        if (originalNotes.size) {
          const losesNotes = (candidate) => {
            const notes = callArgumentLossNoteCounts(candidate);
            return [...originalNotes].some(([note, count]) => (notes.get(note) ?? 0) < count);
          };
          if (losesNotes(done)) {
            done = chunkOpts._engine === 'js' ? null : idaStyleCore(part, { ...chunkOpts, _engine: 'js' });
            if (done && losesNotes(done)) done = null;
          }
        }
      }
      if (done) applied = true;
      segments.push({ lines: done ?? part, helper: foldHelpers && !!sigs[c] && c !== target, from });
    }
    let tailSlice = lines.slice(tail);
    if (!reexecutable && options.hideCompilePrelude !== false) {
      // REG-NAMED-GLOBAL-STORAGE / A-R2-7: when hideCompilePrelude strips the
      // `typedef ... __hex_alias_u*` compile typedef, rewrite body occurrences
      // of `__hex_alias_u(16|32|64)` to standard IDA/C types so the clean view
      // never references an undefined alias typedef.
      const rewriteHiddenAliasType = (item) => {
        const t = lineText(item);
        if (!t.includes('__hex_alias_u')) return item;
        const nextText = t
          .replace(/\*\(\s*__hex_alias_u16\s*\*\s*\)/g, '*(_WORD *)')
          .replace(/\*\(\s*__hex_alias_u32\s*\*\s*\)/g, '*(_DWORD *)')
          .replace(/\*\(\s*__hex_alias_u64\s*\*\s*\)/g, '*(_QWORD *)')
          .replace(/\b__hex_alias_u16\b/g, 'uint16_t')
          .replace(/\b__hex_alias_u32\b/g, 'uint32_t')
          .replace(/\b__hex_alias_u64\b/g, 'uint64_t');
        if (nextText === t) return item;
        applied = true;
        return typeof item === 'string' ? nextText : { ...item, text: nextText };
      };
      for (const seg of segments) {
        const filtered = seg.lines
          .filter((item) => !isGlobalWindowAliasCompileLine(item))
          .map(rewriteHiddenAliasType);
        if (filtered.length !== seg.lines.length) {
          while (filtered.length && !lineText(filtered[0]).trim()) filtered.shift();
          applied = true;
        }
        seg.lines = filtered;
      }
      const filteredTail = tailSlice
        .filter((item) => !isGlobalWindowAliasCompileLine(item))
        .map(rewriteHiddenAliasType);
      if (filteredTail.length !== tailSlice.length) {
        applied = true;
      }
      tailSlice = filteredTail;
    }
    segments.push({ lines: tailSlice, helper: false, from: tail });
    const rawEngine = options?._engine
      ?? (typeof globalThis !== 'undefined' ? (globalThis.HEX_ENGINE ?? globalThis.__HEX_ENGINE_MODE__) : undefined)
      ?? (typeof process !== 'undefined' && process && process.env ? process.env.HEX_ENGINE : undefined);
    const forcedEngine = rawEngine != null ? String(rawEngine).trim().toLowerCase() : '';
    const shouldRunPtrArray = options?.ptrArrayPass === true
      || (forcedEngine !== 'js' && forcedEngine !== 'wasm' && options?.ptrArrayPass !== false);
    const applyPtrArrayPass = (arr) => {
      if (!shouldRunPtrArray) return arr;
      const next = rewriteTypedPointersOnLines(arr, options);
      if (next !== arr) applied = true;
      return next;
    };
    const pruneBreaks = (arr) => {
      if (reexecutable) return arr;
      const next = pruneDisplaySiblingBreaks(arr);
      if (next !== arr) applied = true;
      return next;
    };
    const joined = segments.flatMap((seg) => seg.lines);
    const finished = reexecutable ? joined : finishTranslationUnit(joined, { ...options, _foldHelpers: foldHelpers });
    if (!foldHelpers) {
      const finalLines = applyPtrArrayPass(pruneBreaks(finished));
      return { lines: finalLines, applied };
    }
    const usesObjects = lines.some((x) => x !== null && typeof x === 'object');
    const out = [];
    const helperNames = [];
    let at = 0;
    for (const seg of segments) {
      const segLines = finished.slice(at, at + seg.lines.length);
      at += seg.lines.length;
      if (!seg.helper) {
        if (helperNames.length && !out.some((x) => lineText(x).startsWith('// helper functions'))) {
          const note = `// helper functions shown on their own pages: ${helperNames.join(', ')}`;
          out.push(usesObjects ? { kind: 'comment', indent: 0, text: note, row: null, addr: null, note: null, _origIdx: -1 } : note);
        }
        out.push(...segLines);
        continue;
      }
      const recs = segLines.map(recFromLine);
      const sigAt = findSignature(recs);
      const sig = sigAt >= 0 ? parseSignature(recs[sigAt].code) : null;
      if (sig && sig.name !== targetName && !helperNames.includes(sig.name)) helperNames.push(sig.name);
      // keep what precedes the helper (type definitions); compile-only lines are dropped
      for (let k = 0; k < (sigAt < 0 ? 0 : sigAt); k++) {
        const r = recs[k];
        const hide = r.blank || ((options.hideCompilePrelude !== false || seg.from > 0) && isCompilePrelude(r.code, r.cmt));
        if (!hide) out.push(segLines[k]);
      }
    }
    const finalOut = applyPtrArrayPass(pruneBreaks(out));
    return { lines: finalOut, applied };
  } catch {
    return { lines: lines.slice(), applied: false };
  }
}

export function idaStyleText(pseudoC, options = {}) {
  const { lines, applied } = idaStyleLines(String(pseudoC ?? '').split('\n'), options);
  return { code: lines.join('\n'), applied };
}

/**
 * Semantics-preserving, standard-C re-executable local lifter.
 * Reuses `idaStyleCore` while preserving compile preludes, `static` helpers,
 * exact ABI signatures, standard C types, and `(uintptr_t)` pointer safety.
 */
function inlineRoStringGlobalDefines(lines) {
  const defs = new Map();
  const defRe = /^#define\s+(global_[0-9A-Fa-f]+)\s+\(("([^"\\]|\\.)*")\[0\]\)$/;
  const getText = (l) => (typeof l === 'string' ? l : (l && typeof l.text === 'string' ? l.text : ''));
  for (let i = 0; i < lines.length; i += 1) {
    const m = defRe.exec(getText(lines[i]));
    if (m) defs.set(m[1], m[2]);
  }
  if (defs.size === 0) return lines;
  // Collect extern functions with untyped __HEX_ANY_ARGS prototypes (safe for string literal args without cast)
  const anyArgsFns = new Set(['open', 'creat', 'stat', 'lstat', 'unlink', 'remove', 'rename', 'access', 'chmod', 'mkdir', 'rmdir', 'chdir', 'ftok', 'execl', 'execlp', 'execv', 'execvp', 'system', 'popen', 'dlopen', 'getenv', 'putenv', 'setenv']);
  for (const line of lines) {
    const em = /^extern\s+[^;(]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*__HEX_ANY_ARGS\s*\)\s*;/.exec(getText(line));
    if (em) anyArgsFns.add(em[1]);
  }
  const out = lines.map((line) => {
    const t = getText(line);
    if (defRe.test(t)) return line;
    let s = t;
    for (const [name, lit] of defs) {
      if (!s.includes(name)) continue;
      s = s.replace(
        new RegExp(`\\(\\s*(?:const\\s+)?(?:char|void)\\s*\\*\\s*\\)\\s*&\\s*${name}\\b`, 'g'),
        () => lit,
      );
      if (s.includes('(uintptr_t)') && s.includes(name)) {
        const cm = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(s);
        if (cm && anyArgsFns.has(cm[1])) {
          s = s.replace(new RegExp(`\\(uintptr_t\\)\\s*&\\s*${name}\\b`, 'g'), () => lit);
        } else if (!s.includes(`&${name} +`) && !s.includes(`&${name} -`)) {
          s = s.replace(new RegExp(`\\(uintptr_t\\)\\s*&\\s*${name}\\b`, 'g'), () => `(uintptr_t)${lit}`);
        }
      }
    }
    if (s === t) return line;
    return typeof line === 'string' ? s : { ...line, text: s };
  });
  const bodyText = out.filter((l) => !defRe.test(getText(l))).map(getText).join('\n');
  return out.filter((line) => {
    const m = defRe.exec(getText(line));
    if (!m) return true;
    return new RegExp(`\\b${m[1]}\\b`).test(bodyText);
  });
}

function foldDeadParamAliasDecls(lines) {
  const getText = (l) => (typeof l === 'string' ? l : (l && typeof l.text === 'string' ? l.text : ''));
  const setText = (l, t) => (typeof l === 'string' ? t : { ...l, text: t });
  const declRe = /^(\s*)(?:(?:unsigned|signed)\s+)?(?:int|uint32_t|int32_t|uint64|uint64_t|int64_t|uint32|int32)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*);(?:\s*\/\/.*)?$/;
  const out = [...lines];
  // Fold consecutive single-use alias: `T tmp = src;` immediately followed by `U dst = tmp;` where tmp is dead afterwards.
  for (let i = 0; i + 1 < out.length; i += 1) {
    const m1 = declRe.exec(getText(out[i]));
    if (!m1) continue;
    const [, ind, tmp, src] = m1;
    if (tmp === src) continue;
    const t2 = getText(out[i + 1]);
    const nextRe = new RegExp(`^(${ind.replace(/\s/g, '\\s')}(?:(?:unsigned|signed)\\s+)?(?:int|uint32_t|int32_t|uint64|uint64_t|int64_t|uint32|int32)\\s+[A-Za-z_][A-Za-z0-9_]*\\s*=\\s*)${tmp}(;(?:\\s*\\/\\/.*)?)$`);
    const m2 = nextRe.exec(t2);
    if (!m2) continue;
    // Check tmp is not referenced anywhere else in the function after i+1 (until end or next function).
    const tmpWordRe = new RegExp(`\\b${tmp}\\b`);
    let usedLater = false;
    for (let j = i + 2; j < out.length; j += 1) {
      const lj = out[j];
      const tj = getText(lj);
      if (typeof lj === 'string' ? /^\}/.test(tj) : (lj && lj.indent === 0 && /^\}/.test(tj))) break;
      if (tmpWordRe.test(tj)) { usedLater = true; break; }
    }
    if (usedLater) continue;
    out[i + 1] = setText(out[i + 1], `${m2[1]}${src}${m2[2]}`);
    out.splice(i, 1);
    i -= 1;
  }
  return out;
}

function foldDwarfPtrParamShadows(lines) {
  const getText = (l) => (typeof l === 'string' ? l : (l && typeof l.text === 'string' ? l.text : ''));
  const setText = (l, t) => (typeof l === 'string' ? t : { ...l, text: t });
  const out = [...lines];
  // Find the last top-level function signature (brace at column 0).
  let sigIdx = -1;
  for (let i = out.length - 1; i >= 1; i -= 1) {
    if (getText(out[i]) === '{' && /\)\s*$/.test(getText(out[i - 1]).trim())) {
      sigIdx = i - 1;
      break;
    }
  }
  const ptrElemMap = new Map();
  if (sigIdx >= 0) {
    const sigText = getText(out[sigIdx]);
    const pOpen = sigText.indexOf('(');
    const pClose = sigText.lastIndexOf(')');
    if (pOpen >= 0 && pClose > pOpen) {
      for (const part of sigText.slice(pOpen + 1, pClose).split(',')) {
        const trimmedPart = part.trim();
        const isConstPtr = /^const\b/.test(trimmedPart);
        const pm = /^(?:const\s+|volatile\s+)*(?:unsigned\s+|signed\s+)?(int|int32_t|uint32_t|uint32|int32|char|uint8_t|int8_t|uint64|uint64_t|int64_t|long|short|uint16_t|int16_t)\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmedPart);
        if (pm) {
          const base = pm[1];
          const pname = pm[2];
          if (/^(?:int|int32_t|uint32_t|uint32|int32)$/.test(base)) {
            ptrElemMap.set(pname, { derefRe: '(?:const\\s+)?(?:u?int32(?:_t)?|int)', size: 4, isConst: isConstPtr });
          } else if (/^(?:char|uint8_t|int8_t)$/.test(base)) {
            ptrElemMap.set(pname, { derefRe: '(?:const\\s+)?(?:u?int8_t|char)', size: 1, isConst: isConstPtr });
          } else if (/^(?:uint64|uint64_t|int64_t|long)$/.test(base)) {
            ptrElemMap.set(pname, { derefRe: '(?:const\\s+)?(?:u?int64(?:_t)?)', size: 8, isConst: isConstPtr });
          } else if (/^(?:short|uint16_t|int16_t)$/.test(base)) {
            ptrElemMap.set(pname, { derefRe: '(?:const\\s+)?(?:u?int16_t|short)', size: 2, isConst: isConstPtr });
          }
          continue;
        }
        const gm = /^(?:const\s+|volatile\s+)*(?:void|(?:struct|union)\s+[A-Za-z_][A-Za-z0-9_]*|hex_s_[0-9a-f]{8})\s*\*\s*(?:const\s+|restrict\s+)*([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmedPart);
        if (gm) {
          ptrElemMap.set(gm[1], { derefRe: null, size: 0, isConst: isConstPtr });
        }
      }
    }
  }
  if (ptrElemMap.size > 0 && sigIdx >= 0) {
    // 1. Fold `uint64 v = (uint64)(uintptr_t)p;` when v is never mutated and only safely used.
    const shadowRe = /^(\s*)uint64\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\(uint64\))?(?:\(uintptr_t\))?([A-Za-z_][A-Za-z0-9_]*);(?:\s*\/\/.*)?$/;
    for (let i = sigIdx + 2; i < out.length; i += 1) {
      const t = getText(out[i]);
      if (/^\}/.test(t)) break;
      const sm = shadowRe.exec(t);
      if (!sm) continue;
      const [, , v, p] = sm;
      const info = ptrElemMap.get(p);
      if (!info || !info.derefRe) continue;
      const vWord = new RegExp(`\\b${v}\\b`, 'g');
      const vMut = new RegExp(`^\\s*${v}\\s*(?:[+\\-*/%&|^]|<<|>>)?=(?!=)|\\b${v}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${v}\\b`);
      const vDerefBare = new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\s*\\)\\s*${v}\\b`, 'g');
      const vDerefOff = new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\s*\\)\\s*\\(\\s*${v}\\s*\\+\\s*(\\d+)\\s*\\)`, 'g');
      const vZero = new RegExp(`\\b${v}\\s*(==|!=)\\s*0\\b`, 'g');
      let safe = true;
      for (let j = i + 1; j < out.length; j += 1) {
        const tj = getText(out[j]);
        if (/^\}/.test(tj)) break;
        if (!vWord.test(tj)) { vWord.lastIndex = 0; continue; }
        vWord.lastIndex = 0;
        if (vMut.test(tj)) { safe = false; break; }
        const stripped = tj.replace(vDerefBare, ' ').replace(vDerefOff, (all, off) => (Number(off) % info.size === 0 ? ' ' : all)).replace(vZero, ' ');
        if (new RegExp(`\\b${v}\\b`).test(stripped)) { safe = false; break; }
      }
      if (!safe) continue;
      for (let j = i + 1; j < out.length; j += 1) {
        const tj = getText(out[j]);
        if (/^\}/.test(tj)) break;
        const nj = tj
          .replace(vDerefBare, `*${p}`)
          .replace(vDerefOff, (all, off) => (Number(off) % info.size === 0 ? `${p}[${Number(off) / info.size}]` : all))
          .replace(vZero, `${p} $1 0`);
        if (nj !== tj) out[j] = setText(out[j], nj);
      }
      out.splice(i, 1);
      i -= 1;
    }
    // 2. Simplify direct `*(T *)(uint64)(uintptr_t)p` / `*(T *)p` / `*((T *)(uint64)(uintptr_t)p + K)` for matching typed pointer params.
    for (let i = sigIdx + 2; i < out.length; i += 1) {
      const tj = getText(out[i]);
      if (/^\}/.test(tj)) break;
      let nj = tj;
      for (const [p, info] of ptrElemMap) {
        if (!nj.includes(p)) continue;
        if (info.derefRe) {
          nj = nj.replace(new RegExp(`\\(\\s*(${info.derefRe}\\s*\\*)\\s*\\)\\s*\\(uint64\\)\\(uintptr_t\\)\\s*${p}\\b`, 'g'), `($1)${p}`);
          if (info.size > 1) {
            const sh = info.size === 2 ? 1 : (info.size === 4 ? 2 : (info.size === 8 ? 3 : 0));
            nj = nj.replace(new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\)\\s*${p}\\b`, 'g'), `*${p}`);
            nj = nj.replace(new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\)\\s*\\(\\s*${p}\\s*\\+\\s*(\\d+)\\s*\\)`, 'g'),
              (all, off) => (Number(off) % info.size === 0 ? `${p}[${Number(off) / info.size}]` : all));
            nj = nj.replace(new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\)\\s*\\(\\s*${p}\\s*\\+\\s*(?:\\((?:int32_t|int64_t|uint32_t|uint64_t)\\))?([A-Za-z_][A-Za-z0-9_]*)\\s*\\*\\s*${info.size}\\s*\\)`, 'g'), `${p}[$1]`);
            if (sh > 0) {
              nj = nj.replace(new RegExp(`\\*\\(\\s*${info.derefRe}\\s*\\*\\)\\s*\\(\\s*${p}\\s*\\+\\s*\\(\\s*(?:\\((?:int32_t|int64_t|uint32_t|uint64_t)\\))?([A-Za-z_][A-Za-z0-9_]*)\\s*<<\\s*${sh}\\s*\\)\\s*\\)`, 'g'), `${p}[$1]`);
            }
          }
        }
        // C11-safe void* / const void* elision: never drop const when targeting non-const void *,
        // and preserve `(void *)` inside variadic calls (e.g. `printf("%p", (void *)buf)`).
        const prevLine = i > sigIdx + 2 ? getText(out[i - 1]) : '';
        const variadicRe = /\b(?:printf|fprintf|sprintf|snprintf|vprintf|vfprintf|vsprintf|vsnprintf|__printf_chk|__fprintf_chk|__sprintf_chk|__snprintf_chk|scanf|fscanf|sscanf|syslog|open|fcntl|ioctl|execl|execlp|execle)\s*\(/;
        const hasVariadicCall = variadicRe.test(nj) || (variadicRe.test(prevLine) && !prevLine.trim().endsWith(';'));
        if (!hasVariadicCall) {
          if (info.isConst) {
            nj = nj.replace(new RegExp(`\\(const\\s+void\\s*\\*\\)\\s*(?:\\(\\s*uintptr_t\\s*\\)\\s*)?${p}\\b`, 'g'), p);
          } else {
            nj = nj.replace(new RegExp(`\\((?:const\\s+)?void\\s*\\*\\)\\s*(?:\\(\\s*uintptr_t\\s*\\)\\s*)?${p}\\b`, 'g'), p);
          }
        }
      }
      if (nj !== tj) out[i] = setText(out[i], nj);
    }
  }
  for (let i = 0; i < out.length; i += 1) {
    const tj = getText(out[i]);
    const cm = /^(\s*)(\*[A-Za-z_][A-Za-z0-9_]*)\s*=\s*\2\s*(\+|-|\*|<<|>>|&|\||\^)\s*([^;]+);$/.exec(tj);
    if (cm && !/[?:]/.test(cm[4])) {
      out[i] = setText(out[i], `${cm[1]}${cm[2]} ${cm[3]}= ${cm[4]};`);
    }
  }
  return out;
}

const INT_RET_LIBC_RE = /(=|return)\s*\(int64_t\)\s*((?:printf|__printf_chk|fprintf|__fprintf_chk|sprintf|__sprintf_chk|snprintf|__snprintf_chk|puts|putchar|fork|waitpid|pthread_create|pthread_join|pthread_cancel|pthread_mutex_lock|pthread_mutex_unlock|pthread_mutex_init|pthread_mutex_destroy|pthread_cond_wait|pthread_cond_signal|pthread_cond_broadcast|pthread_cond_init|pthread_cond_destroy|socket|setsockopt|getsockopt|bind|listen|accept|connect|close|open|fileno|fclose|fflush|fseek|ftok|shmget|shmdt|shmctl|pipe|dup|dup2|kill|raise|sigaction|sigemptyset|sem_init|sem_wait|sem_post|sem_destroy|atoi|strcmp|strncmp|memcmp|remove|unlink|rename|access|stat|lstat|fstat|chmod|mkdir|rmdir|chdir|system|pclose|atexit|rand|abs)\s*\()/g;

const VOID_PRINTF_RE = /^(\s*)\(void\)(?:\(uint64\))?(?:\(int64_t\))?\s*((?:printf|__printf_chk|fprintf|__fprintf_chk|sprintf|__sprintf_chk|snprintf|__snprintf_chk|puts|putchar)\s*\()/g;

function cleanupReexecutableCasts(lines) {
  const getText = (l) => (typeof l === 'string' ? l : (l && typeof l.text === 'string' ? l.text : ''));
  const setText = (l, t) => (typeof l === 'string' ? t : { ...l, text: t });
  const isTopClose = (l, t) => (typeof l === 'string' ? /^\}/.test(t) : (l && l.indent === 0 && /^\}/.test(t)));

  // Collect file-wide global metadata plus per-function scoped type tables
  // so multi-function TUs never leak local/param types across functions.
  const globalTypedArrWidth = new Map(); // name -> { elemType, width }
  const globalNonConstArrs = new Set();
  const globalConstVars = new Set();
  const externNonConstVoidParams = new Map(); // fnName -> Set<paramIdx>
  const byteGlobalMacros = new Set(); // global_XXXX backed by uint8_t __hex_global_XXXX_buf[...]
  const byteBufIds = new Set();
  const elemWidthMap = new Map([
    ['uint8_t', 1], ['int8_t', 1], ['char', 1], ['unsigned char', 1],
    ['uint16_t', 2], ['int16_t', 2], ['short', 2], ['unsigned short', 2],
    ['uint32_t', 4], ['int32_t', 4], ['uint32', 4], ['int32', 4], ['int', 4], ['unsigned int', 4], ['float', 4],
    ['uint64_t', 8], ['int64_t', 8], ['uint64', 8], ['int64', 8], ['double', 8],
  ]);
  const makeFnScope = () => ({
    vars32: new Set(),
    varsU32: new Set(),
    varsI32: new Set(),
    int64Vars: new Set(),
    bytePtrVars: new Set(),
    ptrOrArrVars: new Set(),
    nonConstPtrOrArrVars: new Set(),
    voidPtrVars: new Set(),
    constVars: new Set(),
    floatVars: new Set(),
    structPtrLocals: new Map(),
    typedArrWidth: new Map(globalTypedArrWidth),
    funcRetIsInt: false,
  });
  const emptyScope = makeFnScope();
  const scopeOfLine = new Array(lines.length).fill(emptyScope);
  let hasFopenInLines = false;
  let curScope = null;
  let inFuncBody = false;
  // REG-PHASE15-SCOPE: a flush-left nested '}' in unindented IR
  // must not discard the type of a uint64 local before its next load.
  const braceState = { inBlockComment:false, inString:'' };
  let functionDepth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const t = getText(line);
    if (!hasFopenInLines && (t.includes('fopen(') || t.includes('fdopen(') || t.includes('tmpfile('))) hasFopenInLines = true;
    // Detect `static (const) (_Alignas(N)) uint8_t __hex_global_XXXX_buf[N]`
    if (t.includes('__hex_global_') && t.includes('_buf[')) {
      const bm = /^\s*static\s+(?:const\s+)?(?:_Alignas\(\d+\)\s+)?uint8_t\s+__hex_global_([0-9A-Fa-f]+)_buf\[/.exec(t);
      if (bm) { byteBufIds.add(bm[1]); continue; }
    }
    if (t.startsWith('#define ') && t.includes('__hex_global_')) {
      const dm = /^#define\s+([A-Za-z_][A-Za-z0-9_]*)\s+\(__hex_global_([0-9A-Fa-f]+)_buf\[0\]\)/.exec(t);
      if (dm && byteBufIds.has(dm[2])) { byteGlobalMacros.add(dm[1]); continue; }
    }
    // Function signature line starts a fresh per-function scope
    if (!inFuncBody && !t.startsWith(' ') && !t.startsWith('\t') && !t.startsWith('extern ') && !t.startsWith('typedef ') && t.includes('(') && t.includes(')') && !t.endsWith(';')) {
      const sigM = /^(?:static\s+)?([A-Za-z_][A-Za-z0-9_\s*]*?)\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([^)]*)\)/.exec(t.trim());
      if (sigM) {
        curScope = makeFnScope();
        scopeOfLine[i] = curScope;
        if (/\{\s*$/.test(t.trim())) { inFuncBody = true; functionDepth = 1; }
        const rty = sigM[1].trim();
        if (!rty.includes('*') && rty !== 'void' && rty !== 'float' && rty !== 'double') curScope.funcRetIsInt = true;
        for (const p of sigM[2].split(',')) {
          const pt = p.trim();
          const isConstP = /^const\b/.test(pt);
          const fpm = /^(?:const\s+)?(?:float|double)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
          if (fpm) { curScope.floatVars.add(fpm[1]); if (isConstP) curScope.constVars.add(fpm[1]); continue; }
          const bpm = /^(?:const\s+)?(?:uint8_t|char|unsigned\s+char)\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
          if (bpm) {
            curScope.bytePtrVars.add(bpm[1]);
            curScope.ptrOrArrVars.add(bpm[1]);
            if (isConstP) curScope.constVars.add(bpm[1]);
            else curScope.nonConstPtrOrArrVars.add(bpm[1]);
            continue;
          }
          const ppm = /\*\s*(?:const\s+|restrict\s+)?([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
          if (ppm) {
            curScope.ptrOrArrVars.add(ppm[1]);
            if (/^(?:const\s+)?void\s*\*/.test(pt)) curScope.voidPtrVars.add(ppm[1]);
            if (isConstP) curScope.constVars.add(ppm[1]);
            else curScope.nonConstPtrOrArrVars.add(ppm[1]);
            continue;
          }
          const pm = /^(?:const\s+)?(unsigned\s+int|uint32_t|uint32|int32_t|int32|int|uint64|uint64_t|int64_t|uintptr_t)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(pt);
          if (!pm) continue;
          if (isConstP) curScope.constVars.add(pm[2]);
          if (pm[1] === 'uint32_t' || pm[1] === 'uint32' || pm[1] === 'unsigned int') { curScope.vars32.add(pm[2]); curScope.varsU32.add(pm[2]); }
          else if (pm[1] === 'int32_t' || pm[1] === 'int32' || pm[1] === 'int') { curScope.vars32.add(pm[2]); curScope.varsI32.add(pm[2]); }
          else curScope.int64Vars.add(pm[2]);
        }
        continue;
      }
    }
    if (!inFuncBody && curScope && t.trim() === '{' && (typeof line === 'string' ? t.startsWith('{') : (line.indent || 0) === 0)) {
      inFuncBody = true;
      functionDepth = 1;
      scopeOfLine[i] = curScope;
      continue;
    }
    if (inFuncBody && curScope) {
      scopeOfLine[i] = curScope;
      if (!/^\s*#/.test(t)) {
        const braces = countCodeBraces(t, braceState);
        functionDepth += braces.open - braces.close;
      }
      if (functionDepth <= 0) {
        inFuncBody = false;
        curScope = null;
        continue;
      }
    }
    // Typed global or local array: `static const uint32_t global_2B04[...]` or `uint32_t stack_buf[16]`
    if (t.includes('[')) {
      const am = /^\s*(?:static\s+)?(const\s+)?(?:_Alignas\(\d+\)\s+)?(uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|int|float|double|char)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*\d+\s*\]/.exec(t);
      if (am && elemWidthMap.has(am[2])) {
        const isConstArr = Boolean(am[1]);
        const entry = { elemType: am[2], width: elemWidthMap.get(am[2]) };
        if (curScope) {
          curScope.typedArrWidth.set(am[3], entry);
          curScope.ptrOrArrVars.add(am[3]);
          if (isConstArr) curScope.constVars.add(am[3]);
          else curScope.nonConstPtrOrArrVars.add(am[3]);
        } else {
          globalTypedArrWidth.set(am[3], entry);
          if (isConstArr) globalConstVars.add(am[3]);
          else globalNonConstArrs.add(am[3]);
        }
        continue;
      }
    }
    if (!curScope) {
      const exm = /^\s*extern\s+[^;(]+\b([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*;/.exec(t);
      if (exm) {
        const params = exm[2].split(',');
        const idxSet = new Set();
        for (let pi = 0; pi < params.length; pi++) {
          if (/^void\s*\*(?:\s+[A-Za-z_][A-Za-z0-9_]*)?$/.test(params[pi].trim())) idxSet.add(pi);
        }
        if (idxSet.size > 0) externNonConstVoidParams.set(exm[1], idxSet);
      }
      const gcm = /^\s*(?:static\s+)?const\s+[^;]*?\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|\s*=|\s*;)/.exec(t);
      if (gcm) globalConstVars.add(gcm[1]);
      continue;
    }
    // Struct pointer local decls: `struct Point *v1;` or `union U *v1;`
    const spm = /^\s*((?:const\s+)?(?:struct|union)\s+[A-Za-z_][A-Za-z0-9_]*\s*\*)\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:=[^;]+)?;/.exec(t);
    if (spm) {
      const ptrTy = spm[1].trim().replace(/\s+/g, ' ');
      curScope.structPtrLocals.set(spm[2], ptrTy);
      curScope.ptrOrArrVars.add(spm[2]);
      if (!/^const\b/.test(ptrTy)) curScope.nonConstPtrOrArrVars.add(spm[2]);
    }
    const splitTopDecl = (declList) => {
      const parts = [];
      let depth = 0;
      let start = 0;
      let quote = 0;
      for (let ci = 0; ci < declList.length; ci++) {
        const ch = declList.charCodeAt(ci);
        if (quote) {
          if (ch === 92) { ci++; continue; } // '\'
          if (ch === quote) quote = 0;
          continue;
        }
        if (ch === 34 || ch === 39) { quote = ch; continue; }
        if (ch === 40 || ch === 91 || ch === 123) { depth++; continue; }
        if (ch === 41 || ch === 93 || ch === 125) { if (depth > 0) depth--; continue; }
        if (ch === 44 && depth === 0) {
          parts.push(declList.slice(start, ci));
          start = ci + 1;
        }
      }
      parts.push(declList.slice(start));
      return parts;
    };
    // Float / double local decls (strictly excluded from (T *)(uintptr_t) stripping)
    const dfm = /^\s*(?:const\s+)?(?:float|double)\s+([^;]+);/.exec(t);
    if (dfm && !dfm[1].includes('*') && !dfm[1].includes('[')) {
      for (const part of splitTopDecl(dfm[1])) {
        const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (vm) curScope.floatVars.add(vm[1]);
      }
    }
    // Track local `const` scalars so `&const_var` is never stripped of `(void *)`
    if (/^\s*const\b/.test(t) && !t.includes('*')) {
      const lcm = /^\s*const\s+[A-Za-z_][A-Za-z0-9_\s]*?\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;|\[)/.exec(t);
      if (lcm) curScope.constVars.add(lcm[1]);
    }
    // Byte pointer local decls (`(?:const )?(?:uint8_t|char|unsigned char) *v`)
    const dbpm = /^\s*(const\s+)?(?:uint8_t|char|unsigned\s+char)\s*\*\s*([^;]+);/.exec(t);
    if (dbpm && !dbpm[2].includes('[')) {
      const isConstPtr = Boolean(dbpm[1]);
      const parts = splitTopDecl(dbpm[2]);
      for (let idx = 0; idx < parts.length; idx++) {
        const part = parts[idx];
        if (idx > 0 && !/^\s*\*/.test(part)) continue;
        const vm = /^\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (vm) {
          curScope.bytePtrVars.add(vm[1]);
          curScope.ptrOrArrVars.add(vm[1]);
          if (!isConstPtr) curScope.nonConstPtrOrArrVars.add(vm[1]);
        }
      }
    } else if (t.includes('*') && !t.includes('(') && /^\s*(?:const\s+)?(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*[^;]+;/.test(t)) {
      const dpm = /^\s*(const\s+)?(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*([^;]+);/.exec(t);
      if (dpm && !dpm[2].includes('[')) {
        const isConstPtr = Boolean(dpm[1]);
        const parts = splitTopDecl(dpm[2]);
        for (let idx = 0; idx < parts.length; idx++) {
          const part = parts[idx];
          if (idx > 0 && !/^\s*\*/.test(part)) continue;
          const vm = /^\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
          if (vm) {
            curScope.ptrOrArrVars.add(vm[1]);
            if (!isConstPtr) curScope.nonConstPtrOrArrVars.add(vm[1]);
          }
        }
      }
    }
    // 64-bit integer local decls
    const dm64 = /^\s*(uint64|uint64_t|int64_t|int64|uintptr_t)\s+([^;]+);/.exec(t);
    if (dm64 && !dm64[2].includes('*') && !dm64[2].includes('[')) {
      for (const part of dm64[2].split(',')) {
        const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (vm) curScope.int64Vars.add(vm[1]);
      }
    }
    // 32-bit scalar local decls (may have comma-separated vars like `int a = 0, b = 1;`)
    const dm = /^\s*(unsigned\s+|signed\s+)?(int|uint32_t|int32_t|uint32|int32)\s+([^;]+);/.exec(t);
    if (dm && !dm[3].includes('*') && !dm[3].includes('[')) {
      const isU = Boolean(dm[1] && dm[1].trim() === 'unsigned') || dm[2] === 'uint32_t' || dm[2] === 'uint32';
      for (const part of dm[3].split(',')) {
        const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
        if (vm) {
          curScope.vars32.add(vm[1]);
          if (isU) curScope.varsU32.add(vm[1]);
          else curScope.varsI32.add(vm[1]);
        }
      }
    }
  }

  const NON_VARIADIC_VOID_PTR_CALLS = new Set([
    'memcpy', 'memmove', 'memset', 'memcmp', 'free', 'realloc',
    'pthread_create', 'bzero', 'qsort', 'bsearch', 'read', 'write', 'send', 'recv', 'fread', 'fwrite',
  ]);
  const PTR_OR_FLOAT_CALL_RE = /^(?:malloc|calloc|realloc|memcpy|memmove|memset|memchr|strchr|strrchr|strstr|strdup|fopen|fdopen|tmpfile|fgets|getenv|sin|cos|tan|asin|acos|atan|atan2|sqrt|pow|exp|log|log10|floor|ceil|fabs|fmod|atof|strtod|strtof|sinf|cosf|tanf|sqrtf|powf|expf|logf|floorf|ceilf|fabsf|fmodf)\s*\(/;
  const out = lines.map((line, lineIdx) => {
    const { vars32, varsU32, varsI32, int64Vars, bytePtrVars, ptrOrArrVars, nonConstPtrOrArrVars, voidPtrVars, constVars, floatVars, structPtrLocals, typedArrWidth, funcRetIsInt } = scopeOfLine[lineIdx];
    const t = getText(line);
    if (!t || /^\s*#/.test(t) || /^\s*typedef\b/.test(t) || /^\s*static\s+_Alignas/.test(t)) return line;
    let s = t;
    // Unwrap accidental parenthesized pointer decl `(T * var) = 0;`
    if (s.includes('* ') && s.trimStart().startsWith('(')) {
      s = s.replace(/^(\s*)\(([^()]+?\*)\s+([A-Za-z_][A-Za-z0-9_]*)\)\s*=/, '$1$2$3 =');
    }
    // Safe (uintptr_t) cast cleanup (Rev 2 Lane 10):
    // 1. `(uint64|uint64_t)(uintptr_t)expr` -> `(uintptr_t)expr` (keep inner uintptr_t for GCC 14 -Wint-conversion)
    // 2. `(T *)(uintptr_t)expr` -> `(T *)expr` ONLY for 64-bit int / ptr / array / &obj (NEVER float/double or <64-bit)
    // 3. `*(T *)((uintptr_t)v + off)` -> `*(T *)(v + off)` ONLY when v is in int64Vars or bytePtrVars
    if (s.includes('(uintptr_t)')) {
      s = s.replace(/\((?:uint64|uint64_t)\)\s*\(uintptr_t\)/g, '(uintptr_t)');
      s = s.replace(
        /(\*\s*\([^()]+?\*\s*\)\s*\(\s*)\(uintptr_t\)\s*([A-Za-z_][A-Za-z0-9_]*)(\s*[+-])/g,
        (m, pre, v, op) => (!floatVars.has(v) && !vars32.has(v) && (int64Vars.has(v) || bytePtrVars.has(v))) ? `${pre}${v}${op}` : m,
      );
      s = s.replace(
        /(\(\s*(?:(?:const|volatile|restrict)\s+)*(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*(?:(?:const|volatile|restrict)\s*)*\))\s*\(\s*uintptr_t\s*\)\s*(&\s*[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*|(?:0[xX][0-9A-Fa-f]+|\d+)[uU]?[lL]{2})(?!\s*\()/g,
        (m, ptrCast, atom) => {
          if (atom.startsWith('&') || /[lL]{2}$/.test(atom)) return `${ptrCast}${atom}`;
          if (floatVars.has(atom) || vars32.has(atom)) return m;
          if (int64Vars.has(atom) || ptrOrArrVars.has(atom) || typedArrWidth.has(atom) || byteGlobalMacros.has(atom)) {
            return `${ptrCast}${atom}`;
          }
          return m;
        },
      );
    }
    // Strip redundant (size_t) on simple integer identifiers/literals in call arguments
    if (s.includes('(size_t)')) {
      s = s.replace(/(?<!\bmalloc)([(,]\s*)\(size_t\)\s*([A-Za-z_][A-Za-z0-9_]*|\d+)(?=\s*[,)])/g, '$1$2');
    }
    // Strip redundant (const char *) before string literals
    if (s.includes('const char') && s.includes('"')) {
      s = s.replace(/\(\s*const\s+char\s*\*\s*\)\s*(?=")/g, '');
    }
    // Strip redundant (int64_t) / (void)(uint64)(int64_t) on int-returning libc/POSIX calls
    if (s.includes('(int64_t)')) {
      s = s.replace(INT_RET_LIBC_RE, '$1 $2');
    }
    if (s.includes('(void *)0')) {
      s = s.replace(/\breturn\s+\(void\s*\*\)\s*0(?:ULL|UL|LL|U|L)?\s*;/g, 'return 0;');
    }
    if (s.includes('(void)')) {
      s = s.replace(VOID_PRINTF_RE, '$1$2');
    }
    // Strip redundant (int) on 32-bit scalar args in printf / __printf_chk
    if (vars32.size > 0 && s.includes('(int)') && s.includes('printf')) {
      s = s.replace(/(,\s*)\(int\)\s*([A-Za-z_][A-Za-z0-9_]*)(?=\s*[,)])/g, (full, pre, v) => (vars32.has(v) ? `${pre}${v}` : full));
    }
    // C11 safety for DWARF-retyped struct pointer locals (prevents -Wint-conversion errors like heap_struct)
    if (structPtrLocals.size > 0) {
      const assignM = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+);(\s*\/\/.*)?$/.exec(s);
      if (assignM) {
        const [, ind, lhs, rhs, cmt = ''] = assignM;
        const lhsPtrTy = structPtrLocals.get(lhs);
        if (lhsPtrTy) {
          const rTrim = rhs.trim();
          const mCast = /^\(uint64\)(?:\(uintptr_t\))?\s*(.+)$/.exec(rTrim);
          if (mCast) {
            const inner = mCast[1].trim();
            if (/^(?:malloc|calloc|realloc)\s*\(/.test(inner)) {
              s = `${ind}${lhs} = (${lhsPtrTy})${inner};${cmt}`;
            } else {
              s = `${ind}${lhs} = (${lhsPtrTy})(uintptr_t)${inner};${cmt}`;
            }
          }
        } else if (int64Vars.has(lhs) && structPtrLocals.has(rhs.trim())) {
          s = `${ind}${lhs} = (uint64)(uintptr_t)${rhs.trim()};${cmt}`;
        }
      } else if (funcRetIsInt) {
        const retM = /^(\s*return\s+)([A-Za-z_][A-Za-z0-9_]*)\s*;(\s*\/\/.*)?$/.exec(s);
        if (retM && structPtrLocals.has(retM[2])) {
          s = `${retM[1]}(uint64)(uintptr_t)${retM[2]};${retM[3] || ''}`;
        }
      }
    }
    // Fold impossible INT32_MIN / -1 guard when divisor is a non--1 literal constant
    if (s.includes('0x80000000u') && s.includes('0xFFFFFFFFu')) {
      s = s.replace(
        /(?:\(uint32_t\)\s*)?[A-Za-z_][A-Za-z0-9_]*\s*==\s*0x80000000u\s*&&\s*(?:0x[0-9A-Fa-f]+|\d+)u?\s*==\s*0xFFFFFFFFu\s*\?\s*0x80000000u\s*:\s*/g,
        (match) => {
          const km = /&&\s*(0x[0-9A-Fa-f]+|\d+)u?\s*==\s*0xFFFFFFFFu/.exec(match);
          if (!km) return match;
          const v = Number(BigInt(km[1]));
          return (v !== 0xFFFFFFFF && v !== -1) ? '' : match;
        },
      );
    }
    // Strip redundant same-type casts on already-typed 32-bit scalar vars (Lane 3c 1:1 mirror)
    if (varsU32.size > 0 && s.includes('(uint32_t)')) {
      s = s.replace(/(?<!\bsizeof\s*\()\(uint32_t\)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*(?:\(|\[|\.|->|--|\+\+))/g, (full, v) => (varsU32.has(v) ? v : full));
    }
    if (varsI32.size > 0 && (s.includes('(int32_t)') || s.includes('(int)'))) {
      s = s.replace(/(?<!\bsizeof\s*\()\((?:int32_t|int)\)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*(?:\(|\[|\.|->|--|\+\+))/g, (full, v) => (varsI32.has(v) ? v : full));
      s = s.replace(/(?<!\bsizeof\s*\()\((?:int32_t|int)\)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g, (full, v) => (varsI32.has(v) ? v : full));
    }
    // Strip redundant top-level (uint32_t) on assignments to 32-bit int scalar LHS or 4-byte typed array elements (Lane 3a 1:1 mirror)
    if (s.includes('(uint32_t)')) {
      const am32 = /^(\s*([A-Za-z_][A-Za-z0-9_]*)(?:\[\d+\])?\s*=\s*)\(uint32_t\)\s*(.+);(\s*\/\/.*)?$/.exec(s);
      if (am32) {
        const lhsName = am32[2];
        const isArrElem = am32[1].includes('[');
        const okLhs = isArrElem ? (typedArrWidth.get(lhsName)?.width === 4 && typedArrWidth.get(lhsName)?.elemType !== 'float') : vars32.has(lhsName);
        if (okLhs) {
          const rhs = am32[3].trim();
          const isPureIntRhs = (expr) => {
            const e = expr.trim();
            if (!e || e.includes('"') || e.includes("'")) return false;
            if (/^&(?!=)/.test(e) || /(?:^|[(,?:=\s])&(?![&=])/.test(e)) return false;
            if (/\((?:const\s+)?(?:float|double)\)/.test(e)) return false;
            if (/\*\(\s*(?:const\s+)?(?:float|double)\s*\*/.test(e)) return false;
            if (/(?<!\*)\(\s*(?:(?:const|volatile|restrict)\s+)*(?:(?:struct|union|enum)\s+)?[A-Za-z_][A-Za-z0-9_\s]*\*\s*\)/.test(e)) return false;
            if (PTR_OR_FLOAT_CALL_RE.test(e)) return false;
            for (const fv of floatVars) {
              if (e.includes(fv) && countIdent(e, fv) > 0) return false;
            }
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e)) {
              if (ptrOrArrVars.has(e) || typedArrWidth.has(e) || structPtrLocals.has(e) || byteGlobalMacros.has(e)) return false;
            } else {
              // Reject bare pointer/array identifiers used outside dereference `*(` or indexing `[`
              for (const pv of ptrOrArrVars) {
                if (!e.includes(pv) || countIdent(e, pv) === 0) continue;
                if (!e.includes('*(') && !e.includes(`${pv}[`) && !e.includes(`${pv}->`)) return false;
              }
            }
            return true;
          };
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs) && isPureIntRhs(rhs)) {
            s = `${am32[1]}${rhs};${am32[4] || ''}`;
          } else if (/^[A-Za-z_][A-Za-z0-9_]*\s*\([^;]*\)$/.test(rhs) && !PTR_OR_FLOAT_CALL_RE.test(rhs) && matchParen(rhs, rhs.indexOf('(')) === rhs.length - 1) {
            s = `${am32[1]}${rhs};${am32[4] || ''}`;
          } else if (rhs.startsWith('(') && rhs.endsWith(')') && matchParen(rhs, 0) === rhs.length - 1) {
            const inner = rhs.slice(1, -1).trim();
            if (isPureIntRhs(inner)) {
              s = `${am32[1]}${inner};${am32[4] || ''}`;
            }
          }
        }
      }
    }
    // Strip redundant (void *) on non-const pointer/array/&obj args in non-variadic calls (Lane 3b 1:1 mirror)
    if (s.includes('(void') && s.includes('*')) {
      let outS = '';
      let pos = 0;
      const callScanRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
      let cm;
      while ((cm = callScanRe.exec(s)) !== null) {
        const fnName = cm[1];
        if (!NON_VARIADIC_VOID_PTR_CALLS.has(fnName)) continue;
        const openP = cm.index + cm[0].length - 1;
        const closeP = matchParen(s, openP);
        if (closeP < 0) continue;
        const rawArgs = s.slice(openP + 1, closeP);
        if (!rawArgs.includes('void')) continue;
        // Split top-level comma-separated arguments
        const parts = [];
        let depth = 0;
        let start = 0;
        let quote = 0;
        for (let ci = 0; ci < rawArgs.length; ci++) {
          const ch = rawArgs.charCodeAt(ci);
          if (quote) {
            if (ch === 92) { ci++; continue; }
            if (ch === quote) quote = 0;
            continue;
          }
          if (ch === 34 || ch === 39) { quote = ch; continue; }
          if (ch === 40 || ch === 91 || ch === 123) { depth++; continue; }
          if (ch === 41 || ch === 93 || ch === 125) { if (depth > 0) depth--; continue; }
          if (ch === 44 && depth === 0) { parts.push(rawArgs.slice(start, ci)); start = ci + 1; }
        }
        parts.push(rawArgs.slice(start));
        let mod = false;
        const newParts = parts.map((arg) => {
          const am = /^(\s*)\(\s*void\s*\*\s*\)\s*(?:(&\s*([A-Za-z_][A-Za-z0-9_]*))|([A-Za-z_][A-Za-z0-9_]*))(\s*)$/.exec(arg);
          if (!am) return arg;
          if (am[2]) {
            const obj = am[3];
            if (!constVars.has(obj) && !globalConstVars.has(obj)) {
              mod = true;
              return `${am[1]}${am[2]}${am[5]}`;
            }
          } else if (am[4]) {
            const v = am[4];
            if (nonConstPtrOrArrVars.has(v) || globalNonConstArrs.has(v)) {
              mod = true;
              return `${am[1]}${v}${am[5]}`;
            }
          }
          return arg;
        });
        if (mod) {
          outS += s.slice(pos, openP + 1) + newParts.join(',') + ')';
          pos = closeP + 1;
          callScanRe.lastIndex = closeP + 1;
        }
      }
      if (pos > 0) s = outS + s.slice(pos);
    }
    // Restore `(void *)` where C11 requires it:
    // (a) `const T *` passed to a declared extern non-const `void *` parameter (avoids -Wdiscarded-qualifiers)
    // (b) non-`void *` pointer/array passed to a `%p` variadic printf-family argument (avoids -Wformat)
    if (s.includes('(')) {
      const splitCallArgs = (rawArgs) => {
        const parts = [];
        let depth = 0, start = 0, quote = 0;
        for (let ci = 0; ci < rawArgs.length; ci++) {
          const ch = rawArgs.charCodeAt(ci);
          if (quote) { if (ch === 92) { ci++; continue; } if (ch === quote) quote = 0; continue; }
          if (ch === 34 || ch === 39) { quote = ch; continue; }
          if (ch === 40 || ch === 91 || ch === 123) { depth++; continue; }
          if (ch === 41 || ch === 93 || ch === 125) { if (depth > 0) depth--; continue; }
          if (ch === 44 && depth === 0) { parts.push(rawArgs.slice(start, ci)); start = ci + 1; }
        }
        parts.push(rawArgs.slice(start));
        return parts;
      };
      const PRINTF_FMT_IDX = new Map([['printf', 0], ['fprintf', 1], ['sprintf', 1], ['snprintf', 2]]);
      let outR = '';
      let posR = 0;
      const callReR = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
      let cmR;
      while ((cmR = callReR.exec(s)) !== null) {
        const fn = cmR[1];
        const voidIdxSet = externNonConstVoidParams.get(fn);
        const fmtArgIdx = PRINTF_FMT_IDX.has(fn) ? PRINTF_FMT_IDX.get(fn) : -1;
        if (!voidIdxSet && fmtArgIdx < 0) continue;
        const openP = cmR.index + cmR[0].length - 1;
        const closeP = matchParen(s, openP);
        if (closeP < 0) continue;
        const parts = splitCallArgs(s.slice(openP + 1, closeP));
        let mod = false;
        if (voidIdxSet) {
          for (const idx of voidIdxSet) {
            if (idx >= parts.length) continue;
            const arg = parts[idx];
            const am = /^(\s*)(?:(&\s*([A-Za-z_][A-Za-z0-9_]*))|([A-Za-z_][A-Za-z0-9_]*))(\s*)$/.exec(arg);
            if (!am) continue;
            const name = am[3] || am[4];
            if (constVars.has(name) || globalConstVars.has(name)) {
              parts[idx] = `${am[1]}(void *)${am[2] || am[4]}${am[5]}`;
              mod = true;
            }
          }
        }
        if (fmtArgIdx >= 0 && fmtArgIdx < parts.length) {
          const fmtRaw = parts[fmtArgIdx].trim();
          if (fmtRaw.startsWith('"') && fmtRaw.endsWith('"') && fmtRaw.includes('%')) {
            const fmtBody = fmtRaw.slice(1, -1);
            let argCursor = fmtArgIdx + 1;
            for (let fi = 0; fi < fmtBody.length; fi++) {
              if (fmtBody[fi] !== '%') continue;
              if (fi + 1 < fmtBody.length && fmtBody[fi + 1] === '%') { fi++; continue; }
              fi++;
              while (fi < fmtBody.length && /[-+ #0'.*0-9hljztL]/.test(fmtBody[fi])) {
                if (fmtBody[fi] === '*') argCursor++;
                fi++;
              }
              if (fi < fmtBody.length) {
                if (fmtBody[fi] === 'p' && argCursor < parts.length) {
                  const arg = parts[argCursor];
                  const am = /^(\s*)(?:(&\s*([A-Za-z_][A-Za-z0-9_]*))|([A-Za-z_][A-Za-z0-9_]*))(\s*)$/.exec(arg);
                  if (am) {
                    const name = am[3] || am[4];
                    if (am[2] || ((ptrOrArrVars.has(name) || globalNonConstArrs.has(name) || globalConstVars.has(name)) && !voidPtrVars.has(name))) {
                      parts[argCursor] = `${am[1]}(void *)${am[2] || am[4]}${am[5]}`;
                      mod = true;
                    }
                  }
                }
                argCursor++;
              }
            }
          }
          // Strip redundant `(int)v` in printf-family args ONLY when v is declared int/int32_t
          // (strictly keep uint64/uintptr_t/long/uint32_t/ptrs/floats to avoid -Wformat mismatch)
          for (let ai = fmtArgIdx + 1; ai < parts.length; ai++) {
            const intCastM = /^(\s*)\(\s*int\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)(\s*)$/.exec(parts[ai]);
            if (!intCastM) continue;
            const v = intCastM[2];
            if (varsI32.has(v) && !varsU32.has(v) && !int64Vars.has(v) && !ptrOrArrVars.has(v) && !floatVars.has(v)) {
              parts[ai] = `${intCastM[1]}${v}${intCastM[3]}`;
              mod = true;
            }
          }
        }
        if (mod) {
          outR += s.slice(posR, openP + 1) + parts.join(',') + ')';
          posR = closeP + 1;
          callReR.lastIndex = closeP + 1;
        }
      }
      if (posR > 0) s = outR + s.slice(posR);
    }
    // Rewrite typed array accesses: `*(T *)((uintptr_t)&?arr + off)` -> `arr[...]`
    if (typedArrWidth.size > 0 && s.includes('*)(')) {
      s = s.replace(/\*\(\s*(uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|int|float|double|char)\s*\*\s*\)\s*\(\s*(?:\(uintptr_t\)\s*)?(&)?([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*([^;]+?)\)(?=\s*(?:[;,)=+\-*/%&|^<>?:]|$))/g, (full, castType, amp, arrName, offExpr) => {
        // Ensure offExpr has balanced parens
        let depth = 0;
        for (let k = 0; k < offExpr.length; k += 1) {
          if (offExpr[k] === '(') depth += 1;
          else if (offExpr[k] === ')') { depth -= 1; if (depth < 0) return full; }
        }
        if (depth !== 0) return full;
        const info = typedArrWidth.get(arrName);
        if (!info) return full;
        const cw = elemWidthMap.get(castType);
        if (!cw || cw !== info.width) return full;
        const sameType = (castType === info.elemType) ||
          (castType === 'uint64_t' && info.elemType === 'uint64') ||
          (castType === 'uint64' && info.elemType === 'uint64_t') ||
          (castType === 'int32_t' && info.elemType === 'int') ||
          (castType === 'int' && info.elemType === 'int32_t');
        if (!sameType) return full;
        const oe = offExpr.trim();
        // Case 1: constant byte offset (decimal or hex)
        if (/^(?:0x[0-9A-Fa-f]+|\d+)[uUlL]*$/.test(oe)) {
          const val = parseInt(oe.replace(/[uUlL]+$/, ''), 0);
          if (Number.isFinite(val) && val >= 0 && val % cw === 0) return `${arrName}[${val / cw}]`;
          return full;
        }
        // Case 2: shift-scaled index `(idxExpr << shift)` where (1 << shift) == cw
        const shift = cw === 2 ? 1 : cw === 4 ? 2 : cw === 8 ? 3 : 0;
        if (shift > 0) {
          const ms = new RegExp(`^\\(?(.+?)\\s*<<\\s*${shift}[uUlL]*\\)?$`).exec(oe);
          if (ms) {
            const inner = ms[1].trim();
            // Verify balanced parens in inner
            let d2 = 0; let ok = true;
            for (let k = 0; k < inner.length; k += 1) {
              if (inner[k] === '(') d2 += 1;
              else if (inner[k] === ')') { d2 -= 1; if (d2 < 0) { ok = false; break; } }
            }
            if (ok && d2 === 0) return `${arrName}[${inner}]`;
          }
        }
        // Case 3: single scaled index: `idx * W` or `W * idx`
        let m2 = /^([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*$/.exec(oe);
        if (m2 && Number(m2[2]) >= cw && Number(m2[2]) % cw === 0) {
          const factor = Number(m2[2]) / cw;
          return factor === 1 ? `${arrName}[${m2[1]}]` : `${arrName}[${m2[1]} * ${factor}]`;
        }
        m2 = /^(\d+)[uUlL]*\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)$/.exec(oe);
        if (m2 && Number(m2[1]) >= cw && Number(m2[1]) % cw === 0) {
          const factor = Number(m2[1]) / cw;
          return factor === 1 ? `${arrName}[${m2[2]}]` : `${arrName}[${factor} * ${m2[2]}]`;
        }
        // Case 4: 2D scaled index: `C1 * i + j * W` or `i * C1 + j * W`
        const m3 = /^(?:(\d+)[uUlL]*\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*)\s*\+\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*(\d+)[uUlL]*$/.exec(oe);
        if (m3) {
          const c1 = Number(m3[1] || m3[4]);
          const i1 = m3[2] || m3[3];
          const i2 = m3[5];
          const c2 = Number(m3[6]);
          if (c1 >= cw && c1 % cw === 0 && c2 === cw) return `${arrName}[${c1 / cw} * ${i1} + ${i2}]`;
        }
        // Case 5: byte-width array (`cw === 1`) with simple identifier offset
        if (cw === 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(oe)) return `${arrName}[${oe}]`;
        return full;
      });
    }
    // Drop redundant (uintptr_t) on 1-byte global arrays, 1-byte __hex_global_*_buf macros, 1-byte stack_buf, and sp/stack_ptr
    if (s.includes('(uintptr_t)')) {
      s = s.replace(/\(uintptr_t\)\s*&([A-Za-z_][A-Za-z0-9_]*)\s*\+/g, (full, name) => {
        if (byteGlobalMacros.has(name) && s.includes('*)(')) return `&${name} +`;
        const info = typedArrWidth.get(name);
        return info && info.width === 1 ? `${name} +` : full;
      });
      s = s.replace(/\(uintptr_t\)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\+/g, (full, arrName) => {
        if (arrName === 'sp' || arrName === 'stack_ptr') return `${arrName} +`;
        const info = typedArrWidth.get(arrName);
        return info && info.width === 1 ? `${arrName} +` : full;
      });
      s = s.replace(/\*\(\s*([^()]+\*)\s*\)\s*\(uintptr_t\)\s*(sp|stack_ptr)\b/g, '*($1)$2');
    }
    // Fold shift-to-multiply idioms only at safe expression boundaries
    if (s.includes('<<')) {
      s = s.replace(/([=(,:?]\s*|return\s+)\(([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*\(\2\s*<<\s*2\)\)\s*<<\s*1(?=\s*[;),:?])/g, '$110 * $2');
      s = s.replace(/([=(,:?]\s*|return\s+)([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*\((?:\(uint32\))?\2\s*<<\s*1\)(?=\s*[;),:?+])/g, '$13 * $2');
      s = s.replace(/([=(,:?]\s*|return\s+)([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*\((?:\(uint32\))?\2\s*<<\s*2\)(?=\s*[;),:?+])/g, '$15 * $2');
    }
    return s === t ? line : setText(line, s);
  });

  // Multi-line printf("%p\n", buf); (when a format string contains a literal newline splitting lines i and i+1)
  for (let i = 0; i + 1 < out.length; i += 1) {
    const t1 = getText(out[i]);
    const t2 = getText(out[i + 1]);
    if (!/\b(?:printf|fprintf|sprintf|snprintf)\s*\(/.test(t1) || t1.trim().endsWith(';')) continue;
    if (!t1.includes('%p') || !t2.includes(')')) continue;
    const { ptrOrArrVars, voidPtrVars } = scopeOfLine[i];
    const combined = `${t1}\n${t2}`;
    const m = /\b(printf|fprintf|sprintf|snprintf)\s*\(/.exec(combined);
    if (!m) continue;
    const fn = m[1];
    const fmtArgIdx = fn === 'printf' ? 0 : (fn === 'snprintf' ? 2 : 1);
    const openP = m.index + m[0].length - 1;
    const closeP = matchParen(combined, openP);
    if (closeP < 0) continue;
    const rawArgs = combined.slice(openP + 1, closeP);
    const parts = [];
    let depth = 0, start = 0, quote = 0;
    for (let ci = 0; ci < rawArgs.length; ci++) {
      const ch = rawArgs.charCodeAt(ci);
      if (quote) { if (ch === 92) { ci++; continue; } if (ch === quote) quote = 0; continue; }
      if (ch === 34 || ch === 39) { quote = ch; continue; }
      if (ch === 40 || ch === 91 || ch === 123) { depth++; continue; }
      if (ch === 41 || ch === 93 || ch === 125) { if (depth > 0) depth--; continue; }
      if (ch === 44 && depth === 0) { parts.push(rawArgs.slice(start, ci)); start = ci + 1; }
    }
    parts.push(rawArgs.slice(start));
    if (fmtArgIdx >= parts.length) continue;
    const fmtRaw = parts[fmtArgIdx].trim();
    if (!fmtRaw.startsWith('"') || !fmtRaw.endsWith('"')) continue;
    const fmtBody = fmtRaw.slice(1, -1);
    let argCursor = fmtArgIdx + 1;
    let mod = false;
    for (let fi = 0; fi < fmtBody.length; fi++) {
      if (fmtBody[fi] !== '%') continue;
      if (fi + 1 < fmtBody.length && fmtBody[fi + 1] === '%') { fi++; continue; }
      fi++;
      while (fi < fmtBody.length && /[-+ #0'.*0-9hljztL]/.test(fmtBody[fi])) {
        if (fmtBody[fi] === '*') argCursor++;
        fi++;
      }
      if (fi < fmtBody.length) {
        if (fmtBody[fi] === 'p' && argCursor < parts.length) {
          const arg = parts[argCursor];
          const am = /^(\s*)(?:(&\s*([A-Za-z_][A-Za-z0-9_]*))|([A-Za-z_][A-Za-z0-9_]*))(\s*)$/.exec(arg);
          if (am) {
            const name = am[3] || am[4];
            if (am[2] || ((ptrOrArrVars.has(name) || globalNonConstArrs.has(name) || globalConstVars.has(name)) && !voidPtrVars.has(name))) {
              parts[argCursor] = `${am[1]}(void *)${am[2] || am[4]}${am[5]}`;
              mod = true;
            }
          }
        }
        argCursor++;
      }
    }
    if (mod) {
      const rebuilt = combined.slice(0, openP + 1) + parts.join(',') + combined.slice(closeP);
      const splitIdx = rebuilt.indexOf('\n');
      if (splitIdx >= 0) {
        out[i] = setText(out[i], rebuilt.slice(0, splitIdx));
        out[i + 1] = setText(out[i + 1], rebuilt.slice(splitIdx + 1));
      }
    }
  }

  // Retype uint64 locals that exclusively hold FILE * (only when fopen/fdopen/tmpfile is present)
  if (hasFopenInLines) {
    const joined = out.map(getText).join('\n');
    const uint64DeclRe = /^(\s*)uint64\s+([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*0(?:ULL)?)?;(\s*\/\/.*)?$/;
    const retypeMap = new Map();
    for (let i = 0; i < out.length; i += 1) {
      const m = uint64DeclRe.exec(getText(out[i]));
      if (!m) continue;
      const v = m[2];
      const hasFopen = new RegExp(`\\b${v}\\s*=\\s*(?:\\(uint64\\)\\s*)?(?:fopen|fdopen|tmpfile)\\s*\\(`).test(joined);
      const hasFileCast = new RegExp(`\\(FILE\\s*\\*\\)\\s*${v}\\b`).test(joined);
      const badArith = new RegExp(`\\b${v}\\s*(?:[+\\-*/%&|^]|\\*\\s*\\)|\\+=|-=)|\\*\\([^)]+\\*\\)\\s*${v}\\b`).test(joined);
      if (hasFopen && hasFileCast && !badArith) {
        let allSafe = true;
        for (const l of out) {
          const lt = getText(l);
          const am = new RegExp(`^\\s*${v}\\s*=(?!=)\\s*(.+);`).exec(lt);
          if (am && !/^(?:\(uint64\)\s*)?(?:fopen|fdopen|tmpfile)\s*\(|^0(?:ULL)?$/.test(am[1].trim())) {
            allSafe = false; break;
          }
        }
        if (allSafe) {
          retypeMap.set(v, 'FILE *');
          out[i] = setText(out[i], `${m[1]}FILE *${v}${m[3] || ''};${m[4] || ''}`);
        }
      }
    }
    if (retypeMap.size > 0) {
      for (let i = 0; i < out.length; i += 1) {
        let s = getText(out[i]);
        const orig = s;
        for (const [v, ty] of retypeMap) {
          if (ty === 'FILE *') {
            s = s.replace(new RegExp(`(\\b${v}\\s*=\\s*)\\(uint64\\)\\s*((?:fopen|fdopen|tmpfile)\\s*\\()`, 'g'), '$1$2');
            s = s.replace(new RegExp(`\\(FILE\\s*\\*\\)\\s*${v}\\b`, 'g'), v);
          }
        }
        if (s !== orig) out[i] = setText(out[i], s);
      }
    }
  }

  // Narrow single-function uint64 locals that only ever hold & use 32-bit values,
  // fold dead SUBS stores before `if (__cc_K)`, and strip redundant 32-bit casts.
  {
    const narrowStartRe = /^(\s*)uint64(?:_t)?\s+([^;]+);(\s*\/\/.*)?$/;
    // Process each function body independently
    let fnStart = 0;
    while (fnStart < out.length) {
      let openBrace = -1;
      let fnRetIs32 = false;
      for (let i = fnStart; i < out.length; i += 1) {
        const ti = getText(out[i]);
        if (ti.trim() === '{' && (typeof out[i] === 'string' ? ti.startsWith('{') : (out[i].indent || 0) === 0)) {
          openBrace = i;
          if (i > 0) {
            const sigT = getText(out[i - 1]).trim();
            if (/^(?:static\s+)?(?:int|int32_t|uint32_t|unsigned\s+int)\s+[A-Za-z_]/.test(sigT)) fnRetIs32 = true;
          }
          break;
        }
      }
      if (openBrace < 0) break;
      let closeBrace = -1;
      for (let i = openBrace + 1; i < out.length; i += 1) {
        if (isTopClose(out[i], getText(out[i]))) { closeBrace = i; break; }
      }
      if (closeBrace < 0) break;

      // 1. Collect uint64 local declarations and per-function 32-bit vars/arrays in this function
      const u64DeclLine = new Map(); // varName -> lineIdx
      const fnVarsU32 = new Set();
      const fnVarsI32 = new Set();
      const fnTypedArrWidth = new Map(globalTypedArrWidth);
      if (openBrace > 0) {
        const sigT = getText(out[openBrace - 1]).trim();
        const sigM = /^(?:static\s+)?[A-Za-z_][A-Za-z0-9_\s*]*?\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([^)]*)\)/.exec(sigT);
        if (sigM) {
          for (const p of sigM[1].split(',')) {
            const pm = /^(?:const\s+)?(unsigned\s+int|uint32_t|uint32|int32_t|int32|int)\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(p.trim());
            if (!pm) continue;
            if (pm[1] === 'uint32_t' || pm[1] === 'uint32' || pm[1] === 'unsigned int') fnVarsU32.add(pm[2]);
            else fnVarsI32.add(pm[2]);
          }
        }
      }
      for (let i = openBrace + 1; i < closeBrace; i += 1) {
        const ti = getText(out[i]);
        if (ti.includes('[')) {
          const am = /^\s*(?:static\s+)?(?:const\s+)?(?:_Alignas\(\d+\)\s+)?(uint(?:8|16|32|64)(?:_t)?|int(?:8|16|32|64)(?:_t)?|int|float|double|char)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*\d+\s*\]/.exec(ti);
          if (am && elemWidthMap.has(am[1])) {
            fnTypedArrWidth.set(am[2], { elemType: am[1], width: elemWidthMap.get(am[1]) });
            continue;
          }
        }
        const dm32 = /^\s*(unsigned\s+|signed\s+)?(int|uint32_t|int32_t|uint32|int32)\s+([^;]+);/.exec(ti);
        if (dm32 && !dm32[3].includes('*') && !dm32[3].includes('[')) {
          const isU = Boolean(dm32[1] && dm32[1].trim() === 'unsigned') || dm32[2] === 'uint32_t' || dm32[2] === 'uint32';
          for (const part of dm32[3].split(',')) {
            const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
            if (vm) {
              if (isU) fnVarsU32.add(vm[1]);
              else fnVarsI32.add(vm[1]);
            }
          }
        }
      }
      for (let i = openBrace + 1; i < closeBrace; i += 1) {
        const ti = getText(out[i]);
        const m = narrowStartRe.exec(ti);
        if (!m || m[2].includes('*') || m[2].includes('[')) continue;
        for (const part of m[2].split(',')) {
          const vm = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*=\s*(.+))?$/.exec(part.trim());
          if (!vm) continue;
          const vn = vm[1];
          if (vn === 'sp' || vn === 'stack_ptr' || vn.startsWith('__hex_') || vn.startsWith('__cc_')) continue;
          if (!u64DeclLine.has(vn)) u64DeclLine.set(vn, { lineIdx: i, init: vm[2] ? vm[2].trim() : null });
        }
      }

      const isWholeExprAfterCast = (expr) => {
        const e = expr.trim();
        if (!e) return false;
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(e)) return true;
        if (/^-?(?:0x[0-9A-Fa-f]+|\d+)(?:[uU]|ULL|UL|LL|L)?$/.test(e)) return true;
        // Single balanced parenthesized group `(...)` spanning to end of expr
        let startParen = -1;
        if (e.startsWith('(')) {
          startParen = 0;
        } else {
          // Single call `fn(...)` spanning to end of expr
          const cm = /^[A-Za-z_][A-Za-z0-9_]*\s*\(/.exec(e);
          if (cm) startParen = cm[0].length - 1;
        }
        if (startParen >= 0) {
          let depth = 0;
          for (let k = startParen; k < e.length; k += 1) {
            if (e[k] === '(') depth += 1;
            else if (e[k] === ')') {
              depth -= 1;
              if (depth === 0) return k === e.length - 1;
              if (depth < 0) return false;
            }
          }
        }
        return false;
      };

      const isBounded32Rhs = (rhs) => {
        const r = rhs.trim();
        if (/^(?:0x[0-9A-Fa-f]+|\d+)(?:[uU]|ULL|UL|LL|L)?$/.test(r)) {
          try { const v = BigInt(r.replace(/[uUlL]+$/, '')); return v >= 0n && v <= 0xFFFFFFFFn; } catch { return false; }
        }
        if (/^-(?:0x[0-9A-Fa-f]+|\d+)$/.test(r)) {
          try { const v = BigInt(r); return v >= -2147483648n && v <= 2147483647n; } catch { return false; }
        }
        const castM = /^\((?:uint32_t|int32_t|int|uint16_t|int16_t|uint8_t|int8_t)\)\s*(.+)$/.exec(r);
        if (castM) return isWholeExprAfterCast(castM[1]);
        const derefM = /^\*\(\s*(?:uint32_t|int32_t|int|uint16_t|int16_t|uint8_t|int8_t)\s*\*\s*\)\s*(.+)$/.exec(r);
        if (derefM) return isWholeExprAfterCast(derefM[1]);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(r) && (fnVarsU32.has(r) || fnVarsI32.has(r))) return true;
        return false;
      };

      const promotedU32 = new Set();
      const promotedI32 = new Set();
      for (const [vn, info] of u64DeclLine) {
        if (info.init !== null && !isBounded32Rhs(info.init)) continue;
        const wordRe = new RegExp(`\\b${vn}\\b`);
        const lhsAssignRe = new RegExp(`^\\s*${vn}\\s*(=|\\+=|-=|\\*=|&=|\\|=|\\^=|<<=|>>=)(?!=)`);
        let ok = true;
        let has32Cast = false;
        let hasI32Cast = false;
        let hasU32Cast = false;
        let hasWrapArith = false;
        let hasUnsignedCmp = false;
        for (let i = openBrace + 1; i < closeBrace; i += 1) {
          if (i === info.lineIdx) continue;
          const ti = getText(out[i]);
          if (!wordRe.test(ti)) continue;
          // Reject address-taken, pointer deref, pointer cast, 64-bit shift, varargs %l
          if (new RegExp(`&\\s*${vn}\\b`).test(ti)) { ok = false; break; }
          if (new RegExp(`\\*\\([^)]*\\*\\)[^;]*\\b${vn}\\b`).test(ti) && !new RegExp(`^\\s*${vn}\\s*=\\s*\\*\\(`).test(ti)) { ok = false; break; }
          if (new RegExp(`\\((?:uintptr_t|intptr_t|void\\s*\\*|char\\s*\\*|const\\s+char\\s*\\*|const\\s+void\\s*\\*)\\)\\s*(?:\\(\\s*)?${vn}\\b`).test(ti)) { ok = false; break; }
          if (new RegExp(`\\b${vn}\\s*(?:->|\\[)`).test(ti)) { ok = false; break; }
          if (new RegExp(`\\b${vn}\\s*(?:>>|<<)\\s*(?:3[2-9]|[4-9]\\d)`).test(ti)) { ok = false; break; }
          if (/\b(?:printf|fprintf|sprintf|snprintf|scanf|sscanf)\s*\([^;]*%[^"%]*l/.test(ti)) { ok = false; break; }
          if (new RegExp(`\\b(?:int64_t|uint64|uint64_t)\\s*\\)\\s*${vn}\\b`).test(ti)) { ok = false; break; }
          if (new RegExp(`0x[0-9A-Fa-f]{9,}|\\d+ULL\\b`).test(ti) && !new RegExp(`^\\s*${vn}\\s*=\\s*0ULL\\s*;`).test(ti)) { ok = false; break; }
          if (!fnRetIs32 && new RegExp(`\\breturn\\s+${vn}\\s*;`).test(ti)) { ok = false; break; }

          const am = lhsAssignRe.exec(ti);
          if (am) {
            if (am[1] !== '=') { ok = false; break; } // compound assign on uint64 may rely on 64-bit wrap
            const eqIdx = ti.indexOf('=');
            const rhs = ti.slice(eqIdx + 1).replace(/;(\s*\/\/.*)?$/, '').trim();
            if (!isBounded32Rhs(rhs)) { ok = false; break; }
            if (rhs.includes('(uint32_t)')) { has32Cast = true; hasU32Cast = true; }
            if (rhs.includes('(int32_t)') || rhs.includes('(int)')) { has32Cast = true; hasI32Cast = true; }
            if (/[+\-*]|<</.test(rhs)) hasWrapArith = true;
          } else {
            if (new RegExp(`\\(uint32_t\\)\\s*${vn}\\b`).test(ti)) { has32Cast = true; hasU32Cast = true; }
            if (new RegExp(`\\((?:int32_t|int)\\)\\s*${vn}\\b`).test(ti)) { has32Cast = true; hasI32Cast = true; }
            if (new RegExp(`\\b${vn}\\s*[<>]=?\\s*`).test(ti) && !new RegExp(`\\(int(?:32_t)?\\)\\s*${vn}\\s*[<>]=?`).test(ti)) hasUnsignedCmp = true;
            if (new RegExp(`\\b${vn}\\s*(?:[+\\-*]|<<)`).test(ti)) hasWrapArith = true;
          }
        }
        if (ok && has32Cast) {
          if (hasI32Cast && !hasU32Cast && !hasWrapArith && !hasUnsignedCmp) {
            promotedI32.add(vn);
            fnVarsI32.add(vn);
          } else if (fnRetIs32 || !hasI32Cast) {
            promotedU32.add(vn);
            fnVarsU32.add(vn);
          }
        }
      }

      // Apply promoted uint32_t / int32_t decl splits
      if (promotedU32.size > 0 || promotedI32.size > 0) {
        const extraDecls = [];
        for (let i = openBrace + 1; i < closeBrace; i += 1) {
          const ti = getText(out[i]);
          const m = narrowStartRe.exec(ti);
          if (!m || m[2].includes('*') || m[2].includes('[')) continue;
          const parts = m[2].split(',').map((x) => x.trim()).filter(Boolean);
          const keep64 = [];
          const moveU32 = [];
          const moveI32 = [];
          for (const part of parts) {
            const vm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(part);
            if (vm && promotedU32.has(vm[1])) moveU32.push(part);
            else if (vm && promotedI32.has(vm[1])) moveI32.push(part);
            else keep64.push(part);
          }
          if (moveU32.length === 0 && moveI32.length === 0) continue;
          const ind = m[1];
          const cmt = m[3] || '';
          const linesHere = [];
          if (keep64.length > 0) linesHere.push(`${ind}uint64 ${keep64.join(', ')};${cmt}`);
          if (moveU32.length > 0) linesHere.push(`${ind}uint32_t ${moveU32.join(', ')};`);
          if (moveI32.length > 0) linesHere.push(`${ind}int32_t ${moveI32.join(', ')};`);
          out[i] = setText(out[i], linesHere[0]);
          for (let k = 1; k < linesHere.length; k += 1) extraDecls.push({ at: i + 1, text: linesHere[k], template: out[i] });
        }
        // Splice extra decl lines from bottom to top
        for (let k = extraDecls.length - 1; k >= 0; k -= 1) {
          const { at, text, template } = extraDecls[k];
          out.splice(at, 0, setText(template, text));
          closeBrace += 1;
        }
      }

      // 2. Strip redundant casts across this function using fnVarsU32 / fnVarsI32 / fnRetIs32
      for (let i = openBrace + 1; i < closeBrace; i += 1) {
        let s = getText(out[i]);
        const orig = s;
        if (!s || /^\s*#/.test(s)) continue;
        // Collapse nested (T)(uint32_t)x -> (T)x for 32-bit scalar T
        if (s.includes(')(uint32_t)')) {
          s = s.replace(/\((key_t|int|int32_t|uint32_t)\)\(uint32_t\)/g, '($1)');
        }
        if (fnVarsU32.size > 0 && s.includes('(uint32_t)')) {
          s = s.replace(/\(uint32_t\)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*[([.\-])/g, (full, v) => (fnVarsU32.has(v) ? v : full));
        }
        if (fnVarsI32.size > 0 && (s.includes('(int32_t)') || s.includes('(int)'))) {
          s = s.replace(/\((?:int32_t|int)\)\s*([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*[([.\-])/g, (full, v) => (fnVarsI32.has(v) ? v : full));
        }
        // Strip outer (uint32_t) on assignment to uint32_t / int32_t var
        if (s.includes('(uint32_t)')) {
          const am32 = /^(\s*([A-Za-z_][A-Za-z0-9_]*)(?:\[\d+\])?\s*=\s*)\(uint32_t\)\s*(.+);(\s*\/\/.*)?$/.exec(s);
          if (am32) {
            const lhsName = am32[2];
            const isArrElem = am32[1].includes('[');
            const okLhs = isArrElem ? (fnTypedArrWidth.get(lhsName)?.width === 4) : (fnVarsU32.has(lhsName) || fnVarsI32.has(lhsName));
            if (okLhs) {
              const rhs = am32[3].trim();
              const hasSignedOp = /\(int(?:32_t)?\)/.test(rhs) ||
                ([...fnVarsI32].some((iv) => new RegExp(`\\b${iv}\\b`).test(rhs)));
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) {
                s = `${am32[1]}${rhs};${am32[4] || ''}`;
              } else if (/^[A-Za-z_][A-Za-z0-9_]*\s*\([^;]*\)$/.test(rhs)) {
                s = `${am32[1]}${rhs};${am32[4] || ''}`;
              } else if (/^\([^()]+\)$/.test(rhs) && !hasSignedOp) {
                s = `${am32[1]}${rhs.slice(1, -1)};${am32[4] || ''}`;
              }
            }
          }
        }
        // Strip outer (uint32_t) on `return (uint32_t)expr;` when function returns 32-bit int
        if (fnRetIs32 && s.includes('return ') && s.includes('(uint32_t)')) {
          const rm32 = /^(\s*return\s+)\(uint32_t\)\s*(.+);(\s*\/\/.*)?$/.exec(s);
          if (rm32) {
            const rhs = rm32[2].trim();
            const hasSignedOp = /\(int(?:32_t)?\)/.test(rhs) ||
              ([...fnVarsI32].some((iv) => new RegExp(`\\b${iv}\\b`).test(rhs)));
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) {
              s = `${rm32[1]}${rhs};${rm32[3] || ''}`;
            } else if (/^\([^()]+\)$/.test(rhs) && !hasSignedOp) {
              s = `${rm32[1]}${rhs.slice(1, -1)};${rm32[3] || ''}`;
            }
          }
        }
        if (s !== orig) out[i] = setText(out[i], s);
      }

      // 3. Dead SUBS store elimination: `X = (uint32_t)(X - K);` right before `if ( __cc_N ) return <no X>;`
      //    when next line after the if overwrites `X = <no X>;`
      for (let i = openBrace + 1; i + 3 < closeBrace; i += 1) {
        const t0 = getText(out[i]);
        const sm = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\(uint32_t\)\(\1\s*[+-]\s*[^()]+\);\s*$/.exec(t0);
        if (!sm) continue;
        const X = sm[1];
        const t1 = getText(out[i + 1]).trim();
        if (!/^if\s*\(\s*!?__cc_\d+\s*\)$/.test(t1)) continue;
        const t2 = getText(out[i + 2]).trim();
        const xWord = new RegExp(`\\b${X}\\b`);
        if (!/^return\b/.test(t2) || xWord.test(t2)) continue;
        const t3 = getText(out[i + 3]).trim();
        const ovM = new RegExp(`^${X}\\s*=(?!=)(.+);`).exec(t3);
        if (ovM && !xWord.test(ovM[1])) {
          out.splice(i, 1);
          closeBrace -= 1;
          i -= 1;
        }
      }

      fnStart = closeBrace + 1;
    }
  }

  // Prune dead `reg = (uintptr_t)&global_XXXX;` / `reg = (uint64)&global_XXXX;` left after string literal inlining
  const deadGlobRe = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\((?:uintptr_t|uint64)\)&global_[0-9A-Fa-f]+;(?:\s*\/\/.*)?$/;
  for (let i = 0; i < out.length; i += 1) {
    const m = deadGlobRe.exec(getText(out[i]));
    if (!m) continue;
    const reg = m[1];
    const regWord = new RegExp(`\\b${reg}\\b`);
    const regAssign = new RegExp(`^\\s*${reg}\\s*=(?!=)`);
    let usedBeforeKill = false;
    for (let j = i + 1; j < out.length; j += 1) {
      const tj = getText(out[j]);
      if (isTopClose(out[j], tj)) break;
      if (regAssign.test(tj)) {
        const rhs = tj.slice(tj.indexOf('=') + 1);
        if (regWord.test(rhs)) usedBeforeKill = true;
        break;
      }
      if (regWord.test(tj)) { usedBeforeKill = true; break; }
    }
    if (!usedBeforeKill) {
      out.splice(i, 1);
      i -= 1;
    }
  }
  return out;
}


function pruneUnusedStaticInlineHelpers(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const texts = lines.map((x) => (typeof x === 'string' ? x : String(x?.text ?? '')));
  // Locate all `static inline ... __hex_<name>(...) { ... }` helper spans (single or multi-line)
  const helpers = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    const m = /^\s*static\s+inline\b[^;{]*\b(__hex_[A-Za-z0-9_]+)\s*\(/.exec(t);
    if (!m) continue;
    let depth = 0;
    let sawOpen = false;
    let sawProtoSemi = false;
    let endIdx = -1;
    let inBlockCmt = false;
    for (let j = i; j < texts.length; j++) {
      const s = texts[j];
      for (let k = 0; k < s.length; k++) {
        if (inBlockCmt) {
          if (s[k] === '*' && k + 1 < s.length && s[k + 1] === '/') { inBlockCmt = false; k++; }
          continue;
        }
        if (s[k] === '/' && k + 1 < s.length && s[k + 1] === '/') break;
        if (s[k] === '/' && k + 1 < s.length && s[k + 1] === '*') { inBlockCmt = true; k++; continue; }
        if (s[k] === '"' || s[k] === "'") {
          const q = s[k++];
          while (k < s.length && s[k] !== q) { if (s[k] === '\\' && k + 1 < s.length) k++; k++; }
          continue;
        }
        if (!sawOpen && s[k] === ';') { sawProtoSemi = true; break; }
        if (s[k] === '{') { depth++; sawOpen = true; }
        else if (s[k] === '}') {
          depth--;
          if (sawOpen && depth === 0) { endIdx = j; break; }
        }
      }
      if (sawProtoSemi || endIdx >= 0) break;
    }
    if (!sawProtoSemi && endIdx >= i) {
      helpers.push({ start: i, end: endIdx, name: m[1] });
      i = endIdx;
    }
  }
  if (helpers.length === 0) return lines;

  // Pre-strip comments (// and /* ... */) while preserving string/char literals
  const strippedTexts = [];
  {
    let inBC = false;
    for (let i = 0; i < texts.length; i++) {
      const s = texts[i];
      let out = '';
      for (let k = 0; k < s.length; k++) {
        if (inBC) {
          if (s[k] === '*' && k + 1 < s.length && s[k + 1] === '/') { inBC = false; k++; }
          continue;
        }
        if (s[k] === '"' || s[k] === "'") {
          const q = s[k];
          out += q;
          k++;
          while (k < s.length && s[k] !== q) {
            if (s[k] === '\\' && k + 1 < s.length) { out += s[k] + s[k + 1]; k += 2; continue; }
            out += s[k];
            k++;
          }
          if (k < s.length) out += s[k];
          continue;
        }
        if (s[k] === '/' && k + 1 < s.length && s[k + 1] === '/') break;
        if (s[k] === '/' && k + 1 < s.length && s[k + 1] === '*') { inBC = true; k++; continue; }
        out += s[k];
      }
      strippedTexts.push(out);
    }
  }

  const dropped = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const h of helpers) {
      if (dropped.has(h.start)) continue;
      const re = new RegExp(`\\b${h.name}\\b`);
      let used = false;
      for (let i = 0; i < strippedTexts.length; i++) {
        if (i >= h.start && i <= h.end) continue;
        if (dropped.has(i)) continue;
        if (re.test(strippedTexts[i])) { used = true; break; }
      }
      if (!used) {
        for (let k = h.start; k <= h.end; k++) dropped.add(k);
        changed = true;
      }
    }
  }
  if (dropped.size === 0) return lines;

  // Also drop now-empty `#ifndef __HEX_FP_BITCAST_HELPERS ... #endif` guard block (only if a helper inside was dropped)
  for (let i = 0; i < texts.length; i++) {
    if (dropped.has(i)) continue;
    const gm = /^\s*#\s*ifndef\s+(__HEX_[A-Z0-9_]+)\s*$/.exec(texts[i]);
    if (!gm) continue;
    const macro = gm[1];
    if (i + 1 < texts.length && new RegExp(`^\\s*#\\s*define\\s+${macro}\\s*$`).test(texts[i + 1])) {
      let endGuard = -1;
      let hasLiveContent = false;
      let hadDroppedHelper = false;
      for (let j = i + 2; j < texts.length; j++) {
        if (dropped.has(j)) { hadDroppedHelper = true; continue; }
        if (/^\s*#\s*endif\b/.test(texts[j])) { endGuard = j; break; }
        if (/^\s*#\s*if/.test(texts[j])) { hasLiveContent = true; break; }
        if (texts[j].trim()) { hasLiveContent = true; break; }
      }
      if (endGuard >= 0 && !hasLiveContent && hadDroppedHelper) {
        dropped.add(i);
        dropped.add(i + 1);
        dropped.add(endGuard);
      }
    }
  }
  return lines.filter((_, idx) => !dropped.has(idx));
}

function pruneUnusedGlobalDefines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const texts = lines.map((x) => (typeof x === 'string' ? x : String(x?.text ?? '')));
  const defineIdx = [];
  for (let i = 0; i < texts.length; i++) {
    const dm = /^\s*#define\s+(global_[0-9A-Fa-f]+)\b/.exec(texts[i]);
    if (dm) defineIdx.push({ idx: i, name: dm[1] });
  }
  if (defineIdx.length === 0) return lines;
  const drop = new Set();
  for (const { idx, name } of defineIdx) {
    const re = new RegExp(`\\b${name}\\b`);
    let used = false;
    for (let i = 0; i < texts.length; i++) {
      if (i === idx) continue;
      if (re.test(texts[i])) { used = true; break; }
    }
    if (!used) drop.add(idx);
  }
  if (drop.size === 0) return lines;
  return lines.filter((_, idx) => !drop.has(idx));
}

/**
 * REG-IDA-OWN-PROTOTYPE-VOID-PTR (PR #10074 corpus regression; codefuse-arm64
 * 19099889d5a3... and 63fda1558250... `param_shmget_shmat`).
 *
 * The IR printer declares an unheadered callee by the width it observed
 * (`extern uint64_t shmat();`), while the pointer passes (ida-pointers
 * ALLOC_FUNCS / CHAR_PTR_RET_FUNCS, and their C++ twins in the WASM core) type
 * the receiving local from libc knowledge (`void *sv_56;`). The lifted
 * function then contained `sv_56 = shmat(sv_44, 0, 0);`, an int-to-pointer
 * assignment that is a constraint violation (clang: -Wint-conversion error),
 * so the whole function stopped compiling. Expected:
 * `sv_56 = (void *)(uintptr_t)shmat(sv_44, 0, 0);`, the explicit conversion of
 * the returned x0 bits that the integer prototype makes necessary.
 *
 * The pointer passes only see the function body, so the reconciliation runs
 * here, where the output's own prototypes and the body are both visible. It
 * only touches a full-statement `lhs = callee(...)` (or a pointer
 * declarator's `= callee(...)` initializer) where every top-level declaration
 * of `callee` in this output returns an integer type and every declaration of
 * `lhs` in the enclosing function is an object pointer; anything ambiguous is
 * left alone. Regression: tests/reg-ida-own-prototype-void-ptr.test.mjs.
 */
function castOwnIntegerCallsIntoPointerLocals(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const textOf = (l) => (typeof l === 'string' ? l : String(l?.text ?? ''));
  const isTopLevel = (l) => (typeof l === 'string' ? !/^\s/.test(l) : (l?.indent ?? 0) === 0);
  const INT_RET_RE = /^(?:(?:unsigned|signed)\s+)?(?:long\s+long(?:\s+int)?|long(?:\s+int)?|short(?:\s+int)?|int|char|u?int(?:8|16|32|64|ptr|max)_t|u?int(?:8|16|32|64)|size_t|ssize_t|ptrdiff_t)$|^(?:unsigned|signed)$/;
  const NOT_TYPE_START = new Set(['return', 'goto', 'case', 'default', 'else', 'do', 'if', 'while', 'for', 'switch', 'sizeof', 'break', 'continue', 'typedef']);
  const intRetFns = new Set();
  const otherRetFns = new Set();
  for (const l of lines) {
    if (!isTopLevel(l)) continue;
    const t = textOf(l).trim();
    if (!t || t[0] === '#' || /^typedef\b/.test(t) || t.includes('(*') || t.includes('( *')) continue;
    const m = /^((?:[A-Za-z_][A-Za-z0-9_]*\s+|\*\s*)+?)\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(t);
    if (!m) continue;
    const ret = m[1].replace(/\b(?:extern|static|inline|__inline__|__inline|const|volatile)\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (!ret.includes('*') && INT_RET_RE.test(ret)) intRetFns.add(m[2]);
    else otherRetFns.add(m[2]);
  }
  for (const n of otherRetFns) intRetFns.delete(n);
  if (intRetFns.size === 0) return lines;
  const hasUintptr = lines.some((l) => /^\s*#\s*include\s*<stdint\.h>/.test(textOf(l)) || /\buintptr_t\b/.test(textOf(l)));
  const castText = hasUintptr ? '(void *)(uintptr_t)' : '(void *)';
  // Declarators of one declaration / parameter list: name -> 'ptr' | 'other'.
  const declaratorsOf = (code) => {
    const out = [];
    const body = code.replace(/;\s*(?:\/\/.*|\/\*.*\*\/)?\s*$/, '');
    if (body === code) return null;
    const segs = splitTop(body, ',');
    const first = segs[0];
    const eq0 = first.indexOf('=');
    const head = eq0 >= 0 ? first.slice(0, eq0) : first;
    const nm = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)*$/.exec(head.trimEnd());
    if (!nm) return null;
    const prefix = head.slice(0, nm.index);
    const typePart = prefix.replace(/\*/g, ' ').trim();
    if (!typePart || /[^A-Za-z0-9_\s]/.test(typePart)) return null;
    if (NOT_TYPE_START.has(typePart.split(/\s+/)[0])) return null;
    const segInfo = (seg, isFirst) => {
      const eq = seg.indexOf('=');
      const d = (eq >= 0 ? seg.slice(0, eq) : seg).trim();
      const init = eq >= 0 ? seg.slice(eq + 1).trim() : null;
      if (/[(\[]/.test(d)) return { name: null, kind: 'other', init };
      const dm = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(d);
      if (!dm) return { name: null, kind: 'other', init };
      const stars = isFirst ? /\*\s*(?:const\s*)?$/.test(prefix) : /^\s*\*/.test(d);
      return { name: dm[1], kind: stars ? 'ptr' : 'other', init };
    };
    for (let i = 0; i < segs.length; i++) out.push(segInfo(segs[i], i === 0));
    return out;
  };
  const wrapCall = (rhs) => {
    const cm = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rhs);
    if (!cm || !intRetFns.has(cm[1])) return null;
    const close = matchParen(rhs, cm[0].length - 1);
    if (close !== rhs.length - 1) return null;
    return `${castText}${rhs}`;
  };
  let out = null;
  const n = lines.length;
  for (let i = 0; i < n; i++) {
    // A function body: a top-level `{` (Allman) or a top-level line ending in `{`.
    const t0 = textOf(lines[i]).trim();
    if (!isTopLevel(lines[i]) || !t0.endsWith('{') || t0.startsWith('#') || /^(?:typedef|struct|union|enum)\b/.test(t0)) continue;
    const sigText = t0 === '{' ? (i > 0 ? textOf(lines[i - 1]).trim() : '') : t0.slice(0, -1).trim();
    if (!/\)\s*$/.test(sigText)) continue;
    let end = -1;
    for (let j = i + 1; j < n; j++) {
      if (isTopLevel(lines[j]) && /^\}/.test(textOf(lines[j]).trim())) { end = j; break; }
    }
    if (end < 0) break;
    const kinds = new Map();
    const note = (name, kind) => {
      if (!name) return;
      const prev = kinds.get(name);
      kinds.set(name, prev && prev !== kind ? 'ambiguous' : kind);
    };
    const lp = sigText.indexOf('(');
    if (lp >= 0) {
      const params = sigText.slice(lp + 1, sigText.lastIndexOf(')'));
      for (const p of splitTop(params, ',')) {
        const d = declaratorsOf(`${p.trim()};`);
        if (d && d.length === 1) note(d[0].name, d[0].kind);
      }
    }
    const declsByLine = new Map();
    for (let j = i + 1; j < end; j++) {
      const d = declaratorsOf(textOf(lines[j]).trim());
      if (!d) continue;
      declsByLine.set(j, d);
      for (const x of d) note(x.name, x.kind);
    }
    for (let j = i + 1; j < end; j++) {
      const l = lines[j];
      const text = textOf(l);
      const lead = text.slice(0, text.length - text.trimStart().length);
      const body = text.trim();
      let next = null;
      const am = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?!=)/.exec(body);
      const semi = /;\s*(?:\/\/.*|\/\*.*\*\/)?\s*$/.exec(body);
      if (am && semi && kinds.get(am[1]) === 'ptr' && !declsByLine.has(j)) {
        const rhs = body.slice(am[0].length, semi.index).trim();
        const wrapped = wrapCall(rhs);
        if (wrapped) next = `${lead}${body.slice(0, am[0].length)}${wrapped}${body.slice(semi.index)}`;
      } else if (declsByLine.has(j) && semi) {
        const d = declsByLine.get(j);
        if (d.length === 1 && d[0].kind === 'ptr' && kinds.get(d[0].name) === 'ptr' && d[0].init) {
          const eq = body.indexOf('=');
          const rhs = body.slice(eq + 1, semi.index).trim();
          const wrapped = wrapCall(rhs);
          if (wrapped) next = `${lead}${body.slice(0, eq + 1)} ${wrapped}${body.slice(semi.index)}`;
        }
      }
      if (next === null || next === text) continue;
      if (!out) out = lines.slice();
      out[j] = typeof l === 'string' ? next : { ...l, text: typeof l?.text === 'string' && !/^\s/.test(l.text) ? next.trimStart() : next };
    }
    i = end;
  }
  return out ?? lines;
}

function ensureStringHeaderForMemset(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return lines;
  const usesObj = lines.some((x) => x !== null && typeof x === 'object');
  const texts = lines.map((x) => (typeof x === 'string' ? x : String(x?.text ?? '')));
  const usedMemFns = [];
  for (const fn of ['memset', 'memcpy', 'memmove']) {
    const fnRe = new RegExp(`\\b${fn}\\s*\\(`);
    if (texts.some((t) => fnRe.test(t) && !/^\s*(?:extern\b|void\s*\*\s*(?:memset|memcpy|memmove)\s*\()/.test(t))) {
      usedMemFns.push(fn);
    }
  }
  if (usedMemFns.length === 0) return lines;
  if (texts.some((t) => /^\s*#\s*include\s*<string\.h>/.test(t))) return lines;
  const allPrototyped = usedMemFns.every((fn) => {
    const protoRe = new RegExp(`\\b${fn}\\s*\\([^)]*\\)\\s*;`);
    return texts.some((t) => /^\s*(?:extern\b|void\b)/.test(t) && protoRe.test(t));
  });
  if (allPrototyped) return lines;
  let insertAt = 0;
  for (let i = 0; i < texts.length; i++) {
    if (/^\s*#\s*include\b/.test(texts[i])) insertAt = i + 1;
  }
  const incLine = usesObj ? { kind: 'decl', indent: 0, text: '#include <string.h>', row: null, addr: null, note: null } : '#include <string.h>';
  const out = lines.slice();
  out.splice(insertAt, 0, incLine);
  return out;
}

export function liftReexecutableLines(lines, options = {}) {
  const res = idaStyleLines(lines, {
    ...options,
    reexecutable: true,
    allmanBraces: options.allmanBraces ?? false,
    hideCompilePrelude: false,
    hideHelpers: false,
  });
  if (!res || !Array.isArray(res.lines)) return res;
  const finalLines = pruneUnusedGlobalDefines(
    pruneUnusedStaticInlineHelpers(
      cleanupReexecutableCasts(foldDwarfPtrParamShadows(foldDeadParamAliasDecls(inlineRoStringGlobalDefines(res.lines)))),
    ),
  );
  const withStrHdr = ensureStringHeaderForMemset(castOwnIntegerCallsIntoPointerLocals(finalLines));
  const rawText = withStrHdr.map((l) => (typeof l === 'string' ? l : (l && typeof l.text === 'string' ? l.text : ''))).join('\n');
  const ugRes = rewriteUniformGlobalBuffers(rawText, { fileBytes: options.fileBytes ?? null, sections: options.sections ?? null });
  if (ugRes.changed) {
    const nextTexts = ugRes.text.split('\n');
    if (nextTexts.length === withStrHdr.length) {
      const mappedLines = withStrHdr.map((l, i) => (typeof l === 'string' ? nextTexts[i] : { ...l, text: nextTexts[i] }));
      return { ...res, lines: mappedLines, applied: true };
    }
  }
  return { ...res, lines: withStrHdr };
}

export function liftReexecutableText(pseudoC, options = {}) {
  const { lines, applied } = liftReexecutableLines(String(pseudoC ?? '').split('\n'), options);
  return { code: lines.join('\n'), applied };
}
