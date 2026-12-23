import assert from 'node:assert/strict';
import test from 'node:test';
import { getWasmCallCount, getFallbackCount } from '../js/core/hex-engine-bridge.js';
import { buildSemanticSsa } from '../js/semantics/ssa/build.js';
import { wasmPhiBlocks } from '../js/semantics/ssa/phi-wasm.js';
import { analyzeSemanticDominance, createSemanticCfg, dominatesBlock } from '../js/semantics/cfg/index.js';
import { handlePinpointWorkerMessage } from '../js/analysis/pinpoint-worker.js';
import { withLightweightIdentity } from '../js/core/identity/index.js';

function engine(mode, call) {
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = mode;
    return call();
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
}

// Independent small-graph oracle. Re-sort the pending list on every visit.
function reference(definitions, frontier, reachable) {
  let ticks = 0;
  const result = [];
  for (const [key, defs] of definitions) {
    ++ticks;
    const pending = [...defs], placed = new Set();
    while (pending.length) {
      ++ticks;
      const id = pending.sort().shift();
      for (const target of frontier[id] ?? []) {
        ++ticks;
        if (!reachable.has(target) || placed.has(target)) continue;
        placed.add(target);
        if (!defs.has(target)) pending.push(target);
      }
    }
    result.push([key, [...placed]]);
  }
  return { ticks, result };
}

test('REG-AUTO-PHI: lexical priority, cycles, repeated and unreachable edges, independent variable queues', () => {
  const ids = ['2', '10', 'a', 'b', '__proto__', '💡', '私', 'entry'];
  let seed = 4321;
  const pick = () => ids[(seed = (seed * 16807) % 2147483647) % ids.length];
  for (let i = 0; i < 128; i++) {
    const reachable = new Set(ids);
    const frontier = Object.fromEntries(ids.map(id => [id, [pick(), pick(), 'dead', pick()]]));
    const definitions = new Map([['first', new Set(['2', '10'])], ['unused', new Set()], ['second', new Set([pick()])]]);
    const expected = reference(definitions, frontier, reachable);
    const actual = wasmPhiBlocks(definitions, frontier, reachable, expected.ticks);
    assert.ok(actual);
    assert.equal(actual.ticks, expected.ticks);
    assert.deepEqual([...actual.blocks].map(([key, set]) => [key, [...set]]), expected.result);
    assert.equal(wasmPhiBlocks(definitions, frontier, reachable, expected.ticks - 1), null);
  }
});

test('REG-AUTO-PHI: all pending levels, size limit, unreachable seed, and explicit JS mode', () => {
  const ids = Array.from({ length:32768 }, (_, i) => String(i).padStart(5, '0'));
  const reachable = new Set(ids);
  const frontier = { '32767':['00032'], '00032':['01024'], '01024':['00000'], '00000':['32767'] };
  const defs = new Map([['v', new Set(['32767'])]]);
  const calls = getWasmCallCount('auto_phi');
  assert.equal(engine('js', () => wasmPhiBlocks(defs, frontier, reachable, 9)), null);
  assert.equal(getWasmCallCount('auto_phi'), calls);
  assert.deepEqual([...wasmPhiBlocks(defs, frontier, reachable, 9).blocks.get('v')], ['00032', '01024', '00000', '32767']);
  assert.equal(getWasmCallCount('auto_phi'), calls + 1);
  assert.equal(wasmPhiBlocks(new Map([['v', new Set(['missing'])]]), frontier, reachable, 9), null);
  reachable.add('extra');
  const rejects = getFallbackCount('auto_phi:batch_limit');
  assert.equal(wasmPhiBlocks(defs, frontier, reachable, 9), null);
  assert.equal(getFallbackCount('auto_phi:batch_limit'), rejects + 1);
});

