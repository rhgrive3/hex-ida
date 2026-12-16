// PR #9993 lane J2 replay for CFG ledger rows.
// Usage: node docs/audit/repro-pr-9993-j2-cfg.mjs [rootDirWithJsTree] [--only=<group>]
//
//   group dom       rows 410 (B5) / 411 (B7), js/semantics/cfg/index.js
//     analyzeSemanticDominance materializes one dominator chain per block
//     (Θ(n²) entries on a straight line). The chain copies must be charged to
//     budget.maxWorkItems: a 600-block line under maxWorkItems 20n / 100n must
//     fail with semantic-cfg-budget-exceeded-maxWorkItems; n² must succeed.
//   group guards    row 411 (B7): raw edge slots are charged against maxEdges before
//     normalization; non-canonical successor/predecessor shapes fail with
//     semantic-cfg-invalid-* instead of an incidental TypeError.
//   group buildcfg  rows 265 (B4) / 266 (B5) / 267 (B8), js/cfg.js buildCfg
//     indirect tail call -> UNKNOWN + exit; conditional branch with unresolved
//     target -> UNKNOWN + FALL; call as last listed row -> exit; sparse block
//     terminator lookup does not scan every row of [startRow, endRow];
//     a conditional whose arms only meet after an arm can leave through an
//     external conditional target has no post-dominator merge, so no `if` shape
//     may be fabricated by the firstMerge heuristic (control: same graph without
//     the external target keeps the proven `if` shape).
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const positional = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const only = process.argv.slice(2).find((arg) => arg.startsWith('--only='))?.slice(7) ?? null;
const root = positional[0] ? pathToFileURL(`${positional[0].replace(/\/$/, '')}/`) : new URL('../../', import.meta.url);
const load = (file) => import(new URL(file, root));
const semanticCfg = await load('js/semantics/cfg/index.js');
const { buildCfg } = await load('js/cfg.js');

const checks = [];
const check = (group, name, run) => { if (!only || only === group) checks.push({ group, name, run }); };
const outcome = (fn) => { try { fn(); return 'ok'; } catch (error) { return `${error?.constructor?.name}:${error?.message}`; } };

{
  const n = 600;
  const id = (i) => `b${String(i).padStart(5, '0')}`;
  const line = () => semanticCfg.createSemanticCfg({ functionId: 'f_line', entryBlockId: id(0),
    blocks: Array.from({ length: n }, (_, i) => ({ id: id(i), successors: i + 1 < n ? [{ to: id(i + 1), kind: 'branch' }] : [] })) });
  for (const [label, maxWorkItems, expected] of [['20n', 20 * n, /maxWorkItems/], ['100n', 100 * n, /maxWorkItems/], ['n^2', n * n, /^ok$/]]) {
    check('dom', `600-block line, maxWorkItems=${label}`, () => {
      const got = outcome(() => semanticCfg.analyzeSemanticDominance(line(), { budget: { maxWorkItems } }));
      assert.match(got, expected);
      return got;
    });
  }
}

{
  const expect = (name, fn, pattern) => check('guards', name, () => { const got = outcome(fn); assert.match(got, pattern); return got; });
  expect('raw successor slots charged before normalization', () => semanticCfg.createSemanticCfg({ functionId: 'f', entryBlockId: 'a',
    blocks: [{ id: 'a', successors: Array.from({ length: 50 }, () => 7) }] }, { budget: { maxEdges: 10 } }), /semantic-cfg-budget-exceeded-maxEdges$/);
  expect('non-string successor target', () => semanticCfg.analyzeSemanticDominance({ functionId: 'f', entryBlockId: 'a',
    blocks: [{ id: 'a', successors: [{ to: 7 }], predecessors: [] }] }), /semantic-cfg-invalid-successor$/);
  expect('null successor slot', () => semanticCfg.analyzeSemanticDominance({ functionId: 'f', entryBlockId: 'a',
    blocks: [{ id: 'a', successors: [{ to: 'b' }, null], predecessors: [] }, { id: 'b', successors: [], predecessors: ['a'] }] }), /semantic-cfg-invalid-successor$/);
  expect('missing predecessors array', () => semanticCfg.analyzeSemanticDominance({ functionId: 'f', entryBlockId: 'a',
    blocks: [{ id: 'a', successors: [{ to: 'b' }], predecessors: [] }, { id: 'b', successors: [] }] }), /semantic-cfg-invalid-predecessors$/);
}

