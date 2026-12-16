// PR #9993 lane J2, ledger row 268 (B4, js/controlflow.js + cpp/src/cfg/loop_engine.cpp).
// JS-fallback / WASM parity replay for natural-loop walk accounting (PR9993-B4-268).
//
// Before the fix both engines charged one walk step per popped node and nothing for that
// node's predecessor scan: a complete m-node loop did ~m^3 predecessor visits under a
// ~m^2 charge and still reported `complete` (measured on the base with maxEdges raised to
// fit the graph: m=200/400/700 gave walkSteps 79402/318802/977902, 181/701/2845 ms). Both engines now charge one step per
// predecessor visit, before the membership tests, and stop with `loop-walk-budget`
// (no loops published) once the budget is exceeded; exhaustion reports budget+1.
//
// Usage: node docs/audit/repro-pr-9993-j2-268.mjs <hex_engine.wasm built from this tree>
// The WASM is injected through globalThis.__HEX_ENGINE_WASM_BYTES__; nothing in the
// repository is modified. Without an argument the inline (committed) engine is used,
// which keeps the old accounting until the generated train republishes it, so the
// replay is then expected to report JS/WASM mismatches on the dense cases.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

if (process.argv[2]) globalThis.__HEX_ENGINE_WASM_BYTES__ = new Uint8Array(readFileSync(process.argv[2]));
const { analyzeGraph } = await import(new URL('../../js/controlflow.js', import.meta.url));
const { getHexEngineStatus } = await import(new URL('../../js/core/hex-engine-wasm.js', import.meta.url));
const telemetry = await import(new URL('../../js/core/wasm-telemetry.js', import.meta.url));

function completeLoop(m) {
  const succ = Array.from({ length: m + 2 }, () => []);
  succ[0].push(1);
  for (let i = 1; i <= m; i++) for (let j = 1; j <= m; j++) if (i !== j) succ[i].push(j);
  succ[m].push(m + 1);
  return succ;
}
function nestingFamily(n) {
  const succ = Array.from({ length: n }, () => []);
  for (let i = 0; i < n - 1; i++) succ[i].push(i + 1);
  for (let h = 0; h < n - 1; h++) succ[n - 1].push(h);
  return succ;
}
let seed = 0x9993268;
const rand = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 2 ** 32; };
function randomGraph(n, density) {
  return Array.from({ length: n }, (_, i) => {
    const row = [];
    if (i + 1 < n && rand() < 0.8) row.push(i + 1);
    for (let j = 0; j < n; j++) if (rand() < density) row.push(j);
    return row;
  });
}
const sorted = (s) => [...s].sort((a, b) => a - b).join(' ');
const view = (g) => ({
  complete: g.loopAnalysis.complete,
  stopReason: g.loopAnalysis.stopReason,
  walkSteps: g.loopAnalysis.walkSteps,
  retainedMemberships: g.loopAnalysis.retainedMemberships,
  backEdges: g.backEdges.map((e) => `${e.from}>${e.to}`).join(','),
  loops: g.loops.map((l) => `${l.header}:[${sorted(l.latches)}]:[${sorted(l.nodes)}]:[${sorted(l.exits)}]`).sort().join('|'),
});

const cases = [
  ['small exact', [[1], [2], [1, 3], []], undefined, { complete: true, walkSteps: 5 }],
  ['complete-loop m=40', completeLoop(40), undefined, { complete: true, walkSteps: 62401 }],
  ['complete-loop m=40 budget 4m^2', completeLoop(40), 6400, { complete: false, stopReason: 'loop-walk-budget', walkSteps: 6401, loops: '' }],
  ['complete-loop m=100 default budget', completeLoop(100), undefined, { complete: true, walkSteps: 990001 }],
  ['complete-loop m=100 budget 500000', completeLoop(100), { maxLoopWalkSteps: 500000 }, { complete: false, stopReason: 'loop-walk-budget', walkSteps: 500001, loops: '' }],
  ['nesting family n=300 memberships 20000', nestingFamily(300), { maxLoopMemberships: 20000 }, { complete: false, stopReason: 'loop-membership-budget' }],
  ['nesting family n=60 walk 40', nestingFamily(60), 40, { complete: false, stopReason: 'loop-walk-budget', walkSteps: 41 }],
];
for (let i = 0; i < 400; i++) {
  const n = 2 + Math.floor(rand() * 60);
  const budget = rand() < 0.5 ? undefined : 1 + Math.floor(rand() * 400);
  cases.push([`random#${i} n=${n} budget=${budget ?? 'default'}`, randomGraph(n, rand() * 0.15), budget, null]);
}

