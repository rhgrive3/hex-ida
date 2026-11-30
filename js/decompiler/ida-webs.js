/**
 * IDA-style view: one variable per value.
 *
 * A machine register is reused for unrelated values (`x0` holds a pointer, then
 * a count, then a return value). Hex-Rays gives each separate value its own
 * variable. This pass does the same on structured records: it computes which
 * assignments reach each read (reaching definitions over the if / while / do
 * structure), joins assignments that reach a common read, and gives every
 * resulting group ("web") its own name. Reads and writes keep their order and
 * their values, so the meaning does not change.
 *
 * Only plain locals are split: never one whose address is taken, that is
 * written inside an expression, or that appears where this pass cannot see the
 * control flow (labels, goto, switch).
 */

const IDENT_RE = /(?<![0-9A-Za-z_.])(?<!->)[A-Za-z_][A-Za-z0-9_]*/g;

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

function run(recs, candidates, bodyIndent, nameTaken, isDeclRec) {
  if (!candidates.size) return null;
  const rs = recs.filter((r) => !r.blank && !r.removed);
  if (rs.some((r) => /^[A-Za-z_]\w*:$|^goto\b|\bswitch\s*\(|^case\b|^default\s*:|^for\s*\(/.test(r.code))) return null;
  const vars = new Set(candidates);

  /* nodes: one per statement record; each with defs, uses, successors */
  const nodes = [];
  const nodeOf = new Map();
  const mk = (r, kind) => {
    const n = { id: nodes.length, r, kind, succ: [], defs: [], uses: [] };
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
    if (asg && vars.has(asg[1])) { defName = asg[1]; rhsStart = code.indexOf('=') + 1; n.defKind = 'plain'; }
    else if (comp && vars.has(comp[1])) { defName = comp[1]; n.defKind = 'update'; }
    else if (inc && vars.has(inc[1] || inc[2])) { defName = inc[1] || inc[2]; n.defKind = 'update'; }
    for (const { name, at } of identsIn(code)) {
      if (!vars.has(name)) continue;
      if (defName === name && n.defKind === 'plain' && at < rhsStart) continue; // the target itself
      if (defName === name && n.defKind === 'update' && at === code.indexOf(name)) continue;
      n.uses.push({ name, at });
    }
    if (defName) n.defs.push(defName);
    if (n.defKind === 'update') n.uses.push({ name: defName, at: -1, update: true });
    // any other write we cannot place: the variable stays one
    for (const v of vars) {
      if (v === defName) continue;
      const re = new RegExp(String.raw`(?<![0-9A-Za-z_.>])${v}\s*(?:<<|>>|[-+*/%&|^])?=(?!=)|(?:\+\+|--)\s*${v}\b|(?<![0-9A-Za-z_.>])${v}\s*(?:\+\+|--)|&\s*${v}\b(?!\s*[&=])`);
      if (re.test(code)) vars.delete(v);
    }
  };

  /* structure -> edges. `build(from, to)` wires records [from, to) at one level; returns entry and the open ends */
  const loops = [];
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
      if (r.indent !== level) bail();
      const code = r.code;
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
          while (e < to && rs[e].indent > level) e++;
          const part = build(j, e, level + 1);
          if (part.entry) cur.succ.push(part.entry); else ends.push(cur);
          ends.push(...part.open);
          const closer = rs[e];
          if (!closer || closer.indent !== level) bail();
          if (closer.code === '}') { k = e + 1; break; }
          if (/^\}\s*else\s*\{$/.test(closer.code)) {
            let f = e + 1;
            while (f < to && rs[f].indent > level) f++;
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
        while (e < to && rs[e].indent > level) e++;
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
  // declarations sit at the top; statements follow
  const declOnly = (r) => (isDeclRec ? isDeclRec(r) : r.kind === 'decl') && r.indent === bodyIndent;
  const first = rs.findIndex((r) => !declOnly(r));
  const top = build(first < 0 ? rs.length : first, rs.length, bodyIndent);
  ENTRY.succ.push(top.entry ?? EXIT);
  for (const o of top.open) o.succ.push(EXIT);
  if (!vars.size) return null;

  /* reaching definitions: def ids per variable; the entry value is def 'E:v' */
  const defsAt = new Map(); // node id -> def id
  for (const n of nodes) for (const v of n.defs) if (vars.has(v)) defsAt.set(n.id, `${n.id}:${v}`);
  const IN = nodes.map(() => new Map());
  const OUT = nodes.map(() => new Map());
  for (const v of vars) OUT[ENTRY.id].set(v, new Set([`E:${v}`]));
  const preds = nodes.map(() => []);
  for (const n of nodes) for (const s of n.succ) preds[s.id].push(n);
  const order = nodes.filter((n) => n !== ENTRY);
  for (let changed = true, guard = 0; changed && guard < 200; guard++) {
    changed = false;
    for (const n of order) {
      const inm = new Map();
      for (const p of preds[n.id]) for (const [v, s] of OUT[p.id]) {
        if (!inm.has(v)) inm.set(v, new Set());
        for (const d of s) inm.get(v).add(d);
      }
      IN[n.id] = inm;
      const out = new Map(inm);
      for (const v of n.defs) if (vars.has(v)) out.set(v, new Set([`${n.id}:${v}`]));
      const prev = OUT[n.id];
      let same = prev.size === out.size;
      if (same) for (const [v, s] of out) { const q = prev.get(v); if (!q || q.size !== s.size) { same = false; break; } }
      if (!same) { OUT[n.id] = out; changed = true; }
    }
  }

  /* webs: union of defs that reach one read */
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  const union = (a, b) => { add(a); add(b); const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(rb, ra); };
  for (const v of vars) add(`E:${v}`);
  for (const n of nodes) for (const v of n.defs) if (vars.has(v)) add(`${n.id}:${v}`);
  for (const n of nodes) {
    for (const u of n.uses) {
      if (!vars.has(u.name)) continue;
      const reach = [...(IN[n.id].get(u.name) ?? [])];
      if (!reach.length) reach.push(`E:${u.name}`);
      for (const d of reach) union(reach[0], d);
      if (u.update) union(reach[0], `${n.id}:${u.name}`); // `v += e` keeps one variable
    }
  }

  /* names: the web holding the entry value keeps the old name */
  const webName = new Map();
  const newDecls = [];
  for (const v of vars) {
    const roots = new Map();
    for (const [d] of parent) if (d.endsWith(`:${v}`)) { const r = find(d); if (!roots.has(r)) roots.set(r, []); roots.get(r).push(d); }
    if (roots.size < 2) continue;
    const entryRoot = find(`E:${v}`);
    let k = 2;
    for (const [root] of roots) {
      if (root === entryRoot) { webName.set(root, v); continue; }
      let name;
      do { name = `${v}_${k++}`; } while (nameTaken(name));
      webName.set(root, name);
      newDecls.push({ base: v, name });
    }
  }
  // names whose reads never see the start value (every read follows an assignment)
  const seesEntry = new Set();
  for (const n of nodes) for (const u of n.uses) {
    if (!vars.has(u.name)) continue;
    const reach = [...(IN[n.id].get(u.name) ?? [])];
    if (!reach.length || reach.some((d) => d.startsWith('E:'))) seesEntry.add(u.name);
  }
  const noEntry = new Set();
  for (const v of vars) if (!seesEntry.has(v)) noEntry.add(v);
  for (const { name } of newDecls) noEntry.add(name); // a split-off web never holds the start value

  /* rewrite */
  const nameForUse = (n, v) => {
    const reach = [...(IN[n.id].get(v) ?? [])];
    return webName.get(find(reach[0] ?? `E:${v}`)) ?? v;
  };
  for (const n of nodes) {
    if (!n.r) continue;
    const edits = [];
    for (const u of n.uses) if (u.at >= 0 && vars.has(u.name)) edits.push({ at: u.at, from: u.name, to: nameForUse(n, u.name) });
    for (const v of n.defs) {
      if (!vars.has(v)) continue;
      const at = n.r.code.search(new RegExp(String.raw`(?<![0-9A-Za-z_.>])${v}(?![0-9A-Za-z_])`));
      const to = webName.get(find(`${n.id}:${v}`)) ?? v;
      if (at >= 0 && !edits.some((e) => e.at === at)) edits.push({ at, from: v, to });
    }
    edits.sort((a, b) => b.at - a.at);
    let code = n.r.code;
    for (const e of edits) if (e.to !== e.from) code = code.slice(0, e.at) + e.to + code.slice(e.at + e.from.length);
    n.r.code = code;
  }
  return { added: newDecls, noEntry };
}
