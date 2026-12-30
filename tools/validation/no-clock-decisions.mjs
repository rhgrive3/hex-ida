#!/usr/bin/env node
/**
 * WO-4 G-CLOCK gate (WO4_ANALYSIS_PLANE.md §4.2, HEX_ROADMAP_V3 §6.1).
 *
 * Analysis results must not depend on wall-clock time. This tool finds clock
 * reads under `js/**` and splits them into:
 *
 *   decision  the value can change a result: it flows (inside the same
 *             function) into an if / while / for / switch condition, a
 *             ternary test, a `return` / `yield` (so also any property of a
 *             returned object), or an arrow's implicit return.
 *   report    the value is only logged / measured / passed on.
 *
 * Clock reads:
 *   - `Date.now()`, `performance.now()` (also `x.performance.now()` and `?.`)
 *   - `new Date()` / `new Date` with no arguments (`new Date(ts)` reads no clock)
 *   - `setTimeout(fn, <number>)` / `setInterval(fn, <number>)` with a numeric
 *     literal delay. A wall-clock schedule is a decision; delay 0 is only an
 *     event-loop yield and counts as report.
 *
 * Data flow (one function, by name, no type information):
 *   - the read's statement is classified by its context; if it is assigned to
 *     a name (`x = …`, `const x = …`, `x += …`, `obj.p = …`, `a[i] = …`), every
 *     later use of that base name in the same function is classified the same
 *     way, transitively (anything computed from it).
 *   - A name that only holds the value inside a container (`r = { at: t }`,
 *     `o.at = t`, `s = \`${t}\``, `f(t)` results) is a decision only when it
 *     is returned or escapes, not when it is tested (`if (r.ok)`).
 *     Grouping parens and `Math.*` / `Number(…)` count as direct arithmetic.
 *   - Unknown is decision: stores that leave the function (`this.*`, outer /
 *     module variables, members of parameters), destructuring targets, and
 *     anything the scanner cannot place.
 *   - Passing the value to a call (`log(t)`, `cache.set(k, t)`) or throwing it
 *     is report: the gate looks at one function only.
 *
 * Exclusions: a `// clock-ok: <reason>` comment on the same line or the line
 * before removes the read from the decision/report counts; these are counted
 * separately and printed. An empty reason is ignored (fail closed). Excluded
 * paths: `js/vendor/**` and generated files (same list as G-SILENT).
 *
 * Baseline: tools/validation/clock-decisions-baseline.json, per owner (wo1..wo5,
 * `ownerForJsPath` from silent-catch-owners.mjs). The gate fails when any
 * owner's decision count goes up.
 *
 * Usage:
 *   node tools/validation/no-clock-decisions.mjs            check (exit 1 on increase)
 *   node tools/validation/no-clock-decisions.mjs --update   rewrite baseline; refuses
 *                                                          if any owner went up
 *   node tools/validation/no-clock-decisions.mjs --update --allow-increase
 *   node tools/validation/no-clock-decisions.mjs --json     machine-readable result
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownerForJsPath } from './silent-catch-owners.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BASELINE_REL = 'tools/validation/clock-decisions-baseline.json';
export const OWNERS = ['wo1', 'wo2', 'wo3', 'wo4', 'wo5'];

const EXCLUDED_PREFIXES = ['js/vendor/'];
const EXCLUDED_FILES = new Set(['js/core/hex-engine-wasm.js', 'js/userscript/deployment-identity.generated.js']);
const EXCLUDED_SUFFIXES = ['.generated.js', '.min.js'];
const JS_EXT_RE = /\.(?:js|mjs|cjs)$/;

const CLOCK_OK_RE = /\/\/\s*clock-ok:\s*\S/;

// ---------------------------------------------------------------------------
// Tokenizer (strings, templates, regex literals and comments are handled so
// that clock reads inside them are not counted).
// ---------------------------------------------------------------------------

const PUNCTUATORS = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '**', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', '<<', '>>', '++', '--',
  '{', '}', '(', ')', '[', ']', ';', ',', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^',
  '!', '~', '?', ':', '=', '.', '@',
];

const REGEX_AFTER_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof', 'new',
  'yield', 'await', 'of', 'else', 'do',
]);

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=']);
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'with']);
const STATEMENT_KEYWORDS = new Set([
  'return', 'const', 'let', 'var', 'if', 'for', 'while', 'switch', 'throw', 'function', 'class',
  'export', 'import', 'break', 'continue', 'yield',
]);
const STATEMENT_PREFIX_KEYWORDS = new Set(['else', 'do', 'try', 'finally']);
const OBJECT_BRACE_AFTER_KEYWORDS = new Set([
  'return', 'typeof', 'case', 'yield', 'await', 'in', 'of', 'new', 'void', 'delete', 'instanceof', 'throw', 'default',
]);

function isIdStart(ch) { return /[A-Za-z_$\u0080-￿]/.test(ch); }
function isIdPart(ch) { return /[\w$\u0080-￿]/.test(ch); }

/**
 * @param {string} src
 * @returns {{ tokens: Array<{type: string, value: string, line: number}>, clockOkLines: Set<number> }}
 */
