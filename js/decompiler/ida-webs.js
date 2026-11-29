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
 * see the control flow (switch, for, unknown labels).
 */

const IDENT_RE = /(?<![0-9A-Za-z_.])(?<!->)[A-Za-z_][A-Za-z0-9_]*/g;
const SCALAR_DECL_RE = /^((?:(?:unsigned|signed|const)\s+)*(?:uint(?:8|16|32|64|128)(?:_t)?|int(?:8|16|32|64|128)(?:_t)?|__int(?:8|16|32|64|128)|float|double|size_t|uintptr_t|intptr_t|int|long|short|char))\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=\s*([^;]+))?;$/;
const PLAIN_COPY_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*);$/;
const U32_COPY_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\(uint32_t\)\s*\(?([A-Za-z_][A-Za-z0-9_]*)\)?;$/;
const LABEL_STMT_RE = /^([A-Za-z_][A-Za-z0-9_]*):$/;
const GOTO_STMT_RE = /^goto\s+([A-Za-z_][A-Za-z0-9_]*);$/;
const STACK_LOCAL_RE = /^local_(?:sp|frame)_([0-9A-Fa-f]+)_*$/;
const PURE_SIMD_CALL_RE = /^v(?:add|sub|mul|mla|mls|and|orr|eor|bic|orn|neg|abs|min|max|ceq|cgt|cge|clt|cle|tst|shl|shr|ext|dup|zip|uzp|trn|rev|cnt|clz|cls|rbit|bsl|bit|bif|mov|get|set|combine|copy|cvt|recpe|rsqrte|sqrt|div|fma|fms|ld|st)[a-z0-9_]*$/i;
const CALL_NAME_RE = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const CALL_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'return', 'sizeof']);
const U32_TYPE_RE = /^(?:uint32_t|uint32|unsigned int)$/;

class Bail extends Error {}
const bail = () => { throw new Bail(); };

