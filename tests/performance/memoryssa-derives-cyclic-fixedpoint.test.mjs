import assert from 'node:assert/strict';
import test from 'node:test';

import { createSemanticCfg } from '../../js/semantics/cfg/index.js';
import { createSemanticIrFunction } from '../../js/semantics/ir/function.js';
import { createMemoryRegionRef } from '../../js/semantics/memoryssa/contract.js';
import { buildMemorySsa } from '../../js/semantics/memoryssa/build.js';

const origin = (id) => ({ instructionIds: [`ins_${id}`] });
const bit64 = { kind: 'bitvector', widthBits: 64 };
const bit32 = { kind: 'bitvector', widthBits: 32 };

function buildCyclicFixture({ functionId, nodeCount = 24, injectStackRoot = false }) {
  const values = [];
  const nodes = [];

  values.push({
    id: 'val_sp_base',
    kind: 'definition',
    definitionNodeId: 'read_sp_base',
    machineType: bit64,
    origin: origin('val_sp_base'),
  });
  nodes.push({
    id: 'read_sp_base',
    kind: 'state-read',
    blockId: 'entry',
    inputs: [],
    outputs: ['val_sp_base'],
    variable: {
      key: 'phys.sp',
      kind: 'physical-state',
      scope: 'function',
      physicalIdentity: { kind: 'register', registerId: 'sp' },
    },
    origin: origin('read_sp_base'),
  });

  for (let i = 0; i < nodeCount; i += 1) {
    values.push({
      id: `val_r_${i}`,
      kind: 'definition',
      definitionNodeId: `read_${i}`,
      machineType: bit64,
      origin: origin(`val_r_${i}`),
    });
    nodes.push({
      id: `read_${i}`,
      kind: 'state-read',
      blockId: 'entry',
      inputs: [],
      outputs: [`val_r_${i}`],
      variable: {
        key: 'phys.x0',
        kind: 'physical-state',
        scope: 'function',
        physicalIdentity: { kind: 'register', registerId: 'x0' },
      },
      origin: origin(`read_${i}`),
    });
    nodes.push({
      id: `write_${i}`,
      kind: 'state-write',
      blockId: 'entry',
      inputs: [`val_r_${i}`],
      outputs: [],
      variable: {
        key: 'phys.x0',
        kind: 'physical-state',
        scope: 'function',
        physicalIdentity: { kind: 'register', registerId: 'x0' },
      },
      origin: origin(`write_${i}`),
    });
  }

  if (injectStackRoot) {
    nodes.push({
      id: 'write_sp_to_x0',
      kind: 'state-write',
      blockId: 'entry',
      inputs: ['val_sp_base'],
      outputs: [],
      variable: {
        key: 'phys.x0',
        kind: 'physical-state',
        scope: 'function',
        physicalIdentity: { kind: 'register', registerId: 'x0' },
      },
      origin: origin('write_sp_to_x0'),
    });
  }

  nodes.push({
    id: 'call_0',
    kind: 'call',
    blockId: 'entry',
    inputs: ['val_r_0'],
    outputs: [],
    call: {
      targetValueIds: [],
      targetEntityIds: [],
      arguments: ['val_r_0'],
      returns: [],
      stateReads: [],
      stateWrites: [],
      memoryRead: { scope: 'unknown' },
      memoryWrite: { scope: 'unknown' },
      controlEffects: [],
      determinism: 'unknown',
      noreturn: 'unknown',
      mayThrow: 'unknown',
      summarySource: 'fixture',
      completeness: 'unknown',
      unknownEffects: { reason: 'unresolved-call', categories: ['memory'] },
    },
    completeness: 'unknown',
    unknown: { reason: 'unresolved-call', categories: ['memory'] },
    origin: origin('call_0'),
  });

  values.push({
    id: 'val_ld',
    kind: 'definition',
    definitionNodeId: 'load_stack',
    machineType: bit32,
    origin: origin('val_ld'),
  });
  nodes.push({
    id: 'load_stack',
    kind: 'load',
    blockId: 'entry',
    inputs: ['val_sp_base'],
    outputs: ['val_ld'],
    memory: {
      addressSpace: 'memory',
      addressExpr: { valueId: 'val_sp_base' },
      widthBits: 32,
      endian: 'little',
    },
    origin: origin('load_stack'),
  });

  const ir = createSemanticIrFunction({
    functionId,
    entryBlockId: 'entry',
    blocks: [{ id: 'entry', nodeIds: nodes.map((node) => node.id), origin: origin('entry') }],
    values,
    nodes,
    completeness: 'partial',
    unknowns: [{ reason: 'unresolved-call', categories: ['memory'] }],
    origin: origin('function'),
  });
  const cfg = createSemanticCfg({
    functionId,
    entryBlockId: 'entry',
    blocks: [{ id: 'entry', successors: [] }],
  });
  const stackRegion = createMemoryRegionRef({
    id: 'stack_slot_0',
    kind: 'stack-fixed',
    functionId,
    offset: -16,
    widthBits: 32,
  });
  return { ir, cfg, stackRegion };
}

test('MemorySSA stack-derivation solves dense cyclic state-read/write graphs in linear time', () => {
  const { ir, cfg, stackRegion } = buildCyclicFixture({
    functionId: 'memoryssa_cyclic_non_stack_perf',
    nodeCount: 28,
    injectStackRoot: false,
  });
  const t0 = performance.now();
  const memorySsa = buildMemorySsa(ir, cfg, {
    regions: [stackRegion],
    resolveRegion() { return stackRegion; },
    queryAlias() { return 'unknown'; },
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 2000, `cyclic stack-derivation took ${elapsedMs.toFixed(1)}ms`);
  const stackClobbers = memorySsa.definitions.filter(
    (def) => def.regionId === 'stack_slot_0' && def.kind === 'call-clobber',
  );
  assert.equal(stackClobbers.length, 0);
});

test('MemorySSA stack-derivation propagates stack root through cyclic state-read/write SCC', () => {
  const { ir, cfg, stackRegion } = buildCyclicFixture({
    functionId: 'memoryssa_cyclic_stack_exact',
    nodeCount: 16,
    injectStackRoot: true,
  });
  const memorySsa = buildMemorySsa(ir, cfg, {
    regions: [stackRegion],
    resolveRegion() { return stackRegion; },
    queryAlias() { return 'unknown'; },
  });
  const stackClobbers = memorySsa.definitions.filter(
    (def) => def.regionId === 'stack_slot_0' && def.kind === 'call-clobber',
  );
  assert.equal(stackClobbers.length, 1);
});
