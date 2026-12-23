import assert from 'node:assert/strict';
import test from 'node:test';
import { createSemanticCfg } from '../js/semantics/cfg/index.js';
import { createSemanticIrFunction } from '../js/semantics/ir/function.js';
import { createMemoryRegionRef } from '../js/semantics/memoryssa/contract.js';
import { buildMemorySsa } from '../js/semantics/memoryssa/build.js';
import { wasmMemoryFlow } from '../js/semantics/memoryssa/flow-wasm.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { handlePinpointWorkerMessage } from '../js/analysis/pinpoint-worker.js';

const functionId = 'memory_flow';
const origin = id => ({ instructionIds: [id] });
const region = createMemoryRegionRef({ id:'r', kind:'rooted-offset', functionId,
  rootEntityId:'base', offset:0, widthBits:32 });
function fixture(edges, stores) {
  const blocks = edges.map((targets, i) => ({ id:'b' + i, successors:targets.map(to => ({ to:'b' + to, kind:'branch' })) }));
  const cfg = createSemanticCfg({ functionId, entryBlockId:'b0', blocks });
  const ir = createSemanticIrFunction({ functionId, entryBlockId:'b0',
    blocks:blocks.map(({ id }) => ({ id, nodeIds:[id + 'n'], origin:origin(id) })),
    nodes:blocks.map(({ id }, i) => ({ id:id + 'n', kind:stores.includes(i) ? 'store' : 'load',
      blockId:id, inputs:[], outputs:[], origin:origin(id + 'n'),
      memory:{ addressSpace:'memory', addressValueId:'addr', widthBits:32, endian:'little',
        volatility:false, atomic:false, ordering:'unknown' } })),
    values:[{ id:'addr', kind:'entry', machineType:{kind:'address', widthBits:64, addressSpace:'memory'}, origin:origin('addr') }],
    origin:origin('function') });
  return (engine, budget = {}, cancel = Infinity) => {
    const save = globalThis.HEX_ENGINE;
    let reads = 0;
    try {
      globalThis.HEX_ENGINE = engine;
      const data = buildMemorySsa(ir, cfg, { resolveRegion:() => region, queryAlias:() => 'must',
        budget, signal:{ get aborted() { return ++reads >= cancel; } } });
      return { data, reads };
    } catch (err) {
      return { error:err.message, reads };
    } finally {
      if (save === undefined) delete globalThis.HEX_ENGINE;
      else globalThis.HEX_ENGINE = save;
    }
  };
}

test('REG-MEMORY-FLOW: joins, cyclic phis and disconnected seeds preserve IDs, work and cancellation', () => {
  for (const [edges, stores] of [
    [[[1, 2], [3], [3], []], [1, 2]],
    [[[1], [2, 3], [1], []], [0, 2]],
    [[[1], [2, 3], [1], [], [5], [4]], [0, 4]],
  ]) {
    const run = fixture(edges, stores);
    const before = getWasmCallCount('auto_memory_flow');
    const expected = run('js');
    assert.ok(expected.data, expected.error);
    assert.equal(getWasmCallCount('auto_memory_flow'), before);
    assert.deepEqual(run('auto'), expected);
    assert.equal(getWasmCallCount('auto_memory_flow'), before + 1);
    for (const maxRounds of [1, 2]) assert.deepEqual(run('auto', {maxRounds}), run('js', {maxRounds}));
    for (const maxWorkItems of [1, 12, 24, 48]) assert.deepEqual(run('auto', {maxWorkItems}), run('js', {maxWorkItems}));
    const cancel = Math.floor(expected.reads * 0.8);
    assert.deepEqual(run('auto', {}, cancel), run('js', {}, cancel));
  }
});

test('REG-MEMORY-FLOW: bounded worklist, per-region ticks and self-phi collapse', () => {
  const inputs = [[[],[0,2],[1]], [[1],[2],[1]], new Uint8Array(3), [new Map([[0,'store']]), new Map()],
    false, () => 'entry', [Symbol(), Symbol(), Symbol()]];
  assert.equal(wasmMemoryFlow(...inputs, 1), null);
  const result = wasmMemoryFlow(...inputs, 32);
  assert.equal(result.size, 1);
  assert.deepEqual(result.get(0), { ticks:17, incoming:['entry','store','store'], outgoing:['store','store','store'] });
  assert.equal(wasmMemoryFlow([[2]], [[0]], new Uint8Array(1), [new Map([[0,'s']])], false, () => 'entry', [Symbol()], 32), null);
});

test('Pinpoint worker performs MemorySSA propagation in WASM', async () => {
  const before = getWasmCallCount('auto_memory_flow');
  const response = await handlePinpointWorkerMessage({id:1, addr:4096n, rows:[
    {mn:'str', ops:'w8, [x0, #4]', word:0xb9000408},
    {mn:'ldr', ops:'w8, [x0, #4]', word:0xb9400408},
    {mn:'ret', ops:'', word:0xd65f03c0},
  ]});
  assert.equal(response.result.model._precomputedEngine, 'semantic-ir');
  assert.ok(getWasmCallCount('auto_memory_flow') > before);
});