export function tokenize(src) {
  const tokens = [];
  const clockOkLines = new Set();
  const braceStack = []; // 'brace' | 'tpl'
  let i = 0;
  let line = 1;
  const n = src.length;

  const push = (type, value, tokLine = line) => tokens.push({ type, value, line: tokLine });
  const prevSignificant = () => tokens[tokens.length - 1] || null;

  function regexAllowed() {
    const p = prevSignificant();
    if (!p) return true;
    if (p.type === 'num' || p.type === 'str' || p.type === 'regex' || p.type === 'tpl-close') return false;
    if (p.type === 'name') return REGEX_AFTER_KEYWORDS.has(p.value);
    return !(p.value === ')' || p.value === ']' || p.value === '}');
  }

  // Scans template text from i (just after ` or after a closing } of ${).
  function scanTemplateText() {
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') { if (src[i + 1] === '\n') line++; i += 2; continue; }
      if (ch === '\n') { line++; i++; continue; }
      if (ch === '`') { i++; push('tpl-close', '`'); return; }
      if (ch === '$' && src[i + 1] === '{') { i += 2; push('punct', '${'); braceStack.push('tpl'); return; }
      i++;
    }
  }

  if (src.startsWith('#!')) { while (i < n && src[i] !== '\n') i++; }

  while (i < n) {
    const ch = src[i];
    if (ch === '\n') { line++; i++; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v' || ch === ' ' || ch === '﻿') { i++; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      const text = src.slice(i, end === -1 ? n : end);
      if (CLOCK_OK_RE.test(text)) clockOkLines.add(line);
      i = end === -1 ? n : end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const startLine = line;
      const start = ++i;
      while (i < n && src[i] !== ch) {
        if (src[i] === '\\') { if (src[i + 1] === '\n') line++; i += 2; continue; }
        if (src[i] === '\n') break; // unterminated; stop at line end
        i++;
      }
      i++;
      push('str', src.slice(start, i - 1), startLine);
      continue;
    }
    if (ch === '`') {
      push('tpl-open', '`');
      i++;
      scanTemplateText();
      continue;
    }
    if (ch === '}' && braceStack.length && braceStack[braceStack.length - 1] === 'tpl') {
      braceStack.pop();
      push('punct', '}');
      i++;
      scanTemplateText();
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      let j = i;
      if (ch === '0' && /[xXoObB]/.test(src[i + 1] || '')) {
        j += 2;
        while (j < n && /[0-9a-fA-F_]/.test(src[j])) j++;
      } else {
        while (j < n && /[0-9_]/.test(src[j])) j++;
        if (src[j] === '.') { j++; while (j < n && /[0-9_]/.test(src[j])) j++; }
        if (/[eE]/.test(src[j] || '') && /[-+0-9]/.test(src[j + 1] || '')) {
          j += 2;
          while (j < n && /[0-9_]/.test(src[j])) j++;
        }
      }
      if (src[j] === 'n') j++;
      push('num', src.slice(i, j));
      i = j;
      continue;
    }
    if (isIdStart(ch) || (ch === '#' && isIdStart(src[i + 1] || ''))) {
      let j = i + 1;
      while (j < n && isIdPart(src[j])) j++;
      push('name', src.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const c = src[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '\n') break;
        if (inClass) { if (c === ']') inClass = false; } else if (c === '[') inClass = true;
        else if (c === '/') break;
        j++;
      }
      j++;
      while (j < n && /[a-z]/i.test(src[j])) j++;
      push('regex', src.slice(i, j));
      i = j;
      continue;
    }
    let matched = null;
    for (const p of PUNCTUATORS) {
      if (src.startsWith(p, i)) { matched = p; break; }
    }
    if (matched === '?.' && /[0-9]/.test(src[i + 2] || '')) matched = '?';
    if (!matched) { i++; continue; } // unknown char (e.g. stray unicode); skip
    if (matched === '{') braceStack.push('brace');
    else if (matched === '}') braceStack.pop();
    push('punct', matched);
    i += matched.length;
  }
  return { tokens, clockOkLines };
}

// ---------------------------------------------------------------------------
// Structure: group matching, depth, blocks, function ranges.
// ---------------------------------------------------------------------------

const OPENERS = new Set(['(', '[', '{', '${', '`']);