export function splitWebs(recs, { candidates, bodyIndent, nameTaken, isDecl = null }) {
  try {
    return run(recs, candidates, bodyIndent, nameTaken, isDecl);
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}

const identsIn = (code) => [...code.matchAll(IDENT_RE)].map((m) => ({ name: m[0], at: m.index }));

const normType = (t) => t.trim().replace(/\s+/g, ' ');

function hasGeneralCall(rhs) {
  CALL_NAME_RE.lastIndex = 0;
  let m;
  while ((m = CALL_NAME_RE.exec(rhs)) !== null) {
    const fn = m[1];
    if (CALL_KEYWORDS.has(fn) || PURE_SIMD_CALL_RE.test(fn)) continue;
    return true;
  }
  return false;
}

function opaqueWriteRe(v) {
  return new RegExp(String.raw`(?<![0-9A-Za-z_.>*)])(?<!\*\s)${v}\s*(?:<<|>>|[-+*/%&|^])?=(?!=)|(?:\+\+|--)\s*${v}\b|(?<![0-9A-Za-z_.>])${v}\s*(?:\+\+|--)|&\s*${v}\b(?!\s*[&=])`);
}

function nonAssignOpaqueRe(v) {
  return new RegExp(String.raw`(?:\+\+|--)\s*${v}\b|(?<![0-9A-Za-z_.>])${v}\s*(?:\+\+|--)|&\s*${v}\b(?!\s*[&=])`);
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
  if (/^\(uint32_t\)\s*\(/.test(s)) return isClosedParen(s, s.indexOf('(', 10));
  if (/^\(uint32_t\)\s*(?:[A-Za-z_][A-Za-z0-9_]*|0[xX][0-9A-Fa-f]+[uUlL]*|\d+[uUlL]*)$/.test(s)) return true;
  if (/^\*\(uint32_t\s*\*\)\s*(?:\([^)]+\)|[A-Za-z_][A-Za-z0-9_]*)$/.test(s)) return true;
  if (/^(?:0[xX][0-9A-Fa-f]+|\d+)[uU]?[lL]{0,2}$/.test(s)) {
    try {
      const val = BigInt(s.replace(/[uUlL]+$/, ''));
      return val >= 0n && val <= 0xFFFFFFFFn;
    } catch { return false; }
  }
  return false;
}

function run(recs, candidates, bodyIndent, nameTaken, isDeclRec) {
  if (!candidates.size) return null;
  const rs = recs.filter((r) => !r.blank && !r.removed);
  if (rs.some((r) => /\bswitch\s*\(|^case\b|^default\s*:|^for\s*\(/.test(r.code))) return null;

  // declarations sit at the top; statements follow
  const declOnly = (r) => (isDeclRec ? isDeclRec(r) : r.kind === 'decl') && r.indent === bodyIndent;
  const first = rs.findIndex((r) => !declOnly(r));
  const declEnd = first < 0 ? rs.length : first;

  const splitVars = new Set(candidates);
  const declType = new Map();
  const declRecOf = new Map();
  const tracked = new Set(candidates);
  for (let i = 0; i < declEnd; i++) {
    const r = rs[i];
    const m = SCALAR_DECL_RE.exec(r.code);
    if (!m) continue;
    const [, rawType, name] = m;
    if (name.startsWith('__')) continue;
    declType.set(name, normType(rawType));
    declRecOf.set(name, r);
    tracked.add(name);
  }
  // If any declaration initializer takes the address of or writes a tracked var, exclude it.
  for (let i = 0; i < declEnd; i++) {
    const eq = rs[i].code.indexOf('=');
    if (eq < 0) continue;
    const init = rs[i].code.slice(eq + 1).replace(/&&/g, '  ');
    for (const v of [...tracked]) {
      if (opaqueWriteRe(v).test(init)) {
        tracked.delete(v);
        splitVars.delete(v);
      }
    }
  }

  /* nodes: one per statement record; each with defs, uses, successors */
  const nodes = [];
  const nodeOf = new Map();
  const mk = (r, kind) => {
    const n = { id: nodes.length, r, kind, succ: [], defs: [], uses: [], defKind: null, rhs: null, copySrc: null, copyU32: false };
    nodes.push(n);
    if (r) nodeOf.set(r, n);
    return n;
  };
  const EXIT = mk(null, 'exit');
  const ENTRY = mk(null, 'entry');

  // classify a record's reads and writes
  const classify = (n) => {
    const code = n.r.code;
    const asg = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+);$/.exec(code);
    const comp = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:[-+*/%&|^]|<<|>>)=\s*(.+);$/.exec(code);
    const inc = /^(?:(?:\+\+|--)\s*([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*)\s*(?:\+\+|--));$/.exec(code);
    let defName = null;
    let rhsStart = 0;
    let rhsStr = '';
    if (asg && tracked.has(asg[1])) {
      defName = asg[1];
      rhsStart = code.indexOf('=') + 1;
      rhsStr = asg[2];
      n.defKind = 'plain';
      n.rhs = rhsStr;
      const cm = PLAIN_COPY_RE.exec(code);
      if (cm && cm[1] !== cm[2]) {
        n.copySrc = cm[2];
      } else {
        const um = U32_COPY_RE.exec(code);
        if (um && um[1] !== um[2]) {
          n.copySrc = um[2];
          n.copyU32 = true;
        }
      }
    } else if (comp && tracked.has(comp[1])) {
      defName = comp[1];
      rhsStr = comp[2];
      n.defKind = 'update';
      n.rhs = rhsStr;
    } else if (inc && tracked.has(inc[1] || inc[2])) {
      defName = inc[1] || inc[2];
      n.defKind = 'update';
    }
    for (const { name, at } of identsIn(code)) {
      if (!tracked.has(name)) continue;
      if (defName === name && n.defKind === 'plain' && at < rhsStart) continue; // the target itself
      if (defName === name && n.defKind === 'update' && at === code.indexOf(name)) continue;
      n.uses.push({ name, at });
    }
    if (defName) n.defs.push(defName);
    if (n.defKind === 'update') n.uses.push({ name: defName, at: -1, update: true });
    // any other write or address-take we cannot place: the variable stays untouched
    const codeNoAnd = code.replace(/&&/g, '  ');
    const rhsNoAnd = rhsStr ? rhsStr.replace(/&&/g, '  ') : '';
    // A dereference store `*(T *)p = val;` writes memory and only reads `p` on the LHS.
    const memStore = !defName && /^\*/.test(codeNoAnd) ? /^([^=]+?)\s*(?:<<|>>|[-+*/%&|^])?=(?!=)\s*(.+);$/.exec(codeNoAnd) : null;
    for (const v of [...tracked]) {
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
  };

  /* structure -> edges. `build(from, to)` wires records [from, to) at one level; returns entry and the open ends */
  const loops = [];
  const labelNode = new Map();
  const gotos = [];
  const inBlock = (r, level) => r.indent > level || (r.indent === 0 && LABEL_STMT_RE.test(r.code));
  const build = (from, to, level) => {
    let entry = null;
    let open = []; // nodes whose successor is the next statement
    const link = (n) => {
      if (!entry) entry = n;
      for (const o of open) o.succ.push(n);
      open = [];
    };
    let k = from;
    while (k < to) {
      const r = rs[k];
      const code = r.code;
      const lm = LABEL_STMT_RE.exec(code);
      if (lm && (r.indent === level || r.indent === 0)) {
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
      const ifm = /^if\s*\((.*)\)\s*\{$/.test(code);
      const whm = /^while\s*\((.*)\)\s*\{$/.test(code);
      if (ifm) {
        const head = mk(r, 'cond');
        classify(head);
        link(head);
        // then / else-if / else parts
        let ends = [];
        let cur = head;
        let j = k + 1;
        for (;;) {
          let e = j;
          while (e < to && inBlock(rs[e], level)) e++;
          const part = build(j, e, level + 1);
          if (part.entry) cur.succ.push(part.entry); else ends.push(cur);
          ends.push(...part.open);
          const closer = rs[e];
          if (!closer || closer.indent !== level) bail();
          if (closer.code === '}') { k = e + 1; break; }
          if (/^\}\s*else\s*\{$/.test(closer.code)) {
            let f = e + 1;
            while (f < to && inBlock(rs[f], level)) f++;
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
        if (cur) ends.push(cur); // no else: the test falls through
        open = [...new Set(ends)];
        continue;
      }
      if (whm || code === 'do {') {
        let e = k + 1;
        while (e < to && inBlock(rs[e], level)) e++;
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
      if (/\{$/.test(code) || /^\}/.test(code)) bail();
      const n = mk(r, 'stmt');
      classify(n);
      link(n);
      if (/^return\b/.test(code)) { n.succ.push(EXIT); open = []; }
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
  if (!tracked.size) return null;

  // Strip defs/uses of any variable removed from `tracked` after earlier statements were classified.
  for (const n of nodes) {
    n.defs = n.defs.filter((v) => tracked.has(v));
    n.uses = n.uses.filter((u) => tracked.has(u.name));
    if (n.copySrc && !tracked.has(n.copySrc)) { n.copySrc = null; n.copyU32 = false; }
    if (!n.defs.length) { n.defKind = null; n.copySrc = null; n.copyU32 = false; }
  }

  /* reaching definitions: def ids per variable; the entry value is def 'E:v' */
  const IN = nodes.map(() => new Map());
  const OUT = nodes.map(() => new Map());
  for (const v of tracked) OUT[ENTRY.id].set(v, new Set([`E:${v}`]));
  const preds = nodes.map(() => []);
  for (const n of nodes) for (const s of n.succ) preds[s.id].push(n);
  const order = nodes.filter((n) => n !== ENTRY);
  let rdChanged = true;
  for (let guard = 0; rdChanged && guard < 250; guard++) {
    rdChanged = false;
    for (const n of order) {
      const inm = new Map();
      for (const p of preds[n.id]) for (const [v, s] of OUT[p.id]) {
        if (!inm.has(v)) inm.set(v, new Set());
        for (const d of s) inm.get(v).add(d);
      }
      IN[n.id] = inm;
      const out = new Map(inm);
      for (const v of n.defs) out.set(v, new Set([`${n.id}:${v}`]));
      const prev = OUT[n.id];
      let same = prev.size === out.size;
      if (same) for (const [v, s] of out) { const q = prev.get(v); if (!q || q.size !== s.size) { same = false; break; } }
      if (!same) { OUT[n.id] = out; rdChanged = true; }
    }
  }
  if (rdChanged) bail();

  // Verify whether a `(uint32_t)(src)` copy is provably a value-preserving copy at node `n`
  const defIsU32 = (d, v) => {
    if (d.startsWith('E:')) return U32_TYPE_RE.test(declType.get(v) ?? '');
    const id = Number(d.slice(0, d.indexOf(':')));
    const m = nodes[id];
    return !!(m && m.defKind === 'plain' && m.rhs && isU32Rhs(m.rhs));
  };
  for (const n of nodes) {
    if (!n.copyU32 || !n.copySrc) continue;
    const reach = [...(IN[n.id].get(n.copySrc) ?? [])];
    if (!reach.length || !reach.every((d) => defIsU32(d, n.copySrc))) {
      n.copySrc = null;
      n.copyU32 = false;
    }
  }

  /* webs: union of defs that reach one read */
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  const union = (a, b) => { add(a); add(b); const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  for (const v of tracked) add(`E:${v}`);
  for (const n of nodes) for (const v of n.defs) add(`${n.id}:${v}`);

  // Track whether E:v is ever actually read
  const entryRead = new Set();
  for (const n of nodes) {
    for (const u of n.uses) {
      const reach = [...(IN[n.id].get(u.name) ?? [])];
      if (!reach.length) reach.push(`E:${u.name}`);
      if (reach.some((d) => d.startsWith('E:'))) entryRead.add(u.name);
      for (const d of reach) union(reach[0], d);
      if (u.update) union(reach[0], `${n.id}:${u.name}`); // `v += e` keeps one variable
    }
  }

  // Keep non-entry in-place self-updates (`v = expr(v)` without general calls) in the same web
  // so sequential value refinements (e.g., SIMD reduction chains) do not spawn extra variables.
  for (const n of nodes) {
    if (n.defKind !== 'plain' || n.defs.length !== 1) continue;
    const v = n.defs[0];
    if (!splitVars.has(v)) continue;
    if (!n.uses.some((u) => u.name === v)) continue;
    const reach = [...(IN[n.id].get(v) ?? [])];
    if (!reach.length || reach.some((d) => d.startsWith('E:'))) continue;
    if (n.rhs && hasGeneralCall(n.rhs)) continue;
    union(reach[0], `${n.id}:${v}`);
  }

  // Non-candidate tracked locals cannot be split into multiple declarations, so keep
  // all their defs in a single web before copy coalescing.
  for (const v of tracked) {
    if (splitVars.has(v)) continue;
    const anchor = entryRead.has(v) ? `E:${v}` : null;
    let firstDef = anchor;
    for (const n of nodes) {
      if (!n.defs.includes(v)) continue;
      const d = `${n.id}:${v}`;
      if (!firstDef) firstDef = d;
      else union(firstDef, d);
    }
  }

  /* Chaitin-Briggs copy coalescing over webs */
  const webOfDef = (n, v) => find(`${n.id}:${v}`);
  const webOfUse = (n, v) => {
    const reach = [...(IN[n.id].get(v) ?? [])];
    return find(reach[0] ?? `E:${v}`);
  };
  const webContainsEntry = (root) => {
    for (const v of tracked) if (entryRead.has(v) && find(`E:${v}`) === root) return true;
    return false;
  };

  const removedCopies = new Set();
  const computeLiveness = () => {
    const nDefs = nodes.map(() => new Set());
    const nUses = nodes.map(() => new Set());
    for (const n of nodes) {
      if (removedCopies.has(n)) continue;
      for (const u of n.uses) nUses[n.id].add(webOfUse(n, u.name));
      for (const v of n.defs) nDefs[n.id].add(webOfDef(n, v));
    }
    const liveIn = nodes.map(() => new Set());
    const liveOut = nodes.map(() => new Set());
    const rev = [...nodes].reverse();
    let changed = true;
    for (let guard = 0; changed && guard < 250; guard++) {
      changed = false;
      for (const n of rev) {
        const out = new Set();
        for (const s of n.succ) for (const w of liveIn[s.id]) out.add(w);
        const inn = new Set(nUses[n.id]);
        for (const w of out) if (!nDefs[n.id].has(w)) inn.add(w);
        if (out.size !== liveOut[n.id].size || inn.size !== liveIn[n.id].size) {
          liveOut[n.id] = out;
          liveIn[n.id] = inn;
          changed = true;
        }
      }
    }
    return changed ? null : { liveIn, liveOut, nDefs, nUses };
  };

  // Iteratively coalesce safe copies `dst = src;` of identical declared type
  for (let round = 0; round < 64; round++) {
    const live = computeLiveness();
    if (!live) break;
    let coalesced = false;
    for (const n of nodes) {
      if (removedCopies.has(n) || n.kind !== 'stmt' || n.defKind !== 'plain' || !n.copySrc) continue;
      const dst = n.defs[0];
      const src = n.copySrc;
      if (!dst || dst === src) continue;
      const tDst = declType.get(dst);
      const tSrc = declType.get(src);
      if (!tDst || !tSrc || tDst !== tSrc) continue;
      const wDst = webOfDef(n, dst);
      const wSrc = webOfUse(n, src);
      if (wDst === wSrc) {
        // Already coalesced into the same web -> self-copy `v = v;`
        removedCopies.add(n);
        coalesced = true;
        break;
      }
      const dstEntry = webContainsEntry(wDst);
      const srcEntry = webContainsEntry(wSrc);
      // Never overwrite an entry-live dst web
      if (dstEntry) continue;
      // Never add new writes to an entry-live (parameter) web: that would turn a
      // read-only parameter into a mutated variable and block pointer retyping.
      if (srcEntry) {
        let otherDstDef = false;
        for (const m of nodes) {
          if (m !== n && !removedCopies.has(m) && live.nDefs[m.id].has(wDst)) { otherDstDef = true; break; }
        }
        if (otherDstDef) continue;
      }
      // Check Chaitin-Briggs non-interference on the exact CFG
      let interferes = false;
      for (const m of nodes) {
        if (removedCopies.has(m)) continue;
        const isCopyBetween = m.kind === 'stmt' && m.defKind === 'plain' && m.copySrc
          && ((webOfDef(m, m.defs[0]) === wDst && webOfUse(m, m.copySrc) === wSrc)
            || (webOfDef(m, m.defs[0]) === wSrc && webOfUse(m, m.copySrc) === wDst));
        if (isCopyBetween) continue;
        if (live.nDefs[m.id].has(wDst) && live.liveOut[m.id].has(wSrc)) { interferes = true; break; }
        if (live.nDefs[m.id].has(wSrc) && live.liveOut[m.id].has(wDst)) { interferes = true; break; }
      }
      if (interferes) continue;
      // Prefer keeping the entry web, else prefer a candidate (register-annotated) web
      if (srcEntry || splitVars.has(src) || !splitVars.has(dst)) {
        union(wSrc, wDst);
      } else {
        union(wDst, wSrc);
      }
      removedCopies.add(n);
      coalesced = true;
      break;
    }
    if (!coalesced) break;
  }

  /* names: assign one name per active web, ordered by first appearance */
  const webDefs = new Map(); // root -> { defs: [], firstNodeId, entryBase, candBase, anyBase }
  const ensureWeb = (root) => {
    let w = webDefs.get(root);
    if (!w) { w = { root, defs: [], firstNodeId: Infinity, entryBase: null, candBase: null, anyBase: null }; webDefs.set(root, w); }
    return w;
  };
  for (const v of tracked) {
    if (!entryRead.has(v)) continue;
    const root = find(`E:${v}`);
    const w = ensureWeb(root);
    w.firstNodeId = -1;
    if (!w.entryBase) w.entryBase = v;
    if (splitVars.has(v) && !w.candBase) w.candBase = v;
    if (!w.anyBase) w.anyBase = v;
  }
  for (const n of nodes) {
    if (removedCopies.has(n)) continue;
    for (const v of n.defs) {
      const d = `${n.id}:${v}`;
      const root = find(d);
      const w = ensureWeb(root);
      w.defs.push(d);
      if (n.id < w.firstNodeId) w.firstNodeId = n.id;
      if (splitVars.has(v) && !w.candBase) w.candBase = v;
      if (!w.anyBase) w.anyBase = v;
    }
    for (const u of n.uses) {
      const root = webOfUse(n, u.name);
      const w = ensureWeb(root);
      if (n.id < w.firstNodeId) w.firstNodeId = n.id;
      if (splitVars.has(u.name) && !w.candBase) w.candBase = u.name;
      if (!w.anyBase) w.anyBase = u.name;
    }
  }

  // Group active webs by their owner base variable
  const byBase = new Map();
  for (const w of webDefs.values()) {
    const owner = w.entryBase ?? w.candBase ?? w.anyBase;
    if (!owner) continue;
    w.owner = owner;
    if (!byBase.has(owner)) byBase.set(owner, []);
    byBase.get(owner).push(w);
  }

  const webName = new Map();
  const newDecls = [];
  const noEntry = new Set();
  for (const [base, webs] of byBase) {
    webs.sort((a, b) => a.firstNodeId - b.firstNodeId);
    if (!splitVars.has(base)) {
      for (const w of webs) webName.set(w.root, base);
      if (!entryRead.has(base)) noEntry.add(base);
      continue;
    }
    if (webs.length === 1) {
      webName.set(webs[0].root, base);
      if (!webs[0].entryBase) noEntry.add(base);
      continue;
    }
    // Multiple active webs for `base`: entry web (or earliest web) keeps `base`,
    // remaining webs get `${base}_2`, `${base}_3`, ... in program order.
    const primary = webs.find((w) => w.entryBase === base) ?? webs[0];
    webName.set(primary.root, base);
    if (!primary.entryBase) noEntry.add(base);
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
    // Push in reverse order so `ida-style.js`'s `splice(at + 1, 0, rec)` places
    // them in top-to-bottom program order (v2, v3, ...).
    for (let i = addedForBase.length - 1; i >= 0; i--) newDecls.push(addedForBase[i]);
    // Preserve stack-slot register annotation (`// [sp+0x...]`) across split decls.
    const sm = STACK_LOCAL_RE.exec(base);
    if (sm) {
      const drec = declRecOf.get(base);
      if (drec && !drec.cmt) drec.cmt = `// [sp+0x${sm[1].toUpperCase()}]`;
    }
  }
  // Any tracked variable with no active entry reads is also in noEntry
  for (const v of tracked) if (!entryRead.has(v) && !byBase.has(v)) noEntry.add(v);

  /* rewrite */
  const nameForUse = (n, v) => webName.get(webOfUse(n, v)) ?? v;
  for (const n of nodes) {
    if (!n.r) continue;
    if (removedCopies.has(n)) {
      n.r.removed = true;
      continue;
    }
    const edits = [];
    for (const u of n.uses) if (u.at >= 0) edits.push({ at: u.at, from: u.name, to: nameForUse(n, u.name) });
    for (const v of n.defs) {
      const at = n.r.code.search(new RegExp(String.raw`(?<![0-9A-Za-z_.>])${v}(?![0-9A-Za-z_])`));
      const to = webName.get(webOfDef(n, v)) ?? v;
      if (at >= 0 && !edits.some((e) => e.at === at)) edits.push({ at, from: v, to });
    }
    edits.sort((a, b) => b.at - a.at);
    let code = n.r.code;
    for (const e of edits) if (e.to !== e.from) code = code.slice(0, e.at) + e.to + code.slice(e.at + e.from.length);
    n.r.code = code;
  }
  return { added: newDecls, noEntry };
}
