/**
 * IDA-style view: control-flow structuring for both the decompiler's
 * state-machine fallback (`structureStateMachine`) and post-pass loop /
 * branch / label cleanup (`structureLoops`).
 *
 * When the decompiler cannot structure a function it emits a faithful
 * dispatcher:
 *
 *     unsigned int __hex_state = 0u;
 *     while (__hex_state != 0xFFFFFFFFu) {
 *         switch (__hex_state) {
 *         case 0u: ...; if (c) { __hex_state = 3u; break; } __hex_state = 1u; break;
 *         ...
 *         default: __hex_state = 0xFFFFFFFFu; break;
 *         }
 *     }
 *     <exit code>
 *
 * Every case is one or more basic blocks and every `__hex_state = N; break;` is
 * a jump. This module rebuilds the control-flow graph and prints it again as
 * `if` / `else` / `while` / `do while`, with `goto` only where no structured
 * form exists (as Hex-Rays does). The rewrite is display-only and keeps the
 * meaning: every statement is printed exactly once, in a position reached by
 * exactly the same paths. A shape it does not fully understand is left as it is.
 *
 * Records are the IDA-style pass's own line records ({ src, indent, code, lits,
 * cmt, kind, blank }); `code` has string literals and block comments masked.
 */

import { hasMessageSend } from './ida-style-lex.js';
import { findTopComparisonWasm, negateConditionWasm, analyseCfgWasm, structureStateMachineWasm, structureLoopsWasm } from './ida-structure-wasm-bridge.js';

const CASE_RE = /^case\s+(-?(?:0[xX][0-9A-Fa-f]+|\d+))[uUlL]*\s*:(?:\s*__hexlit\d+__)*$/;
const DEFAULT_RE = /^default\s*:(?:\s*__hexlit\d+__)*$/;
const STATE_VAR_SRC = '__(?:hex_)?state\\d*';
const WHILE_STATE_RE = new RegExp(`^while\\s*\\(\\s*(${STATE_VAR_SRC})\\s*!=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*\\)\\s*\\{$`);
const WHILE_STATE_NOBRACE_RE = new RegExp(`^while\\s*\\(\\s*(${STATE_VAR_SRC})\\s*!=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*\\)$`);
const WHILE_ONE_RE = /^while\s*\(\s*(?:1|true)\s*\)\s*\{$/;
const WHILE_ONE_NOBRACE_RE = /^while\s*\(\s*(?:1|true)\s*\)$/;
const SWITCH_STATE_RE = new RegExp(`^switch\\s*\\(\\s*(${STATE_VAR_SRC})\\s*\\)\\s*\\{$`);
const LABEL_LINE_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*:$/;
const FLOAT_REG_RE = /^(?:[dsqhb]\d+|[xyz]mm\d+)$/;
const FLOAT_LIT_RE = /(?<![A-Za-z0-9_])(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?[fFlL]?|(?<![A-Za-z0-9_])\d+[eE][+-]?\d+[fFlL]?|\b0[xX][0-9A-Fa-f]*\.?[0-9A-Fa-f]+[pP][+-]?\d+[fFlL]?|\b(?:NAN|INFINITY|HUGE_VAL|HUGE_VALF|HUGE_VALL)\b/;
const FLOAT_EXPR_RE = /\(\s*(?:long\s+)?(?:float|double)\s*\)|\b(?:fabs|fabsf|fabsl|sqrt|sqrtf|sin|cos|tan|asin|acos|atan|atan2|floor|ceil|round|trunc|fmin|fmax|fma|pow|exp|log|log2|log10|isnan|isinf|isfinite|copysign)\s*\(/;
const IDENT_RE = /(?<![0-9])[A-Za-z_][A-Za-z0-9_]*/g;
const CAST_STRIP_RE = /\((?:unsigned\s+|signed\s+)?(?:u?int\d+_t|uint\d+|int\d*|__int\d+|char|short|long|unsigned|_BYTE|_WORD|_DWORD|_QWORD)\s*\**\)/g;
const DECL_START_RE = /^(?:const\s+|volatile\s+|static\s+|register\s+)?(?:unsigned\s+__int(?:8|16|32|64|128)|__int(?:8|16|32|64|128)|unsigned\s+(?:long\s+long|long|short|int|char)|signed\s+(?:long\s+long|long|short|int|char)|long\s+(?:double|long|int)|u?int(?:8|16|32|64)_t|u?int(?:8|16|32|64)|size_t|ssize_t|uintptr_t|intptr_t|ptrdiff_t|float|double|bool|_Bool|char|short|int|long|void|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|FILE)\b/;
const SIMPLE_RET_EXPR_RE = /^return\s+(.+);$/;
const PURE_RET_DISALLOW_RE = /[;{}?:,]|(?<![=!<>])=(?!=)|\+\+|--|__hexlit/;
const COND_TERNARY_DISALLOW_RE = /[?:,;]|(?<![=!<>])=(?!=)|\+\+|--|__hexlit/;
const GROUP_OPEN_RE = /^(?:do|while\s*\(.*\)|for\s*\(.*\)|switch\s*\(.*\))\s*\{$|^\{$/;
const GROUP_CLOSE_RE = /^\}(?:\s*while\s*\(.*\)\s*;)?$/;
const DISALLOWED_STMT_RE = /^(?:if|while|for)\b|^else\b|^do\b|^(?:case|default)\b|^[A-Za-z_]\w*\s*:$|^goto\b|^continue\s*;$/;
const BREAK_OR_CONT_RE = /\bbreak\s*;|\bcontinue\s*;/;
const GOTO_RE = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/;
const BREAK_RE = /^break\s*;$/;
const CONTINUE_RE = /^continue\s*;$/;

const num = (s) => {
  const t = String(s).trim().replace(/[uUlL]+$/, '');
  if (t.length <= 15) {
    const n = (t.startsWith('0x') || t.startsWith('0X') || t.startsWith('-0x') || t.startsWith('-0X'))
      ? parseInt(t, 16)
      : parseInt(t, 10);
    if (!Number.isNaN(n)) return n;
  }
  return Number(BigInt(t));
};

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 40) depth++; // '('
    else if (ch === 41 && --depth === 0) return i; // ')'
  }
  return -1;
}

function stripOuterParens(s) {
  let t = s.trim();
  while (t.length >= 2 && t.charCodeAt(0) === 40 && t.charCodeAt(t.length - 1) === 41 && matchParen(t, 0) === t.length - 1) {
    t = t.slice(1, -1).trim();
  }
  return t;
}

function wrapCondForOp(cond, op) {
  const s = cond.trim();
  if (!s) return cond;
  if (s.charCodeAt(0) === 40 && matchParen(s, 0) === s.length - 1) return cond;
  let depth = 0;
  let quote = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (quote) {
      if (c === 92) { i++; continue; }
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 34 || c === 39) { quote = c; continue; }
    if (c === 40 || c === 91) { depth++; continue; }
    if (c === 41 || c === 93) { if (depth > 0) depth--; continue; }
    if (depth !== 0) continue;
    if (c === 63 || c === 44) return `(${cond})`; // '?' or ','
    if (c === 61) { // '=' (assignment, excluding ==, !=, <=, >=)
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next === 61) { i++; continue; } // '=='
      const prev = i > 0 ? s.charCodeAt(i - 1) : 0;
      if (prev === 33) continue; // '!='
      if (prev === 60 || prev === 62) {
        const prev2 = i > 1 ? s.charCodeAt(i - 2) : 0;
        if (prev2 !== prev) continue; // '<=' or '>=' (not '<<=' / '>>=')
      }
      return `(${cond})`;
    }
    if (op === '&&' && c === 124 && i + 1 < s.length && s.charCodeAt(i + 1) === 124) {
      return `(${cond})`;
    }
    if (op === '||' && c === 38 && i + 1 < s.length && s.charCodeAt(i + 1) === 38) {
      return `(${cond})`;
    }
  }
  return cond;
}

function identsOf(s) {
  return s.match(IDENT_RE) ?? [];
}

function isFloatDecl(code) {
  const c0 = code.charCodeAt(0);
  // Fast reject: must start with f/d/l/c/v/s (float, double, long, const, volatile, static)
  if (c0 !== 102 && c0 !== 100 && c0 !== 108 && c0 !== 99 && c0 !== 118 && c0 !== 115) return null;
  return /^(?:const\s+|volatile\s+|static\s+)?(?:long\s+double|double|float)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(code);
}

function collectFloatNames(recs, options = {}) {
  const set = new Set();
  if (options.sig?.params instanceof Map) {
    for (const [k, v] of options.sig.params) {
      if (v === 'float' || v === 'double') set.add(k);
    }
  }
  if (options.floatNames) {
    for (const n of options.floatNames) set.add(n);
  }
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (!r || r.blank || r.removed || !r.code) continue;
    const m = isFloatDecl(r.code);
    if (m) set.add(m[1]);
  }
  const pred = typeof options.isFloat === 'function' ? options.isFloat : null;
  return (name) => set.has(name) || FLOAT_REG_RE.test(name) || (pred ? pred(name) : false);
}

function couldBeFloatExpr(expr, isFloat) {
  if (FLOAT_LIT_RE.test(expr) || FLOAT_EXPR_RE.test(expr)) return true;
  const ids = identsOf(expr);
  for (let i = 0; i < ids.length; i++) {
    if (isFloat(ids[i])) return true;
  }
  return false;
}

function findTopComparison(expr) {
  const wasmRes = findTopComparisonWasm(expr);
  if (wasmRes !== undefined) return wasmRes;
  let found = null;
  let depth = 0;
  const len = expr.length;
  for (let k = 0; k < len; k++) {
    const c = expr.charCodeAt(k);
    if (c === 34 || c === 39) { // '"' or "'"
      k++;
      while (k < len) {
        const q = expr.charCodeAt(k);
        if (q === 92 && k + 1 < len) { k += 2; continue; }
        if (q === c) break;
        k++;
      }
      continue;
    }
    if (c === 40 || c === 91) depth++; // '(' '['
    else if (c === 41 || c === 93) depth--; // ')' ']'
    else if (depth === 0) {
      if (c === 63 || c === 58 || c === 44 || c === 124 || c === 94) return null; // '?' ':' ',' '|' '^'
      const next = k + 1 < len ? expr.charCodeAt(k + 1) : 0;
      if (c === 38) { // '&'
        if (next === 38 || next === 61) return null;
        let p = k - 1;
        while (p >= 0 && (expr.charCodeAt(p) === 32 || expr.charCodeAt(p) === 9)) p--;
        if (p >= 0) {
          const pc = expr.charCodeAt(p);
          const isWord = (pc >= 48 && pc <= 57) || (pc >= 65 && pc <= 90) || (pc >= 97 && pc <= 122) || pc === 95;
          if (isWord || pc === 41 || pc === 93 || pc === 34 || pc === 39) return null;
        }
        continue;
      }
      if ((c === 61 && next === 61) || (c === 33 && next === 61) || (c === 60 && next === 61) || (c === 62 && next === 61)) {
        if (found) return null;
        found = { k, op: expr.slice(k, k + 2) };
        k++;
      } else if (c === 61) {
        return null;
      } else if ((c === 43 || c === 45 || c === 42 || c === 47 || c === 37) && next === 61) {
        return null;
      } else if ((c === 60 && next === 60) || (c === 62 && next === 62)) {
        if (k + 2 < len && expr.charCodeAt(k + 2) === 61) return null;
        k++; // '<<' '>>'
      } else if (c === 45 && next === 62) {
        k++; // '->'
      } else if (c === 60 || c === 62) {
        if (found) return null;
        found = { k, op: c === 60 ? '<' : '>' };
      }
    }
  }
  return found;
}

const INVERT_EQ = { '==': '!=', '!=': '==' };
const INVERT_REL = { '<': '>=', '<=': '>', '>': '<=', '>=': '<' };

/**
 * NaN-safe condition negation.
 *
 * `==` <-> `!=` is always sound in IEEE-754 (even for NaN).
 * Relational `<`/`<=`/`>`/`>=` is NEVER flipped when either side could be
 * floating-point (because `!(NaN < x)` is true while `NaN >= x` is false).
 */
function negateCondition(cond, isFloat, customNegate = null) {
  const wasmRes = negateConditionWasm(cond, isFloat, customNegate);
  if (wasmRes != null) return wasmRes;
  const s = stripOuterParens(cond);
  if (!s) return cond;
  if (s.charCodeAt(0) === 33) { // '!'
    const rest = s.slice(1).trim();
    if (rest.charCodeAt(0) === 40 && rest.charCodeAt(rest.length - 1) === 41 && matchParen(rest, 0) === rest.length - 1) {
      return stripOuterParens(rest);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest)) {
      return rest;
    }
  }
  const cmp = findTopComparison(s);
  if (cmp) {
    const lhs = s.slice(0, cmp.k).trim();
    const rhs = s.slice(cmp.k + cmp.op.length).trim();
    const eq = INVERT_EQ[cmp.op];
    if (eq) return `${lhs} ${eq} ${rhs}`;
    const rel = INVERT_REL[cmp.op];
    if (rel) {
      if (couldBeFloatExpr(s, isFloat)) return `!(${s})`;
      return `${lhs} ${rel} ${rhs}`;
    }
  }
  if (customNegate && !couldBeFloatExpr(s, isFloat)) {
    return customNegate(s);
  }
  return `!(${s})`;
}

function makeCachedNegate(isFloat, customNegate) {
  const cache = new Map();
  return (cond) => {
    let res = cache.get(cond);
    if (res === undefined) {
      res = negateCondition(cond, isFloat, customNegate);
      cache.set(cond, res);
    }
    return res;
  };
}

/** `if (c) {` -> c, or null. */
function ifHead(code) {
  const m = /^(?:\}\s*else\s+)?if\s*\(/.exec(code);
  if (!m) return null;
  const open = m[0].length - 1;
  const close = matchParen(code, open);
  if (close < 0 || code.slice(close + 1).trim() !== '{') return null;
  return code.slice(open + 1, close).trim();
}

const NORETURN_CALL_RE = /^(?:\(void\)\s*)?(?:__stack_chk_fail|abort|exit|_exit|_Exit|quick_exit|thrd_exit|__assert_fail)\s*\([^;{}]*\)\s*;$/;

function isNoreturnStmt(code) {
  return Boolean(code) && NORETURN_CALL_RE.test(code);
}

function isReturnStmt(code) {
  return code.startsWith('return') && /^return\b/.test(code) || /;\s*return\b[^;]*;$/.test(code);
}

function isBalancedSingleLineBlock(code) {
  if (!code || !code.includes('{')) return false;
  const last = code.charCodeAt(code.length - 1);
  if (last !== 125 && last !== 59) return false; // '}' or ';'
  let braces = 0;
  let parens = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code.charCodeAt(i);
    if (ch === 123) braces++;
    else if (ch === 125) { if (--braces < 0) return false; }
    else if (ch === 40) parens++;
    else if (ch === 41) { if (--parens < 0) return false; }
  }
  return braces === 0 && parens === 0;
}

function hasSideEffectCond(cond) {
  if (hasMessageSend(cond)) return true; // REG-IDA-MESSAGE-SEND-IS-CALL
  return cond.includes('(') && /[A-Za-z_]\w*\s*\(/.test(cond.replace(CAST_STRIP_RE, ''));
}

const PURE_RET_TERNARY_DISALLOW_RE = /(?<![=!<>])=(?!=)|[;,{}]|\+\+|--|__hexlit/;

function isVerboseO0Expr(s) {
  return !!s && (s.includes('local_sp_') || s.includes('(int32_t)') || s.includes('(uint32_t)') || s.includes('__hex_nzcv'));
}

function isShortPureReturnExpr(expr, allowOneTernary = false) {
  if (!expr) return false;
  const hasQ = expr.includes('?');
  const o0v = isVerboseO0Expr(expr);
  if (!hasQ) {
    if (expr.length > (o0v ? 64 : 32)) return false;
    if (PURE_RET_DISALLOW_RE.test(expr)) return false;
  } else {
    if (!allowOneTernary || expr.length > (o0v ? 88 : 52)) return false;
    if (PURE_RET_TERNARY_DISALLOW_RE.test(expr)) return false;
    // Allow at most 1 nested ternary
    const firstQ = expr.indexOf('?');
    if (expr.indexOf('?', firstQ + 1) >= 0) return false;
  }
  if (hasSideEffectCond(expr)) return false;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr.charCodeAt(i);
    if (c === 40) depth++;
    else if (c === 41 && --depth < 0) return false;
  }
  return depth === 0;
}

function canFoldReturnTernary(cond, a, b, condLitsLen = 0) {
  if (condLitsLen > 0) return false;
  const isO0 = isVerboseO0Expr(cond) || isVerboseO0Expr(a) || isVerboseO0Expr(b);
  const maxCond = isO0 ? 110 : 48;
  const aHasQ = a && a.includes('?');
  const bHasQ = b && b.includes('?');
  if (aHasQ && bHasQ) return false;
  const hasNestedQ = aHasQ || bHasQ;
  const maxTotal = isO0 ? 168 : (hasNestedQ ? 88 : 76);
  if (!cond || cond.length > maxCond || COND_TERNARY_DISALLOW_RE.test(cond)) return false;
  if (hasNestedQ && hasSideEffectCond(cond)) return false;
  if (!isShortPureReturnExpr(a, true) || !isShortPureReturnExpr(b, true)) return false;
  return (cond.length + a.length + b.length + 14) <= maxTotal;
}

function isPureComparison(cond, isFloat = null) {
  const c = stripOuterParens(cond);
  if (!c || COND_TERNARY_DISALLOW_RE.test(c) || hasSideEffectCond(c)) return null;
  const cmp = findTopComparison(c);
  if (!cmp) return null;
  if (cmp.op !== '==' && cmp.op !== '!=' && isFloat && couldBeFloatExpr(c, isFloat)) return null;
  return { c, cmp };
}

function formatReturnTernary(cond, a, b, isFloat = null, negate = null) {
  const c = stripOuterParens(cond);
  if (a === '1' && b === '0') {
    const info = isPureComparison(c, isFloat);
    if (info) return `return ${info.c};`;
  } else if (a === '0' && b === '1' && negate) {
    const info = isPureComparison(c, isFloat);
    if (info) return `return ${negate(info.c)};`;
  }
  const cStr = (c.includes('||') || c.includes('&&')) ? `(${c})` : c;
  const aStr = a.includes('?') ? `(${a})` : a;
  const bStr = b.includes('?') ? `(${b})` : b;
  return `return ${cStr} ? ${aStr} : ${bStr};`;
}

const SIMPLE_ASSIGN_EXPR_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^=].*);$/;
const CALLEE_RESTORE_RE = /^(?:(?:[xdqwsv](?:19|2[0-9]|30))\s*=\s*(?:local_sp_[0-9A-Fa-f]+|\*\([^)]+\)\s*\(?\s*\(uintptr_t\)\(?sp\)?(?:\s*\+\s*(?:0[xX][0-9A-Fa-f]+|\d+))?\)?)|sp\s*(?:=\s*sp\s*\+|\+=)\s*(?:0[xX][0-9A-Fa-f]+|\d+))\s*;$/;
const VOID_CAST_STMT_RE = /^\(void\)\s*\([^;{}]+\)\s*;$/;

function isShortPureTernaryVal(expr, allowOneTernary = false) {
  if (!expr) return false;
  const hasQ = expr.includes('?');
  const o0v = isVerboseO0Expr(expr);
  if (!hasQ) {
    if (expr.length > (o0v ? 64 : 48)) return false;
    if (PURE_RET_DISALLOW_RE.test(expr)) return false;
  } else {
    if (!allowOneTernary || expr.length > (o0v ? 88 : 56)) return false;
    if (PURE_RET_TERNARY_DISALLOW_RE.test(expr)) return false;
    const firstQ = expr.indexOf('?');
    if (expr.indexOf('?', firstQ + 1) >= 0) return false;
  }
  if (hasSideEffectCond(expr)) return false;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr.charCodeAt(i);
    if (c === 40) depth++;
    else if (c === 41 && --depth < 0) return false;
  }
  return depth === 0;
}

function canFoldAssignTernary(lhs, cond, x, y, litsLen = 0) {
  if (litsLen > 0) return false;
  const isO0 = isVerboseO0Expr(lhs) || isVerboseO0Expr(cond) || isVerboseO0Expr(x) || isVerboseO0Expr(y);
  const maxCond = isO0 ? 110 : 48;
  const maxTotal = isO0 ? 152 : 64;
  if (!lhs || !cond || cond.length > maxCond || COND_TERNARY_DISALLOW_RE.test(cond)) return false;
  if (hasSideEffectCond(cond)) return false;
  const xHasQ = x && x.includes('?');
  const yHasQ = y && y.includes('?');
  if (xHasQ && yHasQ) return false;
  if (!isShortPureTernaryVal(x, true) || !isShortPureTernaryVal(y, true)) return false;
  const c = stripOuterParens(cond);
  const cStr = (c.includes('||') || c.includes('&&')) ? `(${c})` : c;
  return (lhs.length + cStr.length + x.length + y.length + 10) <= maxTotal;
}

function formatAssignTernary(lhs, cond, x, y, isFloat = null, negate = null) {
  const c = stripOuterParens(cond);
  if (x === '1' && y === '0') {
    const info = isPureComparison(c, isFloat);
    if (info) return `${lhs} = ${info.c};`;
  } else if (x === '0' && y === '1' && negate) {
    const info = isPureComparison(c, isFloat);
    if (info) return `${lhs} = ${negate(info.c)};`;
  } else if (y === '0') {
    const cInfo = isPureComparison(c, isFloat);
    const xInfo = isPureComparison(x, isFloat);
    if (cInfo && xInfo) {
      const p1 = cInfo.c.includes('||') ? `(${cInfo.c})` : cInfo.c;
      const p2 = xInfo.c.includes('||') ? `(${xInfo.c})` : xInfo.c;
      return `${lhs} = ${p1} && ${p2};`;
    }
  }
  const cStr = (c.includes('||') || c.includes('&&')) ? `(${c})` : c;
  const xStr = x.includes('?') ? `(${x})` : x;
  const yStr = y.includes('?') ? `(${y})` : y;
  return `${lhs} = ${cStr} ? ${xStr} : ${yStr};`;
}

class Bail extends Error {}
const bail = () => { throw new Bail(); };

function defaultMakeRec(src, indent, code, lits = [], cmt = '', extra = {}) {
  return { src: src ?? null, indent, code, lits: [...lits], cmt, kind: 'stmt', blank: false, removed: false, ...extra };
}

/* ── 1. records -> statement tree (state machine) ──────────────────────── */

const STATE_MATCHER_CACHE = new Map();
const STATE_DECL_TYPE_SRC = '(?:unsigned\\s+int|uint32_t|uint32|unsigned\\s+__int32|int32_t|int|unsigned|uint64_t|unsigned\\s+__int64)';

function makeStateMatchers(stateVar) {
  let cached = STATE_MATCHER_CACHE.get(stateVar);
  if (cached) return cached;
  const sv = escapeRe(stateVar);
  cached = {
    stateVar,
    xferOneRe: new RegExp(`^${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;$`),
    xferSetRe: new RegExp(`^${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;$`),
    xferTernaryOneRe: new RegExp(`^${sv}\\s*=\\s*(.+?)\\s*\\?\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*:\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;$`),
    xferTernarySetRe: new RegExp(`^${sv}\\s*=\\s*(.+?)\\s*\\?\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*:\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;$`),
    declRe: new RegExp(`^${STATE_DECL_TYPE_SRC}\\s+${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;$`),
    bareDeclRe: new RegExp(`^${STATE_DECL_TYPE_SRC}\\s+${sv}\\s*;$`),
    multiDeclPrefixRe: new RegExp(`^(${STATE_DECL_TYPE_SRC})\\s+(.+);$`),
    declInitItemRe: new RegExp(`^${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*$`),
    declBareItemRe: new RegExp(`^${sv}$`),
    oneLineIfXferRe: new RegExp(`^if\\s*\\((.+)\\)\\s*\\{\\s*${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;\\s*\\}$`),
    oneLineXferRestRe: new RegExp(`^\\{\\s*${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;\\s*\\}$`),
    oneLinePrefixXferRestRe: new RegExp(`^\\{\\s*(.+?)\\s*${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;\\s*\\}$`),
    prefixXferOneRe: new RegExp(`^(.+?;\\s*)${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;$`),
    stateWordRe: new RegExp(`\\b${sv}\\b`),
  };
  if (STATE_MATCHER_CACHE.size < 32) STATE_MATCHER_CACHE.set(stateVar, cached);
  return cached;
}

function splitTopLevelCommas(s) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 40 || ch === 91 || ch === 123) depth++;
    else if (ch === 41 || ch === 93 || ch === 125) depth--;
    else if (ch === 44 && depth === 0) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(s.slice(start).trim());
  return parts;
}

function extractCombinedStateDecl(code, sm) {
  const m = sm.multiDeclPrefixRe.exec(code);
  if (!m) return null;
  const typePrefix = m[1];
  const items = splitTopLevelCommas(m[2]);
  if (items.length < 2) return null;
  let foundIdx = -1;
  let init = null;
  let bare = false;
  for (let i = 0; i < items.length; i++) {
    const im = sm.declInitItemRe.exec(items[i]);
    if (im) {
      if (foundIdx >= 0) return null;
      foundIdx = i;
      init = num(im[1]);
      continue;
    }
    if (sm.declBareItemRe.test(items[i])) {
      if (foundIdx >= 0) return null;
      foundIdx = i;
      bare = true;
      continue;
    }
    if (sm.stateWordRe.test(items[i])) return null;
  }
  if (foundIdx < 0) return null;
  const restItems = items.filter((_, idx) => idx !== foundIdx);
  return { init, bare, rewrittenCode: `${typePrefix} ${restItems.join(', ')};` };
}

function isControlHeaderWithoutBrace(code) {
  if (!code || code.endsWith('{') || code.endsWith(';') || code.endsWith(':')) return false;
  return /^(?:while|switch|if|for)\s*\(/.test(code) || /^(?:\}\s*)?else(?:\s+if\s*\(.*\))?$/.test(code) || code === 'do';
}

/**
 * Normalizes Allman-style standalone `{` lines and split `}` + `else` lines on a
 * shallow copy of `live` so `structureStateMachine` handles both K&R and
 * Allman-formatted inputs without bailing.
 */
function normalizeStateMachineRecords(live) {
  const norm = [];
  for (let i = 0; i < live.length; i++) {
    const r = live[i];
    const code = r.code;
    // Merge standalone `{` onto preceding control header at the same indent
    if (code === '{' && norm.length > 0) {
      const prev = norm[norm.length - 1];
      if (prev.indent === r.indent && isControlHeaderWithoutBrace(prev.code)) {
        norm[norm.length - 1] = { ...prev, code: `${prev.code} {` };
        continue;
      }
    }
    // Merge `}` followed by `else` / `else if (...)` at the same indent
    if (/^else\b/.test(code) && norm.length > 0) {
      const prev = norm[norm.length - 1];
      if (prev.indent === r.indent && prev.code === '}') {
        norm[norm.length - 1] = { ...prev, code: `} ${code}`, lits: r.lits ?? prev.lits };
        continue;
      }
    }
    // Split compact single-line `case N: <stmt>` or `default: <stmt>` into label + indented body
    const oneCaseM = /^(case\s+-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*\s*:|default\s*:)\s+(.+)$/.exec(code);
    if (oneCaseM && !/^__hexlit\d+__$/.test(oneCaseM[2].trim())) {
      norm.push({ ...r, code: oneCaseM[1], _orig: r });
      norm.push({ ...r, indent: r.indent + 1, code: oneCaseM[2].trim(), _orig: r });
      continue;
    }
    norm.push({ ...r, _orig: r });
  }
  return norm;
}

function parseNodeTerminates(n) {
  if (!n) return false;
  if (n.t === 'xfer' || n.t === 'pending_xfer') return true;
  if (n.t === 'stmt') return isReturnStmt(n.rec.code) || isNoreturnStmt(n.rec.code);
  if (n.t === 'if' && n.then?.length > 0 && n.else?.length > 0) {
    return parseNodeTerminates(n.then[n.then.length - 1]) && parseNodeTerminates(n.else[n.else.length - 1]);
  }
  return false;
}

function resolvePendingXfers(list) {
  if (!list) return false;
  let found = false;
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.t === 'pending_xfer') {
      n.t = 'xfer';
      found = true;
    } else if (n.t === 'if') {
      if (resolvePendingXfers(n.then)) found = true;
      if (resolvePendingXfers(n.else)) found = true;
    }
  }
  return found;
}

function hasPendingXfers(list) {
  if (!list) return false;
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.t === 'pending_xfer') return true;
    if (n.t === 'if' && (hasPendingXfers(n.then) || hasPendingXfers(n.else))) return true;
  }
  return false;
}

// Node kinds: { t: 'stmt', rec, hasXfer: false } | { t: 'xfer', to, rec, hasXfer: true }
//             | { t: 'group', recs, hasXfer: false }
//             | { t: 'if', rec, cond, then, else, recs, hasXfer }
function parseList(rs, k, level, sm, opts = null) {
  const nodes = [];
  let listHasXfer = false;
  const sv = sm.stateVar;
  const len = rs.length;
  const allowTailPending = opts?.allowTailPending === true;
  while (k < len && rs[k].indent >= level) {
    const r = rs[k];
    if (r.indent > level) bail();
    const code = r.code;
    const c0 = code.charCodeAt(0);
    if (c0 === 125) break; // '}'
    if (c0 === 105 && code.charCodeAt(1) === 102) { // 'if'
      if (code.includes(sv)) {
        const open = code.indexOf('(');
        const close = open >= 0 ? matchParen(code, open) : -1;
        if (close > open) {
          const cond = code.slice(open + 1, close).trim();
          const rest = code.slice(close + 1).trim();
          const rm = sm.oneLineXferRestRe.exec(rest);
          if (rm) {
            nodes.push({ t: 'if', rec: r, cond, then: [{ t: 'xfer', to: num(rm[1]), rec: r, hasXfer: true }], else: null, recs: null, hasXfer: true });
            listHasXfer = true;
            k++;
            continue;
          }
          const pm = sm.oneLinePrefixXferRestRe.exec(rest);
          if (pm && !sm.stateWordRe.test(pm[1]) && !/[{}]/.test(pm[1]) && !BREAK_OR_CONT_RE.test(pm[1]) && !/\bgoto\b/.test(pm[1])) {
            const prefixStmts = pm[1].split(';').map((s) => s.trim()).filter(Boolean);
            if (prefixStmts.length > 0 && prefixStmts.every((s) => !DISALLOWED_STMT_RE.test(s))) {
              const thenNodes = prefixStmts.map((s) => ({ t: 'stmt', rec: { ...r, code: `${s};` }, hasXfer: false }));
              thenNodes.push({ t: 'xfer', to: num(pm[2]), rec: r, hasXfer: true });
              nodes.push({ t: 'if', rec: r, cond, then: thenNodes, else: null, recs: null, hasXfer: true });
              listHasXfer = true;
              k++;
              continue;
            }
          }
        }
      }
      const cond = ifHead(code);
      if (cond != null) {
        const start = k;
        const node = { t: 'if', rec: r, cond, then: null, else: null, recs: null, hasXfer: false };
        const thenPart = parseList(rs, k + 1, level + 1, sm, { allowTailPending: true });
        node.then = thenPart.nodes;
        let ifHasXfer = thenPart.hasXfer;
        k = thenPart.k;
        let tail = node;
        const chain = [node];
        for (;;) {
          const c = rs[k];
          if (!c || c.indent !== level) bail();
          if (c.code === '}') { k++; break; }
          if (/^\}\s*else\s*\{$/.test(c.code)) {
            const elsePart = parseList(rs, k + 1, level + 1, sm, { allowTailPending: true });
            tail.else = elsePart.nodes;
            if (elsePart.hasXfer) ifHasXfer = true;
            k = elsePart.k;
            if (rs[k]?.indent !== level || rs[k].code !== '}') bail();
            k++;
            break;
          }
          const elif = /^\}\s*else\s+if\b/.test(c.code) ? ifHead(c.code) : null;
          if (elif == null) bail();
          const inner = { t: 'if', rec: c, cond: elif, then: null, else: null, recs: null, hasXfer: false };
          const part = parseList(rs, k + 1, level + 1, sm, { allowTailPending: true });
          inner.then = part.nodes;
          if (part.hasXfer) ifHasXfer = true;
          k = part.k;
          tail.else = [inner];
          tail = inner;
          chain.push(inner);
        }
        // If any branch ended with `state = N;` (without break), require a shared `break;` immediately after
        if (hasPendingXfers([node])) {
          if (rs[k]?.indent === level && BREAK_RE.test(rs[k].code)) {
            resolvePendingXfers([node]);
            k++;
          } else if (!allowTailPending) {
            bail();
          }
        }
        // Propagate hasXfer bottom-up along else-if chain
        for (let ci = chain.length - 1; ci >= 0; ci--) {
          const cn = chain[ci];
          const th = cn.then.some((x) => x.hasXfer);
          const el = cn.else ? cn.else.some((x) => x.hasXfer) : false;
          cn.hasXfer = th || el;
        }
        node.hasXfer = ifHasXfer;
        if (ifHasXfer) listHasXfer = true;
        else node.recs = rs.slice(start, k);
        nodes.push(node);
        continue;
      }
      // Braceless `if (cond) stmt;` (1-line or 2-line) or 1-line braced `if (cond) { ... }` without xfer
      const open = code.indexOf('(');
      const close = open >= 0 ? matchParen(code, open) : -1;
      if (close > open) {
        const bCond = code.slice(open + 1, close).trim();
        const bRest = code.slice(close + 1).trim();
        if (bRest !== '') {
          // One-line braceless or braced `if` without stateVar
          if (!sm.stateWordRe.test(bRest) && !BREAK_OR_CONT_RE.test(bRest) && !/\bgoto\b/.test(bRest)) {
            const nxt = rs[k + 1];
            if (!nxt || nxt.indent !== level || !/^else\b/.test(nxt.code)) {
              nodes.push({ t: 'group', recs: [r], hasXfer: false });
              k++;
              continue;
            }
          }
        } else if (rs[k + 1] && rs[k + 1].indent === level + 1) {
          // Multi-line braceless `if (cond)` + indented body (optionally followed by `else`)
          const start = k;
          const thenPart = parseList(rs, k + 1, level + 1, sm, { allowTailPending: true });
          if (thenPart.nodes.length > 0) {
            let k2 = thenPart.k;
            const node = { t: 'if', rec: r, cond: bCond, then: thenPart.nodes, else: null, recs: null, hasXfer: thenPart.hasXfer };
            if (rs[k2]?.indent === level && /^else\s*\{$/.test(rs[k2].code)) {
              const elsePart = parseList(rs, k2 + 1, level + 1, sm, { allowTailPending: true });
              if (rs[elsePart.k]?.indent !== level || rs[elsePart.k].code !== '}') bail();
              node.else = elsePart.nodes;
              if (elsePart.hasXfer) node.hasXfer = true;
              k2 = elsePart.k + 1;
            } else if (rs[k2]?.indent === level && rs[k2].code === 'else' && rs[k2 + 1]?.indent === level + 1) {
              const elsePart = parseList(rs, k2 + 1, level + 1, sm, { allowTailPending: true });
              node.else = elsePart.nodes;
              if (elsePart.hasXfer) node.hasXfer = true;
              k2 = elsePart.k;
            }
            if (hasPendingXfers([node])) {
              if (rs[k2]?.indent === level && BREAK_RE.test(rs[k2].code)) {
                resolvePendingXfers([node]);
                k2++;
              } else if (!allowTailPending) {
                bail();
              }
            }
            k = k2;
            if (node.hasXfer) listHasXfer = true;
            else node.recs = rs.slice(start, k);
            nodes.push(node);
            continue;
          }
        }
      }
    }
    if (code.charCodeAt(code.length - 1) === 123) { // '{'
      // do / while / for / switch / bare block: kept whole, never entered
      if (!GROUP_OPEN_RE.test(code)) bail();
      const start = k;
      k++;
      while (k < len && rs[k].indent > level) k++;
      const end = rs[k];
      if (!end || end.indent !== level || !GROUP_CLOSE_RE.test(end.code)) bail();
      k++;
      for (let j = start; j < k; j++) {
        if (rs[j].code.includes(sv) && sm.stateWordRe.test(rs[j].code)) bail();
      }
      nodes.push({ t: 'group', recs: rs.slice(start, k), hasXfer: false });
      continue;
    }
    if (/^(?:(?:for|while)\s*\(|do\s*\{|\{)/.test(code) && isBalancedSingleLineBlock(code)
        && !sm.stateWordRe.test(code) && !/\bgoto\b/.test(code) && !BREAK_OR_CONT_RE.test(code)) {
      nodes.push({ t: 'group', recs: [r], hasXfer: false });
      k++;
      continue;
    }
    if (DISALLOWED_STMT_RE.test(code)) bail();
    if (code.includes(sv)) {
      const one = sm.xferOneRe.exec(code);
      if (one) { nodes.push({ t: 'xfer', to: num(one[1]), rec: r, hasXfer: true }); listHasXfer = true; k++; continue; }
      const prefOne = sm.prefixXferOneRe.exec(code);
      if (prefOne && !sm.stateWordRe.test(prefOne[1]) && !/[{}]/.test(prefOne[1]) && !BREAK_OR_CONT_RE.test(prefOne[1]) && !/\bgoto\b/.test(prefOne[1])) {
        const prefixStmts = prefOne[1].split(';').map((x) => x.trim()).filter(Boolean);
        if (prefixStmts.length > 0 && prefixStmts.every((x) => !DISALLOWED_STMT_RE.test(x))) {
          for (let pi = 0; pi < prefixStmts.length; pi++) {
            nodes.push({ t: 'stmt', rec: { ...r, code: `${prefixStmts[pi]};` }, hasXfer: false });
          }
          nodes.push({ t: 'xfer', to: num(prefOne[2]), rec: r, hasXfer: true });
          listHasXfer = true;
          k++;
          continue;
        }
      }
      const ternOne = sm.xferTernaryOneRe.exec(code);
      if (ternOne && !sm.stateWordRe.test(ternOne[1])) {
        nodes.push({
          t: 'if', rec: r, cond: stripOuterParens(ternOne[1]),
          then: [{ t: 'xfer', to: num(ternOne[2]), rec: r, hasXfer: true }],
          else: [{ t: 'xfer', to: num(ternOne[3]), rec: r, hasXfer: true }],
          recs: null, hasXfer: true,
        });
        listHasXfer = true;
        k++;
        continue;
      }
      const set = sm.xferSetRe.exec(code);
      if (set) {
        if (rs[k + 1]?.indent === level && BREAK_RE.test(rs[k + 1].code)) {
          nodes.push({ t: 'xfer', to: num(set[1]), rec: r, hasXfer: true });
          listHasXfer = true;
          k += 2;
          continue;
        }
        if (allowTailPending && (!rs[k + 1] || rs[k + 1].indent < level || (rs[k + 1].indent === level && rs[k + 1].code.charCodeAt(0) === 125))) {
          nodes.push({ t: 'pending_xfer', to: num(set[1]), rec: r, hasXfer: true });
          listHasXfer = true;
          k++;
          continue;
        }
        bail();
      }
      const ternSet = sm.xferTernarySetRe.exec(code);
      if (ternSet && !sm.stateWordRe.test(ternSet[1])) {
        if (rs[k + 1]?.indent === level && BREAK_RE.test(rs[k + 1].code)) {
          nodes.push({
            t: 'if', rec: r, cond: stripOuterParens(ternSet[1]),
            then: [{ t: 'xfer', to: num(ternSet[2]), rec: r, hasXfer: true }],
            else: [{ t: 'xfer', to: num(ternSet[3]), rec: r, hasXfer: true }],
            recs: null, hasXfer: true,
          });
          listHasXfer = true;
          k += 2;
          continue;
        }
        bail();
      }
      if (sm.stateWordRe.test(code)) bail();
    }
    if (BREAK_RE.test(code)) {
      // Unreachable trailing `break;` right after a terminating statement/branch
      if (nodes.length > 0 && parseNodeTerminates(nodes[nodes.length - 1])) {
        k++;
        continue;
      }
      bail();
    }
    if (BREAK_OR_CONT_RE.test(code)) bail();
    nodes.push({ t: 'stmt', rec: r, hasXfer: false });
    k++;
  }
  return { nodes, k, hasXfer: listHasXfer };
}

/* ── 2. statement tree -> basic blocks ─────────────────────────────────── */

function lowerAll(cases, exitNodes, exitState) {
  const blocks = [];
  const newBlock = () => {
    const b = { id: blocks.length, items: [], term: null };
    blocks.push(b);
    return b;
  };
  const caseBlock = new Map();
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const blk = newBlock();
    for (let j = 0; j < c.states.length; j++) caseBlock.set(c.states[j], blk);
  }
  const exitBlock = newBlock();
  const target = (state) => {
    if (exitState != null && state === exitState) return exitBlock;
    const b = caseBlock.get(state);
    if (!b) bail();
    return b;
  };
  const lower = (nodes, cur) => {
    for (let i = 0; i < nodes.length; i++) {
      if (!cur) {
        // REG-IDA-HIDDEN-ENTRY-CALLS: code after a jump may still be entered in
        // a way the text does not show, so a call there is never dropped.
        // `if (`, `while (` ... are not calls; the test of an `if` node is n.cond.
        const callIn = (code) => hasSideEffectCond(code.replace(/\b(?:if|while|for|switch|return)\s*\(/g, '('));
        const keepsCall = (n) => (n.t === 'if' ? callIn(n.cond) : n.t === 'stmt' && callIn(n.rec.code))
          || (n.recs ?? []).some((r) => !r.blank && callIn(r.code))
          || (n.then ?? []).some(keepsCall) || (n.else ?? []).some(keepsCall);
        if (nodes.slice(i).some(keepsCall)) bail();
        break; // unreachable statements after a jump
      }
      const n = nodes[i];
      if (n.t === 'xfer') { cur.term = { t: 'goto', to: target(n.to).id }; cur = null; continue; }
      if (n.t === 'stmt') {
        cur.items.push(n);
        if (isReturnStmt(n.rec.code) || isNoreturnStmt(n.rec.code)) { cur.term = { t: 'ret' }; cur = null; }
        continue;
      }
      if (n.t === 'group' || !n.hasXfer) {
        cur.items.push(n.t === 'group' ? n : { t: 'group', recs: n.recs });
        continue;
      }
      const thenB = newBlock();
      const elseB = n.else ? newBlock() : null;
      const endT = lower(n.then, thenB);
      const endE = elseB ? lower(n.else, elseB) : null;
      if (elseB && !endT && !endE) {
        cur.term = { t: 'if', rec: n.rec, cond: n.cond, a: thenB.id, b: elseB.id };
        cur = null;
        continue;
      }
      const join = newBlock();
      cur.term = { t: 'if', rec: n.rec, cond: n.cond, a: thenB.id, b: (elseB ?? join).id };
      if (endT) endT.term = { t: 'goto', to: join.id };
      if (endE) endE.term = { t: 'goto', to: join.id };
      cur = join;
    }
    return cur;
  };
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const end = lower(c.nodes, caseBlock.get(c.states[0]));
    if (end) bail(); // a case that falls into the next one
  }
  const endExit = lower(exitNodes, exitBlock);
  if (endExit) endExit.term = { t: 'end' };
  return { blocks, caseBlock, exitBlock };
}

/** Skips blocks that only jump on; both arms to one target becomes a plain jump. O(V) with memoization. */
function threadJumps(blocks, entry) {
  const n = blocks.length;
  const resolved = new Int32Array(n).fill(-1);
  const visiting = new Int32Array(n);
  const path = [];
  let stamp = 0;
  const resolve = (id) => {
    if (resolved[id] >= 0) return resolved[id];
    stamp++;
    path.length = 0;
    let cur = id;
    while (resolved[cur] < 0 && visiting[cur] !== stamp) {
      const b = blocks[cur];
      if (b.items.length !== 0 || !b.term || b.term.t !== 'goto') {
        resolved[cur] = cur;
        break;
      }
      visiting[cur] = stamp;
      path.push(cur);
      cur = b.term.to;
    }
    const target = resolved[cur] >= 0 ? resolved[cur] : cur;
    for (let i = 0; i < path.length; i++) resolved[path[i]] = target;
    return target;
  };
  for (let i = 0; i < n; i++) {
    const b = blocks[i];
    if (!b.term) continue;
    if (b.term.t === 'goto') b.term.to = resolve(b.term.to);
    else if (b.term.t === 'if') {
      b.term.a = resolve(b.term.a);
      b.term.b = resolve(b.term.b);
      if (b.term.a === b.term.b && !hasSideEffectCond(b.term.cond)) {
        b.term = { t: 'goto', to: b.term.a };
      }
    }
  }
  return resolve(entry);
}

/* ── 3. graph analysis (dense Int32Arrays + O(1) dominator queries) ─────── */

function analyse(blocks, entry) {
  const n = blocks.length;
  const order = [];
  const state = new Uint8Array(n);
  const retreating = [];
  const stackNode = [entry];
  const stackIdx = [0];
  state[entry] = 1;
  while (stackNode.length > 0) {
    const topPos = stackNode.length - 1;
    const u = stackNode[topPos];
    const idx = stackIdx[topPos];
    const t = blocks[u].term;
    let v = -1;
    if (t.t === 'goto') {
      if (idx === 0) { v = t.to; stackIdx[topPos] = 1; }
    } else if (t.t === 'if') {
      if (idx === 0) { v = t.a; stackIdx[topPos] = 1; }
      else if (idx === 1) { v = t.b; stackIdx[topPos] = 2; }
    }
    if (v >= 0) {
      const st = state[v];
      if (st === 0) {
        state[v] = 1;
        stackNode.push(v);
        stackIdx.push(0);
      } else if (st === 1) {
        retreating.push(u, v);
      }
    } else {
      state[u] = 2;
      order.push(u);
      stackNode.pop();
      stackIdx.pop();
    }
  }
  const rpo = order.reverse();
  const index = new Int32Array(n).fill(-1);
  const preds = new Array(n);
  for (let i = 0; i < rpo.length; i++) {
    const id = rpo[i];
    index[id] = i;
    preds[id] = [];
  }
  for (let i = 0; i < rpo.length; i++) {
    const id = rpo[i];
    const t = blocks[id].term;
    if (t.t === 'goto') preds[t.to].push(id);
    else if (t.t === 'if') { preds[t.a].push(id); preds[t.b].push(id); }
  }

  // Cooper–Harvey–Kennedy dominators on dense Int32Array
  const idom = new Int32Array(n).fill(-1);
  idom[entry] = entry;
  const intersect = (a, b) => {
    while (a !== b) {
      while (index[a] > index[b]) a = idom[a];
      while (index[b] > index[a]) b = idom[b];
    }
    return a;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < rpo.length; i++) {
      const id = rpo[i];
      if (id === entry) continue;
      let d = -1;
      const ps = preds[id];
      for (let j = 0; j < ps.length; j++) {
        const p = ps[j];
        if (idom[p] >= 0) d = d < 0 ? p : intersect(p, d);
      }
      if (d >= 0 && idom[id] !== d) { idom[id] = d; changed = true; }
    }
  }

  // Build dominator-tree children (sorted by RPO index) and compute DFS tin/tout for O(1) dominates()
  const children = new Array(n);
  for (let i = 0; i < rpo.length; i++) children[rpo[i]] = [];
  for (let i = 0; i < rpo.length; i++) {
    const id = rpo[i];
    if (id !== entry) children[idom[id]].push(id);
  }
  // rpo is already in RPO order, so children[p] is already sorted by index[c]!
  const tin = new Int32Array(n);
  const tout = new Int32Array(n);
  let timer = 0;
  const dStack = [entry];
  const dIdx = [0];
  tin[entry] = ++timer;
  while (dStack.length > 0) {
    const pos = dStack.length - 1;
    const u = dStack[pos];
    const kids = children[u];
    const ki = dIdx[pos];
    if (ki < kids.length) {
      dIdx[pos] = ki + 1;
      const c = kids[ki];
      tin[c] = ++timer;
      dStack.push(c);
      dIdx.push(0);
    } else {
      tout[u] = timer;
      dStack.pop();
      dIdx.pop();
    }
  }

  const dominates = (a, b) => tin[a] <= tin[b] && tout[b] <= tout[a];
  let reducible = true;
  for (let i = 0; i < retreating.length; i += 2) {
    if (!dominates(retreating[i + 1], retreating[i])) { reducible = false; break; }
  }
  const backEdge = (u, v) => index[v] <= index[u] && tin[v] <= tin[u] && tout[u] <= tout[v];
  return { rpo, index, preds, idom, children, dominates, reducible, backEdge };
}

/* ── 4. structured printing (dominator-tree recursion, as in Ramsey 2022) ─ */

function appendAll(dst, src) {
  for (let i = 0; i < src.length; i++) dst.push(src[i]);
}

function structure(blocks, entry, g, isVoid) {
  const n = blocks.length;
  const { rpo, preds, idom, children, backEdge } = g;
  const isMerge = new Uint8Array(n);
  const isHeader = new Uint8Array(n);
  for (let i = 0; i < rpo.length; i++) {
    const id = rpo[i];
    const ps = preds[id];
    let fwd = 0;
    let hdr = 0;
    for (let j = 0; j < ps.length; j++) {
      if (backEdge(ps[j], id)) hdr = 1;
      else fwd++;
    }
    if (fwd >= 2) isMerge[id] = 1;
    if (hdr) isHeader[id] = 1;
  }

  const loopOf = new Array(n);
  const loopNodes = (h) => {
    if (loopOf[h]) return loopOf[h];
    const set = new Set([h]);
    const work = [];
    const ps = preds[h];
    for (let i = 0; i < ps.length; i++) {
      if (backEdge(ps[i], h)) work.push(ps[i]);
    }
    while (work.length > 0) {
      const x = work.pop();
      if (set.has(x)) continue;
      set.add(x);
      const xps = preds[x];
      for (let i = 0; i < xps.length; i++) {
        if (!set.has(xps[i])) work.push(xps[i]);
      }
    }
    loopOf[h] = set;
    return set;
  };

  const placed = new Uint8Array(n);
  const afterOf = new Array(n);
  for (let i = 0; i < rpo.length; i++) {
    const id = rpo[i];
    if (isMerge[id]) placed[id] = 1;
    if (isHeader[id]) {
      const body = loopNodes(id);
      const kids = children[id];
      const after = [];
      for (let j = 0; j < kids.length; j++) {
        const c = kids[j];
        if (!body.has(c)) { after.push(c); placed[c] = 1; }
      }
      afterOf[id] = after;
    }
  }

  const emitted = new Uint8Array(n);
  let emittedCount = 0;

  const firstRec = (x) => {
    const it = blocks[x].items[0];
    return it ? (it.rec ?? it.recs[0]) : (blocks[x].term.rec ?? null);
  };

  const codeOf = (x, ctx, follow, out) => {
    const b = blocks[x];
    appendAll(out, b.items);
    const t = b.term;
    if (t.t === 'goto') branchInto(x, t.to, ctx, follow, out);
    else if (t.t === 'end' && (follow != null || ctx.length)) {
      if (!isVoid) bail();
      out.push({ t: 'return' });
    } else if (t.t === 'if') {
      const thenArr = [];
      const elseArr = [];
      branchInto(x, t.a, ctx, follow, thenArr);
      branchInto(x, t.b, ctx, follow, elseArr);
      out.push({ t: 'sif', rec: t.rec, cond: t.cond, neg: false, then: thenArr, else: elseArr });
    }
  };

  const within = (x, merges, ctx, follow, out) => {
    codeOf(x, ctx, merges.length ? merges[0] : follow, out);
    for (let i = 0; i < merges.length; i++) {
      emitNode(merges[i], ctx, i + 1 < merges.length ? merges[i + 1] : follow, out);
    }
  };

  const emitNode = (x, ctx, follow, out) => {
    if (emitted[x]) bail();
    emitted[x] = 1;
    emittedCount++;
    out.push({ t: 'label', id: x });
    const kids = children[x];
    if (isHeader[x]) {
      const body = loopNodes(x);
      const after = afterOf[x];
      const loop = { header: x, brk: after.length ? after[0] : follow };
      const bodyMerges = [];
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i];
        if (body.has(c) && isMerge[c]) bodyMerges.push(c);
      }
      const inner = [];
      ctx.push(loop);
      within(x, bodyMerges, ctx, x, inner);
      ctx.pop();
      out.push({ t: 'loop', rec: firstRec(x), body: inner });
      for (let i = 0; i < after.length; i++) {
        emitNode(after[i], ctx, i + 1 < after.length ? after[i + 1] : follow, out);
      }
    } else {
      const merges = [];
      for (let i = 0; i < kids.length; i++) {
        if (isMerge[kids[i]]) merges.push(kids[i]);
      }
      within(x, merges, ctx, follow, out);
    }
  };

  const branchInto = (src, to, ctx, follow, out) => {
    if (to === follow) return;
    const loop = ctx.length ? ctx[ctx.length - 1] : null;
    if (loop && to === loop.header) { out.push({ t: 'continue' }); return; }
    if (loop && to === loop.brk) { out.push({ t: 'break' }); return; }
    if (backEdge(src, to) || placed[to] || idom[to] !== src) { out.push({ t: 'goto', id: to }); return; }
    emitNode(to, ctx, follow, out);
  };

  const tree = [];
  emitNode(entry, [], null, tree);
  if (emittedCount !== rpo.length) bail();
  return tree;
}

/** Plain labels and jumps, for a graph with no structured form (irreducible). */
function gotoForm(blocks, entry, g, isVoid) {
  const out = [];
  let rpo = g.rpo;
  const endIdx = rpo.findIndex((id) => blocks[id].term?.t === 'end');
  if (endIdx >= 0 && endIdx !== rpo.length - 1) {
    rpo = rpo.slice();
    const [endId] = rpo.splice(endIdx, 1);
    rpo.push(endId);
  }
  for (let i = 0; i < rpo.length; i++) {
    const id = rpo[i];
    const next = i + 1 < rpo.length ? rpo[i + 1] : undefined;
    out.push({ t: 'label', id });
    appendAll(out, blocks[id].items);
    const t = blocks[id].term;
    if (t.t === 'goto') {
      if (t.to !== next) out.push({ t: 'goto', id: t.to });
    } else if (t.t === 'if') {
      out.push({ t: 'sif', rec: t.rec, cond: t.cond, neg: false, then: [{ t: 'goto', id: t.a }], else: [] });
      if (t.b !== next) out.push({ t: 'goto', id: t.b });
    } else if (t.t === 'end' && next !== undefined) {
      if (!isVoid) bail();
      out.push({ t: 'return' });
    }
  }
  return out;
}

/* ── 5. tidy the structured tree (O(N) passes) ─────────────────────────── */

const isJump = (n) => n && (n.t === 'goto' || n.t === 'break' || n.t === 'continue' || n.t === 'return' || (n.t === 'stmt' && (isReturnStmt(n.rec.code) || isNoreturnStmt(n.rec.code))));
const endsWithJump = (list) => list.length > 0 && isJump(list[list.length - 1]);

function hasLoopLevel(list, kind, endIdx = list.length, startIdx = 0) {
  for (let i = startIdx; i < endIdx; i++) {
    const n = list[i];
    if (n.t === kind) return true;
    if (n.t === 'sif' && (hasLoopLevel(n.then, kind) || hasLoopLevel(n.else, kind))) return true;
  }
  return false;
}

const NODE_HAS_LABEL_CACHE = new WeakMap();

function nodeHasLabel(n) {
  if (!n || typeof n !== 'object') return false;
  if (n.t === 'label') return true;
  if (n.t !== 'sif' && n.t !== 'loop' && n.t !== 'while' && n.t !== 'do') return false;
  const cached = NODE_HAS_LABEL_CACHE.get(n);
  if (cached !== undefined) return cached;
  let res = false;
  if (n.t === 'sif') res = listHasLabel(n.then) || listHasLabel(n.else);
  else if (n.t === 'loop' || n.t === 'while') res = listHasLabel(n.body);
  else if (n.t === 'do') res = listHasLabel(n.pre) || listHasLabel(n.body);
  NODE_HAS_LABEL_CACHE.set(n, res);
  return res;
}

function listHasLabel(list) {
  if (!list) return false;
  for (let i = 0; i < list.length; i++) {
    if (nodeHasLabel(list[i])) return true;
  }
  return false;
}

function stripTrailingContinueTree(body) {
  let end = body.length;
  while (end > 0 && body[end - 1].t === 'continue') {
    if (end >= 2 && body[end - 2].t === 'label') break;
    end--;
  }
  return end === body.length ? body : body.slice(0, end);
}

function listTerminatesWithJump(list) {
  if (!list || list.length === 0) return false;
  const last = list[list.length - 1];
  if (isJump(last)) return true;
  if (last.t === 'sif' && last.then.length > 0 && last.else.length > 0) {
    return listTerminatesWithJump(last.then) && listTerminatesWithJump(last.else);
  }
  return false;
}

function countGotosTree(list, counts) {
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.t === 'goto') counts.set(n.id, (counts.get(n.id) ?? 0) + 1);
    else if (n.t === 'sif') { countGotosTree(n.then, counts); countGotosTree(n.else, counts); }
    else if (n.t === 'loop' || n.t === 'while') countGotosTree(n.body, counts);
    else if (n.t === 'do') { countGotosTree(n.pre, counts); countGotosTree(n.body, counts); }
  }
  return counts;
}

function listContainsGotoId(list, id) {
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.t === 'goto' && n.id === id) return true;
    if (n.t === 'sif' && (listContainsGotoId(n.then, id) || listContainsGotoId(n.else, id))) return true;
    if ((n.t === 'loop' || n.t === 'while') && listContainsGotoId(n.body, id)) return true;
    if (n.t === 'do' && (listContainsGotoId(n.pre, id) || listContainsGotoId(n.body, id))) return true;
  }
  return false;
}

function listHasBareGroupLoopJump(list, startIdx = 0, endIdx = list.length) {
  for (let i = startIdx; i < endIdx; i++) {
    const n = list[i];
    if (n.t === 'group' && n.recs?.length > 0 && n.recs[0].code === '{') {
      for (let j = 0; j < n.recs.length; j++) {
        if (BREAK_OR_CONT_RE.test(n.recs[j].code)) return true;
      }
    } else if (n.t === 'sif' && (listHasBareGroupLoopJump(n.then) || listHasBareGroupLoopJump(n.else))) {
      return true;
    }
  }
  return false;
}

/**
 * O(N): moves single-reference, non-fallthrough, jump-terminated label blocks
 * directly to their sole `goto L;` site, eliminating both `goto L;` and `L:`.
 */
function hasSingleRefCount(counts) {
  for (const v of counts.values()) if (v === 1) return true;
  return false;
}

function moveSingleRefBlocksTree(tree, preCounts = null) {
  const counts = preCounts ?? countGotosTree(tree, new Map());
  if (!hasSingleRefCount(counts)) return { list: tree, changed: false };
  const movable = new Map();
  const blockedTargets = new Set();

  const collect = (list) => {
    const kept = [];
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.t === 'label' && counts.get(n.id) === 1 && !blockedTargets.has(n.id) && kept.length > 0 && listTerminatesWithJump(kept)) {
        let end = i + 1;
        while (end < list.length && list[end].t !== 'label') end++;
        const block = list.slice(i + 1, end);
        if (block.length > 0 && listTerminatesWithJump(block) && !listHasLabel(block)
            && !listContainsGotoId(block, n.id)
            && !hasLoopLevel(block, 'break') && !hasLoopLevel(block, 'continue')
            && !listHasBareGroupLoopJump(block)) {
          // Do not simultaneously move labels jumped to from inside this block in the same pass
          const innerGotos = collectGotos(block, new Set());
          let conflictsWithMoved = false;
          for (const gid of innerGotos) {
            if (movable.has(gid)) { conflictsWithMoved = true; break; }
          }
          if (!conflictsWithMoved) {
            for (const gid of innerGotos) blockedTargets.add(gid);
            movable.set(n.id, block);
            changed = true;
            i = end - 1;
            continue;
          }
        }
      }
      if (n.t === 'sif') {
        const th = collect(n.then);
        const el = collect(n.else);
        if (th.changed || el.changed) { kept.push({ ...n, then: th.list, else: el.list }); changed = true; }
        else kept.push(n);
      } else if (n.t === 'loop' || n.t === 'while') {
        const b = collect(n.body);
        if (b.changed) { kept.push({ ...n, body: b.list }); changed = true; }
        else kept.push(n);
      } else if (n.t === 'do') {
        const pr = collect(n.pre);
        const b = collect(n.body);
        if (pr.changed || b.changed) { kept.push({ ...n, pre: pr.list, body: b.list }); changed = true; }
        else kept.push(n);
      } else {
        kept.push(n);
      }
    }
    return { list: changed ? kept : list, changed };
  };

  const collected = collect(tree);
  if (movable.size === 0) return { list: tree, changed: false };

  const replaced = new Set();
  const splice = (list) => {
    const out = [];
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.t === 'goto' && movable.has(n.id) && !replaced.has(n.id)) {
        replaced.add(n.id);
        appendAll(out, movable.get(n.id));
        changed = true;
      } else if (n.t === 'sif') {
        const th = splice(n.then);
        const el = splice(n.else);
        if (th.changed || el.changed) { out.push({ ...n, then: th.list, else: el.list }); changed = true; }
        else out.push(n);
      } else if (n.t === 'loop' || n.t === 'while') {
        const b = splice(n.body);
        if (b.changed) { out.push({ ...n, body: b.list }); changed = true; }
        else out.push(n);
      } else if (n.t === 'do') {
        const pr = splice(n.pre);
        const b = splice(n.body);
        if (pr.changed || b.changed) { out.push({ ...n, pre: pr.list, body: b.list }); changed = true; }
        else out.push(n);
      } else {
        out.push(n);
      }
    }
    return { list: changed ? out : list, changed };
  };

  const res = splice(collected.list);
  // Safety invariant: every removed block must have been spliced into its sole goto site
  if (replaced.size !== movable.size) return { list: tree, changed: false };
  return { list: res.list, changed: true };
}

function cloneNodes(nodes) {
  return nodes.map((n) => {
    if (n.t === 'stmt') return { ...n, rec: { ...n.rec } };
    if (n.t === 'sif') return { ...n, then: cloneNodes(n.then), else: cloneNodes(n.else) };
    return { ...n };
  });
}

/**
 * O(N): inlines tiny (<=2 nodes, or <=4 nodes when unblocking an enclosing if-goto fold)
 * single-reference jump-terminated label blocks at their sole `goto L;` site and removes `L:`.
 */
function inlineShortSingleRefBlocksTree(tree, preCounts = null) {
  const counts = preCounts ?? countGotosTree(tree, new Map());
  if (!hasSingleRefCount(counts)) return { list: tree, changed: false };
  const inlinable = new Map();
  const blockedTargets = new Set();

  const scan = (list) => {
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.t === 'label' && counts.get(n.id) === 1 && !blockedTargets.has(n.id)) {
        let end = i + 1;
        while (end < list.length && list[end].t !== 'label') end++;
        const block = list.slice(i + 1, end);
        if (block.length > 0 && block.length <= 4 && listTerminatesWithJump(block) && !listHasLabel(block)
            && !listContainsGotoId(block, n.id)
            && !hasLoopLevel(block, 'break') && !hasLoopLevel(block, 'continue')
            && !listHasBareGroupLoopJump(block)
            && block.every((b) => b.t === 'stmt' || b.t === 'goto' || b.t === 'return')) {
          let allow = block.length <= 2;
          if (!allow && i > 0) {
            const prev = list[i - 1];
            if (prev.t === 'sif' && !prev.else.length && prev.then.length > 0 && prev.then[prev.then.length - 1].t === 'goto') {
              const prevTarget = prev.then[prev.then.length - 1].id;
              const blockTail = block[block.length - 1];
              const nextLabel = end < list.length && list[end].t === 'label' ? list[end].id : -1;
              if ((blockTail.t === 'goto' && blockTail.id === prevTarget) || nextLabel === prevTarget) {
                allow = true;
              }
            }
          }
          if (allow) {
            const innerGotos = collectGotos(block, new Set());
            let conflict = false;
            for (const gid of innerGotos) if (inlinable.has(gid)) { conflict = true; break; }
            if (!conflict) {
              for (const gid of innerGotos) blockedTargets.add(gid);
              inlinable.set(n.id, block);
            }
          }
        }
      } else if (n.t === 'sif') {
        scan(n.then);
        scan(n.else);
      } else if (n.t === 'loop' || n.t === 'while') {
        scan(n.body);
      } else if (n.t === 'do') {
        scan(n.pre);
        scan(n.body);
      }
    }
  };

  scan(tree);
  if (inlinable.size === 0) return { list: tree, changed: false };

  const replaced = new Set();
  const splice = (list) => {
    const out = [];
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.t === 'goto' && inlinable.has(n.id) && !replaced.has(n.id)) {
        replaced.add(n.id);
        appendAll(out, cloneNodes(inlinable.get(n.id)));
        changed = true;
      } else if (n.t === 'sif') {
        const th = splice(n.then);
        const el = splice(n.else);
        if (th.changed || el.changed) { out.push({ ...n, then: th.list, else: el.list }); changed = true; }
        else out.push(n);
      } else if (n.t === 'loop' || n.t === 'while') {
        const b = splice(n.body);
        if (b.changed) { out.push({ ...n, body: b.list }); changed = true; }
        else out.push(n);
      } else if (n.t === 'do') {
        const pr = splice(n.pre);
        const b = splice(n.body);
        if (pr.changed || b.changed) { out.push({ ...n, pre: pr.list, body: b.list }); changed = true; }
        else out.push(n);
      } else {
        out.push(n);
      }
    }
    return { list: changed ? out : list, changed };
  };

  const res = splice(tree);
  return { list: res.list, changed: replaced.size > 0 };
}

/** Collects labels immediately followed by a simple `return` (optionally preceded by callee-saved epilogue restores). */
function collectReturnLabels(list, map) {
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.t === 'label' && i + 1 < list.length) {
      let k = i + 1;
      const prefix = [];
      let nonRestoreCount = 0;
      while (k < list.length && prefix.length < 8) {
        const cur = list[k];
        if (cur.t !== 'stmt' || (cur.rec.lits && cur.rec.lits.length > 0)) break;
        if (isReturnStmt(cur.rec.code)) break;
        if (CALLEE_RESTORE_RE.test(cur.rec.code) || (VOID_CAST_STMT_RE.test(cur.rec.code) && !hasSideEffectCond(cur.rec.code))) {
          prefix.push(cur);
          k++;
          continue;
        }
        const am = SIMPLE_ASSIGN_EXPR_RE.exec(cur.rec.code);
        if (am && nonRestoreCount === 0 && !hasSideEffectCond(am[2]) && !/[*[\]]|->/.test(am[2].replace(CAST_STRIP_RE, ''))) {
          prefix.push(cur);
          nonRestoreCount++;
          k++;
          continue;
        }
        break;
      }
      if (k < list.length) {
        const nxt = list[k];
        if (nxt.t === 'return') {
          map.set(n.id, [...prefix, nxt]);
        } else if (nxt.t === 'stmt' && isReturnStmt(nxt.rec.code) && nxt.rec.code.length <= 120 && (!nxt.rec.lits || nxt.rec.lits.length === 0)) {
          map.set(n.id, [...prefix, nxt]);
        }
      }
    } else if (n.t === 'sif') {
      collectReturnLabels(n.then, map);
      collectReturnLabels(n.else, map);
    } else if (n.t === 'loop' || n.t === 'while') {
      collectReturnLabels(n.body, map);
    } else if (n.t === 'do') {
      collectReturnLabels(n.pre, map);
      collectReturnLabels(n.body, map);
    }
  }
  return map;
}

function inlineReturnGotosTree(list, retMap) {
  let changed = false;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.t === 'goto') {
      const targets = retMap.get(n.id);
      if (targets) {
        for (let t = 0; t < targets.length; t++) {
          const cur = targets[t];
          out.push(cur.t === 'return' ? { t: 'return' } : { t: 'stmt', rec: { ...cur.rec } });
        }
        changed = true;
        continue;
      }
      out.push(n);
    } else if (n.t === 'sif') {
      const th = inlineReturnGotosTree(n.then, retMap);
      const el = inlineReturnGotosTree(n.else, retMap);
      if (th.changed || el.changed) {
        out.push({ ...n, then: th.list, else: el.list });
        changed = true;
      } else {
        out.push(n);
      }
    } else if (n.t === 'loop' || n.t === 'while') {
      const b = inlineReturnGotosTree(n.body, retMap);
      if (b.changed) { out.push({ ...n, body: b.list }); changed = true; }
      else out.push(n);
    } else if (n.t === 'do') {
      const pr = inlineReturnGotosTree(n.pre, retMap);
      const b = inlineReturnGotosTree(n.body, retMap);
      if (pr.changed || b.changed) { out.push({ ...n, pre: pr.list, body: b.list }); changed = true; }
      else out.push(n);
    } else {
      out.push(n);
    }
  }
  return { list: changed ? out : list, changed };
}

function tidy(list) {
  const out = [];
  let changed = false;
  for (let idx = 0; idx < list.length; idx++) {
    let n = list[idx];
    if (n.t === 'sif') {
      const th = tidy(n.then);
      const el = tidy(n.else);
      if (th.changed || el.changed) {
        changed = true;
        n = { ...n, then: th.list, else: el.list };
      }
      // Factor identical trailing statements out of `if (c) { ...; S; } else { ...; S; }`
      let commonTail = null;
      if (n.then.length > 0 && n.else.length > 0
          && !n.then.some((x) => x.t === 'stmt' && isSimpleDeclCode(x.rec.code))
          && !n.else.some((x) => x.t === 'stmt' && isSimpleDeclCode(x.rec.code))) {
        let tLen = n.then.length;
        let eLen = n.else.length;
        while (tLen > 0 && eLen > 0) {
          const a = n.then[tLen - 1];
          const b = n.else[eLen - 1];
          if (a.t !== 'stmt' || b.t !== 'stmt') break;
          if (a.rec.code !== b.rec.code || (a.rec.lits?.length) || (b.rec.lits?.length)) break;
          if (/[{}]/.test(a.rec.code) || BREAK_OR_CONT_RE.test(a.rec.code) || isLabelCode(a.rec.code)) break;
          if (isJumpCode(a.rec.code)) break;
          if (tLen >= 2 && n.then[tLen - 2].t === 'label') break;
          if (eLen >= 2 && n.else[eLen - 2].t === 'label') break;
          if (!commonTail) commonTail = [];
          commonTail.push(a);
          tLen--;
          eLen--;
        }
        if (commonTail) {
          commonTail.reverse();
          n = { ...n, then: n.then.slice(0, tLen), else: n.else.slice(0, eLen) };
          changed = true;
        }
      }
      if (!n.then.length && n.else.length) {
        n = { ...n, neg: !n.neg, then: n.else, else: [] };
        changed = true;
      }
      if (!n.then.length && !n.else.length) {
        if (!hasSideEffectCond(n.cond)) {
          if (commonTail) appendAll(out, commonTail);
          changed = true;
          continue;
        }
      }
      if (n.else.length && endsWithJump(n.then)) {
        out.push({ ...n, else: [] });
        appendAll(out, n.else);
        if (commonTail) appendAll(out, commonTail);
        changed = true;
        continue;
      }
      if (n.else.length && endsWithJump(n.else) && !endsWithJump(n.then)) {
        out.push({ ...n, neg: !n.neg, then: n.else, else: [] });
        appendAll(out, n.then);
        if (commonTail) appendAll(out, commonTail);
        changed = true;
        continue;
      }
      if (n.else.length >= 1 && n.else.length <= 2 && n.then.length === 1 && n.then[0].t === 'sif'
          && n.then[0].else.length > 0 && !listHasLabel(n.then) && !listHasLabel(n.else)
          && n.else.every((x) => x.t === 'stmt' || x.t === 'goto' || x.t === 'return' || x.t === 'break')) {
        n = { ...n, neg: !n.neg, then: n.else, else: n.then };
        changed = true;
      }
      out.push(n);
      if (commonTail) appendAll(out, commonTail);
      continue;
    }
    if (n.t === 'loop') {
      const innerTidy = tidy(n.body);
      if (innerTidy.changed) changed = true;
      let body = stripTrailingContinueTree(innerTidy.list);
      if (body.length !== innerTidy.list.length) changed = true;
      let preEnd = 0;
      while (preEnd < body.length && body[preEnd].t === 'label') preEnd++;
      const pre = preEnd > 0 ? body.slice(0, preEnd) : [];
      if (preEnd > 0) body = body.slice(preEnd);
      // A `while (1)` whose body has no loop-level `continue`, no non-trailing
      // loop-level `break`, and always exits at the end never loops.
      if (body.length && endsWithJump(body) && !hasLoopLevel(body, 'continue') && !hasLoopLevel(body, 'break', body.length - 1)) {
        appendAll(out, pre);
        const endLen = body[body.length - 1].t === 'break' ? body.length - 1 : body.length;
        for (let k = 0; k < endLen; k++) out.push(body[k]);
        changed = true;
        continue;
      }
      const head = body[0];
      if (head?.t === 'sif' && !head.else.length && head.then.length === 1 && head.then[0].t === 'break') {
        appendAll(out, pre);
        out.push({ t: 'while', rec: head.rec, cond: head.cond, neg: !head.neg, body: body.slice(1) });
        changed = true;
        continue;
      }
      if (head?.t === 'sif' && !head.else.length && head.then.length >= 1 && head.then.length <= 12
          && !listHasLabel(head.then)
          && !hasLoopLevel(head.then, 'break') && !hasLoopLevel(head.then, 'continue') && !listHasBareGroupLoopJump(head.then)
          && (head.then[head.then.length - 1].t === 'return' || (head.then[head.then.length - 1].t === 'stmt' && isReturnStmt(head.then[head.then.length - 1].rec.code)))
          && body.length > 1
          && !hasLoopLevel(body, 'break', body.length, 1) && !listHasBareGroupLoopJump(body, 1)) {
        appendAll(out, pre);
        out.push({ t: 'while', rec: head.rec, cond: head.cond, neg: !head.neg, body: body.slice(1) });
        appendAll(out, head.then);
        changed = true;
        continue;
      }
      const last = body[body.length - 1];
      if (last?.t === 'sif' && !last.else.length && last.then.length === 1 && last.then[0].t === 'break'
          && !hasLoopLevel(body, 'continue', body.length - 1)
          && body[body.length - 2]?.t !== 'label') {
        out.push({ t: 'do', rec: last.rec, cond: last.cond, neg: !last.neg, pre, body: body.slice(0, -1) });
        changed = true;
        continue;
      }
      if (last?.t === 'sif' && !last.else.length && last.then.length >= 1 && last.then.length <= 12
          && !listHasLabel(last.then)
          && !hasLoopLevel(last.then, 'break') && !hasLoopLevel(last.then, 'continue') && !listHasBareGroupLoopJump(last.then)
          && (last.then[last.then.length - 1].t === 'return' || (last.then[last.then.length - 1].t === 'stmt' && isReturnStmt(last.then[last.then.length - 1].rec.code)))
          && body.length > 1
          && !hasLoopLevel(body, 'continue', body.length - 1)
          && !hasLoopLevel(body, 'break', body.length - 1)
          && !listHasBareGroupLoopJump(body, 0, body.length - 1)
          && body[body.length - 2]?.t !== 'label') {
        out.push({ t: 'do', rec: last.rec, cond: last.cond, neg: !last.neg, pre, body: body.slice(0, -1) });
        appendAll(out, last.then);
        changed = true;
        continue;
      }
      out.push({ ...n, body: pre.length ? pre.concat(body) : body });
      continue;
    }
    if (n.t === 'while' || n.t === 'do') {
      const innerTidy = tidy(n.body);
      if (innerTidy.changed) changed = true;
      const body = stripTrailingContinueTree(innerTidy.list);
      if (body.length !== innerTidy.list.length) changed = true;
      out.push({ ...n, body });
      continue;
    }
    out.push(n);
  }

  // O(N) merge consecutive identical single-jump guards:
  // `if (c1) { goto L; } if (c2) { goto L; }` -> `if (c1 || c2) { goto L; }` (also break / identical return)
  if (out.length >= 2) {
    let merged = null;
    for (let i = 0; i < out.length; i++) {
      const a = out[i];
      if (a.t === 'sif' && !a.neg && !a.else.length && a.then.length === 1 && (!a.rec?.lits?.length)) {
        const aj = a.then[0];
        const isMergeJump = aj.t === 'goto' || aj.t === 'break' || aj.t === 'return'
          || (aj.t === 'stmt' && isReturnStmt(aj.rec.code) && (!aj.rec.lits?.length));
        if (isMergeJump) {
          let comb = a.cond;
          let k = i + 1;
          while (k < out.length) {
            const b = out[k];
            if (b.t !== 'sif' || b.neg || b.else.length || b.then.length !== 1 || (b.rec?.lits?.length)) break;
            if (hasSideEffectCond(b.cond) || COND_TERNARY_DISALLOW_RE.test(b.cond)) break;
            const bj = b.then[0];
            const same = (aj.t === 'goto' && bj.t === 'goto' && aj.id === bj.id)
              || (aj.t === 'break' && bj.t === 'break')
              || (aj.t === 'return' && bj.t === 'return')
              || (aj.t === 'stmt' && bj.t === 'stmt' && aj.rec.code === bj.rec.code && (!bj.rec.lits?.length));
            if (!same) break;
            const p1 = wrapCondForOp(comb, '||');
            const p2 = wrapCondForOp(b.cond, '||');
            if (p1.length + p2.length + 4 > 104) break;
            comb = `${p1} || ${p2}`;
            k++;
          }
          if (k > i + 1) {
            if (!merged) merged = out.slice(0, i);
            merged.push({ ...a, cond: comb });
            changed = true;
            i = k - 1;
            continue;
          }
        }
      }
      if (merged) merged.push(a);
    }
    if (merged) {
      out.length = 0;
      appendAll(out, merged);
    }
  }

  // O(N) early-exit inversion at list end:
  // `if (c) { <2+ jump-terminated nodes, no labels> } <single jump>` -> `if (!c) { <single jump> } <nodes>`
  if (out.length >= 2) {
    const a = out[out.length - 2];
    const b = out[out.length - 1];
    const bIsSingleJump = b.t === 'goto' || b.t === 'break' || b.t === 'return'
      || (b.t === 'stmt' && isReturnStmt(b.rec.code));
    if (bIsSingleJump && a.t === 'sif' && !a.else.length && a.then.length >= 2
        && endsWithJump(a.then) && !listHasLabel(a.then)) {
      out.length -= 2;
      out.push({ ...a, neg: !a.neg, then: [b], else: [] });
      appendAll(out, a.then);
      changed = true;
    }
  }

  // O(N) fold: `if (c) { ...; goto L; } <tail>; L:` -> `if (c) { ...; } else { <tail>; } L:`
  // and `if (c) { goto L; } <tail>; L:` -> `if (!c) { <tail>; } L:` when `<tail>` has no labels.
  const nOut = out.length;
  let hasFoldCandidate = false;
  for (let i = 0; i < nOut; i++) {
    const cur = out[i];
    if (cur.t === 'sif' && !cur.else.length && cur.then.length > 0 && cur.then[cur.then.length - 1].t === 'goto') {
      hasFoldCandidate = true;
      break;
    }
  }
  if (!hasFoldCandidate) return { list: changed ? out : list, changed };

  const labelPos = new Map();
  const labelPrefix = new Int32Array(nOut + 1);
  for (let i = 0; i < nOut; i++) {
    const cur = out[i];
    if (cur.t === 'label' && !labelPos.has(cur.id)) labelPos.set(cur.id, i);
    labelPrefix[i + 1] = labelPrefix[i] + (nodeHasLabel(cur) ? 1 : 0);
  }

  let folded = null;
  for (let i = 0; i < nOut; i++) {
    const cur = out[i];
    if (cur.t === 'sif' && !cur.else.length && cur.then.length > 0 && cur.then[cur.then.length - 1].t === 'goto') {
      const targetId = cur.then[cur.then.length - 1].id;
      const labelAt = labelPos.get(targetId);
      if (labelAt !== undefined && labelAt > i + 1 && labelPrefix[labelAt] === labelPrefix[i + 1]) {
        if (!folded) folded = out.slice(0, i);
        const tail = out.slice(i + 1, labelAt);
        if (cur.then.length === 1) {
          folded.push({ ...cur, neg: !cur.neg, then: tail, else: [] });
        } else {
          folded.push({ ...cur, then: cur.then.slice(0, -1), else: tail });
        }
        changed = true;
        i = labelAt - 1; // keep the label; dropLabels removes it if unused
        continue;
      }
      // Same-target merge: `if (c) { <A>; goto L; } <B>; goto L;` -> `if (c) { <A> } else { <B> } goto L;`
      let sameGotoAt = -1;
      for (let k = i + 1; k < nOut; k++) {
        if (labelPrefix[k + 1] !== labelPrefix[k]) break;
        if (out[k].t === 'goto') {
          if (out[k].id === targetId && k > i + 1) sameGotoAt = k;
          break;
        }
      }
      if (sameGotoAt > i + 1) {
        if (!folded) folded = out.slice(0, i);
        const tail = out.slice(i + 1, sameGotoAt);
        if (cur.then.length === 1) {
          folded.push({ ...cur, neg: !cur.neg, then: tail, else: [] });
        } else {
          folded.push({ ...cur, then: cur.then.slice(0, -1), else: tail });
        }
        folded.push(out[sameGotoAt]);
        changed = true;
        i = sameGotoAt;
        continue;
      }
    }
    if (folded) folded.push(cur);
  }
  return { list: folded ?? (changed ? out : list), changed };
}

function collectGotos(list, set) {
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.t === 'goto') set.add(n.id);
    else if (n.t === 'sif') { collectGotos(n.then, set); collectGotos(n.else, set); }
    else if (n.t === 'loop' || n.t === 'while') collectGotos(n.body, set);
    else if (n.t === 'do') { collectGotos(n.pre, set); collectGotos(n.body, set); }
  }
  return set;
}

function dropLabels(list, used) {
  let kept = null;
  let changed = false;
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    if (n.t === 'label' && !used.has(n.id)) {
      if (!kept) kept = list.slice(0, i);
      changed = true;
      continue;
    }
    if (n.t === 'sif') {
      const th = dropLabels(n.then, used);
      const el = dropLabels(n.else, used);
      if (th.changed || el.changed) {
        if (!kept) kept = list.slice(0, i);
        kept.push({ ...n, then: th.list, else: el.list });
        changed = true;
      } else if (kept) {
        kept.push(n);
      }
    } else if (n.t === 'loop' || n.t === 'while') {
      const b = dropLabels(n.body, used);
      if (b.changed) {
        if (!kept) kept = list.slice(0, i);
        kept.push({ ...n, body: b.list });
        changed = true;
      } else if (kept) {
        kept.push(n);
      }
    } else if (n.t === 'do') {
      const pr = dropLabels(n.pre, used);
      const b = dropLabels(n.body, used);
      if (pr.changed || b.changed) {
        if (!kept) kept = list.slice(0, i);
        kept.push({ ...n, pre: pr.list, body: b.list });
        changed = true;
      } else if (kept) {
        kept.push(n);
      }
    } else if (kept) {
      kept.push(n);
    }
  }
  const srcList = kept ?? list;
  // O(N) removal of `goto L;` right before stacked `L:` and trailing `goto L;` in `if/else` before `L:`
  const nextLabelSetAt = (arr, startIdx) => {
    let set = null;
    for (let j = startIdx; j < arr.length && arr[j].t === 'label'; j++) {
      if (!set) set = new Set();
      set.add(arr[j].id);
    }
    return set;
  };
  const stripTailGotoTo = (arm, labelSet) => {
    if (!arm || arm.length === 0) return null;
    const last = arm[arm.length - 1];
    if (last.t === 'goto' && labelSet.has(last.id)) {
      return arm.slice(0, -1);
    }
    return null;
  };
  const out = [];
  for (let i = 0; i < srcList.length; i++) {
    const cur = srcList[i];
    if (i + 1 < srcList.length && srcList[i + 1].t === 'label') {
      const nextLabels = nextLabelSetAt(srcList, i + 1);
      if (cur.t === 'goto' && nextLabels.has(cur.id)) {
        changed = true;
        continue;
      }
      if (cur.t === 'sif') {
        const nt = stripTailGotoTo(cur.then, nextLabels);
        const ne = stripTailGotoTo(cur.else, nextLabels);
        if (nt || ne) {
          out.push({ ...cur, then: nt ?? cur.then, else: ne ?? cur.else });
          changed = true;
          continue;
        }
      }
    }
    out.push(cur);
  }
  return { list: out, changed };
}

/* ── 6. back to records ────────────────────────────────────────────────── */

function toRecords(tree, base, { makeRec, negate, labelName, anchor, isFloat = null }) {
  const out = [];
  const condText = (n) => (n.neg ? negate(n.cond) : n.cond);
  const ref = (n) => n.rec ?? anchor;
  const emit = (list, ind) => {
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      // Fold `if (c) { a = x; } else { a = y; }` into `a = c ? x : y;` when short & pure
      if (n.t === 'sif' && n.then.length === 1 && n.else.length === 1
          && n.then[0].t === 'stmt' && n.else[0].t === 'stmt'
          && (!n.then[0].rec.lits?.length) && (!n.else[0].rec.lits?.length)) {
        const am1 = SIMPLE_ASSIGN_EXPR_RE.exec(n.then[0].rec.code);
        const am2 = am1 ? SIMPLE_ASSIGN_EXPR_RE.exec(n.else[0].rec.code) : null;
        if (am1 && am2 && am1[1] === am2[1]) {
          const cText = condText(n);
          const r = ref(n);
          if (canFoldAssignTernary(am1[1], cText, am1[2].trim(), am2[2].trim(), r.lits?.length ?? 0)) {
            out.push(makeRec(r.src, ind, formatAssignTernary(am1[1], cText, am1[2].trim(), am2[2].trim(), isFloat, negate), [], '', { kind: 'stmt' }));
            continue;
          }
        }
      }
      // Fold `if (c) { return a; } return b;` into `return c ? a : b;` when short & pure
      if (n.t === 'sif' && !n.else.length && n.then.length === 1 && n.then[0].t === 'stmt'
          && i + 1 < list.length && list[i + 1].t === 'stmt') {
        const m1 = SIMPLE_RET_EXPR_RE.exec(n.then[0].rec.code);
        const m2 = m1 ? SIMPLE_RET_EXPR_RE.exec(list[i + 1].rec.code) : null;
        if (m1 && m2 && (!n.then[0].rec.lits?.length) && (!list[i + 1].rec.lits?.length)) {
          const cText = condText(n);
          const r = ref(n);
          if (canFoldReturnTernary(cText, m1[1].trim(), m2[1].trim(), r.lits?.length ?? 0)) {
            out.push(makeRec(r.src, ind, formatReturnTernary(cText, m1[1].trim(), m2[1].trim(), isFloat, negate), [], '', { kind: 'stmt' }));
            i++;
            continue;
          }
        }
      }
      switch (n.t) {
        case 'stmt': out.push({ ...n.rec, indent: ind }); break;
        case 'group': {
          const d = ind - n.recs[0].indent;
          for (let j = 0; j < n.recs.length; j++) out.push({ ...n.recs[j], indent: n.recs[j].indent + d });
          break;
        }
        case 'label': out.push(makeRec(anchor.src, Math.max(0, base - 1), `${labelName(n.id)}:`, [], '', { kind: 'stmt', synthetic: true })); break;
        case 'goto': out.push(makeRec(anchor.src, ind, `goto ${labelName(n.id)};`, [], '', { kind: 'stmt', synthetic: true })); break;
        case 'break': out.push(makeRec(anchor.src, ind, 'break;', [], '', { kind: 'stmt', synthetic: true })); break;
        case 'continue': out.push(makeRec(anchor.src, ind, 'continue;', [], '', { kind: 'stmt', synthetic: true })); break;
        case 'return': out.push(makeRec(anchor.src, ind, 'return;', [], '', { kind: 'stmt', synthetic: true })); break;
        case 'sif': {
          const r = ref(n);
          // Safe nested-if merge: `if (a) { if (b) { body; } }` -> `if (a && b) { body; }` when no else and b is pure
          let curNode = n;
          let combinedCond = condText(n);
          while (!curNode.else.length && curNode.then.length === 1 && curNode.then[0].t === 'sif'
                 && !curNode.then[0].else.length && !r.lits?.length && !ref(curNode.then[0]).lits?.length) {
            const inner = curNode.then[0];
            const bCond = condText(inner);
            if (!bCond || hasSideEffectCond(bCond) || COND_TERNARY_DISALLOW_RE.test(bCond)) break;
            const p1 = wrapCondForOp(combinedCond, '&&');
            const p2 = wrapCondForOp(bCond, '&&');
            if (p1.length + p2.length + 4 > 104) break;
            combinedCond = `${p1} && ${p2}`;
            curNode = inner;
          }
          out.push(makeRec(r.src, ind, `if (${combinedCond}) {`, r.lits, r.cmt && !/^(?:\/\/|\/\*)\s*(?:block|entry)\b/.test(r.cmt) ? r.cmt : '', { kind: 'ctrl' }));
          emit(curNode.then, ind + 1);
          let tailElse = curNode.else;
          while (tailElse.length === 1 && tailElse[0].t === 'sif') {
            let elifNode = tailElse[0];
            const er = ref(elifNode);
            let elifCond = condText(elifNode);
            while (!elifNode.else.length && elifNode.then.length === 1 && elifNode.then[0].t === 'sif'
                   && !elifNode.then[0].else.length && !er.lits?.length && !ref(elifNode.then[0]).lits?.length) {
              const inner = elifNode.then[0];
              const bCond = condText(inner);
              if (!bCond || hasSideEffectCond(bCond) || COND_TERNARY_DISALLOW_RE.test(bCond)) break;
              const p1 = wrapCondForOp(elifCond, '&&');
              const p2 = wrapCondForOp(bCond, '&&');
              if (p1.length + p2.length + 4 > 104) break;
              elifCond = `${p1} && ${p2}`;
              elifNode = inner;
            }
            out.push(makeRec(er.src, ind, `} else if (${elifCond}) {`, er.lits, '', { kind: 'ctrl' }));
            emit(elifNode.then, ind + 1);
            tailElse = elifNode.else;
          }
          if (tailElse.length) {
            out.push(makeRec(r.src, ind, '} else {', r.lits, '', { kind: 'ctrl', synthetic: true }));
            emit(tailElse, ind + 1);
          }
          out.push(makeRec(r.src, ind, '}', r.lits, '', { kind: 'ctrl', synthetic: true }));
          break;
        }
        case 'loop': {
          const r = ref(n);
          out.push(makeRec(r.src, ind, 'while (1) {', [], '', { kind: 'ctrl', synthetic: true }));
          emit(n.body, ind + 1);
          out.push(makeRec(r.src, ind, '}', [], '', { kind: 'ctrl', synthetic: true }));
          break;
        }
        case 'while': {
          const r = ref(n);
          out.push(makeRec(r.src, ind, `while (${condText(n)}) {`, r.lits, '', { kind: 'ctrl' }));
          emit(n.body, ind + 1);
          out.push(makeRec(r.src, ind, '}', r.lits, '', { kind: 'ctrl', synthetic: true }));
          break;
        }
        case 'do': {
          const r = ref(n);
          emit(n.pre, ind);
          out.push(makeRec(r.src, ind, 'do {', [], '', { kind: 'ctrl', synthetic: true }));
          emit(n.body, ind + 1);
          out.push(makeRec(r.src, ind, `} while (${condText(n)});`, r.lits, '', { kind: 'ctrl' }));
          break;
        }
        default: bail();
      }
    }
  };
  emit(tree, base);
  return out;
}

/* ── entry point 1: state machine ──────────────────────────────────────── */

/**
 * Rewrites the state-machine dispatcher in `body` (function-body records at
 * `bodyIndent`) as structured code. Returns new records, or null when the body
 * has no dispatcher or its shape is not understood.
 */
export function structureStateMachine(body, bodyIndent, helpers = {}) {
  try {
    if (!Array.isArray(body) || body.length === 0) return null;
    const wasmRes = structureStateMachineWasm(body, bodyIndent, helpers);
    if (wasmRes != null) return wasmRes;
    const rawLive = [];
    for (let i = 0; i < body.length; i++) {
      const r = body[i];
      if (r && !r.blank && !r.removed) rawLive.push(r);
    }
    const live = normalizeStateMachineRecords(rawLive);
    let whileAt = -1;
    let whileBraced = true;
    let stateVar = null;
    let exitState = null;
    for (let i = 0; i < live.length; i++) {
      if (live[i].indent !== bodyIndent) continue;
      const code = live[i].code;
      if (code.charCodeAt(0) !== 119) continue; // 'w'
      const wm = WHILE_STATE_RE.exec(code) || WHILE_STATE_NOBRACE_RE.exec(code);
      if (wm && live[i + 1]?.indent === bodyIndent + 1) {
        const sw = SWITCH_STATE_RE.exec(live[i + 1].code);
        if (sw && sw[1] === wm[1]) {
          whileAt = i;
          whileBraced = code.endsWith('{');
          stateVar = wm[1];
          exitState = num(wm[2]);
          break;
        }
      }
      if ((WHILE_ONE_RE.test(code) || WHILE_ONE_NOBRACE_RE.test(code)) && live[i + 1]?.indent === bodyIndent + 1) {
        const sw = SWITCH_STATE_RE.exec(live[i + 1].code);
        if (sw) {
          whileAt = i;
          whileBraced = code.endsWith('{');
          stateVar = sw[1];
          exitState = null;
          break;
        }
      }
    }
    if (whileAt < 0 || !stateVar) return null;

    const sm = makeStateMatchers(stateVar);
    // exactly one dispatcher for this state variable
    let switchCount = 0;
    for (let i = 0; i < live.length; i++) {
      const c = live[i].code;
      if (c.charCodeAt(0) === 115 && c.includes(stateVar)) { // 's'
        const sw = SWITCH_STATE_RE.exec(c);
        if (sw && sw[1] === stateVar && ++switchCount > 1) return null;
      }
    }
    if (switchCount !== 1) return null;

    // find declaration + initial value (standalone, combined comma-decl, or split `decl;` + `state = init;`)
    const removedSetup = new Set();
    const rewrittenSetup = new Map();
    let init = null;
    let declAt = -1;
    for (let idx = 0; idx < whileAt; idx++) {
      const r = live[idx];
      if (r.indent === bodyIndent && r.code.includes(stateVar) && sm.declRe.test(r.code)) {
        declAt = idx;
        break;
      }
    }
    if (declAt >= 0) {
      init = num(sm.declRe.exec(live[declAt].code)[1]);
      removedSetup.add(live[declAt]._orig);
    } else {
      let combinedIdx = -1;
      let combinedInfo = null;
      for (let idx = 0; idx < whileAt; idx++) {
        const r = live[idx];
        if (r.indent === bodyIndent && r.code.includes(stateVar) && r.code.includes(',')) {
          const info = extractCombinedStateDecl(r.code, sm);
          if (info) { combinedIdx = idx; combinedInfo = info; break; }
        }
      }
      if (combinedIdx >= 0 && !combinedInfo.bare) {
        init = combinedInfo.init;
        rewrittenSetup.set(live[combinedIdx]._orig, combinedInfo.rewrittenCode);
      } else {
        let bareAt = combinedIdx;
        if (bareAt < 0) {
          for (let idx = 0; idx < whileAt; idx++) {
            const r = live[idx];
            if (r.indent === bodyIndent && r.code.includes(stateVar) && sm.bareDeclRe.test(r.code)) {
              bareAt = idx;
              break;
            }
          }
        }
        if (bareAt < 0) return null;
        let initAt = -1;
        for (let idx = bareAt + 1; idx < whileAt; idx++) {
          const r = live[idx];
          if (r.indent === bodyIndent && r.code.includes(stateVar) && sm.xferSetRe.test(r.code)) {
            initAt = idx;
            break;
          }
        }
        if (initAt < 0) return null;
        init = num(sm.xferSetRe.exec(live[initAt].code)[1]);
        if (combinedInfo) rewrittenSetup.set(live[bareAt]._orig, combinedInfo.rewrittenCode);
        else removedSetup.add(live[bareAt]._orig);
        removedSetup.add(live[initAt]._orig);
      }
    }
    for (let idx = 0; idx < whileAt; idx++) {
      const r = live[idx];
      if (!removedSetup.has(r._orig) && !rewrittenSetup.has(r._orig) && r.code.includes(stateVar) && sm.stateWordRe.test(r.code)) return null;
    }

    let k = whileAt + 2; // past `while (...) {` and `switch (state) {`
    const cases = [];
    const seenStates = new Set();
    let sawDefault = false;
    const caseLevel = bodyIndent + 1;
    while (k < live.length && live[k].indent === caseLevel && live[k].code !== '}') {
      const head = live[k];
      const isDefault = head.code.charCodeAt(0) === 100 && DEFAULT_RE.test(head.code); // 'd'
      if (isDefault) {
        if (live[k + 1]?.indent === caseLevel && live[k + 1].code === '}') {
          sawDefault = true;
          k++;
          continue;
        }
        if (live[k + 1]?.indent === caseLevel + 1 && BREAK_RE.test(live[k + 1].code)
            && (live[k + 2]?.indent === caseLevel)) {
          sawDefault = true;
          k += 2;
          continue;
        }
        const part = parseList(live, k + 1, caseLevel + 1, sm);
        k = part.k;
        const only = part.nodes;
        const lastDef = only.length > 0 ? only[only.length - 1] : null;
        if (only.length >= 1 && lastDef.t === 'xfer' && exitState != null && lastDef.to === exitState
            && only.slice(0, -1).every((n) => !n.hasXfer)) {
          sawDefault = true;
          continue;
        }
        if (only.length >= 1 && lastDef.t === 'stmt' && isReturnStmt(lastDef.rec.code)
            && only.every((n) => !n.hasXfer)) {
          sawDefault = true;
          continue;
        }
        return null;
      }
      // support stacked `case A: case B:` sharing one body
      const groupStates = [];
      while (k < live.length && live[k].indent === caseLevel) {
        const cm = live[k].code.charCodeAt(0) === 99 ? CASE_RE.exec(live[k].code) : null; // 'c'
        if (!cm) break;
        const st = num(cm[1]);
        if (seenStates.has(st)) return null;
        seenStates.add(st);
        groupStates.push(st);
        k++;
      }
      if (!groupStates.length) return null;
      const part = parseList(live, k, caseLevel + 1, sm);
      k = part.k;
      cases.push({ states: groupStates, nodes: part.nodes });
    }
    if (!sawDefault && !cases.length) return null;
    if (live[k]?.indent !== caseLevel || live[k].code !== '}') return null;
    k++;
    if (whileBraced) {
      if (live[k]?.indent !== bodyIndent || live[k].code !== '}') return null;
      k++;
    }
    const rest = live.slice(k);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i].code.includes(stateVar) && sm.stateWordRe.test(rest[i].code)) return null;
    }
    const exitPart = parseList(rest, 0, bodyIndent, sm);
    if (exitPart.k !== rest.length || exitPart.hasXfer) return null;
    if (!seenStates.has(init)) return null;

    const { blocks, caseBlock } = lowerAll(cases, exitPart.nodes, exitState);
    const initId = caseBlock.get(init).id;
    const wasmCfg = analyseCfgWasm(blocks, initId, hasSideEffectCond);
    let entry;
    let g;
    if (wasmCfg) {
      entry = wasmCfg.entry;
      g = wasmCfg.graph;
    } else {
      entry = threadJumps(blocks, initId);
      g = analyse(blocks, entry);
    }
    let tree = null;
    if (g.reducible) {
      try {
        tree = structure(blocks, entry, g, helpers.isVoid === true);
      } catch (e) {
        if (!(e instanceof Bail)) throw e;
        tree = null;
      }
    }
    tree = tree ? tidy(tree).list : gotoForm(blocks, entry, g, helpers.isVoid === true);
    let lastGotoCounts = null;
    for (let pass = 0; pass < 10; pass++) {
      const gotoCounts = countGotosTree(tree, new Map());
      const dropped = dropLabels(tree, gotoCounts);
      const tidied = tidy(dropped.list);
      const postCounts = (gotoCounts.size > 0 && (dropped.changed || tidied.changed)) ? countGotosTree(tidied.list, new Map()) : gotoCounts;
      lastGotoCounts = postCounts;
      const moved = postCounts.size > 0 ? moveSingleRefBlocksTree(tidied.list, postCounts) : { list: tidied.list, changed: false };
      const inlinedShort = (moved.changed || postCounts.size === 0)
        ? { list: moved.list, changed: false }
        : inlineShortSingleRefBlocksTree(moved.list, postCounts);
      tree = inlinedShort.list;
      if (!dropped.changed && !tidied.changed && !moved.changed && !inlinedShort.changed) break;
    }
    if (lastGotoCounts && lastGotoCounts.size > 0) {
      const retLabels = collectReturnLabels(tree, new Map());
      if (retLabels.size > 0) {
        const inlined = inlineReturnGotosTree(tree, retLabels);
        if (inlined.changed) {
          tree = inlined.list;
          for (let pass = 0; pass < 4; pass++) {
            const gotoCounts = countGotosTree(tree, new Map());
            const dropped = dropLabels(tree, gotoCounts);
            const tidied = tidy(dropped.list);
            const postCounts = (gotoCounts.size > 0 && (dropped.changed || tidied.changed)) ? countGotosTree(tidied.list, new Map()) : gotoCounts;
            const moved = postCounts.size > 0 ? moveSingleRefBlocksTree(tidied.list, postCounts) : { list: tidied.list, changed: false };
            tree = moved.list;
            if (!dropped.changed && !tidied.changed && !moved.changed) break;
          }
          tree = dropLabels(tree, collectGotos(tree, new Set())).list;
        }
      }
    }

    const names = new Map();
    const labelName = (id) => {
      let nm = names.get(id);
      if (nm === undefined) {
        nm = `LABEL_${names.size + 1}`;
        names.set(id, nm);
      }
      return nm;
    };
    const visit = (list) => {
      for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (n.t === 'label' || n.t === 'goto') labelName(n.id);
        else if (n.t === 'sif') { visit(n.then); visit(n.else); }
        else if (n.t === 'loop' || n.t === 'while') visit(n.body);
        else if (n.t === 'do') { visit(n.pre); visit(n.body); }
      }
    };
    visit(tree);

    const isFloat = collectFloatNames(live, helpers);
    const safeNegate = makeCachedNegate(isFloat, typeof helpers.negate === 'function' ? helpers.negate : null);
    const makeRec = typeof helpers.makeRec === 'function' ? helpers.makeRec : defaultMakeRec;
    const anchor = live[whileAt];
    const out = toRecords(tree, bodyIndent, { makeRec, negate: safeNegate, labelName, anchor, isFloat });

    const whileOrig = live[whileAt]._orig;
    const lead = [];
    for (let i = 0; i < body.length; i++) {
      const r = body[i];
      if (r === whileOrig) break;
      if (r.removed || removedSetup.has(r)) continue;
      if (rewrittenSetup.has(r)) {
        lead.push({ ...r, code: rewrittenSetup.get(r) });
        continue;
      }
      lead.push(r);
    }
    appendAll(lead, out);
    return lead;
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}

/* ── entry point 2: post-pass loop & control-flow simplification ───────── */

const BRACELESS_CTRL_RE = /^(?:(?:else\s+)?if\s*\(.*\)|else|while\s*\(.*\)|for\s*\(.*\))$/;
const LOOP_OPEN_RE = /^(?:while\s*\(.*\)|for\s*\(.*\)|do)\s*\{$/;

function isLabelCode(code) {
  if (!code || code.charCodeAt(code.length - 1) !== 58) return null; // ':'
  const m = LABEL_LINE_RE.exec(code);
  return m && m[1] !== 'default' ? m[1] : null;
}

function isSimpleDeclCode(code) {
  const len = code.length;
  if (len < 4 || code.charCodeAt(len - 1) !== 59) return false;
  const c0 = code.charCodeAt(0);
  // Fast reject: C decls start with a-z, A-Z, or '_' (never '*', '{', '}', '(', digits)
  if ((c0 < 97 || c0 > 122) && (c0 < 65 || c0 > 90) && c0 !== 95) return false;
  if (code.indexOf(' ') < 0) return false;
  return DECL_START_RE.test(code) && !/^(?:return|goto|break|continue)\b/.test(code);
}

function isJumpCode(code) {
  return isReturnStmt(code) || isNoreturnStmt(code) || BREAK_RE.test(code) || CONTINUE_RE.test(code) || GOTO_RE.test(code);
}

function findBlockClose(rs, openIdx) {
  const ind = rs[openIdx].indent;
  for (let k = openIdx + 1; k < rs.length; k++) {
    const r = rs[k];
    if (r.blank) continue;
    if (r.indent < ind) {
      if (isLabelCode(r.code)) continue;
      return -1;
    }
    if (r.indent === ind) {
      if (r.code.charCodeAt(0) === 125) return k; // '}'
      if (isLabelCode(r.code)) continue;
      return -1;
    }
  }
  return -1;
}

/** O(N): true if `bodySlice` contains a `continue;` belonging to the enclosing loop (not an inner loop). */
function hasLoopLevelContinue(rs, start, end) {
  const loopIndents = [];
  for (let k = start; k < end; k++) {
    const r = rs[k];
    if (r.blank) continue;
    const code = r.code;
    const ind = r.indent;
    while (loopIndents.length > 0 && ind <= loopIndents[loopIndents.length - 1]) {
      if (ind === loopIndents[loopIndents.length - 1] && code.charCodeAt(0) === 125) {
        loopIndents.pop();
        break;
      }
      if (isLabelCode(code)) break;
      loopIndents.pop();
    }
    if (code.charCodeAt(code.length - 1) === 123 && LOOP_OPEN_RE.test(code)) {
      loopIndents.push(ind);
      continue;
    }
    if (loopIndents.length === 0 && code.charCodeAt(0) === 99 && CONTINUE_RE.test(code)) { // 'c'
      return true;
    }
  }
  return false;
}

const LOOP_OR_SWITCH_OPEN_RE = /^(?:while\s*\(.*\)|for\s*\(.*\)|switch\s*\(.*\)|do)\s*\{$/;

/** O(N): true if `bodySlice` contains a `break;` belonging to the enclosing loop (not an inner loop/switch). */
function hasLoopLevelBreak(rs, start, end) {
  const blockIndents = [];
  for (let k = start; k < end; k++) {
    const r = rs[k];
    if (r.blank) continue;
    const code = r.code;
    const ind = r.indent;
    while (blockIndents.length > 0 && ind <= blockIndents[blockIndents.length - 1]) {
      if (ind === blockIndents[blockIndents.length - 1] && code.charCodeAt(0) === 125) {
        blockIndents.pop();
        break;
      }
      if (isLabelCode(code)) break;
      blockIndents.pop();
    }
    if (code.charCodeAt(code.length - 1) === 123 && LOOP_OR_SWITCH_OPEN_RE.test(code)) {
      blockIndents.push(ind);
      continue;
    }
    if (blockIndents.length === 0 && code.charCodeAt(0) === 98 && BREAK_RE.test(code)) { // 'b'
      return true;
    }
  }
  return false;
}

/** Matches `if (c) { <1..6 stmts ending with return> }` (no else, no decls, no labels) at `idx` with indent `ind`. */
function matchIfReturnBlock(rs, idx, ind) {
  const r = rs[idx];
  if (!r || r.blank || r.indent !== ind) return null;
  if (r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) return null;
  const cond = ifHead(r.code);
  if (cond == null) return null;
  const close = findBlockClose(rs, idx);
  if (close < 0 || rs[close].code !== '}') return null;
  const stmts = [];
  let nonRestore = 0;
  for (let k = idx + 1; k < close; k++) {
    const cur = rs[k];
    if (cur.blank) continue;
    if (cur.indent !== ind + 1) return null;
    if (isLabelCode(cur.code) || isSimpleDeclCode(cur.code) || /[{}]/.test(cur.code) || BREAK_OR_CONT_RE.test(cur.code) || /^(?:if|else|while|for|do|switch)\b/.test(cur.code)) return null;
    stmts.push(cur);
    if (!CALLEE_RESTORE_RE.test(cur.code)) nonRestore++;
    if (stmts.length > 12 || nonRestore > 4) return null;
  }
  if (stmts.length === 0 || !isReturnStmt(stmts[stmts.length - 1].code)) return null;
  return { cond, endIdx: close, stmts, lits: r.lits ?? [] };
}

function isPrecededByBracelessParent(rs, idx) {
  const ind = rs[idx].indent;
  for (let k = idx - 1; k >= 0; k--) {
    if (rs[k].blank) continue;
    return rs[k].indent === ind - 1 && BRACELESS_CTRL_RE.test(rs[k].code);
  }
  return false;
}

/** Matches `if (c) break;` (1-line, 2-line brace-less, or 3-line braced) at `idx` with indent `ind`. */
function matchIfBreak(rs, idx, ind) {
  const r = rs[idx];
  if (!r || r.blank || r.indent !== ind) return null;
  if (r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) return null;
  const open = r.code.indexOf('(');
  const close = matchParen(r.code, open);
  if (close < 0) return null;
  const cond = r.code.slice(open + 1, close).trim();
  const rest = r.code.slice(close + 1).trim();
  if (BREAK_RE.test(rest) || /^\{\s*break\s*;\s*\}$/.test(rest)) {
    const next = rs[idx + 1];
    if (next && !next.blank && next.indent === ind && /^(?:\}\s*)?else\b/.test(next.code)) return null;
    return { cond, endIdx: idx, lits: r.lits ?? [] };
  }
  if (rest === '') {
    if (rs[idx + 1] && !rs[idx + 1].blank && rs[idx + 1].indent === ind + 1 && BREAK_RE.test(rs[idx + 1].code)) {
      const after = rs[idx + 2];
      if (after && !after.blank && after.indent === ind && /^(?:\}\s*)?else\b/.test(after.code)) return null;
      return { cond, endIdx: idx + 1, lits: r.lits ?? [] };
    }
  }
  if (rest === '{') {
    if (rs[idx + 1] && !rs[idx + 1].blank && rs[idx + 1].indent === ind + 1 && BREAK_RE.test(rs[idx + 1].code)
        && rs[idx + 2] && !rs[idx + 2].blank && rs[idx + 2].indent === ind && rs[idx + 2].code === '}') {
      return { cond, endIdx: idx + 2, lits: r.lits ?? [] };
    }
  }
  return null;
}

/** Matches `if (c) goto L;` (1-line, 2-line brace-less, or 3-line braced) at `idx`. */
function matchIfGoto(rs, idx) {
  const r = rs[idx];
  if (!r || r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) return null;
  const ind = r.indent;
  const open = r.code.indexOf('(');
  const close = matchParen(r.code, open);
  if (close < 0) return null;
  const cond = r.code.slice(open + 1, close).trim();
  const rest = r.code.slice(close + 1).trim();
  let gm = GOTO_RE.exec(rest) || /^\{\s*goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;\s*\}$/.exec(rest);
  if (gm) {
    const next = rs[idx + 1];
    if (next && !next.blank && next.indent === ind && /^(?:\}\s*)?else\b/.test(next.code)) return null;
    return { cond, label: gm[1], endIdx: idx, lits: r.lits ?? [], rec: r };
  }
  if (rest === '') {
    let j = idx + 1;
    while (j < rs.length && rs[j].blank) j++;
    if (j < rs.length && rs[j].indent === ind + 1) {
      gm = GOTO_RE.exec(rs[j].code);
      if (gm) {
        let after = j + 1;
        while (after < rs.length && rs[after].blank) after++;
        if (after < rs.length && rs[after].indent === ind && /^(?:\}\s*)?else\b/.test(rs[after].code)) return null;
        return { cond, label: gm[1], endIdx: j, lits: r.lits ?? [], rec: r };
      }
    }
  }
  if (rest === '{') {
    let j = idx + 1;
    while (j < rs.length && rs[j].blank) j++;
    if (j < rs.length && rs[j].indent === ind + 1) {
      let k = j + 1;
      while (k < rs.length && rs[k].blank) k++;
      if (k < rs.length && rs[k].indent === ind && rs[k].code === '}') {
        gm = GOTO_RE.exec(rs[j].code);
        if (gm) return { cond, label: gm[1], endIdx: k, lits: r.lits ?? [], rec: r };
      }
    }
  }
  return null;
}

/** Parses a simple loop step statement and returns `{ varName, expr }` or null. */
function parseSimpleStep(code) {
  if (!code.endsWith(';') || /[{}]/.test(code) || code.includes('__hexlit')) return null;
  if (/^(?:return|goto|break|continue|if|while|for|do|switch|case|default)\b/.test(code)) return null;
  if (code.slice(0, -1).includes(';')) return null;
  const body = code.slice(0, -1).trim();
  if (body.length > 56 || hasSideEffectCond(body)) return null;
  let m = /^(?:\+\+|--)([A-Za-z_][A-Za-z0-9_]*)$/.exec(body);
  if (m) return { varName: m[1], expr: body };
  m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+\+|--)$/.exec(body);
  if (m) return { varName: m[1], expr: body };
  m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\+=|-=|\*=|<<=|>>=)\s*(.+)$/.exec(body);
  if (m && !/[*[\]]|->/.test(m[2])) return { varName: m[1], expr: body };
  m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(body);
  if (m && !m[2].startsWith('=') && identsOf(m[2]).includes(m[1]) && !/[!=<>]=|[[\]]|->|\?/.test(m[2])) {
    // Reject pointer dereference `*p` (allow arithmetic multiply `a * 2`)
    const stripped = m[2].replace(CAST_STRIP_RE, '');
    if (/(?:^|[(,=+\-*/&|^!~]\s*)\*/.test(stripped)) return null;
    return { varName: m[1], expr: body };
  }
  return null;
}

/** Parses a simple scalar assignment `v = rhs;` (not a declaration, no calls/derefs). */
function parseSimpleInit(code) {
  if (!code.endsWith(';') || /[{}]/.test(code) || code.includes('__hexlit')) return null;
  if (isSimpleDeclCode(code) || /^(?:return|goto|break|continue|if|while|for|do|switch)\b/.test(code)) return null;
  if (code.slice(0, -1).includes(';')) return null;
  const body = code.slice(0, -1).trim();
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(body);
  if (!m) return null;
  if (m[2].startsWith('=')) return null; // `==`
  return { varName: m[1], rhs: m[2].trim(), expr: body };
}

function isPureScalarAssign(init) {
  if (!init) return false;
  return !/[*()[\]]|->|\+\+|--/.test(init.rhs.replace(CAST_STRIP_RE, ''));
}

/** Pass 1: strip redundant trailing `continue;` inside loops. */
function passStripTrailingContinue(rs) {
  let changed = false;
  const drop = new Set();
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(r.code.length - 1) !== 123 || !LOOP_OPEN_RE.test(r.code)) continue;
    const close = findBlockClose(rs, i);
    if (close < 0) continue;
    const ind = r.indent;
    let last = close - 1;
    while (last > i && rs[last].blank) last--;
    if (last > i && rs[last].indent === ind + 1 && CONTINUE_RE.test(rs[last].code)) {
      let prev = last - 1;
      while (prev > i && rs[prev].blank) prev--;
      if (prev >= i && !isLabelCode(rs[prev].code)) {
        drop.add(last);
        changed = true;
      }
    }
  }
  return changed ? rs.filter((_, idx) => !drop.has(idx)) : null;
}

/** Pass 1b: remove empty `else {}`, invert `if (c) {} else { ... }`, and drop pure empty `if (c) {}`. */
function passCleanEmptyBranches(rs, ctx) {
  let out = null;
  let changed = false;
  const drop = new Set();
  const ensureOut = () => {
    if (!out) out = rs.map((r) => ({ ...r }));
    return out;
  };
  for (let i = 0; i < rs.length; i++) {
    const cur = out ?? rs;
    if (drop.has(i) || cur[i].blank || cur[i].code.charCodeAt(0) !== 105) continue;
    const cond = ifHead(cur[i].code);
    if (cond == null || !/^if\b/.test(cur[i].code)) continue;
    const close = findBlockClose(cur, i);
    if (close < 0) continue;
    let thenHasStmt = false;
    for (let k = i + 1; k < close; k++) {
      if (!drop.has(k) && !cur[k].blank) { thenHasStmt = true; break; }
    }
    if (cur[close].code === '}') {
      if (!thenHasStmt && !hasSideEffectCond(cond) && !isPrecededByBracelessParent(cur, i)) {
        ensureOut();
        for (let k = i; k <= close; k++) drop.add(k);
        changed = true;
      }
      continue;
    }
    if (/^\}\s*else\s*\{$/.test(cur[close].code)) {
      const elseClose = findBlockClose(cur, close);
      if (elseClose < 0 || cur[elseClose].code !== '}') continue;
      let elseHasStmt = false;
      for (let k = close + 1; k < elseClose; k++) {
        if (!drop.has(k) && !cur[k].blank) { elseHasStmt = true; break; }
      }
      if (!elseHasStmt) {
        const dst = ensureOut();
        if (!thenHasStmt && !hasSideEffectCond(cond) && !isPrecededByBracelessParent(dst, i)) {
          for (let k = i; k <= elseClose; k++) drop.add(k);
        } else {
          dst[close].code = '}';
          for (let k = close + 1; k <= elseClose; k++) drop.add(k);
        }
        changed = true;
        continue;
      }
      if (!thenHasStmt) {
        const dst = ensureOut();
        dst[i].code = `if (${ctx.negate(cond)}) {`;
        for (let k = i + 1; k <= close; k++) drop.add(k);
        changed = true;
      }
      continue;
    }
    if (!thenHasStmt && /^\}\s*else\s+if\b/.test(cur[close].code) && !hasSideEffectCond(cond)
        && (!cur[i].lits || cur[i].lits.length === 0) && (!cur[close].lits || cur[close].lits.length === 0)) {
      const cond2 = ifHead(cur[close].code);
      if (cond2 != null) {
        const elifClose = findBlockClose(cur, close);
        if (elifClose > close && cur[elifClose].code === '}') {
          const dst = ensureOut();
          const n1 = ctx.negate(cond);
          const p1 = wrapCondForOp(n1, '&&');
          const p2 = wrapCondForOp(cond2, '&&');
          dst[i].code = `if (${p1} && ${p2}) {`;
          for (let k = i + 1; k <= close; k++) drop.add(k);
          changed = true;
        }
      }
    }
  }
  return changed ? out.filter((_, idx) => !drop.has(idx)) : null;
}

/** Pass 1c: remove redundant trailing `return;` at the end of a `void` function. */
function passStripTrailingVoidReturn(rs, ctx) {
  if (!ctx.isVoid) return null;
  let minInd = Infinity;
  for (let i = 0; i < rs.length; i++) {
    if (!rs[i].blank && !isLabelCode(rs[i].code) && rs[i].indent < minInd) minInd = rs[i].indent;
  }
  let last = rs.length - 1;
  while (last >= 0 && rs[last].blank) last--;
  if (last < 0 || rs[last].indent !== minInd || rs[last].code !== 'return;') return null;
  let prev = last - 1;
  while (prev >= 0 && rs[prev].blank) prev--;
  if (prev >= 0 && (isLabelCode(rs[prev].code) || BRACELESS_CTRL_RE.test(rs[prev].code))) return null;
  return rs.slice(0, last).concat(rs.slice(last + 1));
}

/* ── O0 ARM64 flag-compare & load/step helpers ─────────────────────────── */

const O0_FLAG_SUB_RE = /^\{ (uint32_t|uint64_t) __ca = (.+?), __cb = (.+?); \1 __cr = __ca - __cb; __hex_nzcv = ([^;]+);(?: ([A-Za-z_][A-Za-z0-9_]*) = __cr;)? \}$/;
const O0_FLAG_TST_RE = /^\{ (uint32_t|uint64_t) __tr = (.+?); __hex_nzcv = ([^;]+);(?: ([A-Za-z_][A-Za-z0-9_]*) = __tr;)? \}$/;
const O0_FLAG_CONDS = [
  [/^\(\(\(__hex_nzcv & 4u?\) == 0u?\) && \(\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)\)\)$|^\(\(__hex_nzcv & 4u?\) == 0u?\) && \(\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)\)$/, 'gt'],
  [/^\(\(\(__hex_nzcv & 4u?\) != 0u?\) \|\| \(\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)\)\)$|^\(\(__hex_nzcv & 4u?\) != 0u?\) \|\| \(\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)\)$/, 'le'],
  [/^\(\(\(__hex_nzcv & 2u?\) != 0u?\) && \(\(__hex_nzcv & 4u?\) == 0u?\)\)$|^\(\(__hex_nzcv & 2u?\) != 0u?\) && \(\(__hex_nzcv & 4u?\) == 0u?\)$/, 'hi'],
  [/^\(\(\(__hex_nzcv & 2u?\) == 0u?\) \|\| \(\(__hex_nzcv & 4u?\) != 0u?\)\)$|^\(\(__hex_nzcv & 2u?\) == 0u?\) \|\| \(\(__hex_nzcv & 4u?\) != 0u?\)$/, 'ls'],
  [/^\(\(\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)\)\)$|^\(\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)\)$|^\(\(__hex_nzcv >> 3u?\) & 1u?\) == \(__hex_nzcv & 1u?\)$/, 'ge'],
  [/^\(\(\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)\)\)$|^\(\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)\)$|^\(\(__hex_nzcv >> 3u?\) & 1u?\) != \(__hex_nzcv & 1u?\)$/, 'lt'],
  [/^\(\(__hex_nzcv & 4u?\) != 0u?\)$|^\(__hex_nzcv & 4u?\) != 0u?$/, 'eq'],
  [/^\(\(__hex_nzcv & 4u?\) == 0u?\)$|^\(__hex_nzcv & 4u?\) == 0u?$/, 'ne'],
  [/^\(\(__hex_nzcv & 2u?\) != 0u?\)$|^\(__hex_nzcv & 2u?\) != 0u?$/, 'hs'],
  [/^\(\(__hex_nzcv & 2u?\) == 0u?\)$|^\(__hex_nzcv & 2u?\) == 0u?$/, 'lo'],
  [/^\(\(__hex_nzcv & 8u?\) != 0u?\)$|^\(__hex_nzcv & 8u?\) != 0u?$/, 'mi'],
  [/^\(\(__hex_nzcv & 8u?\) == 0u?\)$|^\(__hex_nzcv & 8u?\) == 0u?$/, 'pl'],
];
const O0_INV_CC = {
  eq: 'ne', ne: 'eq', hs: 'lo', lo: 'hs', hi: 'ls', ls: 'hi',
  ge: 'lt', lt: 'ge', gt: 'le', le: 'gt', mi: 'pl', pl: 'mi',
};
const O0_CC_TO_EXPR = {
  gt: '((__hex_nzcv & 4u) == 0u) && (((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))',
  le: '((__hex_nzcv & 4u) != 0u) || (((__hex_nzcv >> 3u) & 1u) != (__hex_nzcv & 1u))',
  hi: '((__hex_nzcv & 2u) != 0u) && ((__hex_nzcv & 4u) == 0u)',
  ls: '((__hex_nzcv & 2u) == 0u) || ((__hex_nzcv & 4u) != 0u)',
  ge: '(((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))',
  lt: '(((__hex_nzcv >> 3u) & 1u) != (__hex_nzcv & 1u))',
  eq: '(__hex_nzcv & 4u) != 0u',
  ne: '(__hex_nzcv & 4u) == 0u',
  hs: '(__hex_nzcv & 2u) != 0u',
  lo: '(__hex_nzcv & 2u) == 0u',
  mi: '(__hex_nzcv & 8u) != 0u',
  pl: '(__hex_nzcv & 8u) == 0u',
};

function negateO0FlagCond(cond) {
  let c = stripOuterParens(cond);
  let flipped = false;
  if (c.startsWith('!')) {
    const rest = c.slice(1).trim();
    if (rest.startsWith('(') && rest.endsWith(')') && matchParen(rest, 0) === rest.length - 1) {
      c = stripOuterParens(rest);
      flipped = true;
    }
  }
  for (let i = 0; i < O0_FLAG_CONDS.length; i++) {
    if (O0_FLAG_CONDS[i][0].test(c)) {
      const cc = flipped ? O0_FLAG_CONDS[i][1] : O0_INV_CC[O0_FLAG_CONDS[i][1]];
      return cc ? O0_CC_TO_EXPR[cc] : null;
    }
  }
  return null;
}
const O0_STACK_SLOT_RE = /^\*\((uint32_t|int32_t|uint64|uint64_t|int64_t|int|unsigned int)\s*\*\)\s*(?:\(\(uintptr_t\)\((sp|x29)\)\s*([+-])\s*(0[xX][0-9A-Fa-f]+|\d+)\)|\(uintptr_t\)(sp|x29))$/;
const O0_SIMPLE_LOAD_RHS_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*|-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|\*\((?:uint32_t|int32_t|uint64|uint64_t|int64_t|int|unsigned int)\s*\*\)\s*(?:\(\(uintptr_t\)\((?:sp|x29)\)\s*[+-]\s*(?:0[xX][0-9A-Fa-f]+|\d+)\)|\(uintptr_t\)(?:sp|x29)))$/;

function o0Paren(e) {
  const t = e.trim();
  if (/^[A-Za-z_][A-Za-z0-9_]*$|^-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(t)) return t;
  if (t.startsWith('(') && t.endsWith(')') && matchParen(t, 0) === t.length - 1) return t;
  return `(${t})`;
}

function decodeO0FlagSubCond(prodCode, ifCond) {
  const sub = O0_FLAG_SUB_RE.exec(prodCode);
  if (!sub || /__cin/.test(sub[4]) || !sub[4].includes('__ca >= __cb')) return null;
  let c = stripOuterParens(ifCond);
  let flipped = false;
  if (c.startsWith('!')) {
    const rest = c.slice(1).trim();
    if (rest.startsWith('(') && rest.endsWith(')') && matchParen(rest, 0) === rest.length - 1) {
      c = stripOuterParens(rest);
      flipped = true;
    }
  }
  let cc = null;
  for (let i = 0; i < O0_FLAG_CONDS.length; i++) {
    if (O0_FLAG_CONDS[i][0].test(c)) { cc = O0_FLAG_CONDS[i][1]; break; }
  }
  if (!cc) return null;
  if (flipped) cc = O0_INV_CC[cc];
  if (!cc) return null;
  const w = sub[1] === 'uint32_t' ? 32 : 64;
  const s = w === 32 ? 'int32_t' : 'int64_t';
  const u = w === 32 ? 'uint32_t' : 'uint64_t';
  const aRaw = stripCastAndParens(sub[2]);
  const bRaw = stripCastAndParens(sub[3]);
  const sa = `(${s})${o0Paren(aRaw)}`;
  const sb = `(${s})${o0Paren(bRaw)}`;
  const ua = w === 32 ? `(${u})${o0Paren(aRaw)}` : o0Paren(aRaw);
  const ub = w === 32 ? `(${u})${o0Paren(bRaw)}` : o0Paren(bRaw);
  const cmp = {
    eq: `${ua} == ${ub}`, ne: `${ua} != ${ub}`, hs: `${ua} >= ${ub}`, lo: `${ua} < ${ub}`,
    hi: `${ua} > ${ub}`, ls: `${ua} <= ${ub}`, ge: `${sa} >= ${sb}`, lt: `${sa} < ${sb}`,
    gt: `${sa} > ${sb}`, le: `${sa} <= ${sb}`,
  }[cc];
  if (!cmp) return null;
  return { cmp, dest: sub[5] ?? null };
}

function substRegsInExpr(expr, regMap) {
  if (regMap.size === 0) return expr;
  return expr.replace(/(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])/g, (m) => {
    const rep = regMap.get(m);
    if (rep === undefined) return m;
    return /^[A-Za-z_][A-Za-z0-9_]*$|^-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(rep) ? rep : `(${rep})`;
  });
}

function isRegDeadFrom(rs, startIdx, targetInd, regName, minBodyInd, depth = 0, loopClose = -1) {
  if (depth > 2) return false;
  let scanned = 0;
  for (let k = startIdx; k < rs.length && scanned < 48; k++) {
    const r = rs[k];
    if (r.blank) continue;
    if (r.indent < targetInd) {
      if (k === loopClose) return true;
      if (r.code === '}' && r.indent < minBodyInd) return true;
      // Stepping out of a `}`: handle if/else and enclosing while/for loops
      if (r.code === '}' && targetInd > minBodyInd) {
        let open = k - 1;
        while (open >= 0 && (rs[open].blank || rs[open].indent > r.indent)) open--;
        if (open >= 0 && rs[open].indent === r.indent) {
          const oc = rs[open].code;
          if (/^(?:\}\s*else\s+)?if\s*\(|^\}\s*else\s*\{$|^else\s*\{$/.test(oc)) {
            return isRegDeadFrom(rs, k + 1, r.indent, regName, minBodyInd, depth + 1, loopClose);
          }
          if (depth < 2 && /^(?:while|for)\s*\(/.test(oc) && oc.endsWith('{') && !identsOf(oc).includes(regName)) {
            return isRegDeadFrom(rs, open + 1, r.indent + 1, regName, minBodyInd, depth + 1, k)
              && isRegDeadFrom(rs, k + 1, r.indent, regName, minBodyInd, depth + 1, loopClose);
          }
        }
      }
      return false;
    }
    if (r.indent > targetInd) return false;
    scanned++;
    const code = r.code;
    if (WHILE_ONE_RE.test(code)) {
      return isRegDeadFrom(rs, k + 1, targetInd + 1, regName, minBodyInd, depth + 1, loopClose);
    }
    if (code.charCodeAt(0) === 105 && /^if\s*\(/.test(code) && code.endsWith('{')) {
      if (depth < 2 && !identsOf(code).includes(regName)) {
        const blkClose = findBlockClose(rs, k);
        if (blkClose > k && rs[blkClose].code === '}'
            && isRegDeadFrom(rs, k + 1, targetInd + 1, regName, minBodyInd, depth + 1, loopClose)
            && isRegDeadFrom(rs, blkClose + 1, targetInd, regName, minBodyInd, depth + 1, loopClose)) {
          return true;
        }
        if (blkClose > k && /^\}\s*else\s*\{$/.test(rs[blkClose].code)) {
          const elseClose = findBlockClose(rs, blkClose);
          if (elseClose > blkClose && rs[elseClose].code === '}'
              && isRegDeadFrom(rs, k + 1, targetInd + 1, regName, minBodyInd, depth + 1, loopClose)
              && isRegDeadFrom(rs, blkClose + 1, targetInd + 1, regName, minBodyInd, depth + 1, loopClose)) {
            return true;
          }
        }
      }
      return false;
    }
    if ((code.charCodeAt(0) === 119 || code.charCodeAt(0) === 102) && /^(?:while|for)\s*\(/.test(code) && code.endsWith('{')) {
      if (depth < 2 && !identsOf(code).includes(regName)) {
        const blkClose = findBlockClose(rs, k);
        if (blkClose > k && rs[blkClose].code === '}'
            && isRegDeadFrom(rs, k + 1, targetInd + 1, regName, minBodyInd, depth + 1, blkClose)
            && isRegDeadFrom(rs, blkClose + 1, targetInd, regName, minBodyInd, depth + 1, loopClose)) {
          return true;
        }
      }
      return false;
    }
    if (isLabelCode(code) || /^(?:if|else|while|for|do|switch|goto|break|continue|case|default)\b/.test(code)) {
      return false;
    }
    if (isReturnStmt(code)) {
      return !identsOf(code).includes(regName);
    }
    if (regName === '__hex_nzcv') {
      const sub = O0_FLAG_SUB_RE.exec(code);
      if (sub && !/__cin/.test(sub[4])) return true;
      const tst = O0_FLAG_TST_RE.exec(code);
      if (tst && !/__cin/.test(tst[3])) return true;
      if (code.includes('__hex_nzcv')) return false;
      continue;
    }
    if (code.charCodeAt(0) === 123) { // '{' single-line flag block
      const sub = O0_FLAG_SUB_RE.exec(code);
      if (sub) {
        if (identsOf(sub[2]).includes(regName) || identsOf(sub[3]).includes(regName)) return false;
        if (sub[5] === regName) return true;
        continue;
      }
      const tst = O0_FLAG_TST_RE.exec(code);
      if (tst) {
        if (identsOf(tst[2]).includes(regName)) return false;
        if (tst[4] === regName) return true;
        continue;
      }
      if (identsOf(code).includes(regName)) return false;
      continue;
    }
    const am = SIMPLE_ASSIGN_EXPR_RE.exec(code);
    if (am && am[1] === regName) {
      return !identsOf(am[2]).includes(regName);
    }
    if (identsOf(code).includes(regName)) return false;
  }
  return startIdx >= rs.length || (scanned < 48 && rs.slice(startIdx).every((r) => r.blank));
}

function isEpilogueRestoreBeforeReturn(rs, idx, end) {
  const r = rs[idx];
  if (!CALLEE_RESTORE_RE.test(r.code)) return false;
  const ind = r.indent;
  for (let k = idx + 1; k < end && k <= idx + 5; k++) {
    if (rs[k].blank) continue;
    if (rs[k].indent !== ind) return false;
    if (isReturnStmt(rs[k].code)) return true;
    if (!CALLEE_RESTORE_RE.test(rs[k].code)) return false;
  }
  return false;
}

const BASE_MOD_RE_CACHE = new Map();
function isBaseModifiedInRange(rs, start, end, baseName) {
  let re = BASE_MOD_RE_CACHE.get(baseName);
  if (!re) {
    re = new RegExp(`\\b${escapeRe(baseName)}\\s*(?:[-+*/%&|^]?=(?!=)|\\+\\+|--)`);
    if (BASE_MOD_RE_CACHE.size < 64) BASE_MOD_RE_CACHE.set(baseName, re);
  }
  for (let k = start; k < end; k++) {
    if (!rs[k].blank && re.test(rs[k].code) && !isEpilogueRestoreBeforeReturn(rs, k, end)) return true;
  }
  return false;
}

function parseO0SlotAssign(code) {
  if (!code.endsWith(';') || /[{}]/.test(code) || code.includes('__hexlit')) return null;
  if (isSimpleDeclCode(code) || /^(?:return|goto|break|continue|if|while|for|do|switch)\b/.test(code)) return null;
  if (code.slice(0, -1).includes(';')) return null;
  const body = code.slice(0, -1).trim();
  const eqIdx = body.indexOf('=');
  if (eqIdx < 1 || body[eqIdx + 1] === '=' || /[!=<>+\-*/%&|^]/.test(body[eqIdx - 1])) return null;
  const lhs = body.slice(0, eqIdx).trim();
  const rhs = body.slice(eqIdx + 1).trim();
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs)) {
    return { slot: lhs, isStack: false, base: null, offset: null, slotType: null, rhs, expr: body };
  }
  const sm = O0_STACK_SLOT_RE.exec(lhs);
  if (sm) {
    const base = sm[2] ?? sm[5];
    const offVal = sm[4] ? (sm[3] === '-' ? -Number(sm[4]) : Number(sm[4])) : 0;
    return { slot: lhs, isStack: true, base, offset: offVal, slotType: sm[1], rhs, expr: body };
  }
  return null;
}

const O0_DEREF_LOAD_RHS_RE = /^\*\((?:u?int(?:8|16|32|64)(?:_t)?|int|unsigned int|char|unsigned char|short|unsigned short|_BYTE|_WORD|_DWORD|_QWORD)\s*\*\)\s*\(/;

function parseO0LoadHead(rs, start, limit, ind) {
  const regMap = new Map();
  const writtenRegs = new Set();
  const stackBases = new Set();
  let cur = start;
  let flagProd = null;
  let loads = 0;
  while (cur < limit && loads < 3) {
    if (rs[cur].blank) { cur++; continue; }
    if (rs[cur].indent !== ind) return null;
    const c = rs[cur].code;
    if (c.charCodeAt(0) === 105 && /^if\s*\(/.test(c)) break;
    if (c.charCodeAt(0) === 123 && O0_FLAG_SUB_RE.test(c)) {
      flagProd = { idx: cur, code: c };
      cur++;
      while (cur < limit && rs[cur].blank) cur++;
      break;
    }
    const am = SIMPLE_ASSIGN_EXPR_RE.exec(c);
    if (!am || (rs[cur].lits && rs[cur].lits.length > 0)) return null;
    const reg = am[1];
    const rhs = am[2].trim();
    if (O0_SIMPLE_LOAD_RHS_RE.test(rhs) && !regMap.has(reg)) {
      for (const id of identsOf(rhs)) if (writtenRegs.has(id)) return null;
      const sm = O0_STACK_SLOT_RE.exec(rhs);
      if (sm) stackBases.add(sm[2] ?? sm[5]);
      regMap.set(reg, rhs);
      writtenRegs.add(reg);
      loads++;
      cur++;
      continue;
    }
    if (O0_DEREF_LOAD_RHS_RE.test(rhs) && rhs.length <= 96 && !hasSideEffectCond(rhs) && !/[{}?;]/.test(rhs)) {
      const resolved = substRegsInExpr(rhs, regMap);
      if (resolved.length > 120) return null;
      const ids = identsOf(resolved);
      for (let j = 0; j < ids.length; j++) {
        if (ids[j] === 'sp' || ids[j] === 'x29') stackBases.add(ids[j]);
      }
      regMap.set(reg, resolved);
      writtenRegs.add(reg);
      loads++;
      cur++;
      continue;
    }
    return null;
  }
  if (loads === 0 && !flagProd) return null;
  if (cur >= limit || rs[cur].indent !== ind || !/^if\s*\(/.test(rs[cur].code)) return null;
  return { ifIdx: cur, regMap, writtenRegs, stackBases, flagProd };
}

/** Pass 2: `while (1) { if (c) break; ... }` -> `while (!c)` and tail break -> `do ... while (!c)`. */
function passSimplifyWhileOne(rs, ctx) {
  let out = rs;
  let cloned = false;
  const ensureOut = () => {
    if (!cloned) { out = rs.map((r) => ({ ...r })); cloned = true; }
    return out;
  };
  let changed = false;
  const drop = new Set();
  for (let i = 0; i < out.length; i++) {
    if (drop.has(i) || out[i].blank || out[i].code.charCodeAt(0) !== 119 || !WHILE_ONE_RE.test(out[i].code)) continue;
    const ind = out[i].indent;
    const close = findBlockClose(out, i);
    if (close < 0 || out[close].code !== '}') continue;
    // Head break: `while (1) { if (c) break; body; }` -> `while (!c) { body; }`
    let first = i + 1;
    while (first < close && out[first].blank) first++;
    const head = matchIfBreak(out, first, ind + 1);
    if (head) {
      ensureOut();
      out[i].code = `while (${ctx.negate(head.cond)}) {`;
      out[i].lits = [...head.lits];
      for (let k = first; k <= head.endIdx; k++) drop.add(k);
      changed = true;
      continue;
    }
    // O0 load/flag head break or head return:
    // `while (1) { x8 = slot; [x9 = bound;] [{ __hex_nzcv = ...; }] if (c) { break; | ... return ...; } body; }`
    const o0Head = parseO0LoadHead(out, first, close, ind + 1);
    if (o0Head) {
      const o0Break = matchIfBreak(out, o0Head.ifIdx, ind + 1);
      const o0Ret = (!o0Break && !isPrecededByBracelessParent(out, i)) ? matchIfReturnBlock(out, o0Head.ifIdx, ind + 1) : null;
      const hit = o0Break ?? o0Ret;
      if (hit && hit.lits.length === 0 && hit.endIdx + 1 < close) {
        let hasBody = false;
        for (let k = hit.endIdx + 1; k < close; k++) if (!out[k].blank) { hasBody = true; break; }
        const canHoistRet = !o0Ret || !hasLoopLevelBreak(out, hit.endIdx + 1, close);
        let basesSafe = true;
        for (const b of o0Head.stackBases) {
          if (isBaseModifiedInRange(out, i + 1, close, b)) { basesSafe = false; break; }
        }
        if (hasBody && canHoistRet && basesSafe) {
          let rawCond = hit.cond;
          const deadCheckRegs = new Set(o0Head.writtenRegs);
          let condOk = true;
          if (o0Head.flagProd) {
            const dec = decodeO0FlagSubCond(o0Head.flagProd.code, rawCond);
            if (!dec) { condOk = false; }
            else {
              rawCond = dec.cmp;
              deadCheckRegs.add('__hex_nzcv');
              if (dec.dest) deadCheckRegs.add(dec.dest);
            }
          } else if (rawCond.includes('__hex_nzcv')) {
            condOk = false;
          }
          if (condOk) {
            const substCond = substRegsInExpr(rawCond, o0Head.regMap);
            // Verify every eliminated register/flag is dead on both continuation (after `if`) and exit paths
            let allDead = true;
            const useLoopClose = o0Head.stackBases.size === 0 ? close : -1;
            for (const reg of deadCheckRegs) {
              if (o0Ret) {
                if (!isRegDeadFrom(o0Ret.stmts, 0, ind + 1, reg, ctx.minInd)) { allDead = false; break; }
                if (!isRegDeadFrom(out, hit.endIdx + 1, ind + 1, reg, ctx.minInd, 0, useLoopClose)) { allDead = false; break; }
              } else {
                if (!isRegDeadFrom(out, close + 1, ind, reg, ctx.minInd)) { allDead = false; break; }
                if (!isRegDeadFrom(out, hit.endIdx + 1, ind + 1, reg, ctx.minInd, 0, useLoopClose)) { allDead = false; break; }
              }
            }
            if (allDead) {
              const whileCond = ctx.negate(substCond);
              if (o0Break) {
                ensureOut();
                out[i].code = `while (${whileCond}) {`;
                out[i].lits = [];
                for (let k = first; k <= o0Break.endIdx; k++) drop.add(k);
                changed = true;
                continue;
              }
              const next = [];
              for (let k = 0; k < i; k++) next.push(out[k]);
              next.push({ ...out[i], code: `while (${whileCond}) {`, lits: [] });
              for (let k = o0Ret.endIdx + 1; k <= close; k++) next.push(out[k]);
              for (let s = 0; s < o0Ret.stmts.length; s++) {
                next.push({ ...o0Ret.stmts[s], indent: ind });
              }
              for (let k = close + 1; k < out.length; k++) next.push(out[k]);
              return next;
            }
          }
        }
      }
    }
    // Tail break: `while (1) { body; if (c) break; }` -> `do { body; } while (!c);`
    let last = close - 1;
    while (last > i && out[last].blank) last--;
    let tailStart = -1;
    let tail = null;
    for (const cand of [last, last - 1, last - 2]) {
      if (cand <= i) continue;
      const m = matchIfBreak(out, cand, ind + 1);
      if (m && m.endIdx === last) { tailStart = cand; tail = m; break; }
    }
    if (tail && tailStart > i + 1) {
      let hasBody = false;
      for (let k = i + 1; k < tailStart; k++) if (!out[k].blank) { hasBody = true; break; }
      if (!hasBody) continue;
      let prev = tailStart - 1;
      while (prev > i && out[prev].blank) prev--;
      if (prev > i && isLabelCode(out[prev].code)) continue;
      if (hasLoopLevelContinue(out, i + 1, tailStart)) continue;
      ensureOut();
      out[i].code = 'do {';
      out[i].lits = [];
      out[close].code = `} while (${ctx.negate(tail.cond)});`;
      out[close].lits = [...tail.lits];
      for (let k = tailStart; k <= tail.endIdx; k++) drop.add(k);
      changed = true;
      continue;
    }
    // Tail return: `while (1) { body; if (c) { ...; return ...; } }` -> `do { body; } while (!c); ...; return ...;`
    if (!isPrecededByBracelessParent(out, i) && out[last].indent === ind + 1 && out[last].code === '}') {
      let ifStart = last - 1;
      while (ifStart > i && (out[ifStart].blank || out[ifStart].indent > ind + 1)) ifStart--;
      const tailRet = ifStart > i + 1 ? matchIfReturnBlock(out, ifStart, ind + 1) : null;
      if (tailRet && tailRet.endIdx === last) {
        let hasBody = false;
        for (let k = i + 1; k < ifStart; k++) if (!out[k].blank) { hasBody = true; break; }
        let prev = ifStart - 1;
        while (prev > i && out[prev].blank) prev--;
        if (hasBody && !(prev > i && isLabelCode(out[prev].code))
            && !hasLoopLevelContinue(out, i + 1, ifStart)
            && !hasLoopLevelBreak(out, i + 1, ifStart)) {
          const next = [];
          for (let k = 0; k < i; k++) next.push(out[k]);
          next.push({ ...out[i], code: 'do {', lits: [] });
          for (let k = i + 1; k < ifStart; k++) next.push(out[k]);
          next.push({ ...out[close], code: `} while (${ctx.negate(tailRet.cond)});`, lits: [...tailRet.lits] });
          for (let s = 0; s < tailRet.stmts.length; s++) {
            next.push({ ...tailRet.stmts[s], indent: ind });
          }
          for (let k = close + 1; k < out.length; k++) next.push(out[k]);
          return next;
        }
      }
    }
    // Head return: `while (1) { if (c) { ...; return ...; } body; }` -> `while (!c) { body; } ...; return ...;`
    if (!isPrecededByBracelessParent(out, i)) {
      const headRet = matchIfReturnBlock(out, first, ind + 1);
      if (headRet && headRet.endIdx + 1 < close) {
        let hasBody = false;
        for (let k = headRet.endIdx + 1; k < close; k++) if (!out[k].blank) { hasBody = true; break; }
        if (hasBody && !hasLoopLevelBreak(out, headRet.endIdx + 1, close)) {
          const next = [];
          for (let k = 0; k < i; k++) next.push(out[k]);
          next.push({ ...out[i], code: `while (${ctx.negate(headRet.cond)}) {`, lits: [...headRet.lits] });
          for (let k = headRet.endIdx + 1; k <= close; k++) next.push(out[k]);
          for (let s = 0; s < headRet.stmts.length; s++) {
            next.push({ ...headRet.stmts[s], indent: ind });
          }
          for (let k = close + 1; k < out.length; k++) next.push(out[k]);
          return next;
        }
      }
      // Mid-head return: `while (1) { <1..5 setup stmts>; if (c) { ...; return ...; } body; }`
      // -> `while (1) { <setup>; if (c) { break; } body; } ...; return ...;`
      // Only when NO loop-level `break;` exists anywhere in the loop body (so `break;` is the sole exit).
      let setupCount = 0;
      let midIdx = first;
      while (midIdx < close && setupCount < 5) {
        if (out[midIdx].blank) { midIdx++; continue; }
        if (out[midIdx].indent !== ind + 1) { midIdx = -1; break; }
        const mc = out[midIdx].code;
        if (mc.charCodeAt(0) === 105 && /^if\s*\(/.test(mc)) break;
        if (isLabelCode(mc) || isSimpleDeclCode(mc) || isJumpCode(mc) || BREAK_OR_CONT_RE.test(mc)
            || /^(?:if|else|while|for|do|switch)\b/.test(mc)) { midIdx = -1; break; }
        // Allow straight-line statements or single-line flag-compute `{ ... }` blocks
        if (mc.endsWith('{') || mc === '}') { midIdx = -1; break; }
        setupCount++;
        midIdx++;
      }
      if (setupCount > 0 && midIdx > first && midIdx < close) {
        let hasFlagSetup = false;
        for (let k = first; k < midIdx; k++) {
          if (!out[k].blank && out[k].code.includes('__hex_nzcv')) { hasFlagSetup = true; break; }
        }
        const midRet = hasFlagSetup ? matchIfReturnBlock(out, midIdx, ind + 1) : null;
        if (midRet && midRet.endIdx + 1 < close) {
          let hasBody = false;
          for (let k = midRet.endIdx + 1; k < close; k++) if (!out[k].blank) { hasBody = true; break; }
          if (hasBody && !hasLoopLevelBreak(out, i + 1, close)) {
            const next = [];
            for (let k = 0; k <= midIdx; k++) next.push(out[k]);
            next.push(ctx.makeRec(out[midIdx].src, ind + 2, 'break;', [], '', { kind: 'stmt', synthetic: true }));
            next.push(out[midRet.endIdx]);
            for (let k = midRet.endIdx + 1; k <= close; k++) next.push(out[k]);
            for (let s = 0; s < midRet.stmts.length; s++) {
              next.push({ ...midRet.stmts[s], indent: ind });
            }
            for (let k = close + 1; k < out.length; k++) next.push(out[k]);
            return next;
          }
        }
      }
    }
  }
  return changed ? out.filter((_, idx) => !drop.has(idx)) : null;
}

const DECL_WIDTH_RE = /^(?:const\s+|volatile\s+|static\s+|register\s+)?(unsigned\s+__int(?:32|64)|__int(?:32|64)|unsigned\s+(?:long\s+long|int)|signed\s+(?:long\s+long|int)|u?int(?:32|64)_t|u?int(?:32|64)|int|unsigned)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

function typeBits(t) {
  if (/64|long\s+long/.test(t)) return 64;
  return 32;
}

const SIMPLIFY_STEP_STATIC_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\((?:unsigned\s+|signed\s+)?(u?int(?:32|64)(?:_t)?|int|unsigned|__int(?:32|64))\)\s*)?\(?\s*([A-Za-z_][A-Za-z0-9_]*)\s*([+-])\s*(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*\s*\)?$/;

function simplifyStepExpr(varName, expr, varBits) {
  const m = SIMPLIFY_STEP_STATIC_RE.exec(expr);
  if (!m || m[1] !== varName || m[3] !== varName) return expr;
  const castType = m[2];
  const op = m[4];
  const imm = m[5];
  if (castType) {
    const declBits = varBits.get(varName);
    if (!declBits || declBits !== typeBits(castType)) return expr;
  }
  if (imm === '1' || imm === '0x1' || imm === '0X1') {
    return op === '+' ? `++${varName}` : `--${varName}`;
  }
  return `${varName} ${op}= ${imm}`;
}

/** Builds per-identifier non-decl occurrence counts, address-taken set, and declared integer bit-widths in O(N). */
function buildIdentStats(rs, sig = null) {
  const counts = new Map();
  const addrTaken = new Set();
  const varBits = new Map();
  if (sig?.params instanceof Map) {
    for (const [pn, pt] of sig.params) {
      if (typeof pt === 'string' && !pt.includes('*') && /(?:int|long|unsigned|signed)/.test(pt)) {
        varBits.set(pn, typeBits(pt));
      }
    }
  }
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank) continue;
    const code = r.code;
    if (code.includes('&')) {
      for (const m of code.matchAll(/(?<!&)&(?!&)[\s(]*([A-Za-z_][A-Za-z0-9_]*)\b/g)) addrTaken.add(m[1]);
    }
    const dm = DECL_WIDTH_RE.exec(code);
    if (dm && !code.includes('*')) varBits.set(dm[2], typeBits(dm[1]));
    if (isSimpleDeclCode(code) && !code.includes('=')) continue;
    const ids = identsOf(code);
    for (let j = 0; j < ids.length; j++) {
      counts.set(ids[j], (counts.get(ids[j]) ?? 0) + 1);
    }
  }
  return { counts, addrTaken, varBits };
}

/** Pass 3: `init; while (cond) { body; step; }` -> `for (init; cond; step) { body; }`. */
function passWhileToFor(rs, ctx = null) {
  let out = rs;
  let cloned = false;
  const ensureOut = () => {
    if (!cloned) { out = rs.map((r) => ({ ...r })); cloned = true; }
    return out;
  };
  let changed = false;
  const drop = new Set();
  let identStats = null;
  const getStats = () => {
    if (!identStats) identStats = ctx?.getIdentStats ? ctx.getIdentStats(out) : buildIdentStats(out, ctx?.sig);
    return identStats;
  };

  for (let i = 0; i < out.length; i++) {
    if (drop.has(i) || out[i].blank || out[i].code.charCodeAt(0) !== 119) continue;
    const wm = /^while\s*\(/.exec(out[i].code);
    if (!wm) continue;
    const open = wm[0].length - 1;
    const closeParen = matchParen(out[i].code, open);
    if (closeParen < 0 || out[i].code.slice(closeParen + 1).trim() !== '{') continue;
    const cond = out[i].code.slice(open + 1, closeParen).trim();
    if (!cond || /^(?:1|true)$/.test(cond)) continue;
    const ind = out[i].indent;
    const close = findBlockClose(out, i);
    if (close < 0 || out[close].code !== '}') continue;

    let stepIdx = close - 1;
    while (stepIdx > i && out[stepIdx].blank) stepIdx--;
    if (stepIdx <= i || out[stepIdx].indent !== ind + 1) continue;

    const condIdents = identsOf(cond);
    let step = parseSimpleStep(out[stepIdx].code);
    let extraDropIdx = -1;

    // Also recognize SSA phi-copy tail: `tmp = (cast)(v + 1); ...; v = tmp;`
    if (!step) {
      const phiCopy = parseSimpleInit(out[stepIdx].code);
      if (phiCopy && condIdents.includes(phiCopy.varName) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(phiCopy.rhs) && phiCopy.rhs !== phiCopy.varName) {
        const tmpName = phiCopy.rhs;
        const vName = phiCopy.varName;
        const stats = getStats();
        // tmp must only appear in `tmp = <step>;` and `v = tmp;` (count === 2) and never address-taken
        if (stats.counts.get(tmpName) === 2 && !stats.addrTaken.has(tmpName)) {
          let beforeCopy = stepIdx - 1;
          while (beforeCopy > i && out[beforeCopy].blank) beforeCopy--;
          if (!(beforeCopy > i && isLabelCode(out[beforeCopy].code))) {
            let foundTmpIdx = -1;
            let foundStep = null;
            let stepsBack = 0;
            for (let k = stepIdx - 1; k > i && stepsBack < 4; k--) {
              if (out[k].blank) continue;
              if (out[k].indent !== ind + 1) break;
              if (isLabelCode(out[k].code)) break;
              const cand = parseSimpleInit(out[k].code);
              if (!cand) break;
              if (cand.varName === tmpName) {
                let beforeTmp = k - 1;
                while (beforeTmp > i && out[beforeTmp].blank) beforeTmp--;
                if (beforeTmp > i && isLabelCode(out[beforeTmp].code)) break;
                const synthetic = parseSimpleStep(`${vName} = ${cand.rhs};`);
                if (synthetic) {
                  foundTmpIdx = k;
                  foundStep = synthetic;
                }
                break;
              }
              // Intervening statement must be a pure copy/assign not touching vName or tmpName
              if (!isPureScalarAssign(cand) || cand.varName === vName || identsOf(cand.rhs).includes(tmpName)) break;
              stepsBack++;
            }
            if (foundStep && foundTmpIdx > i) {
              step = foundStep;
              extraDropIdx = foundTmpIdx;
            }
          }
        }
      }
    }

    let stepDropIndices = [stepIdx];
    let stepStartIdx = stepIdx;
    let stepIsStack = false;
    let stepSlot = step ? step.varName : null;
    let stepCleanOverride = null;

    // Recognize O0 3-line load-modify-store step:
    //   reg = slot;
    //   reg = (cast)?(reg (+|-) imm);
    //   slot = (cast)?reg;
    if (!step) {
      let storeA = parseO0SlotAssign(out[stepIdx].code);
      if (storeA && storeA.isStack) {
        for (let k = i + 1; k < stepIdx - 2; k++) {
          if (!out[k].blank && (out[k].code.includes('__hex_nzcv') || /^x(?:[0-9]|1[0-8])\s*=/.test(out[k].code))) {
            storeA = null;
            break;
          }
        }
      }
      if (storeA && (!out[stepIdx].lits || out[stepIdx].lits.length === 0)) {
        const regName = stripCastAndParens(storeA.rhs);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(regName) && regName !== storeA.slot && !condIdents.includes(regName)) {
          let modIdx = stepIdx - 1;
          while (modIdx > i && out[modIdx].blank) modIdx--;
          let loadIdx = modIdx - 1;
          while (loadIdx > i && out[loadIdx].blank) loadIdx--;
          if (loadIdx > i && out[modIdx].indent === ind + 1 && out[loadIdx].indent === ind + 1
              && (!out[modIdx].lits?.length) && (!out[loadIdx].lits?.length)) {
            const loadA = parseSimpleInit(out[loadIdx].code);
            if (loadA && loadA.varName === regName && loadA.rhs === storeA.slot) {
              const modStep = parseSimpleStep(out[modIdx].code);
              if (modStep && modStep.varName === regName) {
                const slotInCond = storeA.isStack ? cond.includes(storeA.slot) : condIdents.includes(storeA.slot);
                const baseOk = !storeA.isStack || !isBaseModifiedInRange(out, i + 1, close, storeA.base);
                const regDead = ctx && isRegDeadFrom(out, close + 1, ind, regName, ctx.minInd)
                  && isRegDeadFrom(out, i + 1, ind + 1, regName, ctx.minInd, 0, close);
                if (slotInCond && baseOk && regDead) {
                  // Format clean step expression for `storeA.slot` without per-loop RegExp allocation
                  const mAdd = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\((?:unsigned\s+|signed\s+)?(u?int(?:32|64)(?:_t)?|int|unsigned|__int(?:32|64))\)\s*)?\(?\s*([A-Za-z_][A-Za-z0-9_]*)\s*([+-])\s*(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*\s*\)?$/.exec(modStep.expr);
                  let formatted = null;
                  if (mAdd && mAdd[1] === regName && mAdd[3] === regName) {
                    const stats = getStats();
                    const modBits = mAdd[2] ? typeBits(mAdd[2]) : 0;
                    const slotBits = storeA.isStack ? typeBits(storeA.slotType) : (stats.varBits.get(storeA.slot) ?? 0);
                    if (!(modBits === 32 && slotBits === 64)) {
                      const op = mAdd[4];
                      const imm = mAdd[5];
                      if (imm === '1' || imm === '0x1' || imm === '0X1') {
                        formatted = op === '+' ? `++${storeA.slot}` : `--${storeA.slot}`;
                      } else {
                        formatted = `${storeA.slot} ${op}= ${imm}`;
                      }
                    }
                  }
                  if (formatted) {
                    step = { varName: storeA.slot, expr: formatted };
                    stepSlot = storeA.slot;
                    stepIsStack = storeA.isStack;
                    stepCleanOverride = formatted;
                    stepStartIdx = loadIdx;
                    stepDropIndices = [loadIdx, modIdx, stepIdx];
                  }
                }
              }
            }
          }
        }
      }
    }

    if (!step) continue;
    if (!stepIsStack && !condIdents.includes(step.varName)) continue;

    // Must not be preceded by a label (moving `step` would leave a label before `}`)
    let beforeStep = stepStartIdx - 1;
    while (beforeStep > i && out[beforeStep].blank) beforeStep--;
    if (beforeStep > i && isLabelCode(out[beforeStep].code)) continue;

    // Strictly verify NO loop-level `continue;` exists in the body before `step`
    if (hasLoopLevelContinue(out, i + 1, stepStartIdx)) continue;

    // Look for matching `init` (`slot = expr;`, or 2-line O0 `reg = imm; slot = (cast)reg;`) before `while`
    let initIdx = -1;
    let initExtraIdx = -1;
    let initExpr = '';
    const intervening = [];
    for (let k = i - 1; k >= 0 && intervening.length <= 3; k--) {
      if (drop.has(k) || out[k].blank) continue;
      if (out[k].indent !== ind) break;
      if (isLabelCode(out[k].code)) break;
      const cand = parseO0SlotAssign(out[k].code);
      if (!cand) break;
      if (cand.slot === stepSlot) {
        if (isPrecededByBracelessParent(out, k)) break;
        const canHoist = intervening.every((other) => other.slot !== cand.slot
          && !other.rhs.includes(cand.slot)
          && !cand.rhs.includes(other.slot));
        const stackDisjoint = !cand.isStack || intervening.every((other) => !other.isStack || (other.base === cand.base && other.offset !== null && cand.offset !== null && Math.abs(other.offset - cand.offset) >= 8));
        if (canHoist && stackDisjoint && (intervening.length === 0 || isPureScalarAssign({ rhs: cand.rhs }))) {
          const rhsReg = stripCastAndParens(cand.rhs);
          // Check 2-line O0 init: `reg = imm; slot = (cast)reg;`
          if (intervening.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rhsReg) && rhsReg !== cand.slot) {
            let pk = k - 1;
            while (pk >= 0 && (drop.has(pk) || out[pk].blank)) pk--;
            if (pk >= 0 && out[pk].indent === ind && !isPrecededByBracelessParent(out, pk)) {
              const pInit = parseSimpleInit(out[pk].code);
              if (pInit && pInit.varName === rhsReg && /^-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(pInit.rhs)
                  && ctx && isRegDeadFrom(out, close + 1, ind, rhsReg, ctx.minInd)
                  && isRegDeadFrom(out, i + 1, ind + 1, rhsReg, ctx.minInd, 0, close)) {
                initIdx = k;
                initExtraIdx = pk;
                initExpr = `${cand.slot} = ${pInit.rhs}`;
                break;
              }
            }
          }
          if (!(stepCleanOverride && O0_SCRATCH_REG_RE.test(rhsReg))) {
            initIdx = k;
            initExpr = cand.expr;
          }
        }
        break;
      }
      if (!isPureScalarAssign({ rhs: cand.rhs })) break;
      if (cand.isStack && (!stepIsStack || cand.offset === null)) break;
      intervening.push(cand);
    }

    // Require either an `init` OR at least one body statement besides `step`
    let hasOtherBody = false;
    for (let k = i + 1; k < stepStartIdx; k++) {
      if (k !== extraDropIdx && !out[k].blank) { hasOtherBody = true; break; }
    }
    if (initIdx < 0 && !hasOtherBody) continue;

    const cleanStep = stepCleanOverride ?? simplifyStepExpr(step.varName, step.expr, getStats().varBits);
    ensureOut();
    out[i].code = `for (${initExpr}; ${cond}; ${cleanStep}) {`;
    if (initIdx >= 0) drop.add(initIdx);
    if (initExtraIdx >= 0) drop.add(initExtraIdx);
    for (let d = 0; d < stepDropIndices.length; d++) drop.add(stepDropIndices[d]);
    if (extraDropIdx >= 0) drop.add(extraDropIdx);
    changed = true;
  }
  return changed ? out.filter((_, idx) => !drop.has(idx)) : null;
}

function stripCastAndParens(expr) {
  let s = stripOuterParens(expr);
  for (let k = 0; k < 4; k++) {
    const next = stripOuterParens(s.replace(/^\((?:unsigned\s+|signed\s+)?(?:u?int(?:8|16|32|64)(?:_t)?|int|unsigned|char|short|long|__int(?:8|16|32|64)|_BYTE|_WORD|_DWORD|_QWORD)\)\s*/, ''));
    if (next === s) break;
    s = next;
  }
  return s;
}

function parseConstBigInt(expr) {
  const s = stripCastAndParens(expr).replace(/[uUlL]+$/, '');
  if (!/^-?(?:0[xX][0-9A-Fa-f]+|\d+)$/.test(s)) return null;
  try { return BigInt(s); } catch { return null; }
}

function evalSafeIntCmp(a, op, b) {
  if (op === '!=') return a !== b;
  if (op === '==') return a === b;
  // Require both operands in non-negative 31-bit range so signed/unsigned casts agree
  if (a < 0n || a > 0x7FFFFFFFn || b < 0n || b > 0x7FFFFFFFn) return false;
  if (op === '<') return a < b;
  if (op === '<=') return a <= b;
  if (op === '>') return a > b;
  if (op === '>=') return a >= b;
  return false;
}

function doCondStaticallyTrue(varName, initVal, cond, isFloat) {
  if (initVal === null || couldBeFloatExpr(cond, isFloat)) return false;
  const s = stripOuterParens(cond);
  const cmp = findTopComparison(s);
  if (!cmp) return false;
  const lhs = stripCastAndParens(s.slice(0, cmp.k));
  const rhs = stripCastAndParens(s.slice(cmp.k + cmp.op.length));
  if (lhs === varName) {
    const c2 = parseConstBigInt(rhs);
    if (c2 !== null) return evalSafeIntCmp(initVal, cmp.op, c2);
  } else if (rhs === varName) {
    const c1 = parseConstBigInt(lhs);
    if (c1 !== null) return evalSafeIntCmp(c1, cmp.op, initVal);
  }
  return false;
}

function splitTopLogicalAnd(expr) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr.charCodeAt(i);
    if (c === 40 || c === 91) depth++;
    else if (c === 41 || c === 93) depth--;
    else if (depth === 0 && c === 38 && expr.charCodeAt(i + 1) === 38) {
      parts.push(expr.slice(start, i).trim());
      i++;
      start = i + 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

function guardProvesDoCond(liveGuard, varName, initVal, initRhs, cond, isFloat) {
  if (!liveGuard || couldBeFloatExpr(cond, isFloat) || couldBeFloatExpr(liveGuard, isFloat)) return false;
  const gs = stripOuterParens(liveGuard);
  if (gs.includes('&&')) {
    const parts = splitTopLogicalAnd(gs);
    if (parts.length > 1) {
      for (let p = 0; p < parts.length; p++) {
        const res = guardProvesDoCond(parts[p], varName, initVal, initRhs, cond, isFloat);
        if (res) return res;
      }
      return false;
    }
  }
  const cs = stripOuterParens(cond);
  if (cs === gs) return true;
  const cCmp = findTopComparison(cs);
  const gCmp = findTopComparison(gs);
  if (!cCmp || !gCmp) return false;
  const cL = stripCastAndParens(cs.slice(0, cCmp.k));
  const cR = stripCastAndParens(cs.slice(cCmp.k + cCmp.op.length));
  const gL = stripCastAndParens(gs.slice(0, gCmp.k));
  const gR = stripCastAndParens(gs.slice(gCmp.k + gCmp.op.length));

  // Case 1: init is a non-negative 31-bit constant, cond is `var < bound` / `var != bound` / `bound > var` / `bound != var`,
  // and guard proves `bound > initVal` / `bound >= initVal + 1` (or `bound != initVal` when cond uses `!=`).
  if (initVal !== null && initVal >= 0n && initVal <= 0x7FFFFFFFn) {
    let bound = null;
    if (cL === varName && (cCmp.op === '<' || cCmp.op === '!=')) bound = cR;
    else if (cR === varName && (cCmp.op === '>' || cCmp.op === '!=')) bound = cL;
    if (bound && /^[A-Za-z_][A-Za-z0-9_]*$/.test(bound)) {
      const checkBoundPositive = (op, imm) => {
        if (op === '>' && imm >= initVal) return true;
        if (op === '>=' && imm >= initVal + 1n) return true;
        if (cCmp.op === '!=' && op === '!=' && imm === initVal) return true;
        return false;
      };
      if (gL === bound) {
        const imm = parseConstBigInt(gR);
        if (imm !== null && checkBoundPositive(gCmp.op, imm)) return bound;
      } else if (gR === bound) {
        const imm = parseConstBigInt(gL);
        const flip = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '!=': '!=', '==': '==' }[gCmp.op];
        if (imm !== null && flip && checkBoundPositive(flip, imm)) return bound;
      }
    }
  }
  // Case 2: init is `var = bound` (same var), cond is `var != 0` / `var > 0`, and guard proves `bound != 0` / `bound > 0` / `bound >= 1`.
  const cleanInitRhs = stripCastAndParens(initRhs);
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanInitRhs)) {
    const isNonZeroCond = (cL === varName && (cCmp.op === '!=' || cCmp.op === '>') && parseConstBigInt(cR) === 0n)
      || (cR === varName && (cCmp.op === '!=' || cCmp.op === '<') && parseConstBigInt(cL) === 0n);
    if (isNonZeroCond) {
      if (gL === cleanInitRhs) {
        const imm = parseConstBigInt(gR);
        if (imm !== null && ((gCmp.op === '!=' && imm === 0n && cCmp.op === '!=')
            || (gCmp.op === '>' && imm >= 0n) || (gCmp.op === '>=' && imm >= 1n))) {
          return cleanInitRhs;
        }
      }
    }
  }
  return false;
}

/**
 * Pass 3a: safely converts `init; do { body; step; } while (cond);` to `for (init; cond; step) { body; }`
 * ONLY when `cond` is statically proven true on the first iteration (constant bound or preceding guard)
 * and no loop-level `continue;` precedes `step`.
 */
function passDoWhileToFor(rs, ctx) {
  let out = rs;
  let cloned = false;
  const ensureOut = () => {
    if (!cloned) { out = rs.map((r) => ({ ...r })); cloned = true; }
    return out;
  };
  let changed = false;
  const drop = new Set();
  let identStats = null;
  const getStats = () => {
    if (!identStats) identStats = ctx?.getIdentStats ? ctx.getIdentStats(out) : buildIdentStats(out, ctx?.sig);
    return identStats;
  };

  for (let i = 0; i < out.length; i++) {
    if (drop.has(i) || out[i].blank || out[i].code !== 'do {') continue;
    const ind = out[i].indent;
    const close = findBlockClose(out, i);
    if (close < 0) continue;
    const wm = /^\}\s*while\s*\((.+)\)\s*;$/.exec(out[close].code);
    if (!wm) continue;
    const cond = wm[1].trim();
    if (!cond || /^(?:1|true)$/.test(cond)) continue;

    let stepIdx = close - 1;
    while (stepIdx > i && out[stepIdx].blank) stepIdx--;
    if (stepIdx <= i || out[stepIdx].indent !== ind + 1) continue;

    const condIdents = identsOf(cond);
    let step = parseSimpleStep(out[stepIdx].code);
    let extraDropIdx = -1;
    if (!step) {
      const phiCopy = parseSimpleInit(out[stepIdx].code);
      if (phiCopy && condIdents.includes(phiCopy.varName) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(phiCopy.rhs) && phiCopy.rhs !== phiCopy.varName) {
        const tmpName = phiCopy.rhs;
        const vName = phiCopy.varName;
        if (!identStats) identStats = buildIdentStats(out, ctx?.sig);
        if (identStats.counts.get(tmpName) === 2 && !identStats.addrTaken.has(tmpName)) {
          let beforeCopy = stepIdx - 1;
          while (beforeCopy > i && out[beforeCopy].blank) beforeCopy--;
          if (!(beforeCopy > i && isLabelCode(out[beforeCopy].code))) {
            let foundTmpIdx = -1;
            let foundStep = null;
            let stepsBack = 0;
            for (let k = stepIdx - 1; k > i && stepsBack < 4; k--) {
              if (out[k].blank) continue;
              if (out[k].indent !== ind + 1) break;
              if (isLabelCode(out[k].code)) break;
              const cand = parseSimpleInit(out[k].code);
              if (!cand) break;
              if (cand.varName === tmpName) {
                let beforeTmp = k - 1;
                while (beforeTmp > i && out[beforeTmp].blank) beforeTmp--;
                if (beforeTmp > i && isLabelCode(out[beforeTmp].code)) break;
                const synthetic = parseSimpleStep(`${vName} = ${cand.rhs};`);
                if (synthetic) {
                  foundTmpIdx = k;
                  foundStep = synthetic;
                }
                break;
              }
              if (!isPureScalarAssign(cand) || cand.varName === vName || identsOf(cand.rhs).includes(tmpName)) break;
              stepsBack++;
            }
            if (foundStep && foundTmpIdx > i) {
              step = foundStep;
              extraDropIdx = foundTmpIdx;
            }
          }
        }
      }
    }
    if (!step || !condIdents.includes(step.varName)) continue;

    let beforeStep = stepIdx - 1;
    while (beforeStep > i && out[beforeStep].blank) beforeStep--;
    if (beforeStep > i && isLabelCode(out[beforeStep].code)) continue;
    if (hasLoopLevelContinue(out, i + 1, stepIdx)) continue;

    // Find matching `init` (`v = expr;`) at the same indent before `do {`
    let initIdx = -1;
    let initCand = null;
    const intervening = [];
    for (let k = i - 1; k >= 0 && intervening.length <= 3; k--) {
      if (drop.has(k) || out[k].blank) continue;
      if (out[k].indent !== ind) break;
      if (isLabelCode(out[k].code)) break;
      const cand = parseSimpleInit(out[k].code);
      if (!cand) break;
      if (cand.varName === step.varName) {
        if (isPrecededByBracelessParent(out, k)) break;
        const canHoist = intervening.every((other) => other.varName !== cand.varName
          && !identsOf(other.rhs).includes(cand.varName)
          && !identsOf(cand.rhs).includes(other.varName));
        if (canHoist && (intervening.length === 0 || isPureScalarAssign(cand))) {
          initIdx = k;
          initCand = cand;
        }
        break;
      }
      if (!isPureScalarAssign(cand)) break;
      intervening.push(cand);
    }
    if (initIdx < 0 || !initCand) continue;

    const initVal = parseConstBigInt(initCand.rhs);
    let proven = doCondStaticallyTrue(step.varName, initVal, cond, ctx.isFloat);

    // Also check immediately preceding early-exit guard `if (exitCond) { ... return/break/goto; }`
    if (!proven) {
      let gScan = initIdx - 1;
      let stepsBack = 0;
      const midAssigns = [];
      while (gScan >= 0 && stepsBack < 6) {
        if (drop.has(gScan) || out[gScan].blank) { gScan--; continue; }
        if (out[gScan].indent !== ind) break;
        if (isLabelCode(out[gScan].code)) break;
        if (out[gScan].code === '}') {
          // Find matching `if (...) {`
          let ifOpen = gScan - 1;
          while (ifOpen >= 0 && (out[ifOpen].blank || out[ifOpen].indent > ind)) ifOpen--;
          if (ifOpen >= 0 && out[ifOpen].indent === ind && /^if\s*\(/.test(out[ifOpen].code)) {
            const gCond = ifHead(out[ifOpen].code);
            let lastInIf = gScan - 1;
            while (lastInIf > ifOpen && out[lastInIf].blank) lastInIf--;
            if (gCond != null && lastInIf > ifOpen && out[lastInIf].indent === ind + 1 && isJumpCode(out[lastInIf].code)) {
              const liveGuard = ctx.negate(gCond);
              const boundVar = guardProvesDoCond(liveGuard, step.varName, initVal, initCand.rhs, cond, ctx.isFloat);
              if (boundVar) {
                const boundSafe = boundVar === true || midAssigns.every((a) => a.varName !== boundVar);
                if (boundSafe) proven = true;
              }
            }
          }
          break;
        }
        const a = parseSimpleInit(out[gScan].code);
        if (!a || !isPureScalarAssign(a)) break;
        midAssigns.push(a);
        stepsBack++;
        gScan--;
      }
    }

    // Also check enclosing `if (guardCond) { ... init; do { ... } while (cond); }`
    if (!proven && ind > 0) {
      let gScan = initIdx - 1;
      let stepsBack = 0;
      const midAssigns = [];
      while (gScan >= 0 && stepsBack < 6) {
        if (drop.has(gScan) || out[gScan].blank) { gScan--; continue; }
        if (out[gScan].indent === ind - 1) {
          const gCond = ifHead(out[gScan].code);
          if (gCond != null && /^if\b/.test(out[gScan].code)) {
            const boundVar = guardProvesDoCond(gCond, step.varName, initVal, initCand.rhs, cond, ctx.isFloat);
            if (boundVar && (boundVar === true || midAssigns.every((a) => a.varName !== boundVar))) {
              proven = true;
            }
          }
          break;
        }
        if (out[gScan].indent !== ind || isLabelCode(out[gScan].code)) break;
        const a = parseSimpleInit(out[gScan].code);
        if (!a || !isPureScalarAssign(a)) break;
        midAssigns.push(a);
        stepsBack++;
        gScan--;
      }
    }

    if (!proven) continue;

    const cleanStep = simplifyStepExpr(step.varName, step.expr, getStats().varBits);
    ensureOut();
    out[i].code = `for (${initCand.expr}; ${cond}; ${cleanStep}) {`;
    out[i].lits = [...(out[close].lits ?? [])];
    out[close].code = '}';
    out[close].lits = [];
    drop.add(initIdx);
    drop.add(stepIdx);
    if (extraDropIdx >= 0) drop.add(extraDropIdx);
    changed = true;
  }
  return changed ? out.filter((_, idx) => !drop.has(idx)) : null;
}

/** Pass 3c: fold short pure `if (c) { a = x; } else { a = y; }` (braced or brace-less) into `a = c ? x : y;`. */
function extractBranchAssign(rs, start, end, ind, getStats, ctx = null, deadCheckFrom = -1) {
  const nonBlank = [];
  for (let k = start; k < end; k++) {
    if (!rs[k].blank) {
      if (rs[k].indent !== ind + 1 || (rs[k].lits && rs[k].lits.length > 0)) return null;
      nonBlank.push(rs[k]);
      if (nonBlank.length > 2) return null;
    }
  }
  if (nonBlank.length === 1) {
    const am = SIMPLE_ASSIGN_EXPR_RE.exec(nonBlank[0].code);
    return am ? { lhs: am[1], rhs: am[2].trim() } : null;
  }
  if (nonBlank.length === 2) {
    const a1 = SIMPLE_ASSIGN_EXPR_RE.exec(nonBlank[0].code);
    const a2 = SIMPLE_ASSIGN_EXPR_RE.exec(nonBlank[1].code);
    if (a1 && a2 && a1[1] !== a2[1]) {
      const rhs2 = a2[2].trim();
      const stripped2 = stripCastAndParens(rhs2);
      if (stripped2 === a1[1]) {
        const stats = getStats();
        const isDead = (stats.counts.get(a1[1]) === 2 && !stats.addrTaken.has(a1[1]))
          || (ctx && deadCheckFrom >= 0 && O0_SCRATCH_REG_RE.test(a1[1]) && !stats.addrTaken.has(a1[1])
              && isRegDeadFrom(rs, deadCheckFrom, ind, a1[1], ctx.minInd));
        if (isDead) {
          const cm = O0_CAST_PREFIX_RE.exec(rhs2);
          const innerRhs = a1[2].trim();
          const finalRhs = cm ? `${cm[1].trim()}(${innerRhs})` : innerRhs;
          return { lhs: a2[1], rhs: finalRhs };
        }
      }
    }
  }
  return null;
}

function passFoldAssignTernary(rs, ctx) {
  const out = [];
  let changed = false;
  let identStats = null;
  const getStats = () => {
    if (!identStats) identStats = buildIdentStats(rs, ctx?.sig);
    return identStats;
  };
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    // Form B: `v = A; if (c) { v = B; }` (or brace-less `if (c) v = B;`) with no `else` -> `v = c ? B : A;`
    if (!r.blank && !isPrecededByBracelessParent(rs, i) && (!r.lits || r.lits.length === 0)) {
      const initM = SIMPLE_ASSIGN_EXPR_RE.exec(r.code);
      if (initM) {
        const lhs = initM[1];
        const initRhs = initM[2].trim();
        if (isShortPureTernaryVal(initRhs) && !/[*\[\]]|->/.test(initRhs.replace(CAST_STRIP_RE, ''))) {
          let nxt = i + 1;
          while (nxt < rs.length && rs[nxt].blank) nxt++;
          if (nxt < rs.length && rs[nxt].indent === r.indent && rs[nxt].code.charCodeAt(0) === 105
              && (!rs[nxt].lits || rs[nxt].lits.length === 0)) {
            const nr = rs[nxt];
            const im = /^if\s*\(/.exec(nr.code);
            if (im) {
              const open = im[0].length - 1;
              const closeParen = matchParen(nr.code, open);
              if (closeParen > open) {
                const cond = nr.code.slice(open + 1, closeParen).trim();
                const afterParen = nr.code.slice(closeParen + 1).trim();
                let thenAssign = null;
                let endIdx = -1;
                if (afterParen === '{') {
                  const close = findBlockClose(rs, nxt);
                  if (close > nxt && rs[close].code === '}') {
                    thenAssign = extractBranchAssign(rs, nxt + 1, close, r.indent, getStats);
                    if (thenAssign) endIdx = close;
                  }
                } else if (afterParen === '' && nxt + 1 < rs.length && !rs[nxt + 1].blank
                           && rs[nxt + 1].indent === r.indent + 1 && (!rs[nxt + 1].lits || rs[nxt + 1].lits.length === 0)) {
                  const am = SIMPLE_ASSIGN_EXPR_RE.exec(rs[nxt + 1].code);
                  if (am) { thenAssign = { lhs: am[1], rhs: am[2].trim() }; endIdx = nxt + 1; }
                }
                if (thenAssign && endIdx > nxt) {
                  let afterIdx = endIdx + 1;
                  while (afterIdx < rs.length && rs[afterIdx].blank) afterIdx++;
                  if (afterIdx < rs.length && rs[afterIdx].indent === r.indent && /^else\b/.test(rs[afterIdx].code)) {
                    thenAssign = null;
                  }
                }
                if (thenAssign && thenAssign.lhs === lhs && endIdx > nxt
                    && !identsOf(cond).includes(lhs) && !identsOf(thenAssign.rhs).includes(lhs)
                    && !/[*\[\]]|->/.test(thenAssign.rhs.replace(CAST_STRIP_RE, ''))
                    && !getStats().addrTaken.has(lhs)
                    && canFoldAssignTernary(lhs, cond, thenAssign.rhs, initRhs, 0)) {
                  out.push(ctx.makeRec(r.src, r.indent, formatAssignTernary(lhs, cond, thenAssign.rhs, initRhs, ctx.isFloat, ctx.negate), [], '', { kind: 'stmt' }));
                  changed = true;
                  i = endIdx;
                  continue;
                }
              }
            }
          }
        }
      }
    }
    if (!r.blank && r.code.charCodeAt(0) === 105 && !isPrecededByBracelessParent(rs, i) && (!r.lits || r.lits.length === 0)) {
      const mIf = /^if\s*\(/.exec(r.code);
      if (mIf) {
        const ind = r.indent;
        const open = mIf[0].length - 1;
        const closeParen = matchParen(r.code, open);
        if (closeParen > open) {
          const cond = r.code.slice(open + 1, closeParen).trim();
          const afterParen = r.code.slice(closeParen + 1).trim();
          let thenAssign = null;
          let elseIdx = -1;
          if (afterParen === '{') {
            const close = findBlockClose(rs, i);
            if (close > i && /^\}\s*else\b/.test(rs[close].code)) {
              thenAssign = extractBranchAssign(rs, i + 1, close, ind, getStats, ctx, close + 1);
              if (thenAssign) elseIdx = close;
            }
          } else if (afterParen === '' && i + 2 < rs.length && !rs[i + 1].blank && rs[i + 1].indent === ind + 1
                     && (!rs[i + 1].lits || rs[i + 1].lits.length === 0)
                     && !rs[i + 2].blank && rs[i + 2].indent === ind && /^else\b/.test(rs[i + 2].code)) {
            const am1 = SIMPLE_ASSIGN_EXPR_RE.exec(rs[i + 1].code);
            if (am1) { thenAssign = { lhs: am1[1], rhs: am1[2].trim() }; elseIdx = i + 2; }
          }
          if (thenAssign && elseIdx > i) {
            const elseCode = rs[elseIdx].code.replace(/^\}\s*/, '');
            let elseAssign = null;
            let endIdx = -1;
            if (elseCode === 'else {') {
              const elseClose = findBlockClose(rs, elseIdx);
              if (elseClose > elseIdx && rs[elseClose].code === '}') {
                elseAssign = extractBranchAssign(rs, elseIdx + 1, elseClose, ind, getStats, ctx, elseClose + 1);
                if (elseAssign) endIdx = elseClose;
              }
            } else if (elseCode === 'else' && elseIdx + 1 < rs.length && !rs[elseIdx + 1].blank && rs[elseIdx + 1].indent === ind + 1
                       && (!rs[elseIdx + 1].lits || rs[elseIdx + 1].lits.length === 0)) {
              const am2 = SIMPLE_ASSIGN_EXPR_RE.exec(rs[elseIdx + 1].code);
              if (am2) { elseAssign = { lhs: am2[1], rhs: am2[2].trim() }; endIdx = elseIdx + 1; }
            }
            if (elseAssign && endIdx > elseIdx && thenAssign.lhs === elseAssign.lhs
                && canFoldAssignTernary(thenAssign.lhs, cond, thenAssign.rhs, elseAssign.rhs, 0)) {
              out.push(ctx.makeRec(r.src, ind, formatAssignTernary(thenAssign.lhs, cond, thenAssign.rhs, elseAssign.rhs, ctx.isFloat, ctx.negate), [], '', { kind: 'stmt' }));
              changed = true;
              i = endIdx;
              continue;
            }
          }
        }
      }
    }
    out.push(r);
  }
  return changed ? out : null;
}

/** Pass 3a-1: collapse O0 multi-line return epilogues (`slot = (cast)x8; x0 = slot; return (cast)x0;` / `x0 = expr; return (cast)x0;`). */
const O0_RET_REG_RE = /^return\s+(\((?:unsigned\s+|signed\s+)?(?:u?int(?:8|16|32|64)(?:_t)?|int|unsigned|char|short|long|float|double|__int(?:8|16|32|64))\s*\*?\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*;$/;
const O0_LOCAL_SLOT_NAME_RE = /^local_sp_[0-9A-Fa-f]+$/;
const O0_SCRATCH_REG_RE = /^[xwdshq](?:[0-9]|1[0-8])$/;
const O0_CAST_PREFIX_RE = /^(\((?:unsigned\s+|signed\s+)?(?:u?int(?:8|16|32|64)(?:_t)?|int|unsigned|__int(?:8|16|32|64))\)\s*)(.+)$/;

function formatCastReturn(cast, expr) {
  const e = expr.trim();
  if (!cast) return `return ${e};`;
  const c = cast.trim();
  if (/^[A-Za-z_][A-Za-z0-9_]*$|^-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.test(e)) {
    return `return ${c}${e};`;
  }
  if (e.startsWith('(') && e.endsWith(')') && matchParen(e, 0) === e.length - 1) {
    return `return ${c}${e};`;
  }
  return `return ${c}(${e});`;
}

function passCollapseO0ReturnEpilogue(rs, ctx) {
  let identStats = null;
  const getStats = () => {
    if (!identStats) identStats = ctx?.getIdentStats ? ctx.getIdentStats(rs) : buildIdentStats(rs, ctx?.sig);
    return identStats;
  };
  let out = null;
  const drop = new Set();
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || (r.lits && r.lits.length > 0)) continue;
    if (r.code.charCodeAt(0) !== 114) continue; // 'r'
    const rm = O0_RET_REG_RE.exec(r.code);
    if (!rm) continue;
    const retCast = rm[1] ?? '';
    const retReg = rm[2];
    if (!O0_SCRATCH_REG_RE.test(retReg)) continue;

    let p1 = i - 1;
    while (p1 >= 0 && (drop.has(p1) || rs[p1].blank)) p1--;
    if (p1 < 0 || rs[p1].indent !== r.indent || (rs[p1].lits && rs[p1].lits.length > 0)) continue;
    if (isPrecededByBracelessParent(rs, p1)) continue;
    const a1 = SIMPLE_ASSIGN_EXPR_RE.exec(rs[p1].code);
    if (!a1 || a1[1] !== retReg) continue;
    const rhs1 = a1[2].trim();
    if (!rhs1 || rhs1.length > 80 || /[;{}]/.test(rhs1) || rhs1.includes('__hexlit')) continue;

    // Case 2 (3-line): `local_sp_X = (cast1)?rhs2; x0 = local_sp_X; return (cast2)?x0;`
    if (O0_LOCAL_SLOT_NAME_RE.test(rhs1) && !getStats().addrTaken.has(rhs1)) {
      let p2 = p1 - 1;
      while (p2 >= 0 && (drop.has(p2) || rs[p2].blank)) p2--;
      if (p2 >= 0 && rs[p2].indent === r.indent && (!rs[p2].lits || rs[p2].lits.length === 0) && !isPrecededByBracelessParent(rs, p2)) {
        const a2 = SIMPLE_ASSIGN_EXPR_RE.exec(rs[p2].code);
        if (a2 && a2[1] === rhs1) {
          const rhs2 = a2[2].trim();
          if (rhs2 && rhs2.length <= 80 && !/[;{}]/.test(rhs2) && !rhs2.includes('__hexlit')) {
            const cm = O0_CAST_PREFIX_RE.exec(rhs2);
            let combined = rhs2;
            if (cm && retCast) {
              const innerBits = typeBits(cm[1].replace(/[()\s]/g, ''));
              const outerBits = typeBits(retCast.replace(/[()\s]/g, ''));
              if (innerBits > 0 && innerBits === outerBits) combined = cm[2].trim();
            }
            // Also absorb immediately preceding `reg = expr;` if `combined` is a scratch reg (4-line O0 return epilogue)
            let p3 = -1;
            const combStripped = stripCastAndParens(combined);
            if (O0_SCRATCH_REG_RE.test(combStripped) && combStripped === combined) {
              let cand3 = p2 - 1;
              while (cand3 >= 0 && (drop.has(cand3) || rs[cand3].blank)) cand3--;
              if (cand3 >= 0 && rs[cand3].indent === r.indent && (!rs[cand3].lits || rs[cand3].lits.length === 0)
                  && !isPrecededByBracelessParent(rs, cand3)) {
                const a3 = SIMPLE_ASSIGN_EXPR_RE.exec(rs[cand3].code);
                if (a3 && a3[1] === combStripped) {
                  const rhs3 = a3[2].trim();
                  if (rhs3 && rhs3.length <= 72 && !/[;{}]/.test(rhs3) && !rhs3.includes('__hexlit') && !getStats().addrTaken.has(combStripped)) {
                    combined = rhs3;
                    p3 = cand3;
                  }
                }
              }
            }
            if (!out) out = rs.map((x) => ({ ...x }));
            out[i].code = formatCastReturn(retCast, combined);
            drop.add(p1);
            drop.add(p2);
            if (p3 >= 0) drop.add(p3);
            continue;
          }
        }
      }
    }

  }
  return out ? out.filter((_, idx) => !drop.has(idx)) : null;
}

/** Pass 3a-2: push trailing `return (cast)?v;` into closed `if (...) { ... v = A; } [else if ...] else { ... v = B; }`. */
function passPushReturnIntoClosedIfElse(rs, ctx) {
  let identStats = null;
  const getStats = () => {
    if (!identStats) identStats = buildIdentStats(rs, ctx?.sig);
    return identStats;
  };
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code) || !r.code.endsWith('{')) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    const ind = r.indent;
    const arms = [];
    let cur = i;
    let closed = false;
    let hasTerminalElse = false;
    while (cur >= 0) {
      const close = findBlockClose(rs, cur);
      if (close < 0) break;
      arms.push({ start: cur + 1, end: close });
      if (rs[close].code === '}') {
        closed = true;
        break;
      }
      if (/^\}\s*else\s+if\s*\(/.test(rs[close].code) && rs[close].code.endsWith('{')) {
        cur = close;
        continue;
      }
      if (/^\}\s*else\s*\{$/.test(rs[close].code)) {
        hasTerminalElse = true;
        cur = close;
        continue;
      }
      break;
    }
    if (!closed || !hasTerminalElse || arms.length < 2) continue;
    const endBrace = arms[arms.length - 1].end;
    let retIdx = endBrace + 1;
    while (retIdx < rs.length && rs[retIdx].blank) retIdx++;
    if (retIdx >= rs.length || rs[retIdx].indent !== ind || (rs[retIdx].lits && rs[retIdx].lits.length > 0)) continue;
    let retCast = '';
    let retVar = '';
    const dropTailIdxs = [];
    const rmDirect = O0_RET_REG_RE.exec(rs[retIdx].code);
    if (rmDirect) {
      retCast = rmDirect[1] ?? '';
      retVar = rmDirect[2];
      dropTailIdxs.push(retIdx);
    } else {
      // O0 2-line tail: `x0 = local_sp_X; return (cast)?x0;`
      const loadM = SIMPLE_ASSIGN_EXPR_RE.exec(rs[retIdx].code);
      if (!loadM || !O0_SCRATCH_REG_RE.test(loadM[1]) || !O0_LOCAL_SLOT_NAME_RE.test(loadM[2].trim())) continue;
      let ret2Idx = retIdx + 1;
      while (ret2Idx < rs.length && rs[ret2Idx].blank) ret2Idx++;
      if (ret2Idx >= rs.length || rs[ret2Idx].indent !== ind || (rs[ret2Idx].lits && rs[ret2Idx].lits.length > 0)) continue;
      const rm2 = O0_RET_REG_RE.exec(rs[ret2Idx].code);
      if (!rm2 || rm2[2] !== loadM[1]) continue;
      retCast = rm2[1] ?? '';
      retVar = loadM[2].trim();
      dropTailIdxs.push(retIdx, ret2Idx);
    }
    if (getStats().addrTaken.has(retVar)) continue;

    // Verify every arm ends in either `retVar = expr;` or an existing `return`, with no goto/break/continue
    const rewrites = [];
    let ok = true;
    for (let a = 0; a < arms.length; a++) {
      const { start, end } = arms[a];
      let lastIdx = -1;
      for (let k = start; k < end; k++) {
        if (rs[k].blank) continue;
        if (GOTO_RE.test(rs[k].code) || BREAK_OR_CONT_RE.test(rs[k].code)) { ok = false; break; }
        lastIdx = k;
      }
      if (!ok || lastIdx < 0 || rs[lastIdx].indent !== ind + 1) { ok = false; break; }
      if (isReturnStmt(rs[lastIdx].code)) continue;
      if (rs[lastIdx].lits && rs[lastIdx].lits.length > 0) { ok = false; break; }
      let prevIdx = lastIdx - 1;
      while (prevIdx >= start && rs[prevIdx].blank) prevIdx--;
      if (prevIdx >= start && isLabelCode(rs[prevIdx].code)) { ok = false; break; }
      const am = SIMPLE_ASSIGN_EXPR_RE.exec(rs[lastIdx].code);
      if (!am || am[1] !== retVar) { ok = false; break; }
      let rhs = am[2].trim();
      if (!rhs || /[;{}]/.test(rhs) || rhs.includes('__hexlit')) { ok = false; break; }
      if (retCast) {
        const cm = O0_CAST_PREFIX_RE.exec(rhs);
        if (cm) {
          const innerBits = typeBits(cm[1].replace(/[()\s]/g, ''));
          const outerBits = typeBits(retCast.replace(/[()\s]/g, ''));
          if (innerBits > 0 && innerBits === outerBits) rhs = cm[2].trim();
        }
      }
      rewrites.push({ idx: lastIdx, code: formatCastReturn(retCast, rhs) });
    }
    if (!ok || rewrites.length === 0) continue;

    const out = rs.map((x) => ({ ...x }));
    for (let w = 0; w < rewrites.length; w++) {
      out[rewrites[w].idx].code = rewrites[w].code;
    }
    const dropSet = new Set(dropTailIdxs);
    return out.filter((_, idx) => !dropSet.has(idx));
  }
  return null;
}


/** Pass 3a-3: invert `if (c) { <multi-stmt ending in jump>; } <short jump/epilogue>;` at block end into `if (!c) { <short>; } <stmts>;` (NaN-safe). */
function passInvertEarlyExit(rs, ctx) {
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code) || !r.code.endsWith('{')) continue;
    if (isPrecededByBracelessParent(rs, i) || (r.lits && r.lits.length > 0)) continue;
    const cond = ifHead(r.code);
    if (cond == null) continue;
    const ind = r.indent;
    const close = findBlockClose(rs, i);
    if (close < 0 || rs[close].code !== '}') continue;

    // The opening and closing notes belong to the original branch, not its inverse.
    if (ctx.keepNotes && (r.cmt || rs[close].cmt)) continue;

    // Require >= 2 non-blank statements inside `if`, no decls/labels, and jump-terminated
    let bodyCount = 0;
    let bodyHasCtrl = false;
    let bodyEffStmts = 0;
    let lastBodyIdx = -1;
    let hasDeclOrLabel = false;
    for (let k = i + 1; k < close; k++) {
      if (rs[k].blank) continue;
      const kc = rs[k].code;
      if (isLabelCode(kc) || isSimpleDeclCode(kc)) { hasDeclOrLabel = true; break; }
      bodyCount++;
      if (!CALLEE_RESTORE_RE.test(kc)) bodyEffStmts++;
      if (/^(?:if|else|while|for|do|switch)\b/.test(kc)) bodyHasCtrl = true;
      if (rs[k].indent === ind + 1) lastBodyIdx = k;
    }
    if (hasDeclOrLabel || bodyCount < 2 || lastBodyIdx < 0) continue;
    if (!isJumpCode(rs[lastBodyIdx].code)) continue;

    // Collect trailing statements at `ind` up to block close or EOF
    const tailIdxs = [];
    let tailEffStmts = 0;
    let tailOk = true;
    let endScan = close + 1;
    for (let k = close + 1; k < rs.length; k++) {
      if (rs[k].blank) continue;
      if (rs[k].indent < ind) {
        if (rs[k].code !== '}') tailOk = false;
        endScan = k;
        break;
      }
      if (rs[k].indent !== ind) { tailOk = false; break; }
      const kc = rs[k].code;
      if (isLabelCode(kc) || isSimpleDeclCode(kc) || /[{}]/.test(kc)
          || /^(?:if|else|while|for|do|switch)\b/.test(kc)) {
        tailOk = false;
        break;
      }
      tailIdxs.push(k);
      if (!CALLEE_RESTORE_RE.test(kc)) tailEffStmts++;
      if (tailIdxs.length > 10 || tailEffStmts > 5) { tailOk = false; break; }
      endScan = k + 1;
      if (isJumpCode(kc)) {
        // Must be at block close or EOF after this jump
        let afterJ = k + 1;
        while (afterJ < rs.length && rs[afterJ].blank) afterJ++;
        if (afterJ < rs.length && !(rs[afterJ].indent < ind && rs[afterJ].code === '}')) tailOk = false;
        break;
      }
    }
    if (!tailOk || tailIdxs.length === 0) continue;
    const lastTailIdx = tailIdxs[tailIdxs.length - 1];
    if (!isJumpCode(rs[lastTailIdx].code)) continue;
    // Only invert when the `if` body is genuinely larger / has nested control flow compared to the short tail exit
    if (!bodyHasCtrl && bodyEffStmts <= tailEffStmts) continue;
    if (tailEffStmts > 1 && !bodyHasCtrl && bodyCount <= tailIdxs.length + 1) continue;

    const negCond = cond.includes('__hex_nzcv') ? negateO0FlagCond(cond) : ctx.negate(cond);
    if (!negCond || negCond.startsWith('!(')) continue;

    const out = rs.slice(0, i);
    out.push({ ...r, code: `if (${negCond}) {` });
    for (let t = 0; t < tailIdxs.length; t++) {
      out.push({ ...rs[tailIdxs[t]], indent: ind + 1 });
    }
    out.push({ ...rs[close], code: '}' });
    for (let k = i + 1; k < close; k++) {
      const x = rs[k];
      out.push(x.blank ? x : { ...x, indent: Math.max(0, x.indent - 1) });
    }
    for (let k = lastTailIdx + 1; k < rs.length; k++) out.push(rs[k]);
    return out;
  }
  return null;
}

/** Pass 3b: fold `if (c) { return a; } else { return b; }` or `if (c) { return a; } return b;` into `return c ? a : b;`. */
function passFoldReturnTernary(rs, ctx) {
  const noted = (row) => ctx.keepNotes && row.cmt;
  const out = [];
  let changed = false;
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (!r.blank && !noted(r) && r.code.charCodeAt(0) === 105 && !isPrecededByBracelessParent(rs, i)) {
      const cond = ifHead(r.code);
      if (cond != null && /^if\b/.test(r.code) && (!r.lits || r.lits.length === 0)) {
        const ind = r.indent;
        const close = findBlockClose(rs, i);
        if (close > i) {
          // Collect single non-blank statement in `then`
          let ret1Idx = -1;
          let count1 = 0;
          for (let k = i + 1; k < close; k++) {
            if (!rs[k].blank) { ret1Idx = k; count1++; }
          }
          if (count1 === 1 && !noted(rs[ret1Idx]) && !noted(rs[close]) && rs[ret1Idx].indent === ind + 1 && (!rs[ret1Idx].lits || rs[ret1Idx].lits.length === 0)) {
            const m1 = SIMPLE_RET_EXPR_RE.exec(rs[ret1Idx].code);
            if (m1) {
              const a = m1[1].trim();
              // Form 1: `if (c) { return a; } else { return b; }`
              if (/^\}\s*else\s*\{$/.test(rs[close].code)) {
                const elseClose = findBlockClose(rs, close);
                if (elseClose > close && rs[elseClose].code === '}') {
                  let ret2Idx = -1;
                  let count2 = 0;
                  for (let k = close + 1; k < elseClose; k++) {
                    if (!rs[k].blank) { ret2Idx = k; count2++; }
                  }
                  if (count2 === 1 && !noted(rs[ret2Idx]) && !noted(rs[elseClose]) && rs[ret2Idx].indent === ind + 1 && (!rs[ret2Idx].lits || rs[ret2Idx].lits.length === 0)) {
                    const m2 = SIMPLE_RET_EXPR_RE.exec(rs[ret2Idx].code);
                    if (m2 && canFoldReturnTernary(cond, a, m2[1].trim(), 0)) {
                      out.push(ctx.makeRec(r.src, ind, formatReturnTernary(cond, a, m2[1].trim(), ctx.isFloat, ctx.negate), [], '', { kind: 'stmt' }));
                      changed = true;
                      i = elseClose;
                      continue;
                    }
                  }
                }
              }
              // Form 2: `if (c) { return a; }\n return b;`
              if (rs[close].code === '}') {
                let nxt = close + 1;
                while (nxt < rs.length && rs[nxt].blank) nxt++;
                if (nxt < rs.length && !noted(rs[nxt]) && rs[nxt].indent === ind && (!rs[nxt].lits || rs[nxt].lits.length === 0)) {
                  const m2 = SIMPLE_RET_EXPR_RE.exec(rs[nxt].code);
                  if (m2 && canFoldReturnTernary(cond, a, m2[1].trim(), 0)) {
                    out.push(ctx.makeRec(r.src, ind, formatReturnTernary(cond, a, m2[1].trim(), ctx.isFloat, ctx.negate), [], '', { kind: 'stmt' }));
                    changed = true;
                    i = nxt;
                    continue;
                  }
                }
              }
            }
          }
        }
      }
    }
    if (!r.blank && r.code.startsWith('return ') && r.code.includes('?') && (!r.lits || r.lits.length === 0)) {
      const rm = SIMPLE_RET_EXPR_RE.exec(r.code);
      if (rm) {
        const inner = stripOuterParens(rm[1].trim());
        const tm = /^(.+?)\s*\?\s*([01])\s*:\s*([01])$/.exec(inner);
        if (tm && tm[2] !== tm[3]) {
          const simplified = formatReturnTernary(tm[1].trim(), tm[2], tm[3], ctx.isFloat, ctx.negate);
          if (!simplified.includes('?')) {
            out.push({ ...r, code: simplified });
            changed = true;
            continue;
          }
        }
      }
    }
    out.push(r);
  }
  return changed ? out : null;
}

/** Pass 3d: factor identical trailing statements out of `if (c) { ...; S; } else { ...; S; }`. */
function passFactorCommonIfElseTail(rs) {
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    const cond = ifHead(r.code);
    if (cond == null) continue;
    const ind = r.indent;
    const close = findBlockClose(rs, i);
    if (close < 0 || !/^\}\s*else\s*\{$/.test(rs[close].code)) continue;
    const elseClose = findBlockClose(rs, close);
    if (elseClose < 0 || rs[elseClose].code !== '}') continue;

    // Ensure neither branch has local declarations at ind + 1
    let hasDecl = false;
    for (let k = i + 1; k < close; k++) {
      if (!rs[k].blank && rs[k].indent === ind + 1 && isSimpleDeclCode(rs[k].code)) { hasDecl = true; break; }
    }
    if (!hasDecl) {
      for (let k = close + 1; k < elseClose; k++) {
        if (!rs[k].blank && rs[k].indent === ind + 1 && isSimpleDeclCode(rs[k].code)) { hasDecl = true; break; }
      }
    }
    if (hasDecl) continue;

    // Collect non-blank indices in each branch
    const thenIdx = [];
    for (let k = i + 1; k < close; k++) if (!rs[k].blank) thenIdx.push(k);
    const elseIdx = [];
    for (let k = close + 1; k < elseClose; k++) if (!rs[k].blank) elseIdx.push(k);
    if (thenIdx.length === 0 || elseIdx.length === 0) continue;

    let matched = 0;
    while (matched < thenIdx.length && matched < elseIdx.length) {
      const ti = thenIdx[thenIdx.length - 1 - matched];
      const ei = elseIdx[elseIdx.length - 1 - matched];
      const tr = rs[ti];
      const er = rs[ei];
      if (tr.indent !== ind + 1 || er.indent !== ind + 1) break;
      if (tr.code !== er.code || (tr.lits?.length) || (er.lits?.length)) break;
      if (/[{}]/.test(tr.code) || BREAK_OR_CONT_RE.test(tr.code) || isLabelCode(tr.code) || BRACELESS_CTRL_RE.test(tr.code)) break;
      if (isJumpCode(tr.code)) break;
      if (thenIdx.length - 1 - matched > 0) {
        const prevT = rs[thenIdx[thenIdx.length - 2 - matched]];
        if (isLabelCode(prevT.code) || BRACELESS_CTRL_RE.test(prevT.code)) break;
      }
      if (elseIdx.length - 1 - matched > 0) {
        const prevE = rs[elseIdx[elseIdx.length - 2 - matched]];
        if (isLabelCode(prevE.code) || BRACELESS_CTRL_RE.test(prevE.code)) break;
      }
      matched++;
    }
    if (matched === 0) continue;

    const dropSet = new Set();
    const tailRecs = [];
    for (let m = matched; m >= 1; m--) {
      const ti = thenIdx[thenIdx.length - m];
      const ei = elseIdx[elseIdx.length - m];
      dropSet.add(ti);
      dropSet.add(ei);
      tailRecs.push({ ...rs[ti], indent: ind });
    }
    const out = [];
    for (let k = 0; k <= elseClose; k++) {
      if (!dropSet.has(k)) out.push(rs[k]);
    }
    for (let k = 0; k < tailRecs.length; k++) out.push(tailRecs[k]);
    for (let k = elseClose + 1; k < rs.length; k++) out.push(rs[k]);
    return out;
  }
  return null;
}

/** Pass 3e-0: canonicalize `if (c) { <nested if/else> } else { <short> }` -> `if (!c) { <short> } else if (...)`
 *  and collapse `} else { if (c2) { ... } }` -> `} else if (c2) { ... }`. */
function passCanonicalizeIfElse(rs, ctx) {
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || (r.lits && r.lits.length > 0)) continue;
    const isIf = r.code.charCodeAt(0) === 105 && /^if\s*\(/.test(r.code);
    const isElif = !isIf && r.code.charCodeAt(0) === 125 && /^\}\s*else\s+if\s*\(/.test(r.code);
    if (!isIf && !isElif) continue;
    if (isIf && isPrecededByBracelessParent(rs, i)) continue;
    const cond = ifHead(r.code);
    if (cond == null) continue;
    const ind = r.indent;
    const close = findBlockClose(rs, i);
    if (close < 0 || !/^\}\s*else\s*\{$/.test(rs[close].code)) continue;
    const elseClose = findBlockClose(rs, close);
    if (elseClose < 0 || rs[elseClose].code !== '}') continue;

    // Rule A: flip `[} else ]if (c) { <nested closed if/else OR multi-stmt body with control flow> } else { <1..2 simple non-ctrl stmts> }`
    let firstThen = i + 1;
    while (firstThen < close && rs[firstThen].blank) firstThen++;
    let canFlipRuleA = false;
    if (firstThen < close && rs[firstThen].indent === ind + 1 && /^if\s*\(/.test(rs[firstThen].code)) {
      const innerClose = findBlockClose(rs, firstThen);
      let innerEnd = innerClose;
      let innerHasTerminalElse = false;
      while (innerEnd > firstThen && innerEnd < close && /^\}\s*else\b/.test(rs[innerEnd].code)) {
        innerHasTerminalElse = /^\}\s*else\s*\{$/.test(rs[innerEnd].code);
        innerEnd = findBlockClose(rs, innerEnd);
      }
      if (innerHasTerminalElse && innerEnd > firstThen && innerEnd < close && rs[innerEnd].code === '}') {
        let trailingThen = false;
        for (let k = innerEnd + 1; k < close; k++) if (!rs[k].blank) { trailingThen = true; break; }
        if (!trailingThen) canFlipRuleA = true;
      }
    }
    if (!canFlipRuleA && isIf && close - i >= 5) {
      // Also flip when `then` has nested control flow + >= 4 non-blank statements (e.g. non_local_jump / early-exit O0 blocks)
      let thenCount = 0;
      let thenHasCtrl = false;
      let thenHasLabel = false;
      let thenOnlyOpenIf = false;
      for (let k = i + 1; k < close; k++) {
        if (rs[k].blank) continue;
        const kc = rs[k].code;
        if (isLabelCode(kc)) { thenHasLabel = true; break; }
        thenCount++;
        if (/^(?:if|while|for|do|switch)\b/.test(kc)) thenHasCtrl = true;
      }
      if (!thenHasLabel && thenHasCtrl && thenCount >= 4 && firstThen < close) {
        // Keep open `if (a) { if (b) { ... } } else { ... }` untouched when `then` is solely a single open `if`
        if (rs[firstThen].indent === ind + 1 && /^if\s*\(/.test(rs[firstThen].code)) {
          let ic = findBlockClose(rs, firstThen);
          while (ic > firstThen && ic < close && /^\}\s*else\s+if\b/.test(rs[ic].code)) {
            ic = findBlockClose(rs, ic);
          }
          let hasMore = false;
          for (let k = ic + 1; k < close; k++) if (!rs[k].blank) { hasMore = true; break; }
          if (!hasMore && ic > firstThen && rs[ic].code === '}') thenOnlyOpenIf = true;
        }
        if (!thenOnlyOpenIf) canFlipRuleA = true;
      }
    }
    if (canFlipRuleA && !(ctx.keepNotes && (r.cmt || rs[close].cmt))) {
      const elseStmts = [];
      let elseEff = 0;
      let simpleElse = true;
      for (let k = close + 1; k < elseClose; k++) {
        if (rs[k].blank) continue;
        if (rs[k].indent !== ind + 1 || /[{}]/.test(rs[k].code) || isLabelCode(rs[k].code)
            || /^(?:if|else|while|for|do|switch)\b/.test(rs[k].code)) { simpleElse = false; break; }
        elseStmts.push(rs[k]);
        if (!CALLEE_RESTORE_RE.test(rs[k].code)) elseEff++;
      }
      if (simpleElse && elseStmts.length >= 1 && elseStmts.length <= 6 && elseEff >= 1 && elseEff <= 2) {
        const negCond = cond.includes('__hex_nzcv') ? negateO0FlagCond(cond) : ctx.negate(cond);
        if (negCond && !negCond.startsWith('!(')) {
          const out = rs.slice(0, i);
          out.push({ ...r, code: isElif ? `} else if (${negCond}) {` : `if (${negCond}) {` });
          for (let k = close + 1; k < elseClose; k++) out.push(rs[k]);
          out.push({ ...rs[close], code: '} else {' });
          for (let k = i + 1; k < close; k++) out.push(rs[k]);
          out.push(rs[elseClose]);
          for (let k = elseClose + 1; k < rs.length; k++) out.push(rs[k]);
          return out;
        }
      }
    }

    // Rule B: collapse `} else { if (c2) { ... } [else ...] }` -> `} else if (c2) { ... } [else ...]`
    let firstElse = close + 1;
    while (firstElse < elseClose && rs[firstElse].blank) firstElse++;
    if (firstElse < elseClose && rs[firstElse].indent === ind + 1 && /^if\s*\(/.test(rs[firstElse].code) && rs[firstElse].code.endsWith('{')) {
      let innerEnd = findBlockClose(rs, firstElse);
      while (innerEnd > firstElse && innerEnd < elseClose && /^\}\s*else\b/.test(rs[innerEnd].code)) {
        innerEnd = findBlockClose(rs, innerEnd);
      }
      if (innerEnd > firstElse && innerEnd < elseClose && rs[innerEnd].code === '}') {
        let trailingElse = false;
        for (let k = innerEnd + 1; k < elseClose; k++) if (!rs[k].blank) { trailingElse = true; break; }
        if (!trailingElse && !(ctx.keepNotes && (rs[close].cmt || rs[elseClose].cmt))) {
          const out = rs.slice(0, close);
          out.push({ ...rs[firstElse], indent: ind, code: `} else ${rs[firstElse].code}` });
          for (let k = firstElse + 1; k <= innerEnd; k++) {
            const x = rs[k];
            out.push(x.blank ? x : { ...x, indent: Math.max(0, x.indent - 1) });
          }
          for (let k = elseClose + 1; k < rs.length; k++) out.push(rs[k]);
          return out;
        }
      }
    }
  }
  return null;
}

/** Pass 3e-1: merge consecutive `if (c1) { J; } if (c2) { J; }` (identical goto/return/break) into `if (c1 || c2) { J; }`. */
function passMergeConsecutiveIfJump(rs, ctx = null) {
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) continue;
    if (isPrecededByBracelessParent(rs, i) || (r.lits && r.lits.length > 0)) continue;
    const cond1 = ifHead(r.code);
    if (cond1 == null) continue;
    const ind = r.indent;
    const close1 = findBlockClose(rs, i);
    if (close1 < 0 || rs[close1].code !== '}') continue;
    const body1List = [];
    for (let k = i + 1; k < close1; k++) if (!rs[k].blank) body1List.push(rs[k]);
    let body1Ok = false;
    if (body1List.length === 1 && body1List[0].indent === ind + 1 && !(body1List[0].lits?.length)) {
      const bc = body1List[0].code;
      body1Ok = GOTO_RE.test(bc) || BREAK_RE.test(bc) || isReturnStmt(bc);
    } else if (body1List.length === 2 && body1List[0].indent === ind + 1 && body1List[1].indent === ind + 1
        && !(body1List[0].lits?.length) && !(body1List[1].lits?.length)) {
      const a0 = SIMPLE_ASSIGN_EXPR_RE.exec(body1List[0].code);
      const rm = O0_RET_REG_RE.exec(body1List[1].code);
      if (a0 && rm && a0[1] === rm[2] && O0_SCRATCH_REG_RE.test(a0[1]) && !hasSideEffectCond(a0[2])) {
        body1Ok = true;
      }
    }
    if (!body1Ok) continue;

    let nxt = close1 + 1;
    while (nxt < rs.length && rs[nxt].blank) nxt++;
    if (nxt >= rs.length || rs[nxt].indent !== ind) continue;

    let if2Idx = nxt;
    let cond2 = null;
    let deadRegs = null;
    if (rs[nxt].code.charCodeAt(0) === 105 && /^if\s*\(/.test(rs[nxt].code)) {
      if (rs[nxt].lits && rs[nxt].lits.length > 0) continue;
      cond2 = ifHead(rs[nxt].code);
    } else if (ctx && !cond1.includes('__hex_nzcv')) {
      const o0 = parseO0LoadHead(rs, nxt, Math.min(rs.length, nxt + 6), ind);
      if (o0 && !rs[o0.ifIdx].lits?.length) {
        const rawC2 = ifHead(rs[o0.ifIdx].code);
        if (rawC2 != null) {
          let decC2 = rawC2;
          deadRegs = new Set(o0.writtenRegs);
          let ok = true;
          if (o0.flagProd) {
            const dec = decodeO0FlagSubCond(o0.flagProd.code, rawC2);
            if (!dec) ok = false;
            else {
              decC2 = dec.cmp;
              deadRegs.add('__hex_nzcv');
              if (dec.dest) deadRegs.add(dec.dest);
            }
          } else if (rawC2.includes('__hex_nzcv')) {
            ok = false;
          }
          if (ok) {
            if2Idx = o0.ifIdx;
            cond2 = substRegsInExpr(decC2, o0.regMap);
          }
        }
      }
    }
    if (cond2 == null || hasSideEffectCond(cond2) || COND_TERNARY_DISALLOW_RE.test(cond2)) continue;
    const close2 = findBlockClose(rs, if2Idx);
    if (close2 < 0 || rs[close2].code !== '}') continue;
    const body2List = [];
    for (let k = if2Idx + 1; k < close2; k++) if (!rs[k].blank) body2List.push(rs[k]);
    if (body2List.length !== body1List.length) continue;
    let sameBody = true;
    for (let b = 0; b < body1List.length; b++) {
      if (body2List[b].indent !== ind + 1 || body2List[b].code !== body1List[b].code || (body2List[b].lits?.length)) {
        sameBody = false;
        break;
      }
    }
    if (!sameBody) continue;

    if (deadRegs) {
      let allDead = true;
      for (const reg of deadRegs) {
        if (!isRegDeadFrom(rs, if2Idx + 1, ind + 1, reg, ctx.minInd)
            || !isRegDeadFrom(rs, close2 + 1, ind, reg, ctx.minInd)) {
          allDead = false;
          break;
        }
      }
      if (!allDead) continue;
    }

    // Also absorb an immediately preceding 1-line O0 load `reg = local_sp_X;` before the first `if` when dead
    let firstStart = i;
    let effCond1 = cond1;
    if (ctx && !cond1.includes('__hex_nzcv')) {
      let prev = i - 1;
      while (prev >= 0 && rs[prev].blank) prev--;
      if (prev >= 0 && rs[prev].indent === ind && !isPrecededByBracelessParent(rs, prev) && !(rs[prev].lits?.length)) {
        const am = SIMPLE_ASSIGN_EXPR_RE.exec(rs[prev].code);
        if (am && O0_SCRATCH_REG_RE.test(am[1]) && O0_LOCAL_SLOT_NAME_RE.test(am[2].trim())) {
          const lreg = am[1];
          const lslot = am[2].trim();
          if (identsOf(cond1).includes(lreg)
              && isRegDeadFrom(rs, i + 1, ind + 1, lreg, ctx.minInd)
              && isRegDeadFrom(rs, close2 + 1, ind, lreg, ctx.minInd)) {
            effCond1 = substRegsInExpr(cond1, new Map([[lreg, lslot]]));
            firstStart = prev;
          }
        }
      }
    }

    const p1 = wrapCondForOp(effCond1, '||');
    const p2 = wrapCondForOp(cond2, '||');
    const isO0Verbose = p1.includes('local_sp_') || p2.includes('local_sp_') || p1.includes('(int32_t)') || p2.includes('(int32_t)') || p1.includes('(uint32_t)') || p2.includes('(uint32_t)');
    if (p1.length + p2.length + 4 > (isO0Verbose ? 220 : 104)) continue;

    const out = rs.slice(0, firstStart);
    out.push({ ...r, code: `if (${p1} || ${p2}) {` });
    for (let k = i + 1; k <= close1; k++) out.push(rs[k]);
    for (let k = close2 + 1; k < rs.length; k++) out.push(rs[k]);
    return out;
  }
  return null;
}

/** Pass 3e: merge safe nested `if (a) { [O0 load/flag setup;] if (b) { body; } }` -> `if (a && b) { body; }` when no else and b is pure. */
function passMergeNestedIf(rs, ctx) {
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) continue;
    if (r.lits && r.lits.length > 0) continue;
    const cond1 = ifHead(r.code);
    if (cond1 == null) continue;
    const ind = r.indent;
    const close = findBlockClose(rs, i);
    if (close < 0 || rs[close].code !== '}') continue;

    // First non-blank inside outer `if` must be an inner `if (...) {` (optionally preceded by dead O0 load/flag setup)
    let first = i + 1;
    while (first < close && rs[first].blank) first++;
    if (first >= close || rs[first].indent !== ind + 1) continue;
    let innerIdx = first;
    let cond2 = null;
    if (rs[first].code.charCodeAt(0) === 105 && /^if\s*\(/.test(rs[first].code)) {
      if (rs[first].lits && rs[first].lits.length > 0) continue;
      cond2 = ifHead(rs[first].code);
    } else if (ctx) {
      const o0 = parseO0LoadHead(rs, first, close, ind + 1);
      if (o0 && !rs[o0.ifIdx].lits?.length) {
        const rawC2 = ifHead(rs[o0.ifIdx].code);
        if (rawC2 != null) {
          let decC2 = rawC2;
          const deadRegs = new Set(o0.writtenRegs);
          let ok = true;
          if (o0.flagProd) {
            const dec = decodeO0FlagSubCond(o0.flagProd.code, rawC2);
            if (!dec) ok = false;
            else {
              decC2 = dec.cmp;
              deadRegs.add('__hex_nzcv');
              if (dec.dest) deadRegs.add(dec.dest);
            }
          } else if (rawC2.includes('__hex_nzcv')) {
            ok = false;
          }
          if (ok) {
            const ic = findBlockClose(rs, o0.ifIdx);
            if (ic > o0.ifIdx && ic < close && rs[ic].code === '}') {
              let allDead = true;
              for (const reg of deadRegs) {
                if (!isRegDeadFrom(rs, o0.ifIdx + 1, ind + 2, reg, ctx.minInd)
                    || !isRegDeadFrom(rs, close + 1, ind, reg, ctx.minInd)) {
                  allDead = false;
                  break;
                }
              }
              if (allDead) {
                innerIdx = o0.ifIdx;
                cond2 = substRegsInExpr(decC2, o0.regMap);
              }
            }
          }
        }
      }
    }
    if (cond2 == null || hasSideEffectCond(cond2) || COND_TERNARY_DISALLOW_RE.test(cond2)) continue;
    const innerClose = findBlockClose(rs, innerIdx);
    if (innerClose < 0 || innerClose >= close || rs[innerClose].code !== '}') continue;

    // Must be no other non-blank statements between innerClose and close
    let hasTrailing = false;
    for (let k = innerClose + 1; k < close; k++) {
      if (!rs[k].blank) { hasTrailing = true; break; }
    }
    if (hasTrailing) continue;

    const p1 = wrapCondForOp(cond1, '&&');
    const p2 = wrapCondForOp(cond2, '&&');
    const isO0Verbose = p1.includes('local_sp_') || p2.includes('local_sp_') || p1.includes('(int32_t)') || p2.includes('(int32_t)') || p1.includes('(uint32_t)') || p2.includes('(uint32_t)');
    const maxMergedLen = isO0Verbose ? 240 : 104;
    if (p1.length + p2.length + 4 > maxMergedLen) continue;

    const out = rs.slice(0, i);
    out.push({ ...r, code: `if (${p1} && ${p2}) {` });
    for (let k = innerIdx + 1; k < innerClose; k++) {
      const x = rs[k];
      out.push(x.blank ? x : { ...x, indent: Math.max(0, x.indent - 1) });
    }
    out.push(rs[close]);
    for (let k = close + 1; k < rs.length; k++) out.push(rs[k]);
    return out;
  }
  return null;
}

/** Pass 4: `if (c) { ... return/jump; } else { ... }` -> flatten `else`. */
function passFlattenEarlyReturnElse(rs) {
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    const ind = r.indent;
    const open = r.code.indexOf('(');
    const closeParen = matchParen(r.code, open);
    if (closeParen < 0) continue;
    const afterParen = r.code.slice(closeParen + 1).trim();

    let elseIdx = -1;
    let thenEndsWithJump = false;
    let bracedThen = false;

    if (afterParen === '{') {
      bracedThen = true;
      const close = findBlockClose(rs, i);
      if (close < 0) continue;
      if (!/^\}\s*else\b/.test(rs[close].code)) continue;
      let lastThen = close - 1;
      while (lastThen > i && rs[lastThen].blank) lastThen--;
      if (lastThen <= i || rs[lastThen].indent !== ind + 1 || !isJumpCode(rs[lastThen].code)) continue;
      thenEndsWithJump = true;
      elseIdx = close;
    } else if (afterParen === '') {
      if (i + 2 < rs.length && !rs[i + 1].blank && rs[i + 1].indent === ind + 1 && isJumpCode(rs[i + 1].code)
          && !rs[i + 2].blank && rs[i + 2].indent === ind && /^else\b/.test(rs[i + 2].code)) {
        thenEndsWithJump = true;
        elseIdx = i + 2;
      }
    }
    if (!thenEndsWithJump || elseIdx < 0) continue;

    const elseRec = rs[elseIdx];
    const elseCode = elseRec.code.replace(/^\}\s*/, '');

    // Case A: `} else if (...) {` or `else if (...)` -> split into separate `if`
    if (/^else\s+if\s*\(/.test(elseCode)) {
      const next = rs.slice();
      const newIf = { ...elseRec, code: elseCode.replace(/^else\s+/, '') };
      if (bracedThen) {
        const closeBrace = { ...elseRec, code: '}', cmt: '', lits: [], synthetic: true };
        next.splice(elseIdx, 1, closeBrace, newIf);
      } else {
        next.splice(elseIdx, 1, newIf);
      }
      return next;
    }

    // Case B: `} else {` or `else {` -> unwrap block and unindent by 1
    if (/^else\s*\{$/.test(elseCode)) {
      const elseClose = findBlockClose(rs, elseIdx);
      if (elseClose < 0 || rs[elseClose].code !== '}') continue;
      let hasDecl = false;
      for (let k = elseIdx + 1; k < elseClose; k++) {
        if (!rs[k].blank && rs[k].indent === ind + 1 && isSimpleDeclCode(rs[k].code)) { hasDecl = true; break; }
      }
      if (hasDecl) continue;
      const out = rs.slice(0, elseIdx);
      if (bracedThen) out.push({ ...elseRec, code: '}', cmt: '', lits: [], synthetic: true });
      for (let k = elseIdx + 1; k < elseClose; k++) {
        const x = rs[k];
        out.push(x.blank ? x : { ...x, indent: Math.max(0, x.indent - 1) });
      }
      for (let k = elseClose + 1; k < rs.length; k++) out.push(rs[k]);
      return out;
    }

    // Case C: brace-less `else\n  stmt;`
    if (elseCode === 'else' && elseIdx + 1 < rs.length && !rs[elseIdx + 1].blank && rs[elseIdx + 1].indent === ind + 1) {
      const stmt = rs[elseIdx + 1];
      if (/[{}]/.test(stmt.code) || isSimpleDeclCode(stmt.code) || BRACELESS_CTRL_RE.test(stmt.code)) continue;
      const out = rs.slice(0, elseIdx);
      if (bracedThen) out.push({ ...elseRec, code: '}', cmt: '', lits: [], synthetic: true });
      out.push({ ...stmt, indent: ind });
      for (let k = elseIdx + 2; k < rs.length; k++) out.push(rs[k]);
      return out;
    }
  }
  return null;
}

/** Pass 5a: inline `goto L;` when `L:` is immediately followed by a short (1-3 line) `return` or void tail-exit block. */
function passInlineReturnGoto(rs, ctx = null) {
  // Collect all labels immediately followed by a simple `return` (or 1-line void/noreturn tail)
  const retTargets = new Map();
  const innerDecls = new Set();
  const minIndent = rs.reduce((m, r) => (!r.blank && !isLabelCode(r.code) ? Math.min(m, r.indent) : m), Infinity);
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank) continue;
    if (r.indent > minIndent && isSimpleDeclCode(r.code)) {
      for (const id of identsOf(r.code)) innerDecls.add(id);
    }
    const lb = isLabelCode(r.code);
    if (!lb) continue;
    let nxt = i + 1;
    const epilogue = [];
    let nonRestore = 0;
    let lastNonBlankInd = -1;
    while (nxt < rs.length && epilogue.length < 8) {
      if (rs[nxt].blank || isLabelCode(rs[nxt].code)) { nxt++; continue; }
      const nr = rs[nxt];
      if (lastNonBlankInd < 0) lastNonBlankInd = nr.indent;
      else if (nr.indent !== lastNonBlankInd) break;
      if (nr.lits && nr.lits.length > 0) break;
      if (/^return(?:\s+[^;]+)?;$/.test(nr.code)) break;
      if (isNoreturnStmt(nr.code)) {
        epilogue.push(nr.code);
        nxt++;
        break;
      }
      if (CALLEE_RESTORE_RE.test(nr.code) || (VOID_CAST_STMT_RE.test(nr.code) && !hasSideEffectCond(nr.code))) {
        epilogue.push(nr.code);
        nxt++;
        continue;
      }
      const am = SIMPLE_ASSIGN_EXPR_RE.exec(nr.code);
      const isSimpleStore = !am && /^\*\([^)]+\)\s*\(?[^;{}]+\)?\s*=\s*[^=][^;{}]*;$/.test(nr.code) && !hasSideEffectCond(nr.code);
      if ((am || isSimpleStore) && nonRestore < 5 && nr.code.length <= 180
          && !(am && hasSideEffectCond(am[2]))
          && !/[{}]/.test(nr.code) && !isSimpleDeclCode(nr.code) && !BREAK_OR_CONT_RE.test(nr.code) && !/\bgoto\b/.test(nr.code)) {
        epilogue.push(nr.code);
        nonRestore++;
        nxt++;
        continue;
      }
      break;
    }
    if (epilogue.length > 0 && isNoreturnStmt(epilogue[epilogue.length - 1])) {
      retTargets.set(lb, epilogue);
      continue;
    }
    while (nxt < rs.length && (rs[nxt].blank || isLabelCode(rs[nxt].code))) nxt++;
    if (nxt < rs.length) {
      const nr = rs[nxt];
      if ((!nr.lits || nr.lits.length === 0) && nr.code.length <= 240 && /^return(?:\s+[^;]+)?;$/.test(nr.code)) {
        retTargets.set(lb, [...epilogue, nr.code]);
        continue;
      }
      // 1-line void-function tail statement right at the end of the function (implicit return)
      // REG-PHASE15-BACKEDGE: inlining finish() across an opaque asm
      // makes a later pass discard the asm as dead after a synthetic return.
      if (ctx?.isVoid && epilogue.length === 0 && nr.indent === minIndent && nr.code.length <= 120
          && !/^__asm\b/.test(rs[i - 1]?.code ?? '')
          && (!nr.lits || nr.lits.length === 0) && nr.code.endsWith(';')
          && !/[{}]/.test(nr.code) && !isSimpleDeclCode(nr.code) && !BREAK_OR_CONT_RE.test(nr.code)
          && !/^(?:if|else|while|for|do|switch|goto|case|default)\b/.test(nr.code)) {
        let tail = nxt + 1;
        while (tail < rs.length && rs[tail].blank) tail++;
        if (tail >= rs.length) {
          retTargets.set(lb, [nr.code, 'return;']);
        }
      }
    }
  }
  if (retTargets.size === 0) return null;
  // Exclude any return target whose expression references an inner-block-declared variable
  if (innerDecls.size > 0) {
    for (const [lb, codes] of retTargets) {
      let conflict = false;
      for (let c = 0; c < codes.length; c++) {
        for (const id of identsOf(codes[c])) {
          if (innerDecls.has(id)) { conflict = true; break; }
        }
        if (conflict) break;
      }
      if (conflict) retTargets.delete(lb);
    }
    if (retTargets.size === 0) return null;
  }

  let changed = false;
  const out = [];
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (!r.blank && r.code.includes('goto')) {
      const cgm = /^((?:case\s+-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|default)\s*:\s*)goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(r.code);
      if (cgm) {
        const reps = retTargets.get(cgm[2]);
        if (reps && reps.length === 1) {
          out.push({ ...r, code: `${cgm[1]}${reps[0]}` });
          changed = true;
          continue;
        }
        if (reps && reps.length === 2) {
          const am = SIMPLE_ASSIGN_EXPR_RE.exec(reps[0]);
          const rm = am ? /^return\s+(\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(reps[1]) : null;
          if (am && rm && am[1] === rm[2]) {
            const cast = rm[1] ?? '';
            out.push({ ...r, code: `${cgm[1]}return ${cast}(${am[2].trim()});` });
            changed = true;
            continue;
          }
        }
        if (reps && reps.length >= 2) {
          out.push({ ...r, code: cgm[1].trim() });
          for (let k = 0; k < reps.length; k++) {
            out.push({ ...r, indent: r.indent + 1, code: reps[k], cmt: '' });
          }
          changed = true;
          continue;
        }
      }
      const gm = GOTO_RE.exec(r.code);
      if (gm) {
        const reps = retTargets.get(gm[1]);
        if (reps) {
          // Skip sole-statement `if (c) { goto L; }` at top-level so if-goto structuring rules take precedence
          const prev = i > 0 ? rs[i - 1] : null;
          const next = i + 1 < rs.length ? rs[i + 1] : null;
          if (prev && !prev.blank && prev.indent === r.indent - 1 && prev.indent === minIndent
              && /^if\s*\(/.test(prev.code) && prev.code.endsWith('{')
              && next && !next.blank && next.indent === prev.indent && next.code === '}') {
            out.push(r);
            continue;
          }
          if (reps.length > 1 && isPrecededByBracelessParent(rs, i)) {
            out.push(r);
            continue;
          }
          for (let k = 0; k < reps.length; k++) {
            out.push({ ...r, code: reps[k], cmt: k === 0 ? r.cmt : '' });
          }
          changed = true;
          continue;
        }
      }
    }
    out.push(r);
  }
  return changed ? out : null;
}

/** Pass 5: `if (c) goto L; <middle>; L:` -> `if (!c) { <middle> } L:` and redundant `goto L; L:`. */
function passStructureIfGoto(rs, ctx) {
  // 5a. Drop ALL redundant `goto L;` immediately before `L:` (including stacked labels and across closing `}` of non-else blocks)
  const dropGoto = new Set();
  const hasLabelAt = (startIdx, target) => {
    for (let k = startIdx; k < rs.length; k++) {
      if (rs[k].blank) continue;
      const lb = isLabelCode(rs[k].code);
      if (!lb) return false;
      if (lb === target) return true;
    }
    return false;
  };
  /** True if reaching the closing `}` at `closeIdx` of an enclosing `if`/`else` falls directly through to `target`. */
  const blockExitReachesLabel = (closeIdx, target, depth = 0) => {
    if (depth > 8 || closeIdx < 0 || closeIdx >= rs.length) return false;
    const cRec = rs[closeIdx];
    if (cRec.blank || cRec.code.charCodeAt(0) !== 125) return false; // '}'
    const d = cRec.indent;
    let open = closeIdx - 1;
    while (open >= 0 && (rs[open].blank || rs[open].indent > d || isLabelCode(rs[open].code))) open--;
    if (open < 0 || rs[open].indent !== d) return false;
    if (!/^(?:if\s*\(|\}?\s*else\b)/.test(rs[open].code)) return false;
    // Skip any attached `else if` / `else` chain at indent `d`
    let curClose = closeIdx;
    while (curClose < rs.length && /^\}\s*else\b/.test(rs[curClose].code)) {
      if (!rs[curClose].code.endsWith('{')) return false;
      curClose = findBlockClose(rs, curClose);
      if (curClose < 0) return false;
    }
    if (rs[curClose].code !== '}') return false;
    let next = curClose + 1;
    while (next < rs.length && rs[next].blank) next++;
    if (next >= rs.length) return false;
    if (hasLabelAt(next, target)) return true;
    if (rs[next].indent === d - 1 && rs[next].code.charCodeAt(0) === 125) {
      return blockExitReachesLabel(next, target, depth + 1);
    }
    return false;
  };
  for (let i = 0; i + 1 < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 103) continue; // 'g'
    const gm = GOTO_RE.exec(r.code);
    if (!gm || isPrecededByBracelessParent(rs, i)) continue;
    if (hasLabelAt(i + 1, gm[1])) {
      dropGoto.add(i);
      continue;
    }
    let next = i + 1;
    while (next < rs.length && rs[next].blank) next++;
    if (next < rs.length && rs[next].indent === r.indent - 1 && rs[next].code.charCodeAt(0) === 125) {
      if (blockExitReachesLabel(next, gm[1])) {
        dropGoto.add(i);
      }
    }
  }
  if (dropGoto.size > 0) {
    return rs.filter((_, idx) => !dropGoto.has(idx));
  }

  // Collect goto + GNU `&&label` reference counts once for 5b/5c internal-label safety checks (1:1 with C++)
  const gotoRefCounts = new Map();
  const labelPositions = new Map();
  const addRef = (lb) => gotoRefCounts.set(lb, (gotoRefCounts.get(lb) ?? 0) + 1);
  for (let ri = 0; ri < rs.length; ri++) {
    if (rs[ri].blank) continue;
    const rc = rs[ri].code;
    const label = isLabelCode(rc);
    if (label) labelPositions.set(label, ri);
    if (rc.includes('goto')) {
      for (const gm of rc.matchAll(/\bgoto\s+([A-Za-z_]\w*)\s*;/g)) addRef(gm[1]);
    }
    if (rc.includes('&&')) {
      let pos = 0;
      while (pos + 2 < rc.length) {
        const at = rc.indexOf('&&', pos);
        if (at < 0) break;
        let prev = at - 1;
        while (prev >= 0 && /\s/.test(rc[prev])) prev--;
        const unaryOk = prev < 0 || (!/[A-Za-z0-9_]/.test(rc[prev]) && rc[prev] !== ')' && rc[prev] !== ']');
        if (unaryOk) {
          const lm = /^\s*([A-Za-z_]\w*)/.exec(rc.slice(at + 2));
          if (lm) addRef(lm[1]);
        }
        pos = at + 2;
      }
    }
  }
  const isInternalLabelSafe = (lb, regionStart, regionEnd) => {
    const totalRefs = gotoRefCounts.get(lb) ?? 0;
    if (totalRefs === 0) return true;
    let innerGotos = 0;
    for (let m = regionStart; m < regionEnd; m++) {
      if (rs[m].blank) continue;
      const mc = rs[m].code;
      if (!mc.includes('goto')) continue;
      for (const gm of mc.matchAll(/\bgoto\s+([A-Za-z_]\w*)\s*;/g)) {
        if (gm[1] === lb) innerGotos++;
      }
    }
    return innerGotos === totalRefs;
  };
  const MAX_FORWARD_SKIP_LINES = 160;

  // 5b. Invert `if (c) goto L; <middle>; L:` (including consecutive guards to the same `L` & balanced nested blocks up to 160 lines)
  for (let i = 0; i < rs.length; i++) {
    const first = matchIfGoto(rs, i);
    if (!first) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    const ind = rs[i].indent;
    const targetLabel = first.label;

    const guards = [first];
    let cursor = first.endIdx + 1;
    while (cursor < rs.length) {
      if (rs[cursor].blank) { cursor++; continue; }
      if (rs[cursor].indent !== ind) break;
      const nxt = matchIfGoto(rs, cursor);
      if (!nxt || nxt.label !== targetLabel) break;
      guards.push(nxt);
      cursor = nxt.endIdx + 1;
    }

    let labelIdx = -1;
    let safeMiddle = true;
    let midDepth = 0;
    let nonBlankMid = 0;
    const innerLabels = [];
    for (let j = cursor; j < rs.length; j++) {
      if (rs[j].blank) continue;
      const jc = rs[j].code;
      const lb = isLabelCode(jc);
      if (lb != null) {
        if (midDepth === 0 && (lb === targetLabel || hasLabelAt(j, targetLabel))) { labelIdx = j; break; }
        innerLabels.push(lb);
        nonBlankMid++;
        if (nonBlankMid > MAX_FORWARD_SKIP_LINES) { safeMiddle = false; break; }
        continue;
      }
      nonBlankMid++;
      if (nonBlankMid > MAX_FORWARD_SKIP_LINES) { safeMiddle = false; break; }
      if (midDepth === 0 && rs[j].indent === ind - 1 && jc.charCodeAt(0) === 125) {
        if (blockExitReachesLabel(j, targetLabel)) { labelIdx = j; nonBlankMid--; break; }
        safeMiddle = false;
        break;
      }
      if (rs[j].indent < ind) { safeMiddle = false; break; }
      if (midDepth === 0) {
        if (jc.charCodeAt(0) === 125 || /^else\b/.test(jc) || CASE_RE.test(jc) || DEFAULT_RE.test(jc) || isSimpleDeclCode(jc)) {
          safeMiddle = false;
          break;
        }
      }
      for (let k = 0; k < jc.length; k++) {
        if (jc.charCodeAt(k) === 123) midDepth++;
        else if (jc.charCodeAt(k) === 125) midDepth--;
      }
      if (midDepth < 0) { safeMiddle = false; break; }
    }
    if (!safeMiddle || labelIdx < 0 || midDepth !== 0) continue;
    if (nonBlankMid === 0) continue;
    // REG-PHASE15-BACKEDGE (wasm-phase15-ida-style-full-parity):
    // if (done) goto exit; goto loop; asm(...); exit: must leave the
    // backward edge visible to passStructureBackedgeWhileOne.
    const latch = GOTO_RE.exec(rs[cursor].code);
    if (latch && nonBlankMid > 1 && labelPositions.get(latch[1]) < i &&
        /^__asm\b/.test(rs[cursor + 1].code)) continue;
    let innerOk = true;
    for (const ilb of innerLabels) {
      if (!isInternalLabelSafe(ilb, cursor, labelIdx)) { innerOk = false; break; }
    }
    if (!innerOk) continue;
    if (guards.length > 1 && guards.some((g) => g.lits.length > 0)) continue;

    const negParts = guards.map((g) => ctx.negate(g.cond));
    const combinedCond = negParts.length === 1
      ? negParts[0]
      : negParts.map((p) => wrapCondForOp(p, '&&')).join(' && ');

    const header = ctx.makeRec(first.rec.src, ind, `if (${combinedCond}) {`, first.lits, '', { kind: 'ctrl' });
    const closer = ctx.makeRec(first.rec.src, ind, '}', [], '', { kind: 'ctrl', synthetic: true });
    const out = rs.slice(0, i);
    out.push(header);
    for (let j = cursor; j < labelIdx; j++) {
      const x = rs[j];
      out.push(x.blank ? x : { ...x, indent: x.indent + 1 });
    }
    out.push(closer);
    for (let j = labelIdx; j < rs.length; j++) out.push(rs[j]);
    return out;
  }

  // 5c. Fold `if (c) { <stmts>; goto L; } <middle>; L:` -> `if (c) { <stmts>; } else { <middle>; } L:`
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    const cond = ifHead(r.code);
    if (cond == null) continue;
    const ind = r.indent;
    const close = findBlockClose(rs, i);
    if (close < 0 || rs[close].code !== '}') continue;
    let lastInThen = close - 1;
    while (lastInThen > i && rs[lastInThen].blank) lastInThen--;
    if (lastInThen <= i + 1 || rs[lastInThen].indent !== ind + 1) continue;
    const gm = GOTO_RE.exec(rs[lastInThen].code);
    if (!gm) continue;
    // Do not strip `goto L;` if preceded by a label or brace-less parent inside `then`
    let prevInThen = lastInThen - 1;
    while (prevInThen > i && rs[prevInThen].blank) prevInThen--;
    if (prevInThen > i && (isLabelCode(rs[prevInThen].code) || BRACELESS_CTRL_RE.test(rs[prevInThen].code))) continue;
    const targetLabel = gm[1];

    let labelIdx = -1;
    let safeMiddle = true;
    let midDepth = 0;
    let nonBlankMid = 0;
    const innerLabels = [];
    for (let j = close + 1; j < rs.length; j++) {
      if (rs[j].blank) continue;
      const jc = rs[j].code;
      const lb = isLabelCode(jc);
      if (lb != null) {
        if (midDepth === 0 && (lb === targetLabel || hasLabelAt(j, targetLabel))) { labelIdx = j; break; }
        innerLabels.push(lb);
        nonBlankMid++;
        if (nonBlankMid > MAX_FORWARD_SKIP_LINES) { safeMiddle = false; break; }
        continue;
      }
      nonBlankMid++;
      if (nonBlankMid > MAX_FORWARD_SKIP_LINES) { safeMiddle = false; break; }
      if (midDepth === 0 && rs[j].indent === ind - 1 && jc.charCodeAt(0) === 125) {
        if (blockExitReachesLabel(j, targetLabel)) { labelIdx = j; nonBlankMid--; break; }
        safeMiddle = false;
        break;
      }
      if (rs[j].indent < ind) { safeMiddle = false; break; }
      if (midDepth === 0) {
        if (jc.charCodeAt(0) === 125 || /^else\b/.test(jc) || CASE_RE.test(jc) || DEFAULT_RE.test(jc) || isSimpleDeclCode(jc)) {
          safeMiddle = false;
          break;
        }
      }
      for (let k = 0; k < jc.length; k++) {
        if (jc.charCodeAt(k) === 123) midDepth++;
        else if (jc.charCodeAt(k) === 125) midDepth--;
      }
      if (midDepth < 0) { safeMiddle = false; break; }
    }
    if (!safeMiddle || labelIdx < 0 || midDepth !== 0) continue;
    if (nonBlankMid === 0) continue;
    let innerOk = true;
    for (const ilb of innerLabels) {
      if (!isInternalLabelSafe(ilb, close + 1, labelIdx)) { innerOk = false; break; }
    }
    if (!innerOk) continue;

    const out = rs.slice(0, lastInThen);
    for (let j = lastInThen + 1; j < close; j++) out.push(rs[j]);
    out.push(ctx.makeRec(r.src, ind, '} else {', [], '', { kind: 'ctrl', synthetic: true }));
    for (let j = close + 1; j < labelIdx; j++) {
      const x = rs[j];
      out.push(x.blank ? x : { ...x, indent: x.indent + 1 });
    }
    out.push(ctx.makeRec(r.src, ind, '}', [], '', { kind: 'ctrl', synthetic: true }));
    for (let j = labelIdx; j < rs.length; j++) out.push(rs[j]);
    return out;
  }

  // 5d. Same-target merge: `if (c) { <stmts>; goto L; } <middle>; goto L;`
  //     -> `if (c) { <stmts>; } else { <middle>; } goto L;`
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    const cond = ifHead(r.code);
    if (cond == null) continue;
    const ind = r.indent;
    const close = findBlockClose(rs, i);
    if (close < 0 || rs[close].code !== '}') continue;
    let lastInThen = close - 1;
    while (lastInThen > i && rs[lastInThen].blank) lastInThen--;
    if (lastInThen <= i || rs[lastInThen].indent !== ind + 1) continue;
    const gm = GOTO_RE.exec(rs[lastInThen].code);
    if (!gm) continue;
    let prevInThen = lastInThen - 1;
    while (prevInThen > i && rs[prevInThen].blank) prevInThen--;
    if (prevInThen > i && (isLabelCode(rs[prevInThen].code) || BRACELESS_CTRL_RE.test(rs[prevInThen].code))) continue;
    const targetLabel = gm[1];

    let sameGotoIdx = -1;
    let safeMiddle = true;
    for (let j = close + 1; j < rs.length; j++) {
      if (rs[j].blank) continue;
      if (isLabelCode(rs[j].code)) { safeMiddle = false; break; }
      if (rs[j].indent < ind) { safeMiddle = false; break; }
      if (rs[j].indent === ind) {
        const gm2 = GOTO_RE.exec(rs[j].code);
        if (gm2) {
          if (gm2[1] === targetLabel) sameGotoIdx = j;
          break;
        }
        if (rs[j].code.charCodeAt(0) === 125 || CASE_RE.test(rs[j].code) || DEFAULT_RE.test(rs[j].code) || isSimpleDeclCode(rs[j].code)) {
          safeMiddle = false;
          break;
        }
      }
    }
    if (!safeMiddle || sameGotoIdx < 0) continue;
    let hasMid = false;
    for (let j = close + 1; j < sameGotoIdx; j++) if (!rs[j].blank) { hasMid = true; break; }
    if (!hasMid) continue;

    const thenOnlyGoto = prevInThen <= i;
    const out = rs.slice(0, i);
    if (thenOnlyGoto) {
      out.push(ctx.makeRec(r.src, ind, `if (${ctx.negate(cond)}) {`, r.lits, '', { kind: 'ctrl' }));
      for (let j = close + 1; j < sameGotoIdx; j++) {
        const x = rs[j];
        out.push(x.blank ? x : { ...x, indent: x.indent + 1 });
      }
      out.push(ctx.makeRec(r.src, ind, '}', [], '', { kind: 'ctrl', synthetic: true }));
    } else {
      for (let j = i; j < lastInThen; j++) out.push(rs[j]);
      for (let j = lastInThen + 1; j < close; j++) out.push(rs[j]);
      out.push(ctx.makeRec(r.src, ind, '} else {', [], '', { kind: 'ctrl', synthetic: true }));
      for (let j = close + 1; j < sameGotoIdx; j++) {
        const x = rs[j];
        out.push(x.blank ? x : { ...x, indent: x.indent + 1 });
      }
      out.push(ctx.makeRec(r.src, ind, '}', [], '', { kind: 'ctrl', synthetic: true }));
    }
    for (let j = sameGotoIdx; j < rs.length; j++) out.push(rs[j]);
    return out;
  }

  // 5e. Short-middle nested tail-if fold:
  //     `if (c1) { <pre>; if (c2) { <A>; goto L; } } <short_mid (1-2 simple stmts)>; L:`
  //     -> `if (c1) { <pre>; if (c2) { <A>; } else { <short_mid>; } } else { <short_mid>; } L:`
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 105 || !/^if\s*\(/.test(r.code)) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    if (ifHead(r.code) == null) continue;
    const ind = r.indent;
    const close = findBlockClose(rs, i);
    if (close < 0 || rs[close].code !== '}') continue;

    // Find the last statement inside `if (c1)`; it must be a nested `if (c2)` ending in `goto L;`
    let innerEnd = close - 1;
    while (innerEnd > i && rs[innerEnd].blank) innerEnd--;
    if (innerEnd <= i) continue;

    let innerStart = -1;
    let targetLabel = null;
    let innerBodyStart = -1;
    let innerBodyEnd = -1;
    let innerCond = null;
    let innerRec = null;

    if (rs[innerEnd].indent === ind + 1 && rs[innerEnd].code === '}') {
      // Braced inner `if (c2) { <A>; goto L; }`
      let open = innerEnd - 1;
      while (open > i && (rs[open].blank || rs[open].indent > ind + 1 || isLabelCode(rs[open].code))) open--;
      if (open > i && rs[open].indent === ind + 1 && /^if\s*\(/.test(rs[open].code) && !isPrecededByBracelessParent(rs, open)) {
        const ic = ifHead(rs[open].code);
        if (ic != null) {
          let lastIn = innerEnd - 1;
          while (lastIn > open && rs[lastIn].blank) lastIn--;
          const gm = lastIn > open && rs[lastIn].indent === ind + 2 ? GOTO_RE.exec(rs[lastIn].code) : null;
          let prevIn = lastIn - 1;
          while (prevIn > open && rs[prevIn].blank) prevIn--;
          if (gm && !(prevIn > open && (isLabelCode(rs[prevIn].code) || BRACELESS_CTRL_RE.test(rs[prevIn].code)))) {
            innerStart = open;
            targetLabel = gm[1];
            innerBodyStart = open + 1;
            innerBodyEnd = lastIn; // exclusive of goto L;
            innerCond = ic;
            innerRec = rs[open];
          }
        }
      }
    } else if (rs[innerEnd].indent === ind + 2 && GOTO_RE.test(rs[innerEnd].code)) {
      // Braceless 2-line `if (c2)\n  goto L;`
      let prev = innerEnd - 1;
      while (prev > i && rs[prev].blank) prev--;
      if (prev > i && rs[prev].indent === ind + 1 && !isPrecededByBracelessParent(rs, prev)) {
        const mg = matchIfGoto(rs, prev);
        if (mg && mg.endIdx === innerEnd) {
          innerStart = prev;
          targetLabel = mg.label;
          innerBodyStart = innerEnd;
          innerBodyEnd = innerEnd; // empty <A>
          innerCond = mg.cond;
          innerRec = mg.rec;
        }
      }
    }
    if (innerStart < 0 || !targetLabel) continue;

    // Collect short middle (1-2 simple statements, no labels/decls/braces/jumps) between close and L:
    const mid = [];
    let labelIdx = -1;
    let ok = true;
    for (let j = close + 1; j < rs.length; j++) {
      if (rs[j].blank) continue;
      const lb = isLabelCode(rs[j].code);
      if (lb === targetLabel) { labelIdx = j; break; }
      if (lb != null) { ok = false; break; }
      if (rs[j].indent !== ind) { ok = false; break; }
      if (rs[j].code.charCodeAt(0) === 125 || /[{}]/.test(rs[j].code) || isSimpleDeclCode(rs[j].code)
          || isJumpCode(rs[j].code) || /^(?:if|else|while|for|do|switch|case|default)\b/.test(rs[j].code)) {
        ok = false;
        break;
      }
      mid.push(rs[j]);
      if (mid.length > 2) { ok = false; break; }
    }
    if (!ok || labelIdx < 0 || mid.length === 0) continue;

    // Check if <A> has any non-blank statements
    let hasA = false;
    for (let j = innerBodyStart; j < innerBodyEnd; j++) if (!rs[j].blank) { hasA = true; break; }

    const out = rs.slice(0, innerStart);
    if (hasA) {
      out.push(ctx.makeRec(innerRec.src, ind + 1, `if (${innerCond}) {`, innerRec.lits ?? [], '', { kind: 'ctrl' }));
      for (let j = innerBodyStart; j < innerBodyEnd; j++) out.push(rs[j]);
      out.push(ctx.makeRec(innerRec.src, ind + 1, '} else {', [], '', { kind: 'ctrl', synthetic: true }));
      for (let m = 0; m < mid.length; m++) out.push({ ...mid[m], indent: ind + 2 });
      out.push(ctx.makeRec(innerRec.src, ind + 1, '}', [], '', { kind: 'ctrl', synthetic: true }));
    } else {
      out.push(ctx.makeRec(innerRec.src, ind + 1, `if (${ctx.negate(innerCond)}) {`, innerRec.lits ?? [], '', { kind: 'ctrl' }));
      for (let m = 0; m < mid.length; m++) out.push({ ...mid[m], indent: ind + 2 });
      out.push(ctx.makeRec(innerRec.src, ind + 1, '}', [], '', { kind: 'ctrl', synthetic: true }));
    }
    out.push(ctx.makeRec(r.src, ind, '} else {', [], '', { kind: 'ctrl', synthetic: true }));
    for (let m = 0; m < mid.length; m++) out.push({ ...mid[m], indent: ind + 1 });
    out.push(ctx.makeRec(r.src, ind, '}', [], '', { kind: 'ctrl', synthetic: true }));
    for (let j = labelIdx; j < rs.length; j++) out.push(rs[j]);
    return out;
  }
  return null;
}

/** True if `rs[start..end)` contains a `break;` outside inner loops/switches or a `continue;` outside inner loops. */
function hasUnscopedBreakOrContinue(rs, start, end) {
  const stack = [];
  let loopDepth = 0;
  let switchDepth = 0;
  for (let k = start; k < end; k++) {
    const r = rs[k];
    if (r.blank) continue;
    const ind = r.indent;
    const c = r.code;
    while (stack.length > 0 && ind <= stack[stack.length - 1].indent) {
      if (ind === stack[stack.length - 1].indent && c.charCodeAt(0) === 125) {
        const top = stack.pop();
        if (top.isSwitch) switchDepth--;
        else loopDepth--;
        break;
      }
      if (isLabelCode(c) || CASE_RE.test(c) || DEFAULT_RE.test(c)) break;
      const top = stack.pop();
      if (top.isSwitch) switchDepth--;
      else loopDepth--;
    }
    if (loopDepth === 0 && switchDepth === 0 && /\bbreak\s*;/.test(c)) {
      return true;
    }
    if (loopDepth === 0 && /\bcontinue\s*;/.test(c)) {
      return true;
    }
    let opensLoop = c.charCodeAt(c.length - 1) === 123 && LOOP_OPEN_RE.test(c);
    let opensSwitch = !opensLoop && c.charCodeAt(c.length - 1) === 123 && /^switch\b/.test(c);
    if (!opensLoop && !opensSwitch) {
      let isAllmanSw = false;
      let isAllmanHdr = false;
      if (/^(?:while|for)\b/.test(c) || c === 'do') {
        isAllmanHdr = !c.endsWith('{') && !c.endsWith(';');
      } else if (/^switch\b/.test(c)) {
        isAllmanHdr = !c.endsWith('{') && !c.endsWith(';');
        isAllmanSw = true;
      }
      let allmanBraceIdx = 0;
      if (isAllmanHdr) {
        let nk = k + 1;
        while (nk < end && rs[nk].blank) nk++;
        if (nk < end && rs[nk].indent === ind && rs[nk].code === '{') {
          opensLoop = !isAllmanSw;
          opensSwitch = isAllmanSw;
          allmanBraceIdx = nk;
        }
      }
      if (opensLoop || opensSwitch) {
        if (stack.length >= 128) return true;
        stack.push({ indent: ind, isSwitch: opensSwitch });
        if (opensSwitch) switchDepth++;
        else loopDepth++;
        if (allmanBraceIdx > k) k = allmanBraceIdx;
        continue;
      }
    }
    if (opensLoop || opensSwitch) {
      if (stack.length >= 128) return true;
      stack.push({ indent: ind, isSwitch: opensSwitch });
      if (opensSwitch) switchDepth++;
      else loopDepth++;
    }
  }
  return false;
}

/**
 * Pattern A3: structure single-ref unconditional back-edge `L: <body> goto L;` into `while (1) { <body> }`.
 */
function passStructureBackedgeWhileOne(rs, ctx) {
  const refCounts = new Map();
  const refPos = new Map();
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank) continue;
    const c = r.code;
    if (isLabelCode(c)) continue;
    if (c.includes('goto')) {
      for (const m of c.matchAll(/\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) {
        refCounts.set(m[1], (refCounts.get(m[1]) ?? 0) + 1);
        refPos.set(m[1], i);
      }
    }
    if (c.includes('&&')) {
      for (const m of c.matchAll(/&&\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
        refCounts.set(m[1], (refCounts.get(m[1]) ?? 0) + 2);
        refPos.set(m[1], i);
      }
    }
  }

  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank) continue;
    const lb = isLabelCode(r.code);
    if (!lb) continue;

    // (a) Strictly single reference (`ref_count == 1`)
    if (refCounts.get(lb) !== 1) continue;
    const gIdx = refPos.get(lb);
    if (gIdx === undefined || gIdx <= i) continue;

    const gm = GOTO_RE.exec(rs[gIdx].code);
    if (!gm || gm[1] !== lb) continue;

    // (b) Exact indent match between label and `goto lbl;` (also allowing top-level flush-left label at indent 0 with `goto` at `ctx.minInd`)
    const lblInd = r.indent;
    const gotoInd = rs[gIdx].indent;
    if (!(lblInd === gotoInd || (lblInd === 0 && gotoInd === ctx.minInd))) continue;
    const loopInd = gotoInd;

    // (c) Neither the label `i` nor `goto lbl;` (`gIdx`) may be preceded by a braceless control statement
    if (isPrecededByBracelessParent(rs, i)) continue;
    let prevLbl = i - 1;
    while (prevLbl >= 0 && rs[prevLbl].blank) prevLbl--;
    if (prevLbl >= 0 && BRACELESS_CTRL_RE.test(rs[prevLbl].code)) continue;
    if (isPrecededByBracelessParent(rs, gIdx)) continue;
    let prevNb = gIdx - 1;
    while (prevNb > i && rs[prevNb].blank) prevNb--;
    if (prevNb <= i) continue; // empty body
    if (BRACELESS_CTRL_RE.test(rs[prevNb].code)) continue;

    // Verify intermediate lines: indent >= loopInd, balanced braces (never negative even mid-line), no top-level `}` / `case` / `default` / decl
    let ok = true;
    let braceDepth = 0;
    for (let k = i + 1; k < gIdx; k++) {
      if (rs[k].blank) continue;
      if (rs[k].indent < loopInd) { ok = false; break; }
      const kc = rs[k].code;
      if (rs[k].indent === loopInd && braceDepth === 0) {
        if (kc.charCodeAt(0) === 125 || CASE_RE.test(kc) || DEFAULT_RE.test(kc) || isSimpleDeclCode(kc)) {
          ok = false;
          break;
        }
      }
      for (let ci = 0; ci < kc.length; ci++) {
        const ch = kc.charCodeAt(ci);
        if (ch === 123) {
          braceDepth++;
        } else if (ch === 125) {
          braceDepth--;
          if (braceDepth < 0) { ok = false; break; }
        }
      }
      if (!ok) break;
    }
    if (!ok || braceDepth !== 0) continue;

    // (d) No raw `break;` / `continue;` outside inner loop / switch
    if (hasUnscopedBreakOrContinue(rs, i + 1, gIdx)) continue;

    const out = rs.slice(0, i);
    out.push(ctx.makeRec(r.src, loopInd, 'while (1) {', [], '', { kind: 'ctrl' }));
    for (let k = i + 1; k < gIdx; k++) {
      const x = rs[k];
      out.push(x.blank ? x : { ...x, indent: x.indent + 1 });
    }
    out.push(ctx.makeRec(rs[gIdx].src, loopInd, '}', [], '', { kind: 'ctrl', synthetic: true }));
    for (let k = gIdx + 1; k < rs.length; k++) out.push(rs[k]);
    return out;
  }

  return null;
}

function hasTrailingElseAfter(rs, endIdx, ind) {
  let j = endIdx + 1;
  while (j < rs.length && rs[j].blank) j++;
  if (j >= rs.length || rs[j].indent !== ind) return false;
  return /^(?:\}\s*)?else\b/.test(rs[j].code);
}

/** Pass 16c: Conditional back-edge `L: <body> if (cond) goto L;` (Form 1/2/3) -> `do { <body> } while (cond);`. */
function passStructureBackedgeDoWhile(rs, ctx) {
  const MAX_LOOP_SPAN = 256;
  const refs = new Map(); // label -> { count, minPos, maxPos, hasAddr }
  const addRef = (lb, idx, inc, isAddr) => {
    const cur = refs.get(lb);
    if (cur) {
      cur.count += inc;
      if (idx < cur.minPos) cur.minPos = idx;
      if (idx > cur.maxPos) cur.maxPos = idx;
      if (isAddr) cur.hasAddr = true;
    } else {
      refs.set(lb, { count: inc, minPos: idx, maxPos: idx, hasAddr: isAddr });
    }
  };

  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank) continue;
    const c = r.code;
    if (isLabelCode(c)) continue;
    if (c.includes('goto')) {
      for (const m of c.matchAll(/\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) {
        addRef(m[1], i, 1, false);
      }
    }
    if (c.includes('&&')) {
      for (const m of c.matchAll(/&&\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
        addRef(m[1], i, 2, true);
      }
    }
  }

  for (let i = 0; i + 1 < rs.length; i++) {
    const r = rs[i];
    if (r.blank) continue;
    const lb = isLabelCode(r.code);
    if (!lb) continue;

    // Strictly single reference (`refs[L].count === 1`), zero `&&L` computed-goto refs
    const ri = refs.get(lb);
    if (!ri || ri.count !== 1 || ri.hasAddr || ri.maxPos <= i) continue;
    const gIdx = ri.maxPos;

    // Match Form 1 (`if (cond) goto L;`), Form 2 (`if (cond)\n goto L;`), or Form 3 (`if (cond) {\n goto L;\n}`)
    let ifIdx = -1;
    let endIdx = -1;
    let m = matchIfGoto(rs, gIdx);
    if (m && m.label === lb && m.endIdx === gIdx) {
      ifIdx = gIdx;
      endIdx = m.endIdx;
    } else {
      m = null;
      const gm = GOTO_RE.exec(rs[gIdx].code);
      if (gm && gm[1] === lb) {
        let cand = gIdx - 1;
        while (cand > i && rs[cand].blank) cand--;
        if (cand > i) {
          const cm = matchIfGoto(rs, cand);
          if (cm && cm.label === lb && cm.endIdx >= gIdx && cm.endIdx < rs.length) {
            m = cm;
            ifIdx = cand;
            endIdx = cm.endIdx;
          }
        }
      }
    }
    if (!m || ifIdx <= i || endIdx - i > MAX_LOOP_SPAN) continue;

    // Reject `ifIdx` starting with `else` / `} else`
    const ifCode = rs[ifIdx].code;
    if (ifCode.startsWith('else') || ifCode.startsWith('}')) continue;

    // Exact indent match (also allowing flush-left label at indent 0 with `if` at `ctx.minInd`)
    const lblInd = r.indent;
    const loopInd = rs[ifIdx].indent;
    if (!(lblInd === loopInd || (lblInd === 0 && loopInd === ctx.minInd))) continue;

    // Reject trailing `else` / `} else` after `endIdx` on ALL 3 forms (explicitly including Form 3)
    if (hasTrailingElseAfter(rs, endIdx, loopInd)) continue;

    // Reject braceless control parent on BOTH `labelIdx` (`i`) and `ifIdx`, and reject empty body
    if (isPrecededByBracelessParent(rs, i)) continue;
    let prevLbl = i - 1;
    while (prevLbl >= 0 && rs[prevLbl].blank) prevLbl--;
    if (prevLbl >= 0 && BRACELESS_CTRL_RE.test(rs[prevLbl].code)) continue;
    if (isPrecededByBracelessParent(rs, ifIdx)) continue;
    let prevNb = ifIdx - 1;
    while (prevNb > i && rs[prevNb].blank) prevNb--;
    if (prevNb <= i) continue; // empty body
    if (BRACELESS_CTRL_RE.test(rs[prevNb].code)) continue;

    // Verify body [i + 1, ifIdx): indent >= loopInd, mid-line braceDepth >= 0, final === 0,
    // no top-level `}` / `case` / `default` / decl, no inner label referenced from outside [i, endIdx]
    let ok = true;
    let braceDepth = 0;
    for (let k = i + 1; k < ifIdx; k++) {
      if (rs[k].blank) continue;
      if (rs[k].indent < loopInd) { ok = false; break; }
      const kc = rs[k].code;
      if (rs[k].indent === loopInd && braceDepth === 0) {
        if (kc.charCodeAt(0) === 125 || CASE_RE.test(kc) || DEFAULT_RE.test(kc) || isSimpleDeclCode(kc)) {
          ok = false;
          break;
        }
      }
      const innerLb = isLabelCode(kc);
      if (innerLb) {
        const iri = refs.get(innerLb);
        if (iri && (iri.hasAddr || iri.minPos < i || iri.maxPos > endIdx)) {
          ok = false;
          break;
        }
      }
      for (let ci = 0; ci < kc.length; ci++) {
        const ch = kc.charCodeAt(ci);
        if (ch === 123) {
          braceDepth++;
        } else if (ch === 125) {
          braceDepth--;
          if (braceDepth < 0) { ok = false; break; }
        }
      }
      if (!ok) break;
    }
    if (!ok || braceDepth !== 0) continue;

    // No raw `break;` / `continue;` outside inner loop / switch
    if (hasUnscopedBreakOrContinue(rs, i + 1, ifIdx)) continue;

    const out = rs.slice(0, i);
    out.push(ctx.makeRec(r.src, loopInd, 'do {', [], '', { kind: 'ctrl' }));
    for (let k = i + 1; k < ifIdx; k++) {
      const x = rs[k];
      out.push(x.blank ? x : { ...x, indent: x.indent + 1 });
    }
    out.push(ctx.makeRec(rs[ifIdx].src, loopInd, `} while (${m.cond});`, m.lits, '', { kind: 'ctrl' }));
    for (let k = endIdx + 1; k < rs.length; k++) out.push(rs[k]);
    return out;
  }

  return null;
}

/** Pass 5e: move a single-ref, non-fallthrough, return-terminated label block to its sole `goto L;` site. */
function passMoveSingleRefReturnBlock(rs) {
  const gotoCounts = new Map();
  const gotoPos = new Map();
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || !r.code.includes('goto')) continue;
    for (const m of r.code.matchAll(/\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) {
      gotoCounts.set(m[1], (gotoCounts.get(m[1]) ?? 0) + 1);
      gotoPos.set(m[1], i);
    }
  }
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank) continue;
    const lb = isLabelCode(r.code);
    if (!lb || gotoCounts.get(lb) !== 1) continue;
    const gIdx = gotoPos.get(lb);
    if (gIdx === undefined) continue;
    const gCode = rs[gIdx].code;
    const isPlainGoto = GOTO_RE.test(gCode);
    const caseGotoM = !isPlainGoto
      ? /^((?:case\s+-?(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*|default)\s*:)\s*goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(gCode)
      : null;
    if (!isPlainGoto && (!caseGotoM || caseGotoM[2] !== lb)) continue;
    if (isPlainGoto && isPrecededByBracelessParent(rs, gIdx)) continue;

    // Must not be reachable by fallthrough
    let prev = i - 1;
    while (prev >= 0 && rs[prev].blank) prev--;
    if (prev < 0 || !isJumpCode(rs[prev].code)) continue;

    // Collect straight-line return-terminated block after label (allowing simple `if (c) return ...;`)
    let firstStmt = i + 1;
    while (firstStmt < rs.length && rs[firstStmt].blank) firstStmt++;
    if (firstStmt >= rs.length) continue;
    const blockInd = rs[firstStmt].indent;
    const block = [];
    let end = firstStmt;
    let valid = true;
    while (end < rs.length) {
      const cur = rs[end];
      if (cur.blank) { end++; continue; }
      if (isLabelCode(cur.code)) break;
      if (cur.indent < blockInd || (cur.indent === blockInd && cur.code.charCodeAt(0) === 125)) break;
      if (cur.indent !== blockInd) { valid = false; break; }
      if (isSimpleDeclCode(cur.code) || BREAK_OR_CONT_RE.test(cur.code)) { valid = false; break; }
      // Allow balanced `if`/`else` sub-blocks (no labels, no decls, no loops/switch, no break/continue)
      if (/^if\s*\(/.test(cur.code)) {
        if (cur.code.endsWith('{')) {
          let chainClose = findBlockClose(rs, end);
          let chainOk = chainClose > end;
          while (chainOk && /^\}\s*else\b/.test(rs[chainClose].code)) {
            if (!rs[chainClose].code.endsWith('{')) { chainOk = false; break; }
            chainClose = findBlockClose(rs, chainClose);
            if (chainClose < 0) { chainOk = false; break; }
          }
          if (chainOk && rs[chainClose].code === '}') {
            for (let m = end; m <= chainClose; m++) {
              const mc = rs[m].code;
              if (!rs[m].blank && (isLabelCode(mc) || isSimpleDeclCode(mc) || BREAK_OR_CONT_RE.test(mc)
                  || /^(?:while|for|do|switch|case|default)\b/.test(mc))) {
                chainOk = false;
                break;
              }
            }
            if (chainOk) {
              for (let m = end; m <= chainClose; m++) block.push(rs[m]);
              end = chainClose + 1;
              if (block.length > 24) { valid = false; break; }
              continue;
            }
          }
        }
        const open = cur.code.indexOf('(');
        const close = open >= 0 ? matchParen(cur.code, open) : -1;
        if (close > open) {
          const rest = cur.code.slice(close + 1).trim();
          if (rest === '' && rs[end + 1] && !rs[end + 1].blank && rs[end + 1].indent === blockInd + 1
              && isReturnStmt(rs[end + 1].code) && !/[{}]/.test(rs[end + 1].code)) {
            const afterIf = rs[end + 2];
            if (!afterIf || afterIf.blank || afterIf.indent !== blockInd || !/^else\b/.test(afterIf.code)) {
              block.push(cur, rs[end + 1]);
              end += 2;
              if (block.length > 24) { valid = false; break; }
              continue;
            }
          } else if (isReturnStmt(rest) && !/[{}]/.test(rest)) {
            const afterIf = rs[end + 1];
            if (!afterIf || afterIf.blank || afterIf.indent !== blockInd || !/^else\b/.test(afterIf.code)) {
              block.push(cur);
              end++;
              if (block.length > 24) { valid = false; break; }
              continue;
            }
          }
        }
        valid = false;
        break;
      }
      if (cur.code.charCodeAt(0) === 123 && isBalancedSingleLineBlock(cur.code) && !/\bgoto\b/.test(cur.code)) {
        block.push(cur);
        end++;
        if (block.length > 24) { valid = false; break; }
        continue;
      }
      if (/[{}]/.test(cur.code) || /^(?:else|while|for|do|switch|case|default)\b/.test(cur.code)) { valid = false; break; }
      block.push(cur);
      end++;
      if (isReturnStmt(cur.code) || isNoreturnStmt(cur.code)) break;
      if (block.length > 24) { valid = false; break; }
    }
    if (!valid || block.length === 0 || !(isReturnStmt(block[block.length - 1].code) || isNoreturnStmt(block[block.length - 1].code))) continue;
    // Ensure the block does not overlap the goto site
    if (gIdx >= i && gIdx < end) continue;
    // Note: since `block` ends in `return` or noreturn, any following unlabelled statements at the same
    // indent before the next label or `}` are already unreachable and safe to leave behind.

    const gInd = rs[gIdx].indent;
    const out = [];
    for (let k = 0; k < rs.length; k++) {
      if (k >= i && k < end) continue;
      if (k === gIdx) {
        if (caseGotoM) {
          out.push({ ...rs[gIdx], code: caseGotoM[1] });
          for (let b = 0; b < block.length; b++) {
            out.push({ ...block[b], indent: gInd + 1 + (block[b].indent - blockInd) });
          }
        } else {
          for (let b = 0; b < block.length; b++) {
            out.push({ ...block[b], indent: gInd + (block[b].indent - blockInd) });
          }
        }
        continue;
      }
      out.push(rs[k]);
    }
    return out;
  }
  return null;
}

// #9993: masks are local to each row. Identical placeholder numbers
// across two case bodies do not imply equal quoted labels or comments.
function switchBodyText(code, rec) {
  if (!rec.lits?.length || !code.includes('__hexlit')) return code;
  return code.replace(/__hexlit(0|[1-9]\d*)__/g, (m, n) => rec.lits[Number(n)] ?? m);
}

/**
 * Pass 5f: simplifies jump-table `switch` blocks with excess `goto` arms:
 *  - Rewrites `case N: goto L_exit;` -> `case N: break;` when `L_exit:` immediately follows `}`.
 *  - Prunes provably unreachable `case K:` arms when the switch variable is masked by `& constMask`.
 *  - Drops redundant single-line `case K:` arms whose terminating body is identical to `default:`.
 *  - Stacks duplicate single-line `case` labels sharing the same `goto L;` (2+) or `return`/`break` (3+).
 */

/**
 * Folds a Duff's-device pattern where a `switch (expr)` immediately precedes
 * a `do { ... } while (...);` loop and its `case K: goto L;` arms jump into
 * single-referenced labels inside that `do` loop, replacing the `goto`/label
 * pairs with standard C interleaved `case K:` labels inside the `do` loop.
 */
function passIfChainToSwitch(rs, ctx = null) {
  const gotoRefCounts = new Map();
  const addRef = (lb) => gotoRefCounts.set(lb, (gotoRefCounts.get(lb) ?? 0) + 1);
  for (let ri = 0; ri < rs.length; ri++) {
    if (rs[ri].blank) continue;
    const rc = rs[ri].code;
    if (rc.includes('goto')) {
      for (const gm of rc.matchAll(/\bgoto\s+([A-Za-z_]\w*)\s*;/g)) addRef(gm[1]);
    }
    if (rc.includes('&&')) {
      let pos = 0;
      while (pos + 2 < rc.length) {
        const at = rc.indexOf('&&', pos);
        if (at < 0) break;
        let prev = at - 1;
        while (prev >= 0 && /\s/.test(rc[prev])) prev--;
        const unaryOk = prev < 0 || (!/[A-Za-z0-9_]/.test(rc[prev]) && rc[prev] !== ')' && rc[prev] !== ']');
        if (unaryOk) {
          const lm = /^\s*([A-Za-z_]\w*)/.exec(rc.slice(at + 2));
          if (lm) addRef(lm[1]);
        }
        pos = at + 2;
      }
    }
  }

  const isDeclPtrOrFloat = (v) => {
    if (ctx?.isFloatName?.(v)) return true;
    const vRe = new RegExp(`\\b${v}\\b`);
    for (let i = 0; i < rs.length; i++) {
      if (rs[i].blank) continue;
      const c = rs[i].code;
      if (/^(?:if|else|while|for|do|switch|return|goto|break|continue)\b/.test(c)) break;
      if (!isSimpleDeclCode(c) || !vRe.test(c)) continue;
      if (/^(?:float|double)\b/.test(c) || c.includes('*')) return true;
    }
    return false;
  };

  const isDecl32BitInt = (v) => {
    const vRe = new RegExp(`\\b${v}\\b`);
    for (let i = 0; i < rs.length; i++) {
      if (rs[i].blank) continue;
      const c = rs[i].code;
      if (/^(?:if|else|while|for|do|switch|return|goto|break|continue)\b/.test(c)) break;
      if (!isSimpleDeclCode(c) || c.includes('*') || c.includes('[') || !vRe.test(c)) continue;
      if (/^(?:uint32_t|uint32|unsigned\s+int)\b/.test(c)) return true;
    }
    return false;
  };

  const isU32ZeroExtInitBefore = (idx, v) => {
    if (idx <= 0 || !v) return false;
    let p = idx - 1;
    while (p >= 0 && rs[p].blank) p--;
    if (p < 0) return false;
    const c = rs[p].code.trim();
    return new RegExp(`^${v}\\s*=\\s*\\(uint32_t\\)`).test(c);
  };

  const parseScalarIntCmp = (cond) => {
    let s = cond.trim();
    while (s.startsWith('(') && matchParen(s, 0) === s.length - 1) s = s.slice(1, -1).trim();
    if (/&&|\|\|/.test(s)) return null;
    const m = /^(.+?)\s*(==|!=|>=|<=|>|<)\s*(-?(?:0[xX][0-9A-Fa-f]+|\d+))[uUlL]*$/.exec(s);
    if (!m) return null;
    const lhs = m[1].trim();
    const opStr = m[2];
    const opKind = opStr === '==' ? 1 : opStr === '!=' ? 2 : opStr === '>' ? 3 : opStr === '>=' ? 4 : opStr === '<' ? 5 : 6;
    const val = BigInt(m[3]);
    let castKind = 0;
    let base = lhs;
    const cm = /^\(\s*(int32_t|int|uint32_t|uint32|unsigned\s+int|int64_t|uint64_t|uint64)\s*\)\s*([A-Za-z_]\w*)$/.exec(lhs);
    if (cm) {
      const ty = cm[1].replace(/\s+/g, ' ');
      castKind = (ty === 'int32_t' || ty === 'int') ? 1
        : (ty === 'uint32_t' || ty === 'uint32' || ty === 'unsigned int') ? 2
        : ty === 'int64_t' ? 3 : 4;
      base = cm[2];
    } else if (!/^[A-Za-z_]\w*$/.test(base)) {
      return null;
    }
    return { opKind, ctrlExpr: lhs, baseVar: base, castKind, val };
  };

  const evalRangeGuard = (opKind, castKind, caseVal, guardVal) => {
    let a = caseVal;
    let b = guardVal;
    if (castKind === 2) { a = BigInt.asUintN(32, a); b = BigInt.asUintN(32, b); }
    else if (castKind === 1) { a = BigInt.asIntN(32, a); b = BigInt.asIntN(32, b); }
    else if (castKind === 4) { a = BigInt.asUintN(64, a); b = BigInt.asUintN(64, b); }
    if (opKind === 3) return a > b;
    if (opKind === 4) return a >= b;
    if (opKind === 5) return a < b;
    if (opKind === 6) return a <= b;
    return false;
  };

  const matchGoto = (s) => {
    const m = /^goto\s+([A-Za-z_]\w*)\s*;$/.exec(s);
    return m ? m[1] : null;
  };
  const isRetOrNoRet = (s) => /^return(?:\s+[^;]+)?;$/.test(s) || isNoreturnStmt(s);

  const tryMatchChain = (start, limit, ind, wrapped, entryIdx, outerBase, outerVal, outerCastKind, outerHasU32Init) => {
    let ctrlExpr = '';
    let baseVar = outerBase || '';
    let eqCastKind = 0;
    let varIsU32Safe = outerHasU32Init;
    const cases = [];
    const rguards = [];
    let rangeStmt = '';
    let k = start;

    while (k < limit) {
      if (rs[k].blank) { k++; continue; }
      if (rs[k].indent !== ind) break;
      const kc = rs[k].code;
      if (!/^if\s*\(/.test(kc) || kc.includes('{') || kc.includes('}')) break;
      const op = kc.indexOf('(');
      const cp = op >= 0 ? matchParen(kc, op) : -1;
      if (cp <= op) break;
      const cond = kc.slice(op + 1, cp).trim();
      let tail = kc.slice(cp + 1).trim();
      let stmtEnd = k;
      if (!tail) {
        let nxt = k + 1;
        while (nxt < limit && rs[nxt].blank) nxt++;
        if (nxt >= limit || rs[nxt].indent <= ind) break;
        tail = rs[nxt].code.trim();
        stmtEnd = nxt;
      }
      let afterStmt = stmtEnd + 1;
      while (afterStmt < limit && rs[afterStmt].blank) afterStmt++;
      if (afterStmt < limit && /^else\b/.test(rs[afterStmt].code)) break;

      const gl = matchGoto(tail);
      const isGotoOk = gl != null && (gotoRefCounts.get(gl) ?? 0) === 1;
      const isRetOk = isRetOrNoRet(tail);
      if (!isGotoOk && !isRetOk) break;

      const cmp = parseScalarIntCmp(cond);
      if (!cmp || cmp.opKind === 2) break;
      if (isDeclPtrOrFloat(cmp.baseVar)) break;
      if (!baseVar) {
        baseVar = cmp.baseVar;
        if (!varIsU32Safe) {
          varIsU32Safe = isU32ZeroExtInitBefore(entryIdx, cmp.baseVar) || isDecl32BitInt(cmp.baseVar);
        }
      } else if (baseVar !== cmp.baseVar) {
        break;
      }

      if (cmp.opKind === 1) {
        if (!ctrlExpr) {
          ctrlExpr = cmp.ctrlExpr;
          eqCastKind = cmp.castKind;
        } else if (ctrlExpr !== cmp.ctrlExpr) {
          if (varIsU32Safe && ((eqCastKind === 0 && cmp.castKind === 2) || (eqCastKind === 2 && cmp.castKind === 0))) {
            if (cmp.castKind === 2) { ctrlExpr = cmp.ctrlExpr; eqCastKind = 2; }
          } else {
            break;
          }
        }
        if ((wrapped && cmp.val === outerVal) || cases.some((c) => c.val === cmp.val)) return null;
        if (rguards.some((rg) => evalRangeGuard(rg.opKind, rg.castKind, cmp.val, rg.val))) return null;
        // Carry the actual statement row, including its local literal table.
        // Keep a note on either the test or its return. Do not merge two
        // separately annotated lines into one, or discard a noted guard.
        const stmt = rs[stmtEnd];
        if (stmtEnd !== k && rs[k].cmt && stmt.cmt) break;
        const rec = stmt.cmt || !rs[k].cmt ? stmt : { ...stmt, cmt: rs[k].cmt };
        cases.push({ val: cmp.val, stmt: tail, rec });
      } else {
        if (!isRetOk || rs[k].cmt || rs[stmtEnd].cmt) break;
        const text = switchBodyText(tail, rs[stmtEnd]);
        if (!rangeStmt) rangeStmt = text;
        else if (rangeStmt !== text) return null;
        rguards.push({ opKind: cmp.opKind, castKind: cmp.castKind, val: cmp.val });
      }
      k = stmtEnd + 1;
    }

    const minCases = wrapped ? 2 : 3;
    if (cases.length < minCases || !ctrlExpr) return null;
    if (wrapped) {
      const exactWidthMatch = outerCastKind === eqCastKind;
      const u32InitOk = varIsU32Safe && ((outerCastKind === 0 && eqCastKind === 2) || (outerCastKind === 2 && eqCastKind === 0));
      if (!exactWidthMatch && !u32InitOk) return null;
    }

    while (k < limit && rs[k].blank) k++;
    if (k >= limit || rs[k].indent !== ind) return null;
    const fb = rs[k].code.trim();
    const fbGl = matchGoto(fb);
    const fbOk = isRetOrNoRet(fb) || (fbGl != null && (gotoRefCounts.get(fbGl) ?? 0) === 1);
    if (!fbOk) return null;
    if (rangeStmt && rangeStmt !== switchBodyText(fb, rs[k])) return null;
    if (wrapped) {
      let rem = k + 1;
      while (rem < limit && rs[rem].blank) rem++;
      if (rem !== limit) return null;
    }
    return { ctrlExpr, cases, defStmt: fb, endK: k };
  };

  for (let i = 0; i < rs.length; i++) {
    if (rs[i].blank || !/^if\s*\(/.test(rs[i].code)) continue;
    const ind = rs[i].indent;
    if (isPrecededByBracelessParent(rs, i)) continue;

    if (rs[i].code.endsWith('{')) {
      // An annotated != guard does not describe the new == break arm.
      if (rs[i].cmt) continue;
      const op = rs[i].code.indexOf('(');
      const cp = op >= 0 ? matchParen(rs[i].code, op) : -1;
      if (cp > op) {
        const cmp = parseScalarIntCmp(rs[i].code.slice(op + 1, cp).trim());
        if (cmp && cmp.opKind === 2 && !isDeclPtrOrFloat(cmp.baseVar)) {
          const close = findBlockClose(rs, i);
          if (close > i + 2 && rs[close].code === '}') {
            let afterClose = close + 1;
            while (afterClose < rs.length && rs[afterClose].blank) afterClose++;
            if (afterClose >= rs.length || !/^else\b/.test(rs[afterClose].code)) {
              const hasU32Init = isU32ZeroExtInitBefore(i, cmp.baseVar) || isDecl32BitInt(cmp.baseVar);
              const m = tryMatchChain(i + 1, close, ind + 1, true, i, cmp.baseVar, cmp.val, cmp.castKind, hasU32Init);
              if (m) {
                const out = rs.slice(0, i);
                out.push({ ...rs[i], code: `switch ( ${m.ctrlExpr} ) {`, cmt: '' });
                out.push({ ...rs[i], indent: ind + 1, code: `case ${cmp.val}: break;`, cmt: '' });
                for (const c of m.cases) {
                  out.push({ ...c.rec, indent: ind + 1, code: `case ${c.val}: ${c.stmt}` });
                }
                out.push({ ...rs[m.endK], indent: ind + 1, code: `default: ${m.defStmt}` });
                out.push({ ...rs[close], indent: ind, code: '}' });
                for (let t = close + 1; t < rs.length; t++) out.push(rs[t]);
                return out;
              }
            }
          }
        }
      }
      continue;
    }

    const m = tryMatchChain(i, rs.length, ind, false, i, '', 0n, 0, false);
    if (m) {
      const out = rs.slice(0, i);
      out.push({ ...rs[i], code: `switch ( ${m.ctrlExpr} ) {`, cmt: '' });
      for (const c of m.cases) {
        out.push({ ...c.rec, indent: ind + 1, code: `case ${c.val}: ${c.stmt}` });
      }
      out.push({ ...rs[m.endK], indent: ind + 1, code: `default: ${m.defStmt}` });
      out.push({ ...rs[m.endK], indent: ind, code: '}', cmt: '' });
      for (let t = m.endK + 1; t < rs.length; t++) out.push(rs[t]);
      return out;
    }
  }
  return null;
}

function passFoldSwitchIntoDoLoop(rs) {
  const SWITCH_OPEN_RE = /^switch\s*\((.+)\)\s*\{?$/;
  const ONE_LINE_CASE_RE = /^case\s+(-?(?:0[xX][0-9A-Fa-f]+|\d+))[uUlL]*\s*:\s*(.+)$/;
  const ONE_LINE_DEFAULT_RE = /^default\s*:\s*(.+)$/;

  // Count total goto references per label across the entire function
  const refCounts = new Map();
  for (const r of rs) {
    if (!r || r.blank || r.removed) continue;
    for (const m of r.code.matchAll(/\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) {
      refCounts.set(m[1], (refCounts.get(m[1]) || 0) + 1);
    }
  }

  for (let i = 0; i < rs.length; i++) {
    const hdr = rs[i];
    if (!hdr || hdr.blank || hdr.removed) continue;
    if (!SWITCH_OPEN_RE.test(hdr.code)) continue;
    const ind = hdr.indent;
    let bodyStart = i + 1;
    let allmanSwitch = false;
    if (!hdr.code.endsWith('{')) {
      if (bodyStart >= rs.length || rs[bodyStart].code !== '{' || rs[bodyStart].indent !== ind) continue;
      allmanSwitch = true;
      bodyStart++;
    }
    // Find matching switch closing `}`
    let swEnd = -1;
    let depth = 1;
    for (let k = bodyStart; k < rs.length; k++) {
      const c = rs[k].code;
      if (rs[k].indent === ind && c === '}') { swEnd = k; break; }
      if (c === '{' || c.endsWith('{')) depth++;
      if (c === '}' || c.startsWith('}')) depth--;
    }
    if (swEnd < 0) continue;

    // Parse switch arms: must all be single-line case break / case goto / default terminating
    const breakCases = [];
    const gotoCases = new Map(); // label -> [caseLabelStr, ...]
    const defaultArms = [];
    let validSwitch = true;
    for (let k = bodyStart; k < swEnd; k++) {
      const r = rs[k];
      if (r.blank || r.removed) continue;
      const cm = ONE_LINE_CASE_RE.exec(r.code);
      if (cm) {
        const caseLbl = `case ${cm[1]}:`;
        const stmt = cm[2].trim();
        if (stmt === 'break;') {
          breakCases.push(caseLbl);
          continue;
        }
        const gm = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(stmt);
        if (gm && refCounts.get(gm[1]) === 1) {
          if (!gotoCases.has(gm[1])) gotoCases.set(gm[1], []);
          gotoCases.get(gm[1]).push(caseLbl);
          continue;
        }
        validSwitch = false;
        break;
      }
      const dm = ONE_LINE_DEFAULT_RE.exec(r.code);
      if (dm && /^(?:return\b|abort\s*\(|exit\s*\(|__stack_chk_fail\s*\()/.test(dm[1].trim())) {
        defaultArms.push(r);
        continue;
      }
      validSwitch = false;
      break;
    }
    if (!validSwitch || gotoCases.size < 2) continue;

    // Immediately after swEnd must be `do {` (or Allman `do` + `{`) at same indent
    let doStart = swEnd + 1;
    while (doStart < rs.length && (rs[doStart].blank || rs[doStart].removed)) doStart++;
    if (doStart >= rs.length) continue;
    const doHdr = rs[doStart];
    if (doHdr.indent !== ind) continue;
    let doBodyStart = doStart + 1;
    if (doHdr.code === 'do') {
      if (doBodyStart >= rs.length || rs[doBodyStart].code !== '{' || rs[doBodyStart].indent !== ind) continue;
      doBodyStart++;
    } else if (doHdr.code !== 'do {') {
      continue;
    }

    // Find matching `} while (...);` at indent `ind`
    let doEnd = -1;
    for (let k = doBodyStart; k < rs.length; k++) {
      if (rs[k].indent === ind && /^}\s*while\s*\(/.test(rs[k].code)) { doEnd = k; break; }
    }
    if (doEnd < 0) continue;

    // Verify EVERY target label in gotoCases appears as a top-level label (braceDepth === 0) inside the do body
    const labelPos = new Map();
    let hasNestedSwitch = false;
    let bodyDepth = 0;
    for (let k = doBodyStart; k < doEnd; k++) {
      const c = rs[k].code;
      if (c.startsWith('switch')) { hasNestedSwitch = true; break; }
      if (c.charCodeAt(0) === 125 /* '}' */ && bodyDepth > 0) bodyDepth--;
      if (bodyDepth === 0) {
        const lm = /^([A-Za-z_][A-Za-z0-9_]*):$/.exec(c);
        if (lm && gotoCases.has(lm[1])) labelPos.set(lm[1], k);
      }
      if (c.charCodeAt(c.length - 1) === 123 /* '{' */) bodyDepth++;
    }
    if (hasNestedSwitch || labelPos.size !== gotoCases.size) continue;

    // Build folded switch wrapping the do-while loop
    const out = [];
    out.push(hdr);
    if (allmanSwitch) out.push(rs[i + 1]);
    for (const da of defaultArms) out.push(da);
    for (const bc of breakCases) {
      out.push({ src: hdr.src, indent: ind + 1, code: bc, lits: [], cmt: '', kind: 'ctrl' });
    }
    for (let k = doStart; k <= doEnd; k++) {
      const r = rs[k];
      const lm = /^([A-Za-z_][A-Za-z0-9_]*):$/.exec(r.code);
      if (lm && gotoCases.has(lm[1])) {
        for (const cl of gotoCases.get(lm[1])) {
          out.push({ src: r.src, indent: ind + 1, code: cl, lits: [], cmt: '', kind: 'ctrl' });
        }
        continue;
      }
      out.push({ ...r, indent: r.indent + 1 });
    }
    out.push(rs[swEnd]);
    return [...rs.slice(0, i), ...out, ...rs.slice(doEnd + 1)];
  }
  return null;
}

function passSimplifySwitchGotos(rs, ctx) {
  const SWITCH_OPEN_RE = /^switch\s*\((.+)\)\s*\{?$/;
  const ONE_LINE_CASE_RE = /^(case\s+(-?(?:0[xX][0-9A-Fa-f]+|\d+))[uUlL]*\s*:)\s*(.+)$/;
  const ONE_LINE_DEFAULT_RE = /^(default\s*:)\s*(.+)$/;

  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(0) !== 115) continue; // 's'
    const sm = SWITCH_OPEN_RE.exec(r.code);
    if (!sm) continue;
    const ind = r.indent;
    let openIdx = i;
    if (!r.code.endsWith('{')) {
      let nextNb = i + 1;
      while (nextNb < rs.length && rs[nextNb].blank) nextNb++;
      if (nextNb >= rs.length || rs[nextNb].indent !== ind || rs[nextNb].code !== '{') continue;
      openIdx = nextNb;
    }
    const close = findBlockClose(rs, openIdx);
    if (close < 0 || rs[close].code !== '}') continue;

    // Bail on this switch if any label appears inside the switch body
    let hasInnerLabel = false;
    for (let k = openIdx + 1; k < close; k++) {
      if (!rs[k].blank && isLabelCode(rs[k].code)) { hasInnerLabel = true; break; }
    }
    if (hasInnerLabel) continue;

    // Check if the first non-blank line after `}` is a label `L_exit:`
    let afterClose = close + 1;
    while (afterClose < rs.length && rs[afterClose].blank) afterClose++;
    const exitLabel = afterClose < rs.length ? isLabelCode(rs[afterClose].code) : null;

    // Extract switch variable name (unwrapping optional scalar cast) and check preceding `& mask` or unsigned range guard
    const swExpr = stripOuterParens(sm[1].replace(CAST_STRIP_RE, '').trim());
    let bitMask = null;
    let maxBound = null;
    let isUnsignedBound = false;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(swExpr)) {
      let trackedVar = swExpr;
      let enclosingIfIdx = -1;
      for (let p = i - 1; p >= 0 && p >= i - 10; p--) {
        const pr = rs[p];
        if (pr.blank) continue;
        if (pr.indent === ind - 1 && /^if\s*\(/.test(pr.code) && pr.code.endsWith('{')) {
          enclosingIfIdx = p;
          break;
        }
        if (pr.indent !== ind) break;
        if (isLabelCode(pr.code) || /[{}]/.test(pr.code) || /^(?:if|else|while|for|do|switch|return|goto|break|continue)\b/.test(pr.code)) break;
        const assignM = new RegExp(`^${escapeRe(trackedVar)}\\s*=\\s*(.+);$`).exec(pr.code);
        if (assignM) {
          const rhs = stripOuterParens(assignM[1].replace(CAST_STRIP_RE, '').trim());
          const bm = /\s&\s*(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*$/.exec(rhs);
          if (bm) {
            const mv = num(bm[1]);
            if (Number.isInteger(mv) && mv >= 0 && mv <= 0x7FFFFFFF) bitMask = mv;
            break;
          }
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rhs)) {
            trackedVar = rhs;
            continue;
          }
          break;
        }
        if (new RegExp(`^${escapeRe(trackedVar)}\\s*(?:[+\\-*/%&|^]|<<|>>)?=`).test(pr.code)) break;
      }
      // Check enclosing `if (...)` for unsigned upper-bound guard on `trackedVar`
      if (enclosingIfIdx >= 0) {
        const ifCond = ifHead(rs[enclosingIfIdx].code);
        if (ifCond) {
          const tv = escapeRe(trackedVar);
          // Direct `(uint32_t)v <= MAX` or `!(v > MAX)` or `v < MAX`
          const leM = new RegExp(`^(\\((?:unsigned|uint32_t|uint64_t|uint64)\\)\\s*)?${tv}\\s*(<=|<)\\s*(0[xX][0-9A-Fa-f]+|\\d+)[uUlL]*$`).exec(stripOuterParens(ifCond));
          if (leM) {
            const mv = num(leM[3]) - (leM[2] === '<' ? 1 : 0);
            if (Number.isInteger(mv) && mv >= 0 && mv <= 0x7FFFFFFF) {
              maxBound = mv;
              isUnsignedBound = Boolean(leM[1]);
            }
          }
          // ARM64 CMP + B.HI pattern: `{ uint32_t __ca = (uint32_t)v, __cb = (uint32_t)MAX; ... __hex_nzcv = ...; }`
          // followed by `if (!((__hex_nzcv & 2u) != 0u && (__hex_nzcv & 4u) == 0u)) {`
          if (maxBound == null && /^!\(\(__hex_nzcv\s*&\s*2u\)\s*!=\s*0u\s*&&\s*\(__hex_nzcv\s*&\s*4u\)\s*==\s*0u\)$/.test(stripOuterParens(ifCond))) {
            // Walk up to 4 lines before enclosingIfIdx looking for the __hex_nzcv CMP assignment (allowing simple alias copy)
            let cmpVar = trackedVar;
            for (let q = enclosingIfIdx - 1; q >= 0 && q >= enclosingIfIdx - 6; q--) {
              const qr = rs[q];
              if (qr.blank) continue;
              if (qr.indent !== rs[enclosingIfIdx].indent) break;
              const cmpM = /^\{\s*uint(?:32|64)_t\s+__ca\s*=\s*(?:\([^)]+\)\s*)*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*__cb\s*=\s*(?:\([^)]+\)\s*)*(0[xX][0-9A-Fa-f]+|\d+)[uUlL]*\s*;/.exec(qr.code);
              if (cmpM && qr.code.includes('__hex_nzcv')) {
                if (cmpM[1] === cmpVar) {
                  const mv = num(cmpM[2]);
                  if (Number.isInteger(mv) && mv >= 0 && mv <= 0x7FFFFFFF) { maxBound = mv; isUnsignedBound = true; }
                }
                break;
              }
              const aliasM = new RegExp(`^${escapeRe(cmpVar)}\\s*=\\s*(?:\\([^)]+\\)\\s*)*([A-Za-z_][A-Za-z0-9_]*)\\s*;$`).exec(qr.code);
              if (aliasM) { cmpVar = aliasM[1]; continue; }
              if (qr.code.includes('__hex_nzcv')) break;
            }
          }
        }
      }
    }

    // Parse switch body into arms
    const arms = [];
    let k = openIdx + 1;
    let parseOk = true;
    let caseInd = -1;
    while (k < close) {
      if (rs[k].blank) { k++; continue; }
      const cur = rs[k];
      if (caseInd < 0) {
        if (cur.indent !== ind && cur.indent !== ind + 1) { parseOk = false; break; }
        caseInd = cur.indent;
      }
      if (cur.indent !== caseInd) { parseOk = false; break; }
      const cm1 = ONE_LINE_CASE_RE.exec(cur.code);
      if (cm1) {
        const bodyCode = cm1[3].trim();
        const terminates = GOTO_RE.test(bodyCode) || BREAK_RE.test(bodyCode) || isReturnStmt(bodyCode);
        arms.push({ kind: 'case', val: num(cm1[2]), labelCode: cm1[1], bodyCode, rec: cur, singleLine: true, terminates, rawRecs: [cur] });
        k++;
        continue;
      }
      const dm1 = ONE_LINE_DEFAULT_RE.exec(cur.code);
      if (dm1) {
        const bodyCode = dm1[2].trim();
        const terminates = GOTO_RE.test(bodyCode) || BREAK_RE.test(bodyCode) || isReturnStmt(bodyCode);
        arms.push({ kind: 'default', val: null, labelCode: dm1[1], bodyCode, rec: cur, singleLine: true, terminates, rawRecs: [cur] });
        k++;
        continue;
      }
      if (CASE_RE.test(cur.code) || DEFAULT_RE.test(cur.code)) {
        const start = k;
        k++;
        while (k < close && (rs[k].blank || rs[k].indent > caseInd)) k++;
        const rawRecs = rs.slice(start, k);
        let lastNonBlank = rawRecs.length - 1;
        while (lastNonBlank > 0 && rawRecs[lastNonBlank].blank) lastNonBlank--;
        const lastCode = rawRecs[lastNonBlank].code;
        const terminates = lastNonBlank > 0 && (GOTO_RE.test(lastCode) || BREAK_RE.test(lastCode) || isReturnStmt(lastCode));
        arms.push({ kind: DEFAULT_RE.test(cur.code) ? 'default' : 'case', val: null, labelCode: cur.code, bodyCode: null, rec: cur, singleLine: false, terminates, rawRecs });
        continue;
      }
      parseOk = false;
      break;
    }
    if (!parseOk || arms.length < 2) continue;

    let changed = false;
    // Track whether each arm can be entered by fallthrough from the previous arm
    const hasFallthroughIn = arms.map((_, idx) => idx > 0 && !arms[idx - 1].terminates);

    // 1. Rewrite `goto exitLabel;` -> `break;` inside single-line arms (and trailing `goto exitLabel;` in multi-line arms)
    if (exitLabel) {
      const exitGotoRe = new RegExp(`^goto\\s+${escapeRe(exitLabel)}\\s*;$`);
      for (let a = 0; a < arms.length; a++) {
        const arm = arms[a];
        if (arm.singleLine && exitGotoRe.test(arm.bodyCode)) {
          arm.bodyCode = 'break;';
          arm.terminates = true;
          arm.rawRecs = [{ ...arm.rec, code: `${arm.labelCode} break;` }];
          changed = true;
        }
      }
    }

    // 2. Prune provably unreachable single-line `case K:` arms under `& bitMask` or unsigned `<= maxBound`
    let kept = [];
    for (let a = 0; a < arms.length; a++) {
      const arm = arms[a];
      const outOfMask = bitMask != null && (arm.val < 0 || (arm.val & ~bitMask) !== 0);
      const outOfBound = maxBound != null && ((isUnsignedBound && arm.val < 0) || arm.val > maxBound);
      if ((outOfMask || outOfBound) && arm.kind === 'case' && arm.singleLine && !hasFallthroughIn[a] && arm.terminates) {
        changed = true;
        continue;
      }
      if (arm.singleLine && arm.terminates) arm.bodyText = switchBodyText(arm.bodyCode, arm.rec);
      kept.push({ arm, ftIn: hasFallthroughIn[a] });
    }

    // 3. Drop single-line terminating `case` arms identical to a single-line terminating `default:` arm
    const defItem = kept.find((x) => x.arm.kind === 'default' && x.arm.singleLine && x.arm.terminates && !x.ftIn);
    if (defItem) {
      const defBody = defItem.arm.bodyText;
      const nextKept = [];
      for (let a = 0; a < kept.length; a++) {
        const item = kept[a];
        if (item.arm.kind === 'case' && item.arm.singleLine && item.arm.terminates && !item.ftIn && item.arm.bodyText === defBody
            && (!item.arm.rec.cmt || item.arm.rec.cmt === defItem.arm.rec.cmt)) {
          changed = true;
          continue;
        }
        nextKept.push(item);
      }
      kept = nextKept;
    }

    // 4. Group duplicate single-line terminating `case` arms sharing identical `goto L;` (2+) or `return`/`break` (3+)
    const bodyCounts = new Map();
    for (let a = 0; a < kept.length; a++) {
      const { arm, ftIn } = kept[a];
      if (arm.kind === 'case' && arm.singleLine && arm.terminates && !ftIn) {
        bodyCounts.set(arm.bodyText, (bodyCounts.get(arm.bodyText) ?? 0) + 1);
      }
    }
    const shouldGroup = (bodyCode) => {
      const cnt = bodyCounts.get(bodyCode) ?? 0;
      if (cnt < 2) return false;
      if (GOTO_RE.test(bodyCode)) return true;
      return cnt >= 3;
    };

    const groupedRecs = [];
    const emittedGroups = new Set();
    for (let a = 0; a < kept.length; a++) {
      const { arm, ftIn } = kept[a];
      if (arm.kind === 'case' && arm.singleLine && arm.terminates && !ftIn && shouldGroup(arm.bodyText)) {
        if (emittedGroups.has(arm.bodyText)) { changed = true; continue; }
        emittedGroups.add(arm.bodyText);
        const members = kept.filter((x) => x.arm.kind === 'case' && x.arm.singleLine && x.arm.terminates && !x.ftIn && x.arm.bodyText === arm.bodyText);
        for (let m = 0; m < members.length; m++) {
          groupedRecs.push({ ...members[m].arm.rec, indent: caseInd, code: members[m].arm.labelCode });
        }
        groupedRecs.push(ctx.makeRec(arm.rec.src, caseInd + 1, arm.bodyCode, arm.rec.lits ?? [], '', { kind: 'stmt' }));
        changed = true;
        continue;
      }
      for (let rIdx = 0; rIdx < arm.rawRecs.length; rIdx++) groupedRecs.push(arm.rawRecs[rIdx]);
    }

    if (!changed) continue;
    const out = rs.slice(0, openIdx + 1);
    for (let g = 0; g < groupedRecs.length; g++) out.push(groupedRecs[g]);
    for (let tail = close; tail < rs.length; tail++) out.push(rs[tail]);
    return out;
  }
  return null;
}

/** Pass 5g: drop unreachable `goto L;` immediately after a guaranteed noreturn call (e.g. `__stack_chk_fail();`). */
function passDropDeadAfterNoreturn(rs) {
  const drop = new Set();
  for (let i = 0; i + 1 < rs.length; i++) {
    const r = rs[i];
    if (r.blank || !isNoreturnStmt(r.code) || isPrecededByBracelessParent(rs, i)) continue;
    let j = i + 1;
    while (j < rs.length && rs[j].blank) j++;
    if (j < rs.length && rs[j].indent === r.indent && GOTO_RE.test(rs[j].code)) {
      drop.add(j);
    }
  }
  return drop.size > 0 ? rs.filter((_, idx) => !drop.has(idx)) : null;
}

/** Pass 5h: rewrite loop-exit `goto L_after;` -> `break;` and `while` loop-header `goto L_head;` -> `continue;`. */
function passLoopGotoToBreakContinue(rs) {
  let out = null;
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || r.code.charCodeAt(r.code.length - 1) !== 123 || !LOOP_OPEN_RE.test(r.code)) continue;
    const close = findBlockClose(rs, i);
    if (close < 0) continue;
    const loopInd = r.indent;
    const isWhile = /^while\s*\(/.test(r.code);
    const isWhileOne = WHILE_ONE_RE.test(r.code);

    // Collect exit labels immediately after the loop close
    const exitLabels = new Set();
    for (let j = close + 1; j < rs.length; j++) {
      if (rs[j].blank) continue;
      const lb = isLabelCode(rs[j].code);
      if (!lb) break;
      exitLabels.add(lb);
    }

    // Collect header labels for `while` loops (never `for` or `do`, because `continue;` skips `for` init and jumps to `do` condition)
    const headLabels = new Set();
    if (isWhile) {
      for (let j = i - 1; j >= 0; j--) {
        if (rs[j].blank) continue;
        const lb = isLabelCode(rs[j].code);
        if (!lb) break;
        headLabels.add(lb);
      }
      if (isWhileOne) {
        for (let j = i + 1; j < close; j++) {
          if (rs[j].blank) continue;
          const lb = isLabelCode(rs[j].code);
          if (!lb) break;
          headLabels.add(lb);
        }
      }
    }
    if (exitLabels.size === 0 && headLabels.size === 0) continue;

    const brkStack = [];
    const contStack = [];
    for (let k = i + 1; k < close; k++) {
      const cur = rs[k];
      if (cur.blank) continue;
      const code = cur.code;
      const ind = cur.indent;
      while (brkStack.length > 0 && ind <= brkStack[brkStack.length - 1]) {
        if (ind === brkStack[brkStack.length - 1] && code.charCodeAt(0) === 125) { brkStack.pop(); break; }
        if (isLabelCode(code)) break;
        brkStack.pop();
      }
      while (contStack.length > 0 && ind <= contStack[contStack.length - 1]) {
        if (ind === contStack[contStack.length - 1] && code.charCodeAt(0) === 125) { contStack.pop(); break; }
        if (isLabelCode(code)) break;
        contStack.pop();
      }
      if (code.charCodeAt(code.length - 1) === 123) {
        if (LOOP_OR_SWITCH_OPEN_RE.test(code)) brkStack.push(ind);
        if (LOOP_OPEN_RE.test(code)) contStack.push(ind);
        continue;
      }
      if (/^(?:while\s*\(.*\)|for\s*\(.*\)|switch\s*\(.*\)|do)$/.test(code)) {
        let nb = k + 1;
        while (nb < close && rs[nb].blank) nb++;
        if (nb < close && rs[nb].code === '{' && rs[nb].indent === ind) {
          brkStack.push(ind);
          if (!code.startsWith('switch')) contStack.push(ind);
          k = nb;
          continue;
        }
      }
      if (!code.includes('goto')) continue;
      const gm = GOTO_RE.exec(code);
      if (gm) {
        if (brkStack.length === 0 && exitLabels.has(gm[1])) {
          if (!out) out = rs.map((x) => ({ ...x }));
          out[k].code = 'break;';
        } else if (contStack.length === 0 && headLabels.has(gm[1])) {
          if (!out) out = rs.map((x) => ({ ...x }));
          out[k].code = 'continue;';
        }
        continue;
      }
      // Single-line `if (c) goto L;`
      const igm = /^(if\s*\(.+\)\s*)goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(code);
      if (igm) {
        if (brkStack.length === 0 && exitLabels.has(igm[2])) {
          if (!out) out = rs.map((x) => ({ ...x }));
          out[k].code = `${igm[1]}break;`;
        } else if (contStack.length === 0 && headLabels.has(igm[2])) {
          if (!out) out = rs.map((x) => ({ ...x }));
          out[k].code = `${igm[1]}continue;`;
        }
      }
    }
  }
  return out;
}

/** Pass 6: remove unreferenced labels. */
function passRemoveUnusedLabels(rs) {
  const used = new Set();
  let hasAnyLabelLine = false;
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank) continue;
    const code = r.code;
    if (code.charCodeAt(code.length - 1) === 58 && isLabelCode(code)) hasAnyLabelLine = true;
    if (code.includes('goto')) {
      for (const m of code.matchAll(/\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) used.add(m[1]);
    }
    if (code.includes('&&')) {
      for (const m of code.matchAll(/&&\s*([A-Za-z_][A-Za-z0-9_]*)\b/g)) used.add(m[1]);
    }
  }
  if (!hasAnyLabelLine) return null;
  let changed = false;
  const out = [];
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    const lb = !r.blank ? isLabelCode(r.code) : null;
    if (lb && !used.has(lb)) {
      changed = true;
      continue;
    }
    out.push(r);
  }
  return changed ? out : null;
}

/**
 * Post-pass control-flow and loop cleanup on a function body's record array.
 *
 * Performs meaning-preserving rewrites:
 *   1. Removes redundant trailing `continue;` in loop bodies.
 *   2. Cleans empty `else {}` / `if (c) {}` blocks.
 *   3. Simplifies `while (1)` with head/tail `if (c) break;` to `while (!c)` / `do ... while (!c)`.
 *   4. Converts `init; while (cond) { body; step; }` (including SSA phi-copy tails) to
 *      `for (init; cond; step) { body; }` only when no loop-level `continue;` would be affected.
 *   5. Folds short pure `if (c) { return a; } [else] return b;` into `return c ? a : b;`.
 *   6. Flattens `else` after `if (c) { ... return/break/continue/goto; }`.
 *   7. Inlines `goto L;` targeting single-statement `L: return ...;` and structures `if (c) goto L; ... L:`.
 *   8. Removes unreferenced labels.
 *
 * Returns a new record array when any rewrite applies, or `null` when unchanged or bailed.
 */
export function structureLoops(recs, options = {}) {
  try {
    if (!Array.isArray(recs) || recs.length === 0) return null;
    const hasLoopHead = recs.some((r) => r && !r.removed && !r.blank && /^(?:while|for|do)\b/.test(r.code));
    const hasPost9856LoopPattern = recs.some((r) => r && !r.removed && !r.blank && (
      /\bswitch\s*\(/.test(r.code)
      || /\b(?:abort|exit|_exit|_Exit|__stack_chk_fail|__assert_fail)\s*\(/.test(r.code)
      || r.code === '{'
      || (hasLoopHead && /\bgoto\s+L_/.test(r.code))
    ));
    if (!hasPost9856LoopPattern) {
      const wasmRes = structureLoopsWasm(recs, options);
      if (wasmRes !== undefined) {
        const stillHasGotoL = Array.isArray(wasmRes) && wasmRes.some((r) => r && !r.removed && !r.blank && /\bgoto\s+L_/.test(r.code));
        const inputHadGotoL = wasmRes === null && recs.some((r) => r && !r.removed && !r.blank && /\bgoto\s+L_/.test(r.code));
        if (!stillHasGotoL && !inputHadGotoL) return wasmRes;
      }
    }
    const curInit = [];
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (r && !r.removed) curInit.push({ ...r });
    }
    if (curInit.length === 0) return null;
    let cur = curInit;

    const isFloat = collectFloatNames(cur, options);
    const customNegate = typeof options.negate === 'function' ? options.negate : null;
    let minInd = Infinity;
    for (let i = 0; i < cur.length; i++) {
      if (!cur[i].blank && !isLabelCode(cur[i].code) && cur[i].indent < minInd) minInd = cur[i].indent;
    }
    if (!Number.isFinite(minInd)) minInd = 0;
    let cachedStatsRs = null;
    let cachedStatsVal = null;
    const ctx = {
      keepNotes: options.reexecutable !== true,
      negate: makeCachedNegate(isFloat, customNegate),
      makeRec: typeof options.makeRec === 'function' ? options.makeRec : defaultMakeRec,
      isFloat,
      sig: options.sig ?? null,
      isVoid: options.isVoid === true || options.sig?.ret === 'void',
      minInd,
      getIdentStats(rs) {
        if (cachedStatsRs !== rs) {
          cachedStatsRs = rs;
          cachedStatsVal = buildIdentStats(rs, ctx.sig);
        }
        return cachedStatsVal;
      },
    };

    const scanFlags = (rs) => {
      let hasIf = false;
      let hasElse = false;
      let hasWhile = false;
      let hasWhileOne = false;
      let hasDo = false;
      let hasFor = false;
      let hasGoto = false;
      let hasLabel = false;
      let hasContinue = false;
      let hasReturn = false;
      let hasSwitch = false;
      for (let i = 0; i < rs.length; i++) {
        const r = rs[i];
        if (r.blank) continue;
        const c = r.code;
        const ch = c.charCodeAt(0);
        if (ch === 105 && c.charCodeAt(1) === 102) hasIf = true; // 'if'
        else if (ch === 125) { // '}'
          if (c.includes('else')) { hasElse = true; hasIf = true; }
          else if (c.includes('while')) hasDo = true;
        } else if (ch === 101 && c.startsWith('else')) hasElse = true;
        else if (ch === 119 && c.startsWith('while')) {
          hasWhile = true;
          if (!hasWhileOne && WHILE_ONE_RE.test(c)) hasWhileOne = true;
        } else if (ch === 100 && (c === 'do {' || c === 'do')) hasDo = true;
        else if (ch === 102 && c.startsWith('for')) hasFor = true;
        else if (ch === 103 && c.startsWith('goto')) hasGoto = true;
        else if (ch === 99 && c.startsWith('continue')) hasContinue = true;
        else if (ch === 114 && c.startsWith('return')) hasReturn = true;
        else if (ch === 115 && c.startsWith('switch')) hasSwitch = true;
        if (!hasGoto && c.includes('goto')) hasGoto = true;
        if (!hasLabel && c.charCodeAt(c.length - 1) === 58 && isLabelCode(c)) hasLabel = true;
      }
      return { hasIf, hasElse, hasWhile, hasWhileOne, hasDo, hasFor, hasGoto, hasLabel, hasContinue, hasReturn, hasSwitch };
    };

    const passes = [
      [(f) => f.hasContinue && (f.hasWhile || f.hasDo), passStripTrailingContinue],
      [(f) => ctx.isVoid && f.hasReturn, (rs) => passStripTrailingVoidReturn(rs, ctx)],
      [(f) => f.hasIf, (rs) => passCleanEmptyBranches(rs, ctx)],
      [(f) => f.hasElse, passFactorCommonIfElseTail],
      [(f) => f.hasElse, (rs) => passCanonicalizeIfElse(rs, ctx)],
      [(f) => f.hasIf, (rs) => passMergeNestedIf(rs, ctx)],
      [() => true, passDropDeadAfterNoreturn],
      [(f) => f.hasGoto && (f.hasWhile || f.hasDo || f.hasFor), passLoopGotoToBreakContinue],
      [(f) => f.hasWhileOne, (rs) => passSimplifyWhileOne(rs, ctx)],
      [(f) => f.hasWhile, (rs) => passWhileToFor(rs, ctx)],
      [(f) => f.hasDo, (rs) => passDoWhileToFor(rs, ctx)],
      [(f) => f.hasReturn, (rs) => passCollapseO0ReturnEpilogue(rs, ctx)],
      [(f) => f.hasReturn, (rs) => passFoldReturnTernary(rs, ctx)],
      [(f) => f.hasIf, (rs) => passFoldAssignTernary(rs, ctx)],
      [(f) => f.hasElse && f.hasReturn, (rs) => passPushReturnIntoClosedIfElse(rs, ctx)],
      [(f) => f.hasIf, (rs) => passInvertEarlyExit(rs, ctx)],
      [(f) => !options.skipFlattenElse && f.hasElse, passFlattenEarlyReturnElse],
      [(f) => f.hasGoto && f.hasLabel, (rs) => passStructureIfGoto(rs, ctx)],
      [(f) => f.hasGoto && f.hasLabel, (rs) => passStructureBackedgeWhileOne(rs, ctx)],
      [(f) => f.hasGoto && f.hasLabel && f.hasIf, (rs) => passStructureBackedgeDoWhile(rs, ctx)],
      [(f) => f.hasIf, (rs) => passMergeConsecutiveIfJump(rs, ctx)],
      [(f) => f.hasGoto && f.hasLabel, (rs) => passInlineReturnGoto(rs, ctx)],
      [(f) => f.hasGoto && f.hasLabel, passMoveSingleRefReturnBlock],
      [(f) => f.hasSwitch, (rs) => passSimplifySwitchGotos(rs, ctx)],
      [(f) => f.hasIf, (rs) => passIfChainToSwitch(rs, ctx)],
      [(f) => f.hasSwitch && f.hasDo, passFoldSwitchIntoDoLoop],
      [(f) => f.hasLabel, passRemoveUnusedLabels],
    ];

    let anyChanged = false;
    for (let iter = 0; iter < 32; iter++) {
      let stepChanged = false;
      let flags = scanFlags(cur);
      for (let p = 0; p < passes.length; p++) {
        if (!passes[p][0](flags)) continue;
        const next = passes[p][1](cur);
        if (next) {
          cur = next;
          stepChanged = true;
          anyChanged = true;
          flags = scanFlags(cur);
        }
      }
      if (!stepChanged) break;
    }
    return anyChanged ? cur : null;
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}