function isOpener(t) { return t && (t.type === 'tpl-open' || (t.type === 'punct' && OPENERS.has(t.value) && t.value !== '`')); }
function isCloser(t) { return t && (t.type === 'tpl-close' || (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}'))); }
function isPunct(t, v) { return Boolean(t) && t.type === 'punct' && t.value === v; }
function isName(t, v) { return Boolean(t) && t.type === 'name' && (v === undefined || t.value === v); }

function analyzeStructure(tokens) {
  const n = tokens.length;
  const depth = new Array(n).fill(0);
  const match = new Array(n).fill(-1);
  const parent = new Array(n).fill(-1); // innermost enclosing opener index
  const stack = [];
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    if (isCloser(t)) {
      const o = stack.length ? stack.pop() : -1;
      if (o >= 0) { match[o] = i; match[i] = o; }
      depth[i] = stack.length;
      parent[i] = stack.length ? stack[stack.length - 1] : -1;
      continue;
    }
    depth[i] = stack.length;
    parent[i] = stack.length ? stack[stack.length - 1] : -1;
    if (isOpener(t)) stack.push(i);
  }

  const isBlock = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (!isPunct(tokens[i], '{')) continue;
    const p = tokens[i - 1];
    if (!p) { isBlock[i] = true; continue; }
    if (p.type === 'name') { isBlock[i] = !OBJECT_BRACE_AFTER_KEYWORDS.has(p.value); continue; }
    if (p.type === 'punct' && [')', '=>', ';', '{', '}'].includes(p.value)) {
      // `}` followed by `{` inside an expression is rare; `{` after `{` is a nested block
      // only when the outer one is a block.
      if (p.value === '{') { isBlock[i] = isBlock[i - 1]; continue; }
      isBlock[i] = true;
      continue;
    }
    isBlock[i] = false;
  }

  /** @type {Array<{start: number, end: number, exprBody: boolean}>} */
  const functions = [];
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    if (isPunct(t, '=>')) {
      if (isPunct(tokens[i + 1], '{') && match[i + 1] > 0) {
        functions.push({ start: i + 1, end: match[i + 1], exprBody: false });
      } else {
        const d = depth[i];
        let j = i + 1;
        for (; j < n; j++) {
          if (depth[j] < d) break;
          if (depth[j] === d) {
            const tj = tokens[j];
            if (isPunct(tj, ',') || isPunct(tj, ';')) break;
            if (j > i + 1 && tj.type === 'name' && STATEMENT_KEYWORDS.has(tj.value) && tj.line > tokens[j - 1].line) break;
          }
        }
        functions.push({ start: i + 1, end: j - 1, exprBody: true });
      }
      continue;
    }
    if (isPunct(t, '{') && isPunct(tokens[i - 1], ')') && match[i] > 0) {
      const o = match[i - 1];
      if (o < 0) continue;
      const p = tokens[o - 1];
      let fn = false;
      if (p && p.type === 'name') {
        if (CONTROL_PAREN_KEYWORDS.has(p.value) || p.value === 'catch') fn = false;
        else if (p.value === 'await' && isName(tokens[o - 2], 'for')) fn = false;
        else fn = true;
      } else if (p && (isPunct(p, ']') || isPunct(p, '*'))) {
        fn = true;
      }
      if (fn) functions.push({ start: i, end: match[i], exprBody: false });
    }
  }
  return { depth, match, parent, isBlock, functions };
}