test('REG-AUTO-PHI: public SSA builder keeps virtual entry phi, abort checks and exact work budget', () => {
  const origin = { operationIds:['source'] };
  const ir = {
    schemaVersion:2, contractVersion:'2.0.0', functionId:'loop', entryBlockId:'entry',
    blocks:[{ id:'entry', nodeIds:['write'], origin }],
    values:[{ id:'input', kind:'entry', machineType:{ kind:'bitvector', widthBits:32 }, sourceEntityId:'source', origin }],
    nodes:[{ id:'write', kind:'state-write', blockId:'entry', inputs:['input'], outputs:[],
      variable:{key:'counter', kind:'logical-state', scope:'function'}, origin }],
    completeness:'complete', unknowns:[], origin,
  };
  const cfg = { functionId:'loop', entryBlockId:'entry', blocks:[{ id:'entry', successors:[{to:'entry', kind:'branch'}] }] };
  function run(mode, budget = {}, stop = Infinity) {
    const before = getWasmCallCount('auto_phi');
    let first = 0, reads = 0;
    const signal = { get aborted() {
      reads++;
      if (!first && getWasmCallCount('auto_phi') > before) first = reads;
      return reads === stop;
    } };
    const ssa = engine(mode, () => buildSemanticSsa(ir, cfg, { budget, signal }));
    return { ssa, reads, first };
  }
  const js = run('js');
  const wasm = run('auto');
  assert.deepEqual(wasm.ssa, js.ssa);
  assert.equal(wasm.reads, js.reads);
  assert.equal(js.first, 0);
  assert.ok(wasm.first > 0);
  assert.equal(wasm.ssa.definitions.filter(d => d.kind === 'phi').length, 1);
  let minimum = 1;
  for (; minimum <= 256; ++minimum) {
    try { run('js', {maxWorkItems:minimum}); break; }
    catch (error) { assert.match(error.message, /budget-exceeded/); }
  }
  assert.ok(minimum > 1 && minimum <= 256);
  for (const mode of ['js', 'auto']) {
    assert.deepEqual(run(mode, {maxWorkItems:minimum}).ssa, js.ssa);
    assert.throws(() => run(mode, {maxWorkItems:minimum - 1}), /budget-exceeded/);
    assert.throws(() => run(mode, {}, wasm.first), {name:'AbortError'});
    assert.throws(() => run(mode, {maxDefinitions:1}), /budget-exceeded-maxDefinitions/);
  }
});

function cfgInput(ids, edges) {
  return { functionId:'graph', entryBlockId:ids[0], blocks:ids.map((id, i) => ({
    id, successors:edges(i).map((k, j) => ({ to:ids[k], kind:'branch', metadata:{slot:j} })),
  })) };
}

function dominanceRun(mode, input, maxWorkItems = 4194304, stop = Infinity) {
  const cfg = createSemanticCfg(input);
  let reads = 0;
  const signal = { get aborted() { return ++reads === stop; } };
  const result = engine(mode, () => analyzeSemanticDominance(cfg, { signal, budget:{ maxWorkItems } }));
  return { cfg, result, reads };
}

test('REG-AUTO-DOMINANCE: public CFG, lexical DFS, repeated edges, dead blocks and entry backedges', () => {
  let seed = 329;
  const ids = ['start', '__proto__', '10', '2', 'a', 'a\0a', '💡', '私', 'dead'];
  const pick = () => (seed = (seed * 16807) % 2147483647) % (ids.length - 1);
  for (let i = 0; i < 96; i++) {
    const input = cfgInput(ids, k => k ? [pick(), pick(), pick()] : [4, 5, 4, pick()]);
    const before = getWasmCallCount('auto_dominance');
    const js = dominanceRun('js', input);
    assert.equal(getWasmCallCount('auto_dominance'), before);
    const wasm = dominanceRun('auto', input);
    assert.equal(getWasmCallCount('auto_dominance'), before + 1);
    assert.equal(wasm.reads, js.reads);
    assert.deepEqual(wasm.result, js.result);
    assert.ok(Object.isFrozen(wasm.result.dominators.start));
    for (const a of ids) for (const b of ids) {
      assert.equal(dominatesBlock(wasm.result, a, b), js.result.dominators[b].includes(a));
    }
  }
});