{
  const B = 0x1000n;
  const ins = (row, extra = {}) => ({ row, address: B + BigInt(row * 4), mnemonic: extra.mn ?? 'nop', ...extra });
  const rowOfAddress = (a) => { const d = a - B; return d < 0n || d % 4n ? null : Number(d / 4n); };
  const edges = (cfg, i) => cfg.nodes[i].succ.map((e) => `${e.kind}:${e.to}`);
  const ret = (row) => ins(row, { mn: 'ret', isBranch: true, isReturn: true });
  check('buildcfg', 'indirect tail call is an unknown exit', () => {
    const cfg = buildCfg({ startRow: 0, basicBlocks: [{ startRow: 0, endRow: 1 }, { startRow: 2, endRow: 2 }],
      instructions: [ins(0), ins(1, { mn: 'br', isBranch: true, isCall: true, isTailCall: true, branchTarget: null }), ret(2)] }, { rowOfAddress });
    assert.deepEqual(edges(cfg, 0), ['unknown:-1']);
    assert.equal(cfg.nodes[0].isExit, true);
    return edges(cfg, 0);
  });
  check('buildcfg', 'conditional branch with unresolved target keeps unknown + fallthrough', () => {
    const cfg = buildCfg({ startRow: 0, basicBlocks: [{ startRow: 0, endRow: 1 }, { startRow: 2, endRow: 2 }],
      instructions: [ins(0), ins(1, { mn: 'cbz', isBranch: true, isConditional: true, branchTarget: null }), ret(2)] }, { rowOfAddress });
    assert.deepEqual(edges(cfg, 0), ['unknown:-1', 'fall:1']);
    assert.equal(cfg.nodes[0].isExit, false);
    return edges(cfg, 0);
  });
  check('buildcfg', 'call as last listed row has no fabricated fallthrough and exits', () => {
    const cfg = buildCfg({ startRow: 0, basicBlocks: [{ startRow: 0, endRow: 1 }],
      instructions: [ins(0), ins(1, { mn: 'bl', isBranch: true, isCall: true, branchTarget: 0x9000n })] }, { rowOfAddress });
    assert.deepEqual(edges(cfg, 0), []);
    assert.equal(cfg.nodes[0].isExit, true);
    return cfg.exits;
  });
  for (const withRows of [true, false]) {
    check('buildcfg', `sparse block terminator lookup (${withRows ? 'rows' : 'no rows'}) is not O(endRow-startRow)`, () => {
      const far = 100_000_000;
      const started = process.hrtime.bigint();
      const cfg = buildCfg({ startRow: 0, basicBlocks: [{ startRow: 0, endRow: far, ...(withRows ? { rows: [0, 1] } : {}) }],
        instructions: [ins(0), ret(1)] }, { rowOfAddress });
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.equal(cfg.nodes[0].terminator?.row, 1);
      assert.ok(ms < 100, `terminator scan took ${ms.toFixed(1)} ms for a 1e8-row sparse block`);
      return { ms: Math.round(ms) };
    });
  }
  const mergeModel = (externalCondition) => ({ startRow: 0, basicBlocks: [
    { startRow: 0, endRow: 1 }, { startRow: 2, endRow: 3 }, { startRow: 4, endRow: 5 }, { startRow: 6, endRow: 7 },
    { startRow: 8, endRow: 9 }, { startRow: 10, endRow: 11 }, { startRow: 12, endRow: 12 }],
  instructions: [ins(0), ins(1, { mn: 'b.ne', isBranch: true, isConditional: true, branchTarget: B + 24n }),
    ins(2), externalCondition ? ins(3, { mn: 'cbz', isBranch: true, isConditional: true, branchTarget: B + 0x100000n }) : ins(3),
    ins(4), ins(5, { mn: 'b', isBranch: true, branchTarget: B + 24n }),
    ins(6), ins(7, { mn: 'b', isBranch: true, branchTarget: B + 32n }),
    ins(8), ins(9, { mn: 'b', isBranch: true, branchTarget: B + 40n }),
    ins(10), ins(11, { mn: 'b', isBranch: true, branchTarget: B + 48n }),
    ret(12)] });
  check('buildcfg', 'no post-dominator merge -> no heuristic if shape', () => {
    const cfg = buildCfg(mergeModel(true), { rowOfAddress });
    assert.deepEqual(edges(cfg, 1), ['taken:-1', 'fall:2']);
    const shapes = cfg.shapes.filter((s) => s.kind === 'if' || s.kind === 'if-else');
    assert.deepEqual(shapes, []);
    return shapes;
  });
  check('buildcfg', 'control: proven post-dominator merge keeps the if shape', () => {
    const cfg = buildCfg(mergeModel(false), { rowOfAddress });
    const shapes = cfg.shapes.filter((s) => s.kind === 'if' || s.kind === 'if-else');
    assert.equal(shapes.length, 1);
    assert.equal(shapes[0].merge, 3);
    return shapes.map((s) => `${s.kind}@${s.at}>${s.merge}`);
  });
}

let failures = 0;
const out = {};
for (const { group, name, run } of checks) {
  try { out[name] = { group, ok: true, detail: run() }; }
  catch (error) { failures += 1; out[name] = { group, ok: false, error: String(error?.message ?? error).split('\n')[0] }; }
}
console.log(JSON.stringify({ root: root.href, checks: checks.length, failures, out }, null, 1));
process.exitCode = failures ? 1 : 0;