function innermostFunction(functions, k, n) {
  let best = { start: -1, end: n, exprBody: false, top: true };
  for (const f of functions) {
    if (f.start <= k && k <= f.end && (f.end - f.start) < (best.end - best.start)) best = f;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Clock reads.
// ---------------------------------------------------------------------------

function findClockReads(tokens, match, depth) {
  const reads = [];
  const n = tokens.length;
  const accessor = (t) => isPunct(t, '.') || isPunct(t, '?.');
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    if (t.type !== 'name') continue;
    // X.now() / X?.now?.()
    const bracketNow = isPunct(tokens[i + 1], '[') && tokens[i + 2]?.type === 'str'
      && tokens[i + 2].value === 'now' && isPunct(tokens[i + 3], ']');
    if ((t.value === 'Date' || t.value === 'performance') &&
        (bracketNow || (accessor(tokens[i + 1]) && isName(tokens[i + 2], 'now')))) {
      let j = i + (bracketNow ? 4 : 3);
      if (isPunct(tokens[j], '?.')) j++;
      if (isPunct(tokens[j], '(') && match[j] > 0 && match[j] === j + 1) {
        reads.push({ start: i, end: j + 1, kind: t.value === 'Date' ? 'Date.now' : 'performance.now' });
      }
      continue;
    }
    const ctor = isPunct(tokens[i - 1], '.') && isName(tokens[i - 2], 'globalThis') ? i - 3 : i - 1;
    if (t.value === 'Date' && isName(tokens[ctor], 'new')) {
      const next = tokens[i + 1];
      if (isPunct(next, '(') && match[i + 1] === i + 2) {
        reads.push({ start: ctor, end: i + 2, kind: 'new Date' });
      } else if (!isPunct(next, '(') && !accessor(next)) {
        reads.push({ start: ctor, end: i, kind: 'new Date' });
      }
      continue;
    }
    if (t.value === 'setTimeout' || t.value === 'setInterval') {
      const prev = tokens[i - 1];
      if (isName(prev, 'function') || isPunct(prev, '#')) continue;
      let open = i + 1;
      if (isPunct(tokens[open], '?.')) open += 1;
      if (!isPunct(tokens[open], '(')) continue;
      const close = match[open];
      if (close < 0) continue;
      const d = depth[open] + 1;
      const args = [];
      let cur = [];
      for (let j = open + 1; j < close; j++) {
        if (depth[j] === d && isPunct(tokens[j], ',')) { args.push(cur); cur = []; continue; }
        cur.push(j);
      }
      if (cur.length) args.push(cur);
      const delay = args[1];
      if (delay && delay.length > 0) {
        if (delay.length === 1 && tokens[delay[0]].type === 'num') {
          reads.push({ start: i, end: close, kind: t.value, delay: Number(tokens[delay[0]].value.replace(/_/g, '')) });
        } else {
          reads.push({ start: i, end: close, kind: t.value, delay: null });
        }
      }
    }
  }
  return reads;
}

// ---------------------------------------------------------------------------
// Classification.
// ---------------------------------------------------------------------------

const MAX_TAINT_DEPTH = 8;

function makeClassifier(tokens, struct) {
  const { depth, match, parent, isBlock, functions } = struct;
  const functionStarts = new Set(functions.filter((f) => !f.exprBody).map((f) => f.start));
  const n = tokens.length;

  function isStatementTerminator(j, sd) {
    const t = tokens[j];
    if (depth[j] !== sd) return false;
    if (isPunct(t, ';')) return true;
    if (isPunct(t, '}') && match[j] >= 0 && isBlock[match[j]]) return true;
    if (isPunct(t, ')') && match[j] > 0) {
      const p = tokens[match[j] - 1];
      if (p && p.type === 'name' && (CONTROL_PAREN_KEYWORDS.has(p.value) || p.value === 'catch')) return true;
    }
    return t.type === 'name' && STATEMENT_PREFIX_KEYWORDS.has(t.value);
  }

  /**
   * Does the group opened at `o` put the value inside a container (object or
   * array literal, template string, argument of a non-Math call) rather than
   * computing with it directly (grouping parens, Math.*)?
   */
  function wrapsValue(o) {
    const ot = tokens[o];
    if (ot.type === 'tpl-open' || isPunct(ot, '${')) return true;
    if (isPunct(ot, '{')) return !isBlock[o];
    if (isPunct(ot, '[')) {
      const p = tokens[o - 1];
      // `a[i]` index access is not a container; `[a, b]` literal is
      const isIndex = Boolean(p) && ((p.type === 'name' && !OBJECT_BRACE_AFTER_KEYWORDS.has(p.value))
        || isPunct(p, ')') || isPunct(p, ']'));
      return !isIndex;
    }
    if (isPunct(ot, '(')) {
      const p = tokens[o - 1];
      const isCall = p && ((p.type === 'name' && !OBJECT_BRACE_AFTER_KEYWORDS.has(p.value) && !STATEMENT_KEYWORDS.has(p.value))
        || isPunct(p, ')') || isPunct(p, ']') || isPunct(p, '?.'));
      if (!isCall) return false;
      // Math.max(…), Math.floor(…) and friends compute directly
      if (p.type === 'name' && isPunct(tokens[o - 2], '.') && isName(tokens[o - 3], 'Math')) return false;
      if (p.type === 'name' && ['Number', 'Boolean', 'BigInt', 'parseInt', 'parseFloat'].includes(p.value)) return false;
      return true;
    }
    return false;
  }

  /** Does a ternary `?` follow [start..end] at its own level, before `,` / `:` / `;`? */
  function ternaryFollows(end, d) {
    for (let j = end + 1; j < n; j++) {
      const t = tokens[j];
      if (depth[j] < d) return false; // closer of the enclosing group
      if (isOpener(t)) {
        if (match[j] > j) { j = match[j]; continue; }
        return false;
      }
      if (depth[j] > d) continue;
      if (isPunct(t, '?')) return true;
      if (isPunct(t, ',') || isPunct(t, ':') || isPunct(t, ';') || isPunct(t, '=>')) return false;
      if (t.type === 'name' && STATEMENT_KEYWORDS.has(t.value) && t.line > tokens[j - 1].line) return false;
    }
    return false;
  }

  /** Base identifier of an assignment target ending at token index `a` (exclusive of op). */
  function assignmentTarget(a) {
    const last = a - 1;
    const t = tokens[last];
    if (!t) return { unknown: 'no-target' };
    let j = last;
    if (t.type === 'name') {
      // plain name or member chain
      if (!(isPunct(tokens[j - 1], '.') || isPunct(tokens[j - 1], '?.'))) return { name: t.value };
    } else if (isPunct(t, ']')) {
      const o = match[last];
      if (o < 0) return { unknown: 'target' };
      const before = tokens[o - 1];
      if (!before || !(before.type === 'name' || isPunct(before, ')') || isPunct(before, ']'))
        || (before.type === 'name' && ['const', 'let', 'var'].includes(before.value))) {
        return { unknown: 'destructure' };
      }
      j = o; // continue below from the `[`
    } else if (isPunct(t, '}')) {
      return { unknown: 'destructure' };
    } else {
      return { unknown: 'target' };
    }
    // walk back over `.name`, `?.name`, `[...]`, `(...)` to the base identifier
    let k = t.type === 'name' ? last : j;
    for (;;) {
      const cur = tokens[k];
      const prev = tokens[k - 1];
      if (cur.type === 'name' && (isPunct(prev, '.') || isPunct(prev, '?.'))) { k -= 2; continue; }
      if ((isPunct(cur, '[') || isPunct(cur, '(')) && k > 0) {
        const p = tokens[k - 1];
        if (isPunct(p, ']') || isPunct(p, ')')) { k = match[k - 1]; continue; }
        if (p && p.type === 'name') { k -= 1; continue; }
        if (isPunct(p, '.') || isPunct(p, '?.')) { k -= 1; continue; }
      }
      if (isPunct(cur, ']') || isPunct(cur, ')')) { k = match[k]; continue; }
      break;
    }
    const base = tokens[k];
    if (!base || base.type !== 'name') return { unknown: 'member-target' };
    if (base.value === 'this' || base.value === 'super') return { unknown: 'this-store' };
    return { name: base.value, member: true };
  }

  /**
   * Classify the value occupying tokens [start..end].
   * @returns {{ decision: boolean, why: string, taint?: string }}
   */
  function classifyAt(start, end) {
    const fn = innermostFunction(functions, start, n);
    if (fn.exprBody && start >= fn.start && end <= fn.end) return { decision: true, why: 'implicit-return' };

    let gs = start;
    let ge = end;
    let container = -1;
    let wrapped = false; // value sits inside an object/array/template/call argument
    for (;;) {
      if (ternaryFollows(ge, depth[gs])) return { decision: true, why: 'ternary' };
      const o = parent[gs];
      if (o < 0) break;
      const ot = tokens[o];
      if (isPunct(ot, '{') && isBlock[o]) { container = o; break; }
      if (isPunct(ot, '(')) {
        const p = tokens[o - 1];
        if (p && p.type === 'name' && CONTROL_PAREN_KEYWORDS.has(p.value) && p.value !== 'with') {
          return { decision: true, why: 'condition' };
        }
        if (isName(p, 'await') && isName(tokens[o - 2], 'for')) return { decision: true, why: 'condition' };
        // default value in a parameter list: flows into the function body
        const after = match[o] >= 0 ? match[o] + 1 : -1;
        if (after > 0 && (isPunct(tokens[after], '=>') || functionStarts.has(after))) return { decision: true, why: 'param-default' };
      }
      if (!wrapped && wrapsValue(o)) wrapped = true;
      gs = o;
      ge = match[o] >= 0 ? match[o] : ge;
      // reached an enclosing function boundary through a non-block group: give up
      if (fn.start >= 0 && gs < fn.start) break;
    }

    const sd = container >= 0 ? depth[container] + 1 : depth[gs];
    // find statement start
    let s = 0;
    for (let j = gs - 1; j >= 0; j--) {
      if (j === container) { s = j + 1; break; }
      if (depth[j] < sd) { s = j + 1; break; }
      const t = tokens[j];
      if (depth[j] === sd && t.type === 'name' && STATEMENT_KEYWORDS.has(t.value)) { s = j; break; }
      if (isStatementTerminator(j, sd)) { s = j + 1; break; }
    }
    const first = tokens[s];
    if (isName(first, 'return') || isName(first, 'yield')) return { decision: true, why: 'return' };
    for (let j = gs - 1; j >= s; j--) {
      if (depth[j] !== sd) continue;
      if (isName(tokens[j], 'yield')) return { decision: true, why: 'return' };
    }
    if (isName(first, 'throw')) return { decision: false, why: 'throw' };

    // assignment at statement level, closest to the value
    for (let j = gs - 1; j >= s; j--) {
      if (depth[j] !== sd) continue;
      const t = tokens[j];
      if (t.type === 'punct' && ASSIGN_OPS.has(t.value)) {
        const target = assignmentTarget(j);
        if (target.unknown) return { decision: true, why: target.unknown };
        return {
          decision: false,
          why: 'assigned',
          taint: target.name,
          member: Boolean(target.member),
          // `x = t - 1` carries the clock value itself; `x = { at: t }` or
          // `o.at = t` only holds it inside a container.
          container: wrapped || Boolean(target.member),
          defIndex: j - 1,
        };
      }
    }
    return { decision: false, why: 'expression' };
  }

  function usesOf(name, fn, defIndex) {
    const from = fn.top ? 0 : fn.start;
    const to = fn.top ? n - 1 : fn.end;
    const out = [];
    for (let j = from; j <= to; j++) {
      const t = tokens[j];
      if (t.type !== 'name' || t.value !== name || j === defIndex) continue;
      const prev = tokens[j - 1];
      const next = tokens[j + 1];
      if (isPunct(prev, '.') || isPunct(prev, '?.')) continue;
      if (isName(prev, 'const') || isName(prev, 'let') || isName(prev, 'var') || isName(prev, 'function')) continue;
      if (isPunct(next, ':') && (isPunct(prev, '{') || isPunct(prev, ','))) {
        // object key `{ name: … }` (but `cond ? name : x` keeps prev `?`)
        const o = parent[j];
        if (o >= 0 && isPunct(tokens[o], '{') && !isBlock[o]) continue;
      }
      if (isPunct(next, '=')) continue; // plain overwrite, not a read
      out.push(j);
    }
    return out;
  }

  /** Parameter names of a function range (block function or arrow). */
  function paramsOf(fn) {
    const names = new Set();
    if (fn.top) return names;
    let k = fn.start - 1;
    if (isPunct(tokens[k], '=>')) k -= 1;
    const t = tokens[k];
    if (t && t.type === 'name') { names.add(t.value); return names; }
    if (isPunct(t, ')') && match[k] >= 0) {
      for (let j = match[k] + 1; j < k; j++) if (tokens[j].type === 'name') names.add(tokens[j].value);
    }
    return names;
  }

  /** 'local' (declared with const/let/var/function/class in the range), 'param', or 'outer'. */
  function scopeOf(name, fn) {
    if (fn.top) return 'local';
    for (let j = fn.start; j <= fn.end; j++) {
      const t = tokens[j];
      if (t.type !== 'name' || t.value !== name) continue;
      const prev = tokens[j - 1];
      // TEST-R8-001: the second binding in let a = 1, b = Date.now()
      // is local. Do not cross statement or enclosing group boundaries.
      if (isPunct(prev, ',')) {
        for (let k = j - 2; k >= fn.start && depth[k] >= depth[j]; --k) {
          if (depth[k] !== depth[j]) continue;
          if (isStatementTerminator(k, depth[j])) break;
          if (isName(tokens[k], 'const') || isName(tokens[k], 'let') || isName(tokens[k], 'var')) return 'local';
        }
      }
      if (isName(prev, 'const') || isName(prev, 'let') || isName(prev, 'var') || isName(prev, 'function') || isName(prev, 'class')) return 'local';
    }
    return paramsOf(fn).has(name) ? 'param' : 'outer';
  }

  /**
   * Is a value stored into `name` still inside this function? Stores into
   * outer variables (module state) and into members of parameters escape the
   * function and are unknown, so they count as decisions.
   */
  function escapes(r, fn) {
    const scope = scopeOf(r.taint, fn);
    if (scope === 'local') return null;
    if (scope === 'param' && !r.member) return null;
    return scope === 'param' ? 'param-store' : 'outer-store';
  }

  /**
   * Full classification of a read, following assigned names.
   */
  function classifyRead(read) {
    if (read.kind === 'setTimeout' || read.kind === 'setInterval') {
      return (read.kind === 'setTimeout' && read.delay === 0)
        ? { decision: false, why: 'timer-yield' }
        : { decision: true, why: 'timer' };
    }
    const fn = innermostFunction(functions, read.start, n);
    const first = classifyAt(read.start, read.end);
    if (first.decision || !first.taint) return first;
    const firstEscape = escapes(first, fn);
    if (firstEscape) return { decision: true, why: `${firstEscape} ${first.taint}` };
    // A name that only *holds* the value in a container (`rec = { at: t }`)
    // decides nothing when it is tested (`if (rec.ok)`); it still matters
    // when it is returned or escapes the function.
    const seen = new Set();
    const queue = [{ name: first.taint, defIndex: first.defIndex, depth: 1, container: first.container }];
    while (queue.length) {
      const item = queue.shift();
      if (seen.has(item.name)) continue;
      seen.add(item.name);
      if (item.depth > MAX_TAINT_DEPTH) return { decision: true, why: 'taint-depth' };
      for (const u of usesOf(item.name, fn, item.defIndex)) {
        const r = classifyAt(u, u);
        if (r.decision) {
          if (item.container && (r.why === 'condition' || r.why === 'ternary')) continue;
          return { decision: true, why: `${r.why} via ${item.name}` };
        }
        if (!r.taint || seen.has(r.taint)) continue;
        const esc = escapes(r, fn);
        if (esc) return { decision: true, why: `${esc} ${r.taint} via ${item.name}` };
        queue.push({ name: r.taint, defIndex: r.defIndex, depth: item.depth + 1, container: item.container || r.container });
      }
    }
    return { decision: false, why: `assigned to ${first.taint}` };
  }

  return { classifyRead };
}

/**
 * Scan one source string.
 * @param {string} src
 * @returns {Array<{ line: number, kind: string, decision: boolean, why: string, clockOk: boolean }>}
 */
export function scanSourceForClockReads(src) {
  const { tokens, clockOkLines } = tokenize(String(src));
  const struct = analyzeStructure(tokens);
  const reads = findClockReads(tokens, struct.match, struct.depth);
  const { classifyRead } = makeClassifier(tokens, struct);
  return reads.map((read) => {
    const line = tokens[read.start].line;
    const clockOk = clockOkLines.has(line) || clockOkLines.has(line - 1);
    let res;
    try {
      res = classifyRead(read);
    } catch (error) {
      res = { decision: true, why: `analysis-error:${error && error.message}` };
    }
    return { line, kind: read.kind, decision: res.decision, why: res.why, clockOk };
  });
}

// ---------------------------------------------------------------------------
// Repository scan, baseline, CLI.
// ---------------------------------------------------------------------------

function isExcluded(rel) {
  if (EXCLUDED_PREFIXES.some((p) => rel.startsWith(p))) return true;
  if (EXCLUDED_FILES.has(rel)) return true;
  return EXCLUDED_SUFFIXES.some((s) => rel.endsWith(s));
}

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

export function collectJsFiles(repoRoot) {
  const out = [];
  function walk(relDir) {
    const abs = path.join(repoRoot, relDir);
    // REG-CLOCK-INPUT (tests/validation/no-clock-decisions.test.mjs): if js/
    // was moved, let readdir fail before --update erases the recorded counts.
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (EXCLUDED_PREFIXES.some((p) => `${rel}/`.startsWith(p))) continue;
        walk(rel);
      } else if (entry.isFile() && JS_EXT_RE.test(entry.name) && !isExcluded(rel)) {
        out.push(rel);
      }
    }
  }
  walk('js');
  return out.sort(cmp);
}

