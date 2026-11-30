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

const CASE_RE = /^case\s+(-?(?:0[xX][0-9A-Fa-f]+|\d+))[uUlL]*\s*:(?:\s*__hexlit\d+__)*$/;
const DEFAULT_RE = /^default\s*:(?:\s*__hexlit\d+__)*$/;
const STATE_VAR_SRC = '__(?:hex_)?state\\d*';
const WHILE_STATE_RE = new RegExp(`^while\\s*\\(\\s*(${STATE_VAR_SRC})\\s*!=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*\\)\\s*\\{$`);
const WHILE_ONE_RE = /^while\s*\(\s*(?:1|true)\s*\)\s*\{$/;
const SWITCH_STATE_RE = new RegExp(`^switch\\s*\\(\\s*(${STATE_VAR_SRC})\\s*\\)\\s*\\{$`);
const LABEL_LINE_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*:$/;
const FLOAT_REG_RE = /^(?:[dsqhb]\d+|[xyz]mm\d+)$/;
const FLOAT_LIT_RE = /(?<![A-Za-z0-9_])(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?[fFlL]?|(?<![A-Za-z0-9_])\d+[eE][+-]?\d+[fFlL]?|\b0[xX][0-9A-Fa-f]*\.?[0-9A-Fa-f]+[pP][+-]?\d+[fFlL]?|\b(?:NAN|INFINITY|HUGE_VAL|HUGE_VALF|HUGE_VALL)\b/;
const FLOAT_EXPR_RE = /\(\s*(?:long\s+)?(?:float|double)\s*\)|\b(?:fabs|fabsf|fabsl|sqrt|sqrtf|sin|cos|tan|asin|acos|atan|atan2|floor|ceil|round|trunc|fmin|fmax|fma|pow|exp|log|log2|log10|isnan|isinf|isfinite|copysign)\s*\(/;
const IDENT_RE = /(?<![0-9])[A-Za-z_][A-Za-z0-9_]*/g;
const CAST_STRIP_RE = /\((?:unsigned\s+|signed\s+)?(?:u?int\d+_t|uint\d+|int\d*|__int\d+|char|short|long|unsigned|_BYTE|_WORD|_DWORD|_QWORD)\s*\**\)/g;
const DECL_START_RE = /^(?:const\s+|volatile\s+|static\s+|register\s+)?(?:unsigned\s+__int(?:8|16|32|64|128)|__int(?:8|16|32|64|128)|unsigned\s+(?:long\s+long|long|short|int|char)|signed\s+(?:long\s+long|long|short|int|char)|long\s+(?:double|long|int)|u?int(?:8|16|32|64)_t|u?int(?:8|16|32|64)|size_t|ssize_t|uintptr_t|intptr_t|ptrdiff_t|float|double|bool|_Bool|char|short|int|long|void|_BYTE|_WORD|_DWORD|_QWORD|_OWORD|FILE)\b/;

const num = (s) => {
  const t = String(s).trim().replace(/[uUlL]+$/, '');
  return Number(BigInt(t));
};

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

function stripOuterParens(s) {
  let t = s.trim();
  while (t.startsWith('(') && t.endsWith(')') && matchParen(t, 0) === t.length - 1) {
    t = t.slice(1, -1).trim();
  }
  return t;
}

function identsOf(s) {
  return s.match(IDENT_RE) ?? [];
}

function isFloatDecl(code) {
  return /^(?:const\s+|volatile\s+|static\s+)?(?:long\s+double|double|float)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(code);
}

function collectFloatNames(recs, options = {}) {
  const set = new Set();
  if (options.sig?.params instanceof Map) { for (const [k, v] of options.sig.params) if (v === 'float' || v === 'double') set.add(k); }
  if (options.floatNames) {
    for (const n of options.floatNames) set.add(n);
  }
  for (const r of recs) {
    if (!r || r.blank || r.removed) continue;
    const m = isFloatDecl(r.code);
    if (m) set.add(m[1]);
  }
  const pred = typeof options.isFloat === 'function' ? options.isFloat : null;
  return (name) => set.has(name) || FLOAT_REG_RE.test(name) || (pred ? pred(name) : false);
}

function couldBeFloatExpr(expr, isFloat) {
  if (FLOAT_LIT_RE.test(expr) || FLOAT_EXPR_RE.test(expr)) return true;
  for (const id of identsOf(expr)) {
    if (isFloat(id)) return true;
  }
  return false;
}

function findTopComparison(expr) {
  const ops = [];
  let depth = 0;
  for (let k = 0; k < expr.length; k++) {
    const c = expr[k];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (depth === 0) {
      const two = expr.slice(k, k + 2);
      if (two === '&&' || two === '||' || c === '?' || c === ':') return null;
      if (two === '==' || two === '!=' || two === '<=' || two === '>=') {
        ops.push({ k, op: two });
        k++;
      } else if (two === '->' || two === '<<' || two === '>>') {
        k++;
      } else if (c === '<' || c === '>') {
        ops.push({ k, op: c });
      }
    }
  }
  return ops.length === 1 ? ops[0] : null;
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
  const s = stripOuterParens(cond);
  if (!s) return cond;
  if (s.startsWith('!')) {
    const rest = s.slice(1).trim();
    if (rest.startsWith('(') && matchParen(rest, 0) === rest.length - 1) {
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
    if (INVERT_EQ[cmp.op]) {
      return `${lhs} ${INVERT_EQ[cmp.op]} ${rhs}`;
    }
    if (INVERT_REL[cmp.op]) {
      if (couldBeFloatExpr(s, isFloat)) {
        return `!(${s})`;
      }
      return `${lhs} ${INVERT_REL[cmp.op]} ${rhs}`;
    }
  }
  if (customNegate && !couldBeFloatExpr(s, isFloat)) {
    return customNegate(s);
  }
  return `!(${s})`;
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

function isReturnStmt(code) {
  return /^return\b/.test(code) || /;\s*return\b[^;]*;$/.test(code);
}

function hasSideEffectCond(cond) {
  return /[A-Za-z_]\w*\s*\(/.test(cond.replace(CAST_STRIP_RE, ''));
}

class Bail extends Error {}
const bail = () => { throw new Bail(); };

function defaultMakeRec(src, indent, code, lits = [], cmt = '', extra = {}) {
  return { src: src ?? null, indent, code, lits: [...lits], cmt, kind: 'stmt', blank: false, removed: false, ...extra };
}

/* ── 1. records -> statement tree (state machine) ──────────────────────── */

function makeStateMatchers(stateVar) {
  const sv = escapeRe(stateVar);
  return {
    stateVar,
    xferOneRe: new RegExp(`^${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;$`),
    xferSetRe: new RegExp(`^${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;$`),
    declRe: new RegExp(`^(?:unsigned\\s+int|uint32_t|uint32|unsigned\\s+__int32|int32_t|int|unsigned|uint64_t|unsigned\\s+__int64)\\s+${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;$`),
    bareDeclRe: new RegExp(`^(?:unsigned\\s+int|uint32_t|uint32|unsigned\\s+__int32|int32_t|int|unsigned|uint64_t|unsigned\\s+__int64)\\s+${sv}\\s*;$`),
    oneLineIfXferRe: new RegExp(`^if\\s*\\((.+)\\)\\s*\\{\\s*${sv}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;\\s*\\}$`),
    stateWordRe: new RegExp(`\\b${sv}\\b`),
  };
}

// Node kinds: { t: 'stmt', rec } | { t: 'xfer', to, rec } | { t: 'group', recs }
//             | { t: 'if', rec, cond, then, else, recs }
function parseList(rs, k, level, sm) {
  const nodes = [];
  while (k < rs.length && rs[k].indent >= level) {
    const r = rs[k];
    if (r.indent > level) bail();
    const code = r.code;
    if (/^\}/.test(code)) break;
    const oneIf = sm.oneLineIfXferRe.exec(code);
    if (oneIf) {
      const open = code.indexOf('(');
      const close = matchParen(code, open);
      if (close > open) {
        const cond = code.slice(open + 1, close).trim();
        const rest = code.slice(close + 1).trim();
        const rm = new RegExp(`^\\{\\s*${escapeRe(sm.stateVar)}\\s*=\\s*(-?(?:0[xX][0-9A-Fa-f]+|\\d+))[uUlL]*\\s*;\\s*break\\s*;\\s*\\}$`).exec(rest);
        if (rm) {
          nodes.push({ t: 'if', rec: r, cond, then: [{ t: 'xfer', to: num(rm[1]), rec: r }], else: null, recs: [r] });
          k++;
          continue;
        }
      }
    }
    const cond = ifHead(code);
    if (cond != null && /^if\b/.test(code)) {
      const start = k;
      const node = { t: 'if', rec: r, cond, then: null, else: null, recs: null };
      const thenPart = parseList(rs, k + 1, level + 1, sm);
      node.then = thenPart.nodes;
      k = thenPart.k;
      let tail = node;
      for (;;) {
        const c = rs[k];
        if (!c || c.indent !== level) bail();
        if (c.code === '}') { k++; break; }
        if (/^\}\s*else\s*\{$/.test(c.code)) {
          const elsePart = parseList(rs, k + 1, level + 1, sm);
          tail.else = elsePart.nodes;
          k = elsePart.k;
          if (rs[k]?.indent !== level || rs[k].code !== '}') bail();
          k++;
          break;
        }
        const elif = /^\}\s*else\s+if\b/.test(c.code) ? ifHead(c.code) : null;
        if (elif == null) bail();
        const inner = { t: 'if', rec: c, cond: elif, then: null, else: null, recs: null };
        const part = parseList(rs, k + 1, level + 1, sm);
        inner.then = part.nodes;
        k = part.k;
        tail.else = [inner];
        tail = inner;
      }
      node.recs = rs.slice(start, k);
      nodes.push(node);
      continue;
    }
    if (/\{$/.test(code)) {
      // do / while / for / switch / bare block: kept whole, never entered
      if (!/^(?:do|while\s*\(.*\)|for\s*\(.*\)|switch\s*\(.*\))\s*\{$|^\{$/.test(code)) bail();
      const start = k;
      k++;
      while (k < rs.length && rs[k].indent > level) k++;
      const end = rs[k];
      if (!end || end.indent !== level || !/^\}(?:\s*while\s*\(.*\)\s*;)?$/.test(end.code)) bail();
      k++;
      const recs = rs.slice(start, k);
      if (recs.some((x) => sm.stateWordRe.test(x.code))) bail();
      nodes.push({ t: 'group', recs });
      continue;
    }
    if (/^(?:if|while|for)\b|^else\b|^do\b|^(?:case|default)\b|^[A-Za-z_]\w*\s*:$|^goto\b|^continue\s*;$/.test(code)) bail();
    const one = sm.xferOneRe.exec(code);
    if (one) { nodes.push({ t: 'xfer', to: num(one[1]), rec: r }); k++; continue; }
    const set = sm.xferSetRe.exec(code);
    if (set) {
      if (rs[k + 1]?.indent !== level || !/^break\s*;$/.test(rs[k + 1].code)) bail();
      nodes.push({ t: 'xfer', to: num(set[1]), rec: r });
      k += 2;
      continue;
    }
    if (sm.stateWordRe.test(code) || /^break\s*;$/.test(code) || /\bbreak\s*;|\bcontinue\s*;/.test(code)) bail();
    nodes.push({ t: 'stmt', rec: r });
    k++;
  }
  return { nodes, k };
}

const hasXfer = (nodes) => nodes.some((n) => n.t === 'xfer' || (n.t === 'if' && (hasXfer(n.then) || hasXfer(n.else ?? []))));

/* ── 2. statement tree -> basic blocks ─────────────────────────────────── */

function lowerAll(cases, exitNodes, exitState) {
  const blocks = [];
  const newBlock = () => {
    const b = { id: blocks.length, items: [], term: null };
    blocks.push(b);
    return b;
  };
  const caseBlock = new Map();
  for (const c of cases) {
    const blk = newBlock();
    for (const st of c.states) caseBlock.set(st, blk);
  }
  const exitBlock = newBlock();
  const target = (state) => {
    if (exitState != null && state === exitState) return exitBlock;
    const b = caseBlock.get(state);
    if (!b) bail();
    return b;
  };
  const lower = (nodes, cur) => {
    for (const n of nodes) {
      if (!cur) break; // unreachable statements after a jump
      if (n.t === 'xfer') { cur.term = { t: 'goto', to: target(n.to).id }; cur = null; continue; }
      if (n.t === 'stmt') {
        cur.items.push(n);
        if (isReturnStmt(n.rec.code)) { cur.term = { t: 'ret' }; cur = null; }
        continue;
      }
      if (n.t === 'group' || !hasXfer([n])) { cur.items.push(n.t === 'group' ? n : { t: 'group', recs: n.recs }); continue; }
      const thenB = newBlock();
      const elseB = n.else ? newBlock() : null;
      const join = newBlock();
      cur.term = { t: 'if', rec: n.rec, cond: n.cond, a: thenB.id, b: (elseB ?? join).id };
      const endT = lower(n.then, thenB);
      if (endT) endT.term = { t: 'goto', to: join.id };
      if (elseB) {
        const endE = lower(n.else, elseB);
        if (endE) endE.term = { t: 'goto', to: join.id };
      }
      cur = join;
    }
    return cur;
  };
  for (const c of cases) {
    const end = lower(c.nodes, caseBlock.get(c.states[0]));
    if (end) bail(); // a case that falls into the next one
  }
  const endExit = lower(exitNodes, exitBlock);
  if (endExit) endExit.term = { t: 'end' };
  return { blocks, caseBlock, exitBlock };
}

const succs = (b) => (b.term.t === 'goto' ? [b.term.to] : b.term.t === 'if' ? [b.term.a, b.term.b] : []);

/** Skips blocks that only jump on; both arms to one target becomes a plain jump. */
function threadJumps(blocks, entry) {
  const resolve = (id) => {
    const seen = new Set();
    let b = blocks[id];
    while (b.items.length === 0 && b.term.t === 'goto' && !seen.has(b.id)) {
      seen.add(b.id);
      b = blocks[b.term.to];
    }
    return b.id;
  };
  for (const b of blocks) {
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

/* ── 3. graph analysis ─────────────────────────────────────────────────── */

function analyse(blocks, entry) {
  const order = [];
  const state = new Map();
  const retreating = [];
  const stack = [[entry, 0]];
  state.set(entry, 1);
  while (stack.length) {
    const top = stack[stack.length - 1];
    const s = succs(blocks[top[0]]);
    if (top[1] < s.length) {
      const v = s[top[1]++];
      const st = state.get(v);
      if (!st) { state.set(v, 1); stack.push([v, 0]); }
      else if (st === 1) retreating.push([top[0], v]);
    } else {
      state.set(top[0], 2);
      order.push(top[0]);
      stack.pop();
    }
  }
  const rpo = order.reverse();
  const index = new Map(rpo.map((id, i) => [id, i]));
  const preds = new Map(rpo.map((id) => [id, []]));
  for (const id of rpo) for (const s of succs(blocks[id])) preds.get(s).push(id);
  // Cooper–Harvey–Kennedy dominators
  const idom = new Map([[entry, entry]]);
  const intersect = (a, b) => {
    while (a !== b) {
      while (index.get(a) > index.get(b)) a = idom.get(a);
      while (index.get(b) > index.get(a)) b = idom.get(b);
    }
    return a;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const id of rpo) {
      if (id === entry) continue;
      let d = null;
      for (const p of preds.get(id)) if (idom.has(p)) d = d == null ? p : intersect(p, d);
      if (d != null && idom.get(id) !== d) { idom.set(id, d); changed = true; }
    }
  }
  const dominates = (a, b) => {
    for (let x = b; ; x = idom.get(x)) {
      if (x === a) return true;
      if (x === entry) return a === entry;
    }
  };
  const reducible = retreating.every(([u, v]) => dominates(v, u));
  const backEdge = (u, v) => index.get(v) <= index.get(u) && dominates(v, u);
  return { rpo, index, preds, idom, dominates, reducible, backEdge };
}

/* ── 4. structured printing (dominator-tree recursion, as in Ramsey 2022) ─ */

function structure(blocks, entry, g, isVoid) {
  const { rpo, index, preds, idom, backEdge } = g;
  const children = new Map(rpo.map((id) => [id, []]));
  for (const id of rpo) if (id !== entry) children.get(idom.get(id)).push(id);
  for (const list of children.values()) list.sort((a, b) => index.get(a) - index.get(b));
  const forwardIn = (id) => preds.get(id).filter((p) => !backEdge(p, id)).length;
  const isMerge = (id) => forwardIn(id) >= 2;
  const isHeader = (id) => preds.get(id).some((p) => backEdge(p, id));
  const loopOf = new Map();
  const loopNodes = (h) => {
    if (loopOf.has(h)) return loopOf.get(h);
    const set = new Set([h]);
    const work = preds.get(h).filter((p) => backEdge(p, h));
    while (work.length) {
      const x = work.pop();
      if (set.has(x)) continue;
      set.add(x);
      for (const p of preds.get(x)) if (!set.has(p)) work.push(p);
    }
    loopOf.set(h, set);
    return set;
  };
  const placed = new Set();
  const afterOf = new Map();
  for (const id of rpo) {
    if (isMerge(id)) placed.add(id);
    if (isHeader(id)) {
      const body = loopNodes(id);
      const after = children.get(id).filter((c) => !body.has(c));
      afterOf.set(id, after);
      for (const c of after) placed.add(c);
    }
  }
  const emitted = new Set();

  const codeOf = (x, ctx, follow) => {
    const b = blocks[x];
    const out = b.items.slice();
    const t = b.term;
    if (t.t === 'goto') out.push(...branch(x, t.to, ctx, follow));
    else if (t.t === 'end' && (follow != null || ctx.length)) {
      if (!isVoid) bail();
      out.push({ t: 'return' });
    }
    else if (t.t === 'if') out.push({ t: 'sif', rec: t.rec, cond: t.cond, neg: false, then: branch(x, t.a, ctx, follow), else: branch(x, t.b, ctx, follow) });
    return out;
  };
  const within = (x, merges, ctx, follow) => {
    const out = codeOf(x, ctx, merges[0] ?? follow);
    merges.forEach((m, i) => out.push(...emitNode(m, ctx, merges[i + 1] ?? follow)));
    return out;
  };
  const emitNode = (x, ctx, follow) => {
    if (emitted.has(x)) bail();
    emitted.add(x);
    const out = [{ t: 'label', id: x }];
    const kids = children.get(x);
    if (isHeader(x)) {
      const body = loopNodes(x);
      const after = afterOf.get(x);
      const loop = { header: x, brk: after[0] ?? follow };
      const inner = within(x, kids.filter((c) => body.has(c) && isMerge(c)), [...ctx, loop], x);
      out.push({ t: 'loop', rec: firstRec(x), body: inner });
      after.forEach((a, i) => out.push(...emitNode(a, ctx, after[i + 1] ?? follow)));
    } else {
      out.push(...within(x, kids.filter(isMerge), ctx, follow));
    }
    return out;
  };
  const branch = (src, to, ctx, follow) => {
    if (to === follow) return [];
    const loop = ctx[ctx.length - 1];
    if (loop && to === loop.header) return [{ t: 'continue' }];
    if (loop && to === loop.brk) return [{ t: 'break' }];
    if (backEdge(src, to) || placed.has(to) || idom.get(to) !== src) return [{ t: 'goto', id: to }];
    return emitNode(to, ctx, follow);
  };
  const firstRec = (x) => {
    const it = blocks[x].items[0];
    return it ? (it.rec ?? it.recs[0]) : (blocks[x].term.rec ?? null);
  };
  const tree = emitNode(entry, [], null);
  if (emitted.size !== rpo.length) bail();
  return tree;
}

/** Plain labels and jumps, for a graph with no structured form (irreducible). */
function gotoForm(blocks, entry, g, isVoid) {
  const out = [];
  g.rpo.forEach((id, i) => {
    const next = g.rpo[i + 1];
    out.push({ t: 'label', id });
    out.push(...blocks[id].items);
    const t = blocks[id].term;
    const jump = (to) => (to === next ? [] : [{ t: 'goto', id: to }]);
    if (t.t === 'goto') out.push(...jump(t.to));
    else if (t.t === 'if') out.push({ t: 'sif', rec: t.rec, cond: t.cond, neg: false, then: [{ t: 'goto', id: t.a }], else: [] }, ...jump(t.b));
    else if (t.t === 'end' && next != null) {
      if (!isVoid) bail();
      out.push({ t: 'return' });
    }
  });
  return out;
}

/* ── 5. tidy the structured tree ───────────────────────────────────────── */

const isJump = (n) => n && (n.t === 'goto' || n.t === 'break' || n.t === 'continue' || n.t === 'return' || (n.t === 'stmt' && isReturnStmt(n.rec.code)));
const endsWithJump = (list) => list.length > 0 && isJump(list[list.length - 1]);

function hasLoopLevel(list, kind) {
  for (const n of list) {
    if (n.t === kind) return true;
    if (n.t === 'sif' && (hasLoopLevel(n.then, kind) || hasLoopLevel(n.else, kind))) return true;
  }
  return false;
}

function hasAnyLabel(list) {
  for (const n of list) {
    if (n.t === 'label') return true;
    for (const k of ['then', 'else', 'body', 'pre']) {
      if (Array.isArray(n[k]) && hasAnyLabel(n[k])) return true;
    }
  }
  return false;
}

function stripTrailingContinueTree(body) {
  const out = body.slice();
  while (out.length > 0 && out[out.length - 1].t === 'continue') {
    if (out.length >= 2 && out[out.length - 2].t === 'label') break;
    out.pop();
  }
  return out;
}

function tidy(list) {
  const out = [];
  for (const n0 of list) {
    let n = n0;
    if (n.t === 'sif') {
      n = { ...n, then: tidy(n.then), else: tidy(n.else) };
      if (!n.then.length && n.else.length) n = { ...n, neg: !n.neg, then: n.else, else: [] };
      if (!n.then.length && !n.else.length) {
        if (!hasSideEffectCond(n.cond)) continue;
      }
      if (n.else.length && endsWithJump(n.then)) {
        out.push({ ...n, else: [] });
        out.push(...n.else);
        continue;
      }
      if (n.else.length && endsWithJump(n.else) && !endsWithJump(n.then)) {
        out.push({ ...n, neg: !n.neg, then: n.else, else: [] });
        out.push(...n.then);
        continue;
      }
      out.push(n);
      continue;
    }
    if (n.t === 'loop') {
      let body = stripTrailingContinueTree(tidy(n.body));
      let pre = [];
      while (body[0]?.t === 'label') pre.push(body.shift());
      // A `while (1)` whose body has no loop-level `continue`, no non-trailing
      // loop-level `break`, and always exits at the end never loops.
      if (body.length && endsWithJump(body) && !hasLoopLevel(body, 'continue') && !hasLoopLevel(body.slice(0, -1), 'break')) {
        out.push(...pre);
        const unwrapped = body[body.length - 1].t === 'break' ? body.slice(0, -1) : body;
        out.push(...unwrapped);
        continue;
      }
      const head = body[0];
      if (head?.t === 'sif' && !head.else.length && head.then.length === 1 && head.then[0].t === 'break') {
        out.push(...pre);
        out.push({ t: 'while', rec: head.rec, cond: head.cond, neg: !head.neg, body: body.slice(1) });
        continue;
      }
      const last = body[body.length - 1];
      if (last?.t === 'sif' && !last.else.length && last.then.length === 1 && last.then[0].t === 'break'
          && !hasLoopLevel(body.slice(0, -1), 'continue')
          && body[body.length - 2]?.t !== 'label') {
        out.push({ t: 'do', rec: last.rec, cond: last.cond, neg: !last.neg, pre, body: body.slice(0, -1) });
        continue;
      }
      out.push({ ...n, body: pre.concat(body) });
      continue;
    }
    if (n.t === 'while' || n.t === 'do') {
      out.push({ ...n, body: stripTrailingContinueTree(tidy(n.body)) });
      continue;
    }
    out.push(n);
  }
  // Fold `if (c) { ...; goto L; } <tail>; L:` -> `if (c) { ...; } else { <tail>; } L:`
  // and `if (c) { goto L; } <tail>; L:` -> `if (!c) { <tail>; } L:` when `<tail>` has no labels.
  const folded = [];
  for (let i = 0; i < out.length; i++) {
    const cur = out[i];
    if (cur.t === 'sif' && !cur.else.length && cur.then.length > 0 && cur.then[cur.then.length - 1].t === 'goto') {
      const targetId = cur.then[cur.then.length - 1].id;
      let labelAt = -1;
      for (let j = i + 1; j < out.length; j++) {
        if (out[j].t === 'label' && out[j].id === targetId) { labelAt = j; break; }
      }
      if (labelAt > i + 1) {
        const tail = out.slice(i + 1, labelAt);
        if (!hasAnyLabel(tail)) {
          if (cur.then.length === 1) {
            folded.push({ ...cur, neg: !cur.neg, then: tail, else: [] });
          } else {
            folded.push({ ...cur, then: cur.then.slice(0, -1), else: tail });
          }
          i = labelAt - 1; // keep the label; dropLabels removes it if unused
          continue;
        }
      }
    }
    folded.push(cur);
  }
  return folded;
}

function collectGotos(list, set) {
  for (const n of list) {
    if (n.t === 'goto') set.add(n.id);
    for (const k of ['then', 'else', 'body', 'pre']) if (Array.isArray(n[k])) collectGotos(n[k], set);
  }
  return set;
}

function dropLabels(list, used) {
  const out = [];
  for (const n of list) {
    if (n.t === 'label' && !used.has(n.id)) continue;
    const m = { ...n };
    for (const k of ['then', 'else', 'body', 'pre']) if (Array.isArray(n[k])) m[k] = dropLabels(n[k], used);
    out.push(m);
  }
  // `goto L;` right before `L:`
  for (let i = out.length - 2; i >= 0; i--) {
    if (out[i].t === 'goto' && out[i + 1].t === 'label' && out[i + 1].id === out[i].id) out.splice(i, 1);
  }
  return out;
}

/* ── 6. back to records ────────────────────────────────────────────────── */

function toRecords(tree, base, { makeRec, negate, labelName, anchor }) {
  const out = [];
  const condText = (n) => (n.neg ? negate(n.cond) : n.cond);
  const ref = (n) => n.rec ?? anchor;
  const emit = (list, ind) => {
    for (const n of list) {
      switch (n.t) {
        case 'stmt': out.push({ ...n.rec, indent: ind }); break;
        case 'group': {
          const d = ind - n.recs[0].indent;
          for (const r of n.recs) out.push({ ...r, indent: r.indent + d });
          break;
        }
        case 'label': out.push(makeRec(anchor.src, Math.max(0, base - 1), `${labelName(n.id)}:`, [], '', { kind: 'stmt', synthetic: true })); break;
        case 'goto': out.push(makeRec(anchor.src, ind, `goto ${labelName(n.id)};`, [], '', { kind: 'stmt', synthetic: true })); break;
        case 'break': out.push(makeRec(anchor.src, ind, 'break;', [], '', { kind: 'stmt', synthetic: true })); break;
        case 'continue': out.push(makeRec(anchor.src, ind, 'continue;', [], '', { kind: 'stmt', synthetic: true })); break;
        case 'return': out.push(makeRec(anchor.src, ind, 'return;', [], '', { kind: 'stmt', synthetic: true })); break;
        case 'sif': {
          const r = ref(n);
          out.push(makeRec(r.src, ind, `if (${condText(n)}) {`, r.lits, r.cmt && !/^(?:\/\/|\/\*)\s*(?:block|entry)\b/.test(r.cmt) ? r.cmt : '', { kind: 'ctrl' }));
          emit(n.then, ind + 1);
          if (n.else.length) {
            out.push(makeRec(r.src, ind, '} else {', r.lits, '', { kind: 'ctrl', synthetic: true }));
            emit(n.else, ind + 1);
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
    const live = body.filter((r) => r && !r.blank && !r.removed);
    let whileAt = -1;
    let stateVar = null;
    let exitState = null;
    for (let i = 0; i < live.length; i++) {
      if (live[i].indent !== bodyIndent) continue;
      const wm = WHILE_STATE_RE.exec(live[i].code);
      if (wm && live[i + 1]?.indent === bodyIndent + 1) {
        const sw = SWITCH_STATE_RE.exec(live[i + 1].code);
        if (sw && sw[1] === wm[1]) {
          whileAt = i;
          stateVar = wm[1];
          exitState = num(wm[2]);
          break;
        }
      }
      if (WHILE_ONE_RE.test(live[i].code) && live[i + 1]?.indent === bodyIndent + 1) {
        const sw = SWITCH_STATE_RE.exec(live[i + 1].code);
        if (sw) {
          whileAt = i;
          stateVar = sw[1];
          exitState = null;
          break;
        }
      }
    }
    if (whileAt < 0 || !stateVar) return null;

    const sm = makeStateMatchers(stateVar);
    // exactly one dispatcher for this state variable
    if (live.filter((r) => SWITCH_STATE_RE.test(r.code) && SWITCH_STATE_RE.exec(r.code)[1] === stateVar).length !== 1) return null;

    // find declaration + initial value (combined or split `decl;` + `state = init;`)
    const removedSetup = new Set();
    let init = null;
    const declAt = live.findIndex((r, idx) => idx < whileAt && r.indent === bodyIndent && sm.declRe.test(r.code));
    if (declAt >= 0) {
      init = num(sm.declRe.exec(live[declAt].code)[1]);
      removedSetup.add(live[declAt]);
    } else {
      const bareAt = live.findIndex((r, idx) => idx < whileAt && r.indent === bodyIndent && sm.bareDeclRe.test(r.code));
      if (bareAt < 0) return null;
      const initAt = live.findIndex((r, idx) => idx > bareAt && idx < whileAt && r.indent === bodyIndent && sm.xferSetRe.test(r.code));
      if (initAt < 0) return null;
      init = num(sm.xferSetRe.exec(live[initAt].code)[1]);
      removedSetup.add(live[bareAt]);
      removedSetup.add(live[initAt]);
    }
    const prefix = live.slice(0, whileAt).filter((r) => !removedSetup.has(r));
    if (prefix.some((r) => sm.stateWordRe.test(r.code))) return null;

    let k = whileAt + 2; // past `while (...) {` and `switch (state) {`
    const cases = [];
    const seenStates = new Set();
    let sawDefault = false;
    const caseLevel = bodyIndent + 1;
    while (k < live.length && live[k].indent === caseLevel && live[k].code !== '}') {
      const head = live[k];
      const isDefault = DEFAULT_RE.test(head.code);
      if (isDefault) {
        if (live[k + 1]?.indent === caseLevel + 1 && /^break\s*;$/.test(live[k + 1].code)
            && (live[k + 2]?.indent === caseLevel)) {
          sawDefault = true;
          k += 2;
          continue;
        }
        const part = parseList(live, k + 1, caseLevel + 1, sm);
        k = part.k;
        const only = part.nodes;
        if (only.length === 1 && only[0].t === 'xfer' && exitState != null && only[0].to === exitState) {
          sawDefault = true;
          continue;
        }
        if (only.length === 1 && only[0].t === 'stmt' && isReturnStmt(only[0].rec.code)) {
          sawDefault = true;
          continue;
        }
        return null;
      }
      // support stacked `case A: case B:` sharing one body
      const groupStates = [];
      while (k < live.length && live[k].indent === caseLevel) {
        const cm = CASE_RE.exec(live[k].code);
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
    if (live[k]?.indent !== bodyIndent || live[k].code !== '}') return null;
    k++;
    const rest = live.slice(k);
    if (rest.some((r) => sm.stateWordRe.test(r.code))) return null;
    const exitPart = parseList(rest, 0, bodyIndent, sm);
    if (exitPart.k !== rest.length || hasXfer(exitPart.nodes)) return null;
    if (!seenStates.has(init)) return null;

    const { blocks, caseBlock } = lowerAll(cases, exitPart.nodes, exitState);
    const entry = threadJumps(blocks, caseBlock.get(init).id);
    const g = analyse(blocks, entry);
    let tree;
    try {
      tree = structure(blocks, entry, g, helpers.isVoid === true);
    } catch (e) {
      if (!(e instanceof Bail)) throw e;
      tree = null;
    }
    tree = tree ? tidy(tree) : gotoForm(blocks, entry, g, helpers.isVoid === true);
    for (let pass = 0; pass < 4; pass++) {
      tree = dropLabels(tree, collectGotos(tree, new Set()));
      const next = tidy(tree);
      if (next.length === tree.length) {
        tree = dropLabels(next, collectGotos(next, new Set()));
        break;
      }
      tree = next;
    }
    tree = dropLabels(tree, collectGotos(tree, new Set()));

    const names = new Map();
    const labelName = (id) => {
      if (!names.has(id)) names.set(id, `LABEL_${names.size + 1}`);
      return names.get(id);
    };
    const visit = (list) => {
      for (const n of list) {
        if (n.t === 'label' || n.t === 'goto') labelName(n.id);
        for (const key of ['pre', 'then', 'else', 'body']) if (Array.isArray(n[key])) visit(n[key]);
      }
    };
    visit(tree);

    const isFloat = collectFloatNames(live, helpers);
    const safeNegate = (cond) => negateCondition(cond, isFloat, typeof helpers.negate === 'function' ? helpers.negate : null);
    const makeRec = typeof helpers.makeRec === 'function' ? helpers.makeRec : defaultMakeRec;
    const anchor = live[whileAt];
    const out = toRecords(tree, bodyIndent, { makeRec, negate: safeNegate, labelName, anchor });

    const lead = [];
    for (const r of body) {
      if (r === live[whileAt]) break;
      if (r.removed || removedSetup.has(r)) continue;
      lead.push(r);
    }
    return lead.concat(out);
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}

/* ── entry point 2: post-pass loop & control-flow simplification ───────── */

const BRACELESS_CTRL_RE = /^(?:(?:else\s+)?if\s*\(.*\)|else|while\s*\(.*\)|for\s*\(.*\))$/;
const LOOP_OPEN_RE = /^(?:while\s*\(.*\)|for\s*\(.*\)|do)\s*\{$/;

function isLabelCode(code) {
  const m = LABEL_LINE_RE.exec(code);
  return m && m[1] !== 'default' ? m[1] : null;
}

function isSimpleDeclCode(code) {
  return DECL_START_RE.test(code) && /;$/.test(code) && !/^(?:return|goto|break|continue)\b/.test(code);
}

function isJumpCode(code) {
  return isReturnStmt(code) || /^(?:break|continue)\s*;$/.test(code) || /^goto\s+[A-Za-z_][A-Za-z0-9_]*\s*;$/.test(code);
}

function findBlockClose(rs, openIdx) {
  const ind = rs[openIdx].indent;
  for (let k = openIdx + 1; k < rs.length; k++) {
    if (rs[k].blank) continue;
    if (rs[k].indent < ind) {
      if (isLabelCode(rs[k].code)) continue;
      return -1;
    }
    if (rs[k].indent === ind) {
      if (/^\}/.test(rs[k].code)) return k;
      if (isLabelCode(rs[k].code)) continue;
      return -1;
    }
  }
  return -1;
}

/** True if `bodySlice` contains a `continue;` belonging to the enclosing loop (not an inner loop). */
function hasLoopLevelContinue(bodySlice) {
  for (let k = 0; k < bodySlice.length; k++) {
    const r = bodySlice[k];
    if (r.blank) continue;
    if (!/^continue\s*;$/.test(r.code)) continue;
    let inInnerLoop = false;
    for (let y = k - 1; y >= 0; y--) {
      if (bodySlice[y].blank) continue;
      if (bodySlice[y].indent < r.indent && LOOP_OPEN_RE.test(bodySlice[y].code)) {
        const end = findBlockClose(bodySlice, y);
        if (end < 0 || end > k) {
          inInnerLoop = true;
          break;
        }
      }
    }
    if (!inInnerLoop) return true;
  }
  return false;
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
  // 1-line: `if (c) break;` or `if (c) { break; }`
  if (/^if\s*\(/.test(r.code)) {
    const open = r.code.indexOf('(');
    const close = matchParen(r.code, open);
    if (close < 0) return null;
    const cond = r.code.slice(open + 1, close).trim();
    const rest = r.code.slice(close + 1).trim();
    if (/^break\s*;$/.test(rest) || /^\{\s*break\s*;\s*\}$/.test(rest)) {
      const next = rs[idx + 1];
      if (next && !next.blank && next.indent === ind && /^(?:\}\s*)?else\b/.test(next.code)) return null;
      return { cond, endIdx: idx, lits: r.lits ?? [] };
    }
    if (rest === '') {
      // 2-line brace-less
      if (rs[idx + 1] && !rs[idx + 1].blank && rs[idx + 1].indent === ind + 1 && /^break\s*;$/.test(rs[idx + 1].code)) {
        const after = rs[idx + 2];
        if (after && !after.blank && after.indent === ind && /^(?:\}\s*)?else\b/.test(after.code)) return null;
        return { cond, endIdx: idx + 1, lits: r.lits ?? [] };
      }
    }
    if (rest === '{') {
      // 3-line braced
      if (rs[idx + 1] && !rs[idx + 1].blank && rs[idx + 1].indent === ind + 1 && /^break\s*;$/.test(rs[idx + 1].code)
          && rs[idx + 2] && !rs[idx + 2].blank && rs[idx + 2].indent === ind && rs[idx + 2].code === '}') {
        return { cond, endIdx: idx + 2, lits: r.lits ?? [] };
      }
    }
  }
  return null;
}

/** Matches `if (c) goto L;` (1-line, 2-line brace-less, or 3-line braced) at `idx`. */
function matchIfGoto(rs, idx) {
  const r = rs[idx];
  if (!r || r.blank || !/^if\s*\(/.test(r.code)) return null;
  const ind = r.indent;
  const open = r.code.indexOf('(');
  const close = matchParen(r.code, open);
  if (close < 0) return null;
  const cond = r.code.slice(open + 1, close).trim();
  const rest = r.code.slice(close + 1).trim();
  let gm = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(rest) || /^\{\s*goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;\s*\}$/.exec(rest);
  if (gm) {
    const next = rs[idx + 1];
    if (next && !next.blank && next.indent === ind && /^(?:\}\s*)?else\b/.test(next.code)) return null;
    return { cond, label: gm[1], endIdx: idx, lits: r.lits ?? [], rec: r };
  }
  if (rest === '' && rs[idx + 1] && !rs[idx + 1].blank && rs[idx + 1].indent === ind + 1) {
    gm = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(rs[idx + 1].code);
    if (gm) {
      const after = rs[idx + 2];
      if (after && !after.blank && after.indent === ind && /^(?:\}\s*)?else\b/.test(after.code)) return null;
      return { cond, label: gm[1], endIdx: idx + 1, lits: r.lits ?? [], rec: r };
    }
  }
  if (rest === '{' && rs[idx + 1] && !rs[idx + 1].blank && rs[idx + 1].indent === ind + 1
      && rs[idx + 2] && !rs[idx + 2].blank && rs[idx + 2].indent === ind && rs[idx + 2].code === '}') {
    gm = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(rs[idx + 1].code);
    if (gm) return { cond, label: gm[1], endIdx: idx + 2, lits: r.lits ?? [], rec: r };
  }
  return null;
}

/** Parses a simple loop step statement and returns `{ varName, expr }` or null. */
function parseSimpleStep(code) {
  if (!code.endsWith(';') || /[{}]/.test(code) || code.includes('__hexlit')) return null;
  if (/^(?:return|goto|break|continue|if|while|for|do|switch|case|default)\b/.test(code)) return null;
  if (code.slice(0, -1).includes(';')) return null;
  const body = code.slice(0, -1).trim();
  if (body.length > 48 || /\(/.test(body.replace(CAST_STRIP_RE, ''))) return null;
  let m = /^(?:\+\+|--)([A-Za-z_][A-Za-z0-9_]*)$/.exec(body);
  if (m) return { varName: m[1], expr: body };
  m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+\+|--)$/.exec(body);
  if (m) return { varName: m[1], expr: body };
  m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\+=|-=|\*=|<<=|>>=)\s*(.+)$/.exec(body);
  if (m) return { varName: m[1], expr: body };
  m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(body);
  if (m && identsOf(m[2]).includes(m[1]) && !/[!=<>]=/.test(m[2])) {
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
  return !/[*()[\]]|->|\+\+|--/.test(init.rhs);
}

/** Pass 1: strip redundant trailing `continue;` inside loops. */
function passStripTrailingContinue(rs) {
  let changed = false;
  const drop = new Set();
  for (let i = 0; i < rs.length; i++) {
    if (rs[i].blank || !LOOP_OPEN_RE.test(rs[i].code)) continue;
    const close = findBlockClose(rs, i);
    if (close < 0) continue;
    const ind = rs[i].indent;
    let last = close - 1;
    while (last > i && rs[last].blank) last--;
    if (last > i && rs[last].indent === ind + 1 && /^continue\s*;$/.test(rs[last].code)) {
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

/** Pass 2: `while (1) { if (c) break; ... }` -> `while (!c)` and tail break -> `do ... while (!c)`. */
function passSimplifyWhileOne(rs, ctx) {
  const out = rs.map((r) => ({ ...r }));
  let changed = false;
  const drop = new Set();
  for (let i = 0; i < out.length; i++) {
    if (drop.has(i) || out[i].blank || !WHILE_ONE_RE.test(out[i].code)) continue;
    const ind = out[i].indent;
    const close = findBlockClose(out, i);
    if (close < 0 || out[close].code !== '}') continue;
    // Head break: `while (1) { if (c) break; body; }` -> `while (!c) { body; }`
    let first = i + 1;
    while (first < close && out[first].blank) first++;
    const head = matchIfBreak(out, first, ind + 1);
    if (head) {
      out[i].code = `while (${ctx.negate(head.cond)}) {`;
      out[i].lits = [...head.lits];
      for (let k = first; k <= head.endIdx; k++) drop.add(k);
      changed = true;
      continue;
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
      const bodyBefore = out.slice(i + 1, tailStart);
      if (!bodyBefore.some((x) => !x.blank)) continue;
      let prev = tailStart - 1;
      while (prev > i && out[prev].blank) prev--;
      if (prev > i && isLabelCode(out[prev].code)) continue;
      if (hasLoopLevelContinue(bodyBefore)) continue;
      out[i].code = 'do {';
      out[i].lits = [];
      out[close].code = `} while (${ctx.negate(tail.cond)});`;
      out[close].lits = [...tail.lits];
      for (let k = tailStart; k <= tail.endIdx; k++) drop.add(k);
      changed = true;
    }
  }
  return changed ? out.filter((_, idx) => !drop.has(idx)) : null;
}

/** Pass 3: `init; while (cond) { body; step; }` -> `for (init; cond; step) { body; }`. */
function passWhileToFor(rs) {
  const out = rs.map((r) => ({ ...r }));
  let changed = false;
  const drop = new Set();
  for (let i = 0; i < out.length; i++) {
    if (drop.has(i) || out[i].blank) continue;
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
    const step = parseSimpleStep(out[stepIdx].code);
    if (!step) continue;
    if (!identsOf(cond).includes(step.varName)) continue;

    // Must not be preceded by a label (moving `step` would leave a label before `}`)
    let beforeStep = stepIdx - 1;
    while (beforeStep > i && out[beforeStep].blank) beforeStep--;
    if (beforeStep > i && isLabelCode(out[beforeStep].code)) continue;

    // Strictly verify NO loop-level `continue;` exists in the body before `step`
    const bodyBeforeStep = out.slice(i + 1, stepIdx);
    if (hasLoopLevelContinue(bodyBeforeStep)) continue;

    // Look for matching `init` (`v = expr;`) at the same indent immediately before `while`
    // (allowing up to 2 commuting pure scalar assignments to distinct variables).
    let initIdx = -1;
    let initExpr = '';
    const intervening = [];
    for (let k = i - 1; k >= 0 && intervening.length <= 2; k--) {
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
          initExpr = cand.expr;
        }
        break;
      }
      if (!isPureScalarAssign(cand)) break;
      intervening.push(cand);
    }

    // Require either an `init` OR at least one body statement besides `step`
    if (initIdx < 0 && !bodyBeforeStep.some((x) => !x.blank)) continue;

    out[i].code = `for (${initExpr}; ${cond}; ${step.expr}) {`;
    if (initIdx >= 0) drop.add(initIdx);
    drop.add(stepIdx);
    changed = true;
  }
  return changed ? out.filter((_, idx) => !drop.has(idx)) : null;
}

/** Pass 4: `if (c) { ... return/jump; } else { ... }` -> flatten `else`. */
function passFlattenEarlyReturnElse(rs) {
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if (r.blank || !/^if\s*\(/.test(r.code)) continue;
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
      // brace-less single-statement `if (c)\n  return ...;\nelse ...`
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
      const next = rs.map((x) => ({ ...x }));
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
      const elseBody = rs.slice(elseIdx + 1, elseClose);
      // Do not flatten if `else` declares local variables at its top level
      if (elseBody.some((x) => !x.blank && x.indent === ind + 1 && isSimpleDeclCode(x.code))) continue;
      const unindented = elseBody.map((x) => ({ ...x, indent: x.blank ? x.indent : Math.max(0, x.indent - 1) }));
      const prefix = rs.slice(0, elseIdx).map((x) => ({ ...x }));
      if (bracedThen) prefix.push({ ...elseRec, code: '}', cmt: '', lits: [], synthetic: true });
      const suffix = rs.slice(elseClose + 1).map((x) => ({ ...x }));
      return [...prefix, ...unindented, ...suffix];
    }

    // Case C: brace-less `else\n  stmt;`
    if (elseCode === 'else' && elseIdx + 1 < rs.length && !rs[elseIdx + 1].blank && rs[elseIdx + 1].indent === ind + 1) {
      const stmt = rs[elseIdx + 1];
      if (/[{}]/.test(stmt.code) || isSimpleDeclCode(stmt.code) || BRACELESS_CTRL_RE.test(stmt.code)) continue;
      const prefix = rs.slice(0, elseIdx).map((x) => ({ ...x }));
      if (bracedThen) prefix.push({ ...elseRec, code: '}', cmt: '', lits: [], synthetic: true });
      const suffix = rs.slice(elseIdx + 2).map((x) => ({ ...x }));
      return [...prefix, { ...stmt, indent: ind }, ...suffix];
    }
  }
  return null;
}

/** Pass 5: `if (c) goto L; <middle>; L:` -> `if (!c) { <middle> } L:` and redundant `goto L; L:`. */
function passStructureIfGoto(rs, ctx) {
  // 5a. Drop redundant `goto L;` immediately before `L:`
  for (let i = 0; i + 1 < rs.length; i++) {
    if (rs[i].blank) continue;
    const gm = /^goto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;$/.exec(rs[i].code);
    if (!gm) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    let next = i + 1;
    while (next < rs.length && rs[next].blank) next++;
    if (next < rs.length && isLabelCode(rs[next].code) === gm[1]) {
      return [...rs.slice(0, i), ...rs.slice(i + 1)];
    }
  }

  // 5b. Invert `if (c) goto L; <middle>; L:` (including consecutive guards to the same `L`)
  for (let i = 0; i < rs.length; i++) {
    const first = matchIfGoto(rs, i);
    if (!first) continue;
    if (isPrecededByBracelessParent(rs, i)) continue;
    const ind = rs[i].indent;
    const targetLabel = first.label;

    // Collect consecutive `if (c_k) goto L;` targeting the same `L`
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

    // Scan forward in the same block for `targetLabel:`
    let labelIdx = -1;
    let safeMiddle = true;
    for (let j = cursor; j < rs.length; j++) {
      if (rs[j].blank) continue;
      const lb = isLabelCode(rs[j].code);
      if (lb === targetLabel) { labelIdx = j; break; }
      if (lb != null) { safeMiddle = false; break; }
      if (rs[j].indent < ind) { safeMiddle = false; break; }
      if (rs[j].indent === ind) {
        if (/^\}/.test(rs[j].code) || CASE_RE.test(rs[j].code) || DEFAULT_RE.test(rs[j].code)) {
          safeMiddle = false;
          break;
        }
        if (isSimpleDeclCode(rs[j].code)) {
          safeMiddle = false;
          break;
        }
      }
    }
    if (!safeMiddle || labelIdx < 0) continue;
    const middle = rs.slice(cursor, labelIdx);
    if (!middle.some((x) => !x.blank)) continue;
    // Skip if combining multiple guards would collide `__hexlit` placeholders
    if (guards.length > 1 && guards.some((g) => g.lits.length > 0)) continue;

    const negParts = guards.map((g) => ctx.negate(g.cond));
    const combinedCond = negParts.length === 1
      ? negParts[0]
      : negParts.map((p) => (p.includes('||') || p.includes('&&') ? `(${p})` : p)).join(' && ');

    const header = ctx.makeRec(first.rec.src, ind, `if (${combinedCond}) {`, first.lits, '', { kind: 'ctrl' });
    const indentedMiddle = middle.map((x) => ({ ...x, indent: x.blank ? x.indent : x.indent + 1 }));
    const closer = ctx.makeRec(first.rec.src, ind, '}', [], '', { kind: 'ctrl', synthetic: true });
    return [...rs.slice(0, i), header, ...indentedMiddle, closer, ...rs.slice(labelIdx)];
  }
  return null;
}

/** Pass 6: remove unreferenced labels. */
function passRemoveUnusedLabels(rs) {
  const used = new Set();
  for (const r of rs) {
    if (r.blank) continue;
    for (const m of r.code.matchAll(/\bgoto\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) used.add(m[1]);
    for (const m of r.code.matchAll(/&&\s*([A-Za-z_][A-Za-z0-9_]*)\b/g)) used.add(m[1]);
  }
  let changed = false;
  const out = [];
  for (const r of rs) {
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
 *   2. Simplifies `while (1)` with head/tail `if (c) break;` to `while (!c)` / `do ... while (!c)`.
 *   3. Converts `init; while (cond) { body; step; }` to `for (init; cond; step) { body; }`
 *      only when no loop-level `continue;` would be affected.
 *   4. Flattens `else` after `if (c) { ... return/break/continue/goto; }`.
 *   5. Structures `if (c) goto L; ... L:` into `if (!c) { ... }`.
 *   6. Removes unreferenced labels.
 *
 * Returns a new record array when any rewrite applies, or `null` when unchanged or bailed.
 */
export function structureLoops(recs, options = {}) {
  try {
    if (!Array.isArray(recs) || recs.length === 0) return null;
    let cur = recs.filter((r) => r && !r.removed).map((r) => ({ ...r }));
    if (cur.length === 0) return null;

    const isFloat = collectFloatNames(cur, options);
    const customNegate = typeof options.negate === 'function' ? options.negate : null;
    const ctx = {
      negate: (cond) => negateCondition(cond, isFloat, customNegate),
      makeRec: typeof options.makeRec === 'function' ? options.makeRec : defaultMakeRec,
    };

    let anyChanged = false;
    for (let iter = 0; iter < 8; iter++) {
      let stepChanged = false;
      for (const pass of [
        passStripTrailingContinue,
        (rs) => passSimplifyWhileOne(rs, ctx),
        passWhileToFor,
        (rs) => (options.skipFlattenElse ? null : passFlattenEarlyReturnElse(rs)),
        (rs) => passStructureIfGoto(rs, ctx),
        passRemoveUnusedLabels,
      ]) {
        const next = pass(cur);
        if (next) {
          cur = next;
          stepChanged = true;
          anyChanged = true;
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
