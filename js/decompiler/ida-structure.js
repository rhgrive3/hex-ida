/**
 * IDA-style view: the decompiler's state-machine fallback back to structured C.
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

const STATE = '__hex_state';
const XFER_ONE_RE = /^__hex_state\s*=\s*(0[xX][0-9A-Fa-f]+|\d+)[uU]?\s*;\s*break\s*;$/;
const XFER_SET_RE = /^__hex_state\s*=\s*(0[xX][0-9A-Fa-f]+|\d+)[uU]?\s*;$/;
const CASE_RE = /^case\s+(0[xX][0-9A-Fa-f]+|\d+)[uU]?\s*:(?:\s*__hexlit\d+__)*$/;
const DEFAULT_RE = /^default\s*:(?:\s*__hexlit\d+__)*$/;
const WHILE_RE = /^while\s*\(\s*__hex_state\s*!=\s*0[xX][fF]{8}[uU]?\s*\)\s*\{$/;
const SWITCH_RE = /^switch\s*\(\s*__hex_state\s*\)\s*\{$/;
const DECL_RE = /^(?:unsigned\s+int|uint32_t|unsigned)\s+__hex_state\s*=\s*(0[xX][0-9A-Fa-f]+|\d+)[uU]?\s*;$/;
const EXIT_STATE = 0xFFFFFFFF;

const num = (s) => Number(BigInt(s));

function matchParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i;
  }
  return -1;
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

class Bail extends Error {}
const bail = () => { throw new Bail(); };

/* ── 1. records -> statement tree ──────────────────────────────────────── */

// Node kinds: { t: 'stmt', rec } | { t: 'xfer', to, rec } | { t: 'group', recs }
//             | { t: 'if', rec, cond, then, else, recs }
function parseList(rs, k, level) {
  const nodes = [];
  while (k < rs.length && rs[k].indent >= level) {
    const r = rs[k];
    if (r.indent > level) bail();
    const code = r.code;
    if (/^\}/.test(code)) break;
    const cond = ifHead(code);
    if (cond != null && /^if\b/.test(code)) {
      const start = k;
      const node = { t: 'if', rec: r, cond, then: null, else: null, recs: null };
      const thenPart = parseList(rs, k + 1, level + 1);
      node.then = thenPart.nodes;
      k = thenPart.k;
      let tail = node;
      for (;;) {
        const c = rs[k];
        if (!c || c.indent !== level) bail();
        if (c.code === '}') { k++; break; }
        if (/^\}\s*else\s*\{$/.test(c.code)) {
          const elsePart = parseList(rs, k + 1, level + 1);
          tail.else = elsePart.nodes;
          k = elsePart.k;
          if (rs[k]?.indent !== level || rs[k].code !== '}') bail();
          k++;
          break;
        }
        const elif = /^\}\s*else\s+if\b/.test(c.code) ? ifHead(c.code) : null;
        if (elif == null) bail();
        const inner = { t: 'if', rec: c, cond: elif, then: null, else: null, recs: null };
        const part = parseList(rs, k + 1, level + 1);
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
      if (recs.some((x) => x.code.includes(STATE))) bail();
      nodes.push({ t: 'group', recs });
      continue;
    }
    if (/^(?:if|while|for)\b|^else\b|^do\b|^(?:case|default)\b|^[A-Za-z_]\w*\s*:$|^goto\b|^continue\s*;$/.test(code)) bail();
    const one = XFER_ONE_RE.exec(code);
    if (one) { nodes.push({ t: 'xfer', to: num(one[1]), rec: r }); k++; continue; }
    const set = XFER_SET_RE.exec(code);
    if (set) {
      if (rs[k + 1]?.indent !== level || !/^break\s*;$/.test(rs[k + 1].code)) bail();
      nodes.push({ t: 'xfer', to: num(set[1]), rec: r });
      k += 2;
      continue;
    }
    if (code.includes(STATE) || /^break\s*;$/.test(code) || /\bbreak\s*;|\bcontinue\s*;/.test(code)) bail();
    nodes.push({ t: 'stmt', rec: r });
    k++;
  }
  return { nodes, k };
}