function emptyOwner() { return { decision: 0, report: 0, clockOk: 0, files: {} }; }

/**
 * @param {{ repoRoot?: string, ownerOf?: (rel: string) => string }} [options]
 */
export function scanClockDecisions({ repoRoot = DEFAULT_ROOT, ownerOf = ownerForJsPath } = {}) {
  const owners = Object.fromEntries(OWNERS.map((o) => [o, emptyOwner()]));
  const files = {};
  // REG-CLOCK-EMPTY (tests/validation/no-clock-decisions.test.mjs): an empty
  // or generated-only js/ tree must fail before --update writes zeroes.
  const inventory = collectJsFiles(repoRoot);
  if (!inventory.length) throw new Error('No eligible JavaScript files under js/');
  for (const rel of inventory) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    if (!/Date|performance|setTimeout|setInterval/.test(src)) continue;
    const reads = scanSourceForClockReads(src);
    if (!reads.length) continue;
    const owner = ownerOf(rel);
    if (!owners[owner]) owners[owner] = emptyOwner();
    const f = { owner, decision: 0, report: 0, clockOk: 0, reads };
    for (const r of reads) {
      if (r.clockOk) f.clockOk++;
      else if (r.decision) f.decision++;
      else f.report++;
    }
    files[rel] = f;
    const o = owners[owner];
    o.decision += f.decision;
    o.report += f.report;
    o.clockOk += f.clockOk;
    if (f.decision) o.files[rel] = f.decision;
  }
  return { owners, files };
}

