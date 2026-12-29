/*
 * REG-LARGE-GAME-GRAPH. YWP (Mach-O arm64) has 319,499 functions. The call
 * graph kept 262,144 of them, and the last one ended at the end of __text. It
 * claimed 174,813 calls of the omitted functions. No window could hold that
 * caller, so AUTO_WASM_REQUIRED discarded the whole automatic report and
 * Results stayed empty.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CALL_GRAPH_NODE_LIMIT } from '../js/analysis/auto-structure-wasm.js';
import { autoTree } from '../js/analysis/auto-tree-wasm.js';
import { extractCallGraphFromProgram } from '../js/analysis/wasm-suite.js';
import { analyzeCallGraphMetrics } from '../js/analysis/wasm-callgraph-metrics.js';
import { buildVirtualFolderTree } from '../js/analysis/virtual-tree.js';
import { buildSemanticNames } from '../js/analysis/semantic-namer.js';
import { resolveVtableRefOwners } from '../js/analysis/cxx/vtable-ref-resolver.js';

const BASE = 0x100004000n;

// Function i calls function i + 1. The last function calls the first.
function game(count) {
  const funcs = new BigUint64Array(count), callTo = new BigUint64Array(count);
  for (let i = 0; i < count; ++i) funcs[i] = BASE + BigInt(16 * i);
  callTo.set(funcs.subarray(1));
  callTo[count - 1] = BASE;
  const callFrom = funcs.map(a => a + 4n);
  const symbols = { funcs, functionCount: count };
  const region = { vmAddr: BASE, size: BigInt(16 * count) };
  const program = { symbols, region, callFrom, callTo, callKind: new Uint8Array(count),
    _regionBounds: [{ vmAddr: BASE, vmEnd: BASE + region.size, region }],
    functionRange: start => ({ start, end: null, region }),
    calleesOf() { throw Error('unexpected fallback'); } };
  return { program, symbols };
}

test('REG-LARGE-GAME-GRAPH: every function of a 319,499-function game is in the graph', () => {
  const count = 319499, { program, symbols } = game(count);
  const graph = extractCallGraphFromProgram(program, symbols, { autoWasm: true });
  assert.equal(graph.numNodes, count);
  assert.equal(graph.edgeSrc.length, count);
  assert.ok(graph.edgeSrc.every((v, i) => v === i));
  assert.ok(graph.edgeDst.every((v, i) => v === (i + 1) % count));
  // One cycle through every function. Later stages accept the same size.
  const metrics = analyzeCallGraphMetrics(count, graph.edgeSrc, graph.edgeDst, { autoWasm: true });
  assert.ok(metrics.role.every(role => role === 4));
});

test('REG-LARGE-GAME-GRAPH: the last retained function does not own the calls of omitted functions', () => {
  const kept = CALL_GRAPH_NODE_LIMIT, { program, symbols } = game(kept + 70000);
  const auto = extractCallGraphFromProgram(program, symbols, { autoWasm: true });
  assert.equal(auto.numNodes, kept);
  // Its only call goes to the first omitted function.
  assert.equal(auto.edgeSrc.length, kept - 1);
  assert.equal(auto.edgeSrc.at(-1), kept - 2);
  // Also when the omitted code calls back into retained functions.
  program.callTo.fill(BASE, kept);
  for (const options of [{ autoWasm: true }, {}, { engine: 'js' }]) {
    const graph = extractCallGraphFromProgram(program, symbols, options);
    assert.deepEqual(graph.edgeSrc, auto.edgeSrc, JSON.stringify(options));
    assert.deepEqual(graph.edgeDst, auto.edgeDst, JSON.stringify(options));
  }
});

const plain = value => JSON.parse(JSON.stringify(value, (key, v) => key === 'elapsedMs' ? undefined
  : typeof v === 'bigint' ? v.toString(16) : v instanceof Map ? [...v] : v));

test('REG-LARGE-GAME-GRAPH: folders and caller owners accept the largest graph in sparse and dense form', () => {
  const count = CALL_GRAPH_NODE_LIMIT;
  const nodes = BigUint64Array.from({ length: count }, (_, i) => BASE + BigInt(16 * i));
  const first = 1000, last = count - 1;
  for (const extra of [1, 100000, 450000]) {
    // The function at the very end is only called by the Player methods.
    const edges = [];
    for (let i = 0; i < 3; ++i) edges.push([first + i, last]);
    for (let i = 0; i < extra; ++i) edges.push([5000 + i % 380000, 5001 + i % 380000]);
    const callgraph = { nodes, edgeSrc: Uint32Array.from(edges, e => e[0]), edgeDst: Uint32Array.from(edges, e => e[1]) };
    const methods = [0, 1, 2].map(i => ({ va: nodes[first + i], slotIndex: i }));
    const cxxRtti = { classes: [{ className: 'Player', methods }],
      byFunction: new Map(methods.map(m => [m.va, { primaryOwner: 'Player' }])) };
    const functions = [...methods.map(m => ({ addr: m.va })), { addr: nodes[last] }];
    const input = { functions, cxxRtti, callgraph, maxFunctions: 10 };
    const tree = buildVirtualFolderTree({ ...input, autoWasm: true, autoTree });
    assert.equal(tree.functionToFolderId.get(nodes[last]), 'Player/helpers', String(extra));
    assert.deepEqual(plain(tree), plain(buildVirtualFolderTree({ ...input, engine: 'js' })), String(extra));
    const names = buildSemanticNames({ ...input, autoWasm: true, autoTree });
    assert.deepEqual(names.byFunction.get(nodes[last]).evidence.callerOwners, ['Player'], String(extra));
    assert.deepEqual(plain(names), plain(buildSemanticNames({ ...input, engine: 'js' })), String(extra));
  }
});

test('REG-LARGE-GAME-GRAPH: vtable references on both sides of a function page keep their exact ranges', () => {
  const count = 262144 + 5000, textVa = 0x100000000n;
  const functions = Array.from({ length: count }, (_, i) => ({ start: textVa + BigInt(16 * i), end: null }));
  const code = new Uint32Array(4 * count);
  const table = textVa + BigInt(16 * count + 4096) & ~4095n;
  const refer = word => {  // adrp x8, table; add x9, x8, #0x40
    const pages = Number((table >> 12n) - ((textVa + BigInt(4 * word)) >> 12n));
    code[word] = 0x90000008 | (pages & 3) << 29 | (pages >> 2) << 5;
    code[word + 1] = 0x91010109;
  };
  const users = [0, 262141, 262142, 262143, 262144, count - 1];
  for (const i of users) refer(4 * i + 2);
  // A pair that straddles the page boundary belongs to neither function.
  const pages = Number((table >> 12n) - ((textVa + BigInt(16 * 262150 - 4)) >> 12n));
  code[4 * 262150 - 1] = 0x90000008 | (pages & 3) << 29 | (pages >> 2) << 5;
  code[4 * 262150] = 0x91010109;
  const input = { textVa, codeBytes: new Uint8Array(code.buffer), functions };
  const cxxRtti = known => ({ classes: [{ className: 'Box', vtableVas: [table + 64n] }],
    byFunction: new Map(known.map(i => [functions[i].start, { primaryOwner: 'Known' }])) });
  for (const known of [[], [262142], [262143]]) {
    const manual = resolveVtableRefOwners({ ...input, cxxRtti: cxxRtti(known), engine: 'js' });
    const auto = resolveVtableRefOwners({ ...input, cxxRtti: cxxRtti(known), autoWasm: true });
    assert.deepEqual([...auto.addedByFunction.keys()],
      users.filter(i => !known.includes(i)).map(i => functions[i].start), String(known));
    assert.deepEqual(plain(auto), plain(manual), String(known));
  }
  // An unordered list this large still fails closed.
  [functions[5], functions[6]] = [functions[6], functions[5]];
  assert.throws(() => resolveVtableRefOwners({ ...input, cxxRtti: cxxRtti([]), autoWasm: true }), { code: 'AUTO_WASM_REQUIRED' });
});
