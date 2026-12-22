import assert from 'node:assert/strict';
import test from 'node:test';
import { getWasmCallCount, getFallbackCount } from '../js/core/hex-engine-bridge.js';
import { buildSemanticSsa } from '../js/semantics/ssa/build.js';
import { wasmPhiBlocks } from '../js/semantics/ssa/phi-wasm.js';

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