export function buildBaseline(scan) {
  const owners = {};
  const totals = { decision: 0, report: 0, clockOk: 0 };
  for (const [owner, o] of Object.entries(scan.owners).sort(([a], [b]) => cmp(a, b))) {
    owners[owner] = {
      decision: o.decision,
      report: o.report,
      clockOk: o.clockOk,
      files: Object.fromEntries(Object.entries(o.files).sort(([a], [b]) => cmp(a, b))),
    };
    totals.decision += o.decision;
    totals.report += o.report;
    totals.clockOk += o.clockOk;
  }
  return {
    schemaVersion: 1,
    gate: 'G-CLOCK',
    description: 'Wall-clock reads under js/** that can decide a result (per owner). Fails when an owner\'s decision count increases. Regenerate with node tools/validation/no-clock-decisions.mjs --update.',
    totals,
    owners,
  };
}

/**
 * Compare a scan against a baseline object.
 */
export function compareToBaseline(scan, baseline) {
  const failures = [];
  const summary = {};
  const baseOwners = (baseline && baseline.owners) || {};
  const allOwners = [...new Set([...OWNERS, ...Object.keys(scan.owners), ...Object.keys(baseOwners)])].sort(cmp);
  for (const owner of allOwners) {
    const cur = scan.owners[owner] || emptyOwner();
    const base = baseOwners[owner] || null;
    // REG-CLOCK-COUNT (tests/validation/no-clock-decisions.test.mjs):
    // decision: "invalid" coerces to NaN, so even one new decision would pass.
    if (base && (!Number.isSafeInteger(base.decision) || base.decision < 0)) {
      failures.push(`${owner.toUpperCase()}: invalid clock decision count`);
    }
    const baseDecision = base?.decision ?? 0;
    summary[owner] = {
      decision: cur.decision,
      baseline: baseDecision,
      report: cur.report,
      clockOk: cur.clockOk,
      baselineClockOk: base ? Number(base.clockOk || 0) : 0,
    };
    if (cur.decision > baseDecision) {
      const grown = Object.entries(cur.files)
        .filter(([f, c]) => c > Number(base?.files?.[f] || 0))
        .map(([f, c]) => `${f} ${Number(base?.files?.[f] || 0)}->${c}`);
      failures.push(`${owner.toUpperCase()}: clock decisions increased ${baseDecision} -> ${cur.decision}${grown.length ? ` (${grown.slice(0, 5).join(', ')})` : ''}`);
    }
  }
  return { ok: failures.length === 0, failures, summary };
}

