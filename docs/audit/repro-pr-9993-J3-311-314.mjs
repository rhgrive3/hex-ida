// PR #9993 lane J3 replay for ledger rows 311/313 (B4) and 312/314 (B5):
// js/decompiler/passes/stack-{phi,return}-recovery.js.  The historical hunks are
// now implemented once in js/decompiler/passes/stack-join-arm-proof.js
// (controllerForMerge, instructionsBefore) plus the row-less fail-closed guard in
// stack-return-recovery.js resolveInner.
//
// The replay materialises the pre-fix B4 base (fd1781379) modules from git as
// temporary siblings, exposes their private controller/before helpers, and runs
// the same crafted inputs against base and head.  Temporary files are removed.
// Usage: node docs/audit/repro-pr-9993-J3-311-314.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE = 'fd178137927bd2c9af711222b66498cdf2de9d9e';
const repo = fileURLToPath(new URL('../../', import.meta.url));
const passes = new URL('../../js/decompiler/passes/', import.meta.url);
const tag = `__pr9993_j3_${process.pid}`;
const show = (path) => execFileSync('git', ['-C', repo, 'show', `${BASE}:${path}`], { encoding: 'utf8', maxBuffer: 1 << 26 });
const files = [];
function materialise(name, text) { const url = new URL(`${tag}_${name}`, passes); writeFileSync(url, text); files.push(url); return url; }
try {
  const joinUrl = materialise('join.js', show('js/decompiler/passes/stack-join-arm-proof.js'));
  const fixImports = (text) => text.replaceAll("'./stack-join-arm-proof.js'", `'./${tag}_join.js'`);
  const phiUrl = materialise('phi.js', fixImports(show('js/decompiler/passes/stack-phi-recovery.js')) + '\nexport { controllerForMerge as __controller, instructionsBefore as __before };\n');
  const retUrl = materialise('ret.js', fixImports(show('js/decompiler/passes/stack-return-recovery.js')) + '\nexport { controller as __controller, before as __before };\n');
  void joinUrl;
  const basePhi = await import(phiUrl.href);
  const baseRet = await import(retUrl.href);
  const shared = await import(new URL('stack-join-arm-proof.js', passes).href);

  const t0 = { id: 't0', block: 0, row: 1, op: 'cbr', extra: { target: 0x10n }, args: [] };
  const t3 = { id: 't3', block: 3, row: 31, op: 'cbr', extra: { target: 0x20n }, args: [] };
  const blocks = [
    { index: 0, startRow: 0, endRow: 1, pred: [], succ: [1, 2], insts: [t0], idom: -1 },
    { index: 1, startRow: 10, endRow: 10, pred: [0, 3], succ: [3], insts: [], idom: 0 },
    { index: 2, startRow: 20, endRow: 20, pred: [0, 3], succ: [3], insts: [], idom: 0 },
    { index: 3, startRow: 30, endRow: 31, pred: [1, 2], succ: [2, 1], insts: [t3], idom: 0 },
  ];
  const rows = new Map([[0x10n, 10], [0x20n, 20]]);
  const ir = { blocks, instructions: [t0, t3], idom: [-1, 0, 0, 0], dominators: [new Set([0]), new Set([0, 1]), new Set([0, 2]), new Set([0, 3])] };
  const opts = { rowOfAddress: (a) => rows.get(a) };
  const hooks = {
    terminal: (b) => { const xs = b?.insts || []; for (let i = xs.length - 1; i >= 0; i--) if (['cbr', 'br', 'ret'].includes(xs[i]?.op)) return xs[i]; return null; },
    branchArms: (irr, b, t, o) => { const s = b.succ; const yes = shared.targetBlock(irr, t, o); return yes == null || !s.includes(yes) ? { exact: false } : { yes, no: s.find((x) => x !== yes), exact: true }; },
    armIndex: (irr, c, s, m, p) => shared.uniqueReachableMergePredecessorIndex(irr, c.index, s, m, p),
  };
  const matrix = {
    basePhiController: basePhi.__controller(ir, 3, [1, 2], opts, null)?.term?.id ?? null,
    baseRetController: baseRet.__controller(ir, 3, [1, 2], opts, null)?.term?.id ?? null,
    headController: shared.controllerForMerge(ir, 3, [1, 2], opts, null, hooks)?.term?.id ?? null,
  };
  const older = { id: 'old', block: 0, row: 1, op: 'store' };
  const rowless = { id: 'synth', block: 0, op: 'store' };
  const irB = { blocks: [{ index: 0 }], instructions: [older, rowless] };
  matrix.basePhiBefore = basePhi.__before(irB, 0, 5, null).map((i) => i.id).join(',');
  matrix.baseRetBefore = baseRet.__before(irB, 0, 5, null).map((i) => i.id).join(',');
  matrix.headBefore = shared.instructionsBefore(irB, 0, 5, null).map((i) => i.id).join(',');
  console.log(JSON.stringify(matrix));
  assert.equal(matrix.basePhiController, 't3', 'base phi selects the merge block itself');
  assert.equal(matrix.baseRetController, 't3', 'base return selects the merge block itself');
  assert.equal(matrix.headController, 't0');
  assert.equal(matrix.basePhiBefore, 'old');
  assert.equal(matrix.baseRetBefore, 'old');
  assert.equal(matrix.headBefore, 'old,synth');
  console.log('PR9993 J3 rows 311-314: base defects reproduced, head retains the historical fixes');
} finally {
  for (const url of files) rmSync(url, { force: true });
}