test('REG-AUTO-DOMINANCE: #4551 exact shared budget and abort checks survive caching and retries', () => {
  const input = cfgInput(['entry', 'a', 'b', 'c', 'd', 'exit'], k =>
    [[1, 2], [3], [3], [4], [1, 2, 0, 5], []][k]);
  const js = dominanceRun('js', input);
  let minimum = 1;
  for (; minimum < 512; minimum++) {
    try { analyzeSemanticDominance(js.cfg, { budget:{ maxWorkItems:minimum } }); break; }
    catch (error) { assert.match(error.message, /semantic-cfg-budget-exceeded-maxWorkItems/); }
  }
  assert.ok(minimum > 1 && minimum < 512);
  const before = getWasmCallCount('auto_dominance');
  const wasm = dominanceRun('auto', input, minimum);
  assert.equal(getWasmCallCount('auto_dominance'), before + 1);
  assert.deepEqual(wasm.result, js.result);
  assert.equal(wasm.reads, js.reads);
  assert.equal(analyzeSemanticDominance(wasm.cfg, { budget:{ maxWorkItems:minimum } }), wasm.result);
  assert.throws(() => analyzeSemanticDominance(wasm.cfg, { budget:{ maxWorkItems:minimum - 1 } }), /budget-exceeded/);
  for (const mode of ['js', 'auto']) {
    assert.throws(() => dominanceRun(mode, input, minimum - 1), /semantic-cfg-budget-exceeded-maxWorkItems/);
    for (const stop of [1, 2, Math.floor(js.reads / 2), js.reads]) {
      assert.throws(() => dominanceRun(mode, input, minimum, stop), {name:'AbortError'});
    }
  }
});

test('REG-AUTO-DOMINANCE: oversized chain and mutable callers use the original live graph walk', () => {
  const ids = Array.from({length:375}, (_, i) => String(i));
  const input = cfgInput(ids, i => i + 1 === ids.length ? [] : [i + 1]);
  const before = getWasmCallCount('auto_dominance');
  const js = dominanceRun('js', input);
  const wasm = dominanceRun('auto', input);
  assert.deepEqual(wasm.result, js.result);
  assert.equal(wasm.reads, js.reads);
  const mutable = structuredClone(js.cfg);
  assert.deepEqual(analyzeSemanticDominance(mutable), js.result);
  mutable.blocks[0].successors.length = 0;
  assert.deepEqual(analyzeSemanticDominance(mutable).reachable, ['0']);
  assert.equal(getWasmCallCount('auto_dominance'), before);
});

test('REG-AUTO-DOMINANCE: Pinpoint worker uses both dominance and phi placement on a conditional update', async () => {
  const graph = getWasmCallCount('auto_dominance');
  const phi = getWasmCallCount('auto_phi');
  const response = await handlePinpointWorkerMessage({id:1, addr:4096n, rows:[
    {mn:'ldr', ops:'w8, [x0, #4]', word:0xb9400408},
    {mn:'cbz', ops:'w8, #0x100c', word:0x34000048},
    {mn:'add', ops:'w8, w8, #1', word:0x11000508},
    {mn:'str', ops:'w8, [x0, #4]', word:0xb9000408},
    {mn:'ret', ops:'', word:0xd65f03c0},
  ]});
  assert.equal(response.ok, true);
  assert.equal(response.result.model._precomputedEngine, 'semantic-ir');
  assert.ok(getWasmCallCount('auto_dominance') > graph);
  assert.ok(getWasmCallCount('auto_phi') > phi);
});

test('REG-AUTO-DOMINANCE-LIVE: lightweight graph reads mutations from either cancellation getter', () => {
  const input = cfgInput(['a', 'b', 'c'], i => i < 2 ? [i + 1] : []);
  const before = getWasmCallCount('auto_dominance');
  withLightweightIdentity(() => {
    for (const getter of ['signal', 'aborted']) {
      const cfg = createSemanticCfg(input);
      let reads = 0;
      const change = () => { if (++reads === 2) cfg.blocks[1].successors.length = 0; };
      const options = getter === 'signal'
        ? { get signal() { change(); return undefined; } }
        : { signal:{ get aborted() { change(); return false; } } };
      assert.deepEqual(analyzeSemanticDominance(cfg, options).reachable, ['a', 'b']);
    }
  });
  assert.equal(getWasmCallCount('auto_dominance'), before);
});