// Graphs on which the WASM path itself falls back to JS (cfg_analyze / hex_loop_analyze
// return non-zero, recorded as cfg:wasm_error) on the committed engine and on the fixed
// engine alike. They cannot witness parity; they only show that the dense cases stay
// budget-limited through the fallback. Pre-existing and out of scope for row 268.
const fallbackCases = [
  ['complete-loop m=200 default budget', completeLoop(200), { complete: false, stopReason: 'loop-walk-budget', walkSteps: 4194305 }],
  ['complete-loop m=300 default budget', completeLoop(300), { complete: false, stopReason: 'loop-walk-budget', walkSteps: 4194305 }],
  ['nesting family n=300', nestingFamily(300), { complete: true, walkSteps: 268502, retainedMemberships: 45149 }],
  ['nesting family n=2600', nestingFamily(2600), { complete: false, stopReason: 'loop-membership-budget' }],
];
const fallbackNotes = [];
for (const [name, succ, expected] of fallbackCases) {
  const before = telemetry.getWasmCallCount('loops');
  const g = view(analyzeGraph(succ, 0, null, { _engine: 'wasm' }));
  const usedWasm = telemetry.getWasmCallCount('loops') === before + 1;
  for (const [key, value] of Object.entries(expected)) assert.equal(g[key], value, `${name}: ${key}`);
  if (!g.complete) assert.equal(g.loops, '', `${name}: budget-limited analysis published loops`);
  fallbackNotes.push({ name, usedWasm, complete: g.complete, stopReason: g.stopReason, walkSteps: g.walkSteps });
}

let failures = 0;
let compared = 0;
let budgetLimited = 0;
let completeCount = 0;
const notes = [];
for (const [name, succ, maxLoopWalkSteps, expected] of cases) {
  const budget = maxLoopWalkSteps == null ? undefined
    : typeof maxLoopWalkSteps === 'object' ? maxLoopWalkSteps : { maxLoopWalkSteps };
  const js = view(analyzeGraph(succ, 0, null, { _forceJs: true, budget }));
  const before = telemetry.getWasmCallCount('loops');
  const wasm = view(analyzeGraph(succ, 0, null, { _engine: 'wasm', budget }));
  const usedWasm = telemetry.getWasmCallCount('loops') === before + 1;
  try {
    assert.equal(usedWasm, true, 'WASM loop engine was not used');
    assert.deepEqual(wasm, js, 'JS fallback and WASM disagree');
    if (expected) for (const [key, value] of Object.entries(expected)) assert.equal(js[key], value, key);
    if (!js.complete) assert.equal(js.loops, '', 'budget-limited analysis published loops');
    if (js.stopReason === 'loop-walk-budget') budgetLimited += 1;
    if (js.complete) completeCount += 1;
    compared += 1;
    if (expected) notes.push({ name, ...js, loops: js.loops.length > 60 ? `${js.loops.slice(0, 60)}...` : js.loops });
  } catch (error) {
    failures += 1;
    const short = (v) => ({ ...v, loops: v.loops.slice(0, 80), backEdges: v.backEdges.slice(0, 80) });
    notes.push({ name, error: String(error.message).split('\n')[0], js: short(js), wasm: short(wasm) });
  }
}
console.log(JSON.stringify({ engine: getHexEngineStatus(), fallbackCounts: telemetry.getFallbackCounts(), fallbackNotes, cases: cases.length, compared, completeCount, budgetLimited, failures, notes }, null, 1));
process.exitCode = failures ? 1 : 0;