const hasXfer = (nodes) => nodes.some((n) => n.t === 'xfer' || (n.t === 'if' && (hasXfer(n.then) || hasXfer(n.else ?? []))));

/* ── 2. statement tree -> basic blocks ─────────────────────────────────── */

function lowerAll(cases, exitNodes) {
  const blocks = [];
  const newBlock = () => {
    const b = { id: blocks.length, items: [], term: null };
    blocks.push(b);
    return b;
  };
  const caseBlock = new Map();
  for (const c of cases) caseBlock.set(c.state, newBlock());
  const exitBlock = newBlock();
  const target = (state) => {
    if (state === EXIT_STATE) return exitBlock;
    const b = caseBlock.get(state);
    if (!b) bail();
    return b;
  };
  const isReturn = (rec) => /^return\b/.test(rec.code);
  const lower = (nodes, cur) => {
    for (const n of nodes) {
      if (!cur) break; // unreachable statements after a jump
      if (n.t === 'xfer') { cur.term = { t: 'goto', to: target(n.to).id }; cur = null; continue; }
      if (n.t === 'stmt') {
        cur.items.push(n);
        if (isReturn(n.rec)) { cur.term = { t: 'ret' }; cur = null; }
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
    const end = lower(c.nodes, caseBlock.get(c.state));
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
      if (b.term.a === b.term.b && !/[A-Za-z_]\w*\s*\(/.test(b.term.cond.replace(/\((?:unsigned\s+|signed\s+)?(?:u?int\d+_t|uint\d+|int\d*|__int\d+|char|short|long|unsigned|_BYTE|_WORD|_DWORD|_QWORD)\s*\**\)/g, ''))) {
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
  // iterative DFS for the reverse postorder and the retreating edges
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
  // nodes printed in a sequence of their dominator (never inlined at a jump)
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
      // the function's own end, printed before other code: say it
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

const isJump = (n) => n && (n.t === 'goto' || n.t === 'break' || n.t === 'continue' || n.t === 'return' || (n.t === 'stmt' && /^return\b/.test(n.rec.code)));
const endsWithJump = (list) => list.length > 0 && isJump(list[list.length - 1]);

function hasLoopLevel(list, kind) {
  // a break/continue of this loop (not of a nested one)
  for (const n of list) {
    if (n.t === kind) return true;
    if (n.t === 'sif' && (hasLoopLevel(n.then, kind) || hasLoopLevel(n.else, kind))) return true;
  }
  return false;
}

function tidy(list) {
  const out = [];
  for (const n0 of list) {
    let n = n0;
    if (n.t === 'sif') {
      n = { ...n, then: tidy(n.then), else: tidy(n.else) };
      if (!n.then.length && n.else.length) n = { ...n, neg: !n.neg, then: n.else, else: [] };
      if (!n.then.length && !n.else.length) {
        if (!/[A-Za-z_]\w*\s*\(/.test(n.cond.replace(/\((?:unsigned\s+|signed\s+)?(?:u?int\d+_t|uint\d+|int\d*|__int\d+|char|short|long|unsigned|_BYTE|_WORD|_DWORD|_QWORD)\s*\**\)/g, ''))) continue;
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
      let body = tidy(n.body);
      // labels sit before the loop when nothing inside jumps to them
      let pre = [];
      while (body[0]?.t === 'label') pre.push(body.shift());
      const head = body[0];
      if (head?.t === 'sif' && !head.else.length && head.then.length === 1 && head.then[0].t === 'break') {
        out.push(...pre);
        out.push({ t: 'while', rec: head.rec, cond: head.cond, neg: !head.neg, body: body.slice(1) });
        continue;
      }
      const last = body[body.length - 1];
      if (last?.t === 'sif' && !last.else.length && last.then.length === 1 && last.then[0].t === 'break'
          && !hasLoopLevel(body.slice(0, -1), 'continue')) {
        out.push({ t: 'do', rec: last.rec, cond: last.cond, neg: !last.neg, pre, body: body.slice(0, -1) });
        continue;
      }
      out.push({ ...n, body: pre.concat(body) });
      continue;
    }
    out.push(n);
  }
  return out;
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

/* ── entry point ───────────────────────────────────────────────────────── */

/**
 * Rewrites the state-machine dispatcher in `body` (function-body records at
 * `bodyIndent`) as structured code. Returns new records, or null when the body
 * has no dispatcher or its shape is not the one described above.
 */
export function structureStateMachine(body, bodyIndent, helpers) {
  try {
    const live = body.filter((r) => !r.blank && !r.removed);
    const whileAt = live.findIndex((r) => r.indent === bodyIndent && WHILE_RE.test(r.code));
    if (whileAt < 0) return null;
    // exactly one dispatcher, declared once at the top level
    if (live.filter((r) => WHILE_RE.test(r.code)).length !== 1) return null;
    const declAt = live.findIndex((r) => r.indent === bodyIndent && DECL_RE.test(r.code));
    if (declAt < 0 || declAt > whileAt) return null;
    const init = num(DECL_RE.exec(live[declAt].code)[1]);
    const prefix = live.slice(0, whileAt).filter((_, i) => i !== declAt);
    if (prefix.some((r) => r.code.includes(STATE))) return null;
    let k = whileAt + 1;
    if (live[k]?.indent !== bodyIndent + 1 || !SWITCH_RE.test(live[k].code)) return null;
    k++;
    const cases = [];
    let sawDefault = false;
    const caseLevel = bodyIndent + 1;
    while (k < live.length && live[k].indent === caseLevel && live[k].code !== '}') {
      const head = live[k];
      const cm = CASE_RE.exec(head.code);
      const isDefault = DEFAULT_RE.test(head.code);
      if (!cm && !isDefault) return null;
      const part = parseList(live, k + 1, caseLevel + 1);
      k = part.k;
      if (isDefault) {
        // only the dispatcher's own exit, never reached from a known state
        const only = part.nodes;
        if (only.length !== 1 || only[0].t !== 'xfer' || only[0].to !== EXIT_STATE) return null;
        sawDefault = true;
        continue;
      }
      const state = num(cm[1]);
      if (cases.some((c) => c.state === state)) return null;
      cases.push({ state, nodes: part.nodes });
    }
    if (!sawDefault && !cases.length) return null;
    if (live[k]?.indent !== caseLevel || live[k].code !== '}') return null;
    k++;
    if (live[k]?.indent !== bodyIndent || live[k].code !== '}') return null;
    k++;
    const rest = live.slice(k);
    if (rest.some((r) => r.code.includes(STATE))) return null;
    const exitPart = parseList(rest, 0, bodyIndent);
    if (exitPart.k !== rest.length || hasXfer(exitPart.nodes)) return null;
    if (!cases.some((c) => c.state === init)) return null;

    const { blocks, caseBlock } = lowerAll(cases, exitPart.nodes);
    const entry = threadJumps(blocks, caseBlock.get(init).id);
    const g = analyse(blocks, entry);
    let tree;
    try {
      // irreducible parts simply keep a goto: every rule below holds for any graph
      tree = structure(blocks, entry, g, helpers.isVoid === true);
    } catch (e) {
      if (!(e instanceof Bail)) throw e;
      tree = null;
    }
    tree = tree ? tidy(tree) : gotoForm(blocks, entry, g, helpers.isVoid === true);
    tree = dropLabels(tree, collectGotos(tree, new Set()));
    const names = new Map();
    const labelName = (id) => {
      if (!names.has(id)) names.set(id, `LABEL_${names.size + 1}`);
      return names.get(id);
    };
    // label names follow their first appearance in the text
    const visit = (list) => { for (const n of list) { if (n.t === 'label' || n.t === 'goto') labelName(n.id); for (const key of ['pre', 'then', 'else', 'body']) if (Array.isArray(n[key])) visit(n[key]); } };
    visit(tree);
    const anchor = live[whileAt];
    const out = toRecords(tree, bodyIndent, { ...helpers, labelName, anchor });
    // keep blank lines that separated declarations from code
    const lead = [];
    for (const r of body) {
      if (r === live[whileAt]) break;
      if (r.removed || r === live[declAt]) continue;
      lead.push(r);
    }
    return lead.concat(out);
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}