export function topFiles(scan, limit = 10) {
  return Object.entries(scan.files)
    .filter(([, f]) => f.decision > 0)
    .sort(([a, fa], [b, fb]) => (fb.decision - fa.decision) || cmp(a, b))
    .slice(0, limit)
    .map(([file, f]) => ({ file, owner: f.owner, decision: f.decision }));
}

/**
 * Run the gate. Pure apart from reading/writing the baseline file.
 * @param {{ repoRoot?: string, update?: boolean, allowIncrease?: boolean, ownerOf?: (rel: string) => string }} [options]
 */
export function runClockGate({ repoRoot = DEFAULT_ROOT, update = false, allowIncrease = false, ownerOf } = {}) {
  const scan = scanClockDecisions({ repoRoot, ...(ownerOf ? { ownerOf } : {}) });
  const baselinePath = path.join(repoRoot, BASELINE_REL);
  const hasBaseline = fs.existsSync(baselinePath);
  const baseline = hasBaseline ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : null;
  const cmpRes = hasBaseline ? compareToBaseline(scan, baseline) : { ok: false, failures: [`Missing baseline ${BASELINE_REL}`], summary: compareToBaseline(scan, null).summary };
  const result = { scan, ...cmpRes, updated: false, top: topFiles(scan) };
  if (!update) return result;
  if (hasBaseline && !cmpRes.ok && !allowIncrease) {
    return { ...result, ok: false, failures: [...cmpRes.failures, '--update only lowers the baseline; pass --allow-increase to accept an increase'] };
  }
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, `${JSON.stringify(buildBaseline(scan), null, 2)}\n`);
  return { ...result, ok: true, failures: [], updated: true, summary: compareToBaseline(scan, buildBaseline(scan)).summary };
}

function formatSummary(res) {
  const s = res.summary;
  const owners = Object.keys(s).filter((o) => s[o].decision || s[o].baseline || s[o].report || s[o].clockOk);
  const dec = owners.map((o) => `${o}=${s[o].decision}/${s[o].baseline}`).join(' ');
  const rep = owners.map((o) => `${o}=${s[o].report}`).join(' ');
  const ok = owners.map((o) => `${o}=${s[o].clockOk}`).join(' ');
  const total = owners.reduce((a, o) => a + s[o].decision, 0);
  const lines = [
    `  decisions (current/baseline, total=${total}): ${dec}`,
    `  report-only: ${rep}`,
    `  clock-ok marks: ${ok}`,
  ];
  const grewOk = owners.filter((o) => s[o].clockOk > s[o].baselineClockOk);
  if (grewOk.length && !res.updated) lines.push(`  note: clock-ok marks increased for ${grewOk.join(', ')} (review the reasons)`);
  if (res.top.length) {
    lines.push('  top files by decisions:');
    for (const t of res.top) lines.push(`    ${String(t.decision).padStart(3)}  ${t.owner}  ${t.file}`);
  }
  return lines.join('\n');
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const res = runClockGate({ update: argv.includes('--update'), allowIncrease: argv.includes('--allow-increase') });
  if (argv.includes('--json')) {
    const files = Object.fromEntries(Object.entries(res.scan.files).map(([f, v]) => [f, v]));
    console.log(JSON.stringify({ ok: res.ok, updated: res.updated, failures: res.failures, summary: res.summary, top: res.top, files }, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  const head = res.updated ? '[G-CLOCK] UPDATED baseline' : res.ok ? '[G-CLOCK] PASS' : '[G-CLOCK] FAIL';
  const out = `${head}\n${formatSummary(res)}`;
  if (res.ok) {
    console.log(out);
  } else {
    console.error(out);
    for (const f of res.failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}
