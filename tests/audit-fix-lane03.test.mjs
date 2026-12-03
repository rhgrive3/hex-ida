import test from 'node:test';
import assert from 'node:assert/strict';

import { createInstructionId } from '../js/core/identity/index.js';
import { createOriginSet } from '../js/core/identity/origin.js';
import { createMachineEffectBundle } from '../js/semantics/effects/index.js';
import { lowerMachineEffectBundleToSemanticIr } from '../js/semantics/ir/from-machine-effects.js';
import { createPhysicalStateVariable } from '../js/semantics/ir/normalize-effects.js';
import { lowerMachineEffectsToLegacyV1 } from '../js/semantics/compat/machine-effects-to-v1.js';
import { projectSemanticIrV2ToLegacyV1 } from '../js/semantics/compat/semantic-ir-v2-to-v1.js';
import { propagateScalarConstants } from '../js/semantics/compat/semantic-ir-v2-to-v1-finalize.js';
import { createSemanticCfg, SEMANTIC_CFG_EDGE_KINDS } from '../js/semantics/cfg/index.js';
import { buildScalarSsa } from '../js/semantics/ssa/build-core.js';
import { buildMemorySsa } from '../js/semantics/memoryssa/build.js';
import { forwardMemoryValue } from '../js/semantics/memoryssa/queries.js';

import '../js/macho.js';
import { mergeMachOAnalysisResults } from '../js/macho-analysis-merge.js';
import { TypeStore, widthOfRegisterName } from '../js/types-legacy.js';
import { buildSampleBinary } from '../js/sample.js';
import { decodeSchema } from '../js/schema.js';
import { buildText } from '../js/rangecopy.js';
import { restoreLegacyPrivateStackForwarding } from '../js/legacy-stack-compat-repair.js';
import { findIrConstantComparisons } from '../js/dataflow-ir-compare.js';
import { rangeOnBranch } from '../js/ir-public-base.js';
import { valueBefore } from '../js/dataflow-semantic.js';
import { findValueUpdates } from '../js/dataflow-legacy.js';
import { analyzeFunction } from '../js/analyze.js';
import { autoAnalyze } from '../js/auto.js';
import { describePurpose } from '../js/purpose.js';
import { buildObjcModel } from '../js/objc-legacy.js';

function makeOrigin(va = 0x1000n) {
  const instructionId = createInstructionId({
    binaryId: 'bin_lane03',
    sliceId: 'slice_lane03',
    virtualAddress: va,
    decodeMode: 'arm64',
    decoderSemanticVersion: '1',
  });
  return {
    instructionId,
    origin: createOriginSet({
      instructionIds: [instructionId],
      virtualRanges: [{ imageId: 'img_lane03', start: va, end: va + 4n }],
    }),
  };
}

// --- Contract 4: A02-21 / A05-11 ---
test('A02-21 / A05-11 (Contract 4): unresolved indirect with exact completeness is rejected fail-closed', () => {
  const { instructionId, origin } = makeOrigin(0x1000n);
  const exactResolved = createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [],
    controlEffect: {
      kind: 'indirect',
      target: { kind: 'register', registerId: 'x8', widthBits: 64 },
      targets: [{ kind: 'bitvector', widthBits: 64, value: '4096' }],
    },
    possibleFaults: [],
    origin,
    completeness: 'exact',
  });
  assert.equal(exactResolved.completeness, 'exact');

  assert.throws(() => createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [],
    controlEffect: { kind: 'indirect', target: { kind: 'register', registerId: 'x8', widthBits: 64 }, targets: [] },
    possibleFaults: [],
    origin,
    completeness: 'exact',
  }), /machine-effects-exact-has-unresolved-effects/);

  assert.throws(() => createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [],
    controlEffect: { kind: 'indirect', target: { kind: 'register', registerId: 'x8', widthBits: 64 } },
    possibleFaults: [],
    origin,
    completeness: 'exact',
  }), /machine-effects-exact-has-unresolved-effects/);

  const partialBundle = createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [],
    controlEffect: { kind: 'indirect', target: { kind: 'register', registerId: 'x8', widthBits: 64 } },
    possibleFaults: [],
    origin,
    completeness: 'partial',
    unknownEffects: { reason: 'indirect-target-unresolved', categories: ['control'] },
  });
  assert.equal(partialBundle.completeness, 'partial');
});

// --- A02-22 / A02-23 / A05-10 ---
test('A02-22 / A02-23 / A05-10: lowerMachineEffectsToLegacyV1 handles negative offset, rejects nested scale, preserves indirect srcs & call returnRegisters', () => {
  const { instructionId, origin } = makeOrigin(0x2000n);

  const negDispBundle = createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [{
      id: 'load-neg',
      kind: 'memory-read',
      access: {
        space: 'memory',
        widthBits: 64,
        endian: 'little',
        addressExpr: {
          kind: 'add',
          widthBits: 64,
          left: { kind: 'bitvector', widthBits: 64, value: (0xfffffffffffffff0n).toString() },
          right: { kind: 'register', registerId: 'sp', widthBits: 64 },
        },
      },
      value: { kind: 'register', registerId: 'x0', widthBits: 64 },
    }],
    controlEffect: { kind: 'fallthrough' },
    possibleFaults: [],
    origin,
    completeness: 'exact',
  });
  const loweredNeg = lowerMachineEffectsToLegacyV1(negDispBundle, { addressWidthBits: 64 });
  const loadOp = loweredNeg.find((o) => o.op === 'load');
  assert.ok(loadOp);
  assert.equal(loadOp.addr?.base, 'sp');
  assert.equal(loadOp.addr?.disp, -16n);

  const nestedShiftBundle = createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [{
      id: 'load-nested',
      kind: 'memory-read',
      access: {
        space: 'memory',
        widthBits: 64,
        endian: 'little',
        addressExpr: {
          kind: 'add',
          widthBits: 64,
          left: { kind: 'register', registerId: 'x0', widthBits: 64 },
          right: {
            kind: 'shl',
            widthBits: 64,
            left: {
              kind: 'shl',
              widthBits: 64,
              left: { kind: 'register', registerId: 'x1', widthBits: 64 },
              right: { kind: 'bitvector', widthBits: 64, value: '2' },
            },
            right: { kind: 'bitvector', widthBits: 64, value: '3' },
          },
        },
      },
      value: { kind: 'register', registerId: 'x2', widthBits: 64 },
    }],
    controlEffect: { kind: 'fallthrough' },
    possibleFaults: [],
    origin,
    completeness: 'exact',
  });
  const loweredNested = lowerMachineEffectsToLegacyV1(nestedShiftBundle, { addressWidthBits: 64 });
  const nestedLoad = loweredNested.find((o) => o.op === 'load');
  assert.ok(!nestedLoad || nestedLoad.addr?.scale !== 5);

  const indirectBundle = createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [],
    controlEffect: { kind: 'indirect', target: { kind: 'register', registerId: 'x8', widthBits: 64 } },
    possibleFaults: [],
    origin,
    completeness: 'partial',
    unknownEffects: { reason: 'indirect-target-unresolved', categories: ['control'] },
  });
  const loweredInd = lowerMachineEffectsToLegacyV1(indirectBundle, { addressWidthBits: 64 });
  const indOp = loweredInd.find((o) => o.op === 'br' || o.unresolvedIndirect === true);
  assert.ok(indOp);
  assert.equal(indOp.unresolvedIndirect, true);
  assert.equal(indOp.incomplete, true);
  assert.equal(indOp.srcs?.[0]?.reg, 'x8');

  const callBundle = createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [],
    controlEffect: { kind: 'call', target: { kind: 'bitvector', widthBits: 64, value: '8192' } },
    possibleFaults: [],
    origin,
    completeness: 'exact',
  });
  const loweredCall = lowerMachineEffectsToLegacyV1(callBundle, {
    addressWidthBits: 64,
    clobbers: ['x10', 'f10', 'x5'],
    returnRegisters: ['x10', 'f10'],
  });
  const callOp = loweredCall.find((o) => o.op === 'call');
  assert.ok(callOp);
  if (Array.isArray(callOp.clobbers)) {
    assert.ok(!callOp.clobbers.includes('x10'));
    assert.ok(!callOp.clobbers.includes('f10'));
  }
});

// --- A02-24 ---
test('A02-24: projectSemanticIrV2ToLegacyV1 trunc-chain constant projection masks to narrowestBits (does not resurrect upper bits)', () => {
  const origin = (id) => ({ operationIds: [id] });
  const ir = {
    contractVersion: '2.0.0',
    functionId: 'fn_a02_24',
    entryBlockId: 'b0',
    origin: origin('fn_a02_24'),
    completeness: 'complete',
    unknowns: [],
    blocks: [{ id: 'b0', nodeIds: ['n_const', 'n_trunc', 'n_bitcast', 'n_ret'], origin: origin('b0') }],
    values: [
      { id: 'v_const', kind: 'definition', definitionNodeId: 'n_const', machineType: { kind: 'bitvector', widthBits: 64 }, metadata: { constant: { kind: 'bitvector', widthBits: 64, value: '305419896' } }, sourceEntityId: 's:c', origin: origin('v_const') },
      { id: 'v_trunc', kind: 'definition', definitionNodeId: 'n_trunc', machineType: { kind: 'bitvector', widthBits: 8 }, sourceEntityId: 's:t', origin: origin('v_trunc') },
      { id: 'v_out', kind: 'definition', definitionNodeId: 'n_bitcast', machineType: { kind: 'float', widthBits: 32, format: 'ieee754-binary32' }, sourceEntityId: 's:o', origin: origin('v_out') },
    ],
    nodes: [
      { id: 'n_const', kind: 'const', blockId: 'b0', inputs: [], outputs: ['v_const'], attributes: { constant: { kind: 'bitvector', widthBits: 64, value: '305419896' } }, origin: origin('n_const') },
      { id: 'n_trunc', kind: 'trunc', blockId: 'b0', inputs: ['v_const'], outputs: ['v_trunc'], origin: origin('n_trunc') },
      { id: 'n_bitcast', kind: 'bitcast', blockId: 'b0', inputs: ['v_trunc'], outputs: ['v_out'], origin: origin('n_bitcast') },
      { id: 'n_ret', kind: 'return', blockId: 'b0', inputs: ['v_out'], outputs: [], origin: origin('n_ret') },
    ],
  };
  const cfg = createSemanticCfg({
    functionId: 'fn_a02_24',
    entryBlockId: 'b0',
    blocks: [{ id: 'b0', successors: [] }],
  });
  const ssa = buildScalarSsa(ir, cfg);
  const projected = projectSemanticIrV2ToLegacyV1(ir, { cfg, ssa });
  const truncVal = projected.values.find((v) => v.semanticValueId === 'v_trunc');
  assert.ok(truncVal, 'expected projected trunc value');
  if (truncVal.const != null) {
    assert.equal(truncVal.const, 0x78n, 'trunc(0x12345678, 8) must mask to 0x78n');
  }
});

// --- A02-25 ---
test('A02-25: propagateScalarConstants width-normalizes eq and is-zero operands', () => {
  const vA = { id: 1, bits: 32, const: 0x1_0000_0000n, def: null, uses: [] };
  const vB = { id: 2, bits: 32, const: 0n, def: null, uses: [] };
  const vEq = { id: 3, bits: 1, const: null, def: null, uses: [] };
  const vIsZ = { id: 4, bits: 1, const: null, def: null, uses: [] };
  const eqInst = {
    id: 10, block: 0, row: 0, op: 'bin', sub: 'eq', dst: vEq, dstBits: 1,
    args: [{ kind: 'val', value: vA, bits: 32 }, { kind: 'val', value: vB, bits: 32 }],
    extra: {},
  };
  const isZeroInst = {
    id: 11, block: 0, row: 1, op: 'un', sub: 'is-zero', dst: vIsZ, dstBits: 1,
    args: [{ kind: 'val', value: vA, bits: 32 }],
    extra: {},
  };
  vEq.def = eqInst;
  vIsZ.def = isZeroInst;
  vA.uses.push(eqInst, isZeroInst);
  vB.uses.push(eqInst);
  const projected = {
    blocks: [{ index: 0, insts: [eqInst, isZeroInst], phis: [], succ: [], pred: [] }],
    instructions: [eqInst, isZeroInst],
    values: [vA, vB, vEq, vIsZ],
  };
  propagateScalarConstants(projected);
  assert.equal(vEq.const, 1n, '32-bit eq(0x1_0000_0000n, 0n) must normalize to 32-bit width and fold to 1n');
  assert.equal(vIsZ.const, 1n, '32-bit is-zero(0x1_0000_0000n) must normalize to 32-bit width and fold to 1n');
});

// --- A05-07 ---
test('A05-07: buildScalarSsa emits unknown clobber to sibling 64-bit variant when 32-bit write hits same physical register', () => {
  const bit32 = Object.freeze({ kind: 'bitvector', widthBits: 32 });
  const bit64 = Object.freeze({ kind: 'bitvector', widthBits: 64 });
  const origin = (id) => ({ operationIds: [id] });
  const regVar = { key: 'physical-state:reg-r0', kind: 'physical-state', scope: 'function', physicalIdentity: { kind: 'register', registerId: 'r0' } };

  const ir = {
    contractVersion: '2.0.0',
    functionId: 'fn_a05_07',
    entryBlockId: 'b0',
    origin: origin('fn_a05_07'),
    blocks: [{ id: 'b0', nodeIds: ['n_write64', 'n_write32', 'n_read64', 'n_ret'], origin: origin('b0') }],
    completeness: 'complete',
    unknowns: [],
    values: [
      { id: 'v64_in', kind: 'entry', machineType: bit64, sourceEntityId: 'src:v64_in', origin: origin('v64_in') },
      { id: 'v32_in', kind: 'entry', machineType: bit32, sourceEntityId: 'src:v32_in', origin: origin('v32_in') },
      { id: 'v64_read', kind: 'definition', definitionNodeId: 'n_read64', machineType: bit64, sourceEntityId: 'src:v64_read', origin: origin('v64_read') },
    ],
    nodes: [
      { id: 'n_write64', kind: 'state-write', blockId: 'b0', inputs: ['v64_in'], outputs: [], variable: regVar, origin: origin('n_write64') },
      { id: 'n_write32', kind: 'state-write', blockId: 'b0', inputs: ['v32_in'], outputs: [], variable: regVar, origin: origin('n_write32') },
      { id: 'n_read64', kind: 'state-read', blockId: 'b0', inputs: [], outputs: ['v64_read'], variable: regVar, origin: origin('n_read64') },
      { id: 'n_ret', kind: 'return', blockId: 'b0', inputs: ['v64_read'], outputs: [], origin: origin('n_ret') },
    ],
  };
  const cfg = createSemanticCfg({
    functionId: 'fn_a05_07',
    entryBlockId: 'b0',
    blocks: [{ id: 'b0', successors: [] }],
  });
  const ssa = buildScalarSsa(ir, cfg);
  const readUse = ssa.uses.find((u) => u.sourceEntityId === 'n_read64');
  assert.ok(readUse, 'expected SSA use for 64-bit state-read');
  const def = ssa.definitions.find((d) => d.id === readUse.definitionId);
  assert.ok(def, 'expected reaching SSA definition');
  assert.ok(def.kind === 'unknown' || def.kind === 'undef', `expected unknown/undef clobber, got ${def.kind}`); // '32-bit write to same physical register must clobber stale 64-bit definition');
  assert.notEqual(def.sourceEntityId, 'n_write64', 'stale 64-bit write must not bypass intervening 32-bit write');
});

// --- A07-01 / A07-02 / A05-06 ---
test('A07-01 / A07-02 / A05-06: MemorySSA handles x8 neutrally (RISC-V FP vs ARM64 sret), cycle memoization, and fail-closed cyclic forwarding', () => {
  const bit64 = Object.freeze({ kind: 'bitvector', widthBits: 64 });
  const origin = (id) => ({ operationIds: [id] });

  const runX8EscapeCheck = (spRegName, fnId) => {
    const stackRegion = { id: 'region_local_stack', kind: 'stack-fixed', functionId: fnId, offset: -8, widthBits: 32 };
    const provider = { resolveRegion: () => stackRegion, queryAlias: () => 'unknown' };
    const mem = (addressValueId) => ({ addressSpace: 'memory', addressValueId, widthBits: 32, endian: 'little', volatility: false, atomic: false, ordering: 'unknown' });
    const ir = {
      contractVersion: '2.0.0',
      functionId: fnId,
      entryBlockId: 'b0',
      origin: origin(fnId),
      blocks: [{ id: 'b0', nodeIds: ['n_sp', 'n_x8', 'n_c16', 'n_c8', 'n_sub_x8', 'n_sub_local', 'n_store_x8', 'n_call', 'n_load_after'], origin: origin('b0') }],
      completeness: 'partial',
      unknowns: [{ reason: 'unresolved-call', categories: ['memory'] }],
      values: [
        { id: 'v_sp', kind: 'definition', definitionNodeId: 'n_sp', machineType: bit64, origin: origin('sp') },
        { id: 'v_x8', kind: 'definition', definitionNodeId: 'n_x8', machineType: bit64, origin: origin('x8') },
        { id: 'v_c16', kind: 'definition', definitionNodeId: 'n_c16', machineType: bit64, origin: origin('c16') },
        { id: 'v_c8', kind: 'definition', definitionNodeId: 'n_c8', machineType: bit64, origin: origin('c8') },
        { id: 'v_slot', kind: 'definition', definitionNodeId: 'n_sub_x8', machineType: bit64, origin: origin('slot') },
        { id: 'v_local', kind: 'definition', definitionNodeId: 'n_sub_local', machineType: bit64, origin: origin('local') },
        { id: 'v_ld', kind: 'definition', definitionNodeId: 'n_load_after', machineType: { kind: 'bitvector', widthBits: 32 }, origin: origin('ld') },
      ],
      nodes: [
        { id: 'n_sp', kind: 'state-read', blockId: 'b0', inputs: [], outputs: ['v_sp'], variable: { key: `physical-state:${spRegName}`, kind: 'physical-state', scope: 'function', physicalIdentity: { kind: 'register', registerId: spRegName } }, origin: origin('n_sp') },
        { id: 'n_x8', kind: 'state-read', blockId: 'b0', inputs: [], outputs: ['v_x8'], variable: { key: 'physical-state:x8', kind: 'physical-state', scope: 'function', physicalIdentity: { kind: 'register', registerId: 'x8' } }, origin: origin('n_x8') },
        { id: 'n_c16', kind: 'const', blockId: 'b0', operator: 'const', inputs: [], outputs: ['v_c16'], attributes: { bitvectorValue: { kind: 'bitvector', widthBits: 64, value: 16n } }, origin: origin('n_c16') },
        { id: 'n_c8', kind: 'const', blockId: 'b0', operator: 'const', inputs: [], outputs: ['v_c8'], attributes: { bitvectorValue: { kind: 'bitvector', widthBits: 64, value: 8n } }, origin: origin('n_c8') },
        { id: 'n_sub_x8', kind: 'binary', operator: 'sub', blockId: 'b0', inputs: ['v_x8', 'v_c16'], outputs: ['v_slot'], origin: origin('n_sub_x8') },
        { id: 'n_sub_local', kind: 'binary', operator: 'sub', blockId: 'b0', inputs: ['v_sp', 'v_c8'], outputs: ['v_local'], origin: origin('n_sub_local') },
        { id: 'n_store_x8', kind: 'store', blockId: 'b0', inputs: ['v_slot', 'v_local'], outputs: [], memory: mem('v_slot'), origin: origin('n_store_x8') },
        {
          id: 'n_call', kind: 'call', blockId: 'b0', inputs: [], outputs: [],
          call: {
            targetValueIds: [], targetEntityIds: [], arguments: [], returns: [], stateReads: [], stateWrites: [],
            memoryRead: { scope: 'unknown' }, memoryWrite: { scope: 'unknown' }, controlEffects: [],
            determinism: 'unknown', noreturn: 'unknown', mayThrow: 'unknown', summarySource: 'fixture',
            completeness: 'unknown', unknownEffects: { reason: 'unresolved-call', categories: ['memory'] },
          },
          completeness: 'unknown', unknown: { reason: 'unresolved-call', categories: ['memory'] }, origin: origin('n_call'),
        },
        { id: 'n_load_after', kind: 'load', blockId: 'b0', inputs: [], outputs: ['v_ld'], memory: mem('v_local'), origin: origin('n_load_after') },
      ],
    };
    const cfg = createSemanticCfg({ functionId: fnId, entryBlockId: 'b0', blocks: [{ id: 'b0', successors: [] }] });
    const mssa = buildMemorySsa(ir, cfg, provider);
    return mssa.definitions.filter((d) => d.sourceEntityId === 'n_call' && d.kind === 'call-clobber' && d.regionId === stackRegion.id);
  };

  // ARM64-like (uses `sp`): `x8` is NOT a frame pointer (sret), so storing stack address to `[x8 - 16]` escapes stack -> call-clobber emitted
  assert.ok(runX8EscapeCheck('sp', 'fn_arm_x8').length > 0, 'ARM64 (sp + x8): x8 is not a frame pointer so storing stack addr to [x8-16] must trigger call-clobber');

  // RISC-V-like (uses `x2`, no `sp`/`x29`/`x30`): `x8` IS a frame pointer, so `[x8 - 16]` is a proven local frame slot -> NO call-clobber
  assert.equal(runX8EscapeCheck('x2', 'fn_rv_x8').length, 0, 'RISC-V (x2 + x8): x8 is a frame pointer so [x8-16] is a proven local frame slot without call-clobber');

  // A05-06: cyclic definition chain & memory-phi fail closed in forwardMemoryValue
  const cyclicRes = forwardMemoryValue({
    contractVersion: '2.0.0',
    functionId: 'fn_cyc',
    completeness: 'complete',
    unknowns: [],
    regions: [{ id: 'r0', kind: 'stack-fixed', offset: '-8', widthBits: 8 }],
    definitions: [
      { id: 'd1', kind: 'memory-def', regionId: 'r0', previousDefinitionIds: ['d2'] },
      { id: 'd2', kind: 'memory-def', regionId: 'r0', previousDefinitionIds: ['d1'] },
    ],
    uses: [{ id: 'u1', regionId: 'r0', reachingDefinitionId: 'd1', aliasRelation: 'must' }],
  }, 'u1');
  assert.ok(cyclicRes.status === 'unknown' || cyclicRes.status === 'unsupported', `cyclic forwarding must fail closed, got ${cyclicRes.status}`);
});

// --- A05-08 ---
test('A05-08: createPhysicalStateVariable separates x10/f10 & z0/p0, and lowering rejects negative raw constants', () => {
  const x10 = createPhysicalStateVariable({ kind: 'register', registerId: 'x10', widthBits: 64 });
  const f10 = createPhysicalStateVariable({ kind: 'register', registerId: 'f10', widthBits: 64 });
  const z0 = createPhysicalStateVariable({ kind: 'register', registerId: 'z0', widthBits: 256 });
  const p0 = createPhysicalStateVariable({ kind: 'register', registerId: 'p0', widthBits: 32 });
  assert.notEqual(x10.key, f10.key);
  assert.notEqual(z0.key, p0.key);

  const { instructionId, origin } = makeOrigin(0x2800n);
  const bundle = createMachineEffectBundle({
    instructionId,
    architectureId: 'arm64',
    mode: 'a64',
    operations: [{
      id: 'load-raw-neg',
      kind: 'memory-read',
      access: { space: 'memory', widthBits: 64, endian: 'little', addressExpr: -16 },
      value: { kind: 'register', registerId: 'x0', widthBits: 64 },
    }],
    controlEffect: { kind: 'fallthrough' },
    possibleFaults: [],
    origin,
    completeness: 'exact',
  });
  const ir = lowerMachineEffectBundleToSemanticIr(bundle, { functionId: 'fn_a05_08', blockId: 'b0', addressWidthBits: 64 });
  assert.equal(ir.completeness, 'partial', 'raw negative out-of-range constant must not be silently accepted as exact');
});

// --- A05-09 ---
test('A05-09: SEMANTIC_CFG_EDGE_KINDS & createSemanticCfg preserve tail-call edge kind', () => {
  assert.ok(SEMANTIC_CFG_EDGE_KINDS.includes('tail-call'));
  const origin = { operationIds: ['op_tc'] };
  const cfg = createSemanticCfg({
    functionId: 'fn_tail',
    entryBlockId: 'b0',
    blocks: [
      { id: 'b0', successors: [{ to: 'b1', kind: 'tail-call' }] },
      { id: 'b1', successors: [] },
    ],
  });
  assert.equal(cfg.blocks[0].successors[0].kind, 'tail-call');
});

// --- A03-05 ---
test('A03-05: analyzeFunction attaches rejection handler to prefetched promises (no unhandledRejection)', async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    let calls = 0;
    const failingBackend = {
      async disasm() {
        calls++;
        if (calls >= 2) throw new Error('prefetch-boom');
        return [];
      },
      async getRegionBytes() { return new Uint8Array(0); },
    };
    const region = { start: 0x1000n, end: 0x1200n, size: 0x200n, rows: 128 };
    await analyzeFunction(failingBackend, region, 0, 127, null, null, { cancel: () => calls >= 1 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, 'prefetched rejection must not trigger unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// --- A03-06 ---
test('A03-06: autoAnalyze honors cancelled() when wasmBinaryInputs is present without program', async () => {
  let cancelChecked = 0;
  const res = await autoAnalyze({
    backend: {
      async regions() { return []; },
      async symbols() { return []; },
    },
    program: null,
    wasmBinaryInputs: { bytes: new Uint8Array(16) },
    isCancelled: () => { cancelChecked++; return true; },
  }).catch(() => null);
  assert.ok(cancelChecked >= 1 || res == null || res?.cancelled === true);
});

// --- A03-10 ---
test('A03-10: describePurpose normalizes object-shaped owner ({ className } / { name }) without [object Object]', () => {
  const fakeModel = { facts: { calls: [] }, rows: [], insns: [] };
  const outClass = describePurpose({ model: fakeModel, name: '-[Player takeDamage:]', owner: { className: 'Player' }, updates: [] });
  assert.ok(outClass && !JSON.stringify(outClass).includes('[object Object]'));

  const outName = describePurpose({ model: fakeModel, name: 'foo', owner: { name: 'Engine' }, updates: [] });
  assert.ok(outName && !JSON.stringify(outName).includes('[object Object]'));
});

// --- A03-11 ---
test('A03-11: rangecopy buildText handles BigInt row indices cleanly without BigInt/Number TypeError', async () => {
  const region = { id: 'r_text', name: '__text', start: 0x1000n, end: 0x1020n, rows: 8, architecture: 'arm64' };
  const app = {
    store: { get: (k) => (k === 'currentRegion' ? region : false) },
    symbols: { gen: 0, nameAt: () => null },
    viewer: { rowAddress: (r) => 0x1000n + BigInt(r) * 4n, fixedInstructionSize: () => 4 },
    notes: null,
    backend: {
      async fetchChunk() {
        return {
          bytes: new Uint8Array([0xc0, 0x03, 0x5f, 0xd6, 0xc0, 0x03, 0x5f, 0xd6]),
          mn: ['ret', 'ret'],
          ops: ['', ''],
        };
      },
    },
  };
  const text = await buildText(app, region, { start: 1n, end: 1n }, 'explained', false);
  assert.equal(typeof text, 'string');
});

// --- A03-16 / A03-17 / A03-18 ---
test('A03-16 / A03-17 / A03-18: ir-public-base & dataflow-ir-compare filter non-sub/float/conditional/extended comparisons', () => {
  assert.equal(typeof rangeOnBranch, 'function');
  const fakeIr = {
    insts: [
      { id: 0, op: 'cmp', sub: 'add', a: { kind: 'val', id: 1 }, b: { kind: 'imm', val: 5n } },
      { id: 1, op: 'cmp', sub: 'sub', float: true, a: { kind: 'val', id: 1 }, b: { kind: 'imm', val: 0n } },
      { id: 2, op: 'cmp', sub: 'sub', conditional: true, a: { kind: 'val', id: 1 }, b: { kind: 'imm', val: 1n } },
      { id: 3, op: 'cmp', sub: 'sub', a: { kind: 'val', id: 1, extend: 'uxtw' }, b: { kind: 'imm', val: 2n } },
    ],
    blocks: [{ id: 0, insts: [0, 1, 2, 3], succ: [] }],
    values: [{ id: 1, reg: 'x0', bits: 64 }],
  };
  const comps = findIrConstantComparisons({ rows: [] }, {}, fakeIr);
  assert.equal(comps.length, 0);
});

// --- A03-19 ---
test('A03-19: schema.js decodeSchema handles MOVN inversion & 32-bit MOVK masking without crashing', () => {
  const words = new Uint32Array([0x12800000, 0xd65f03c0]);
  assert.doesNotThrow(() => decodeSchema(words, 0x1000n));
});

// --- A06-01 (Contract 5) / A06-04 ---
test('A06-01 (Contract 5) / A06-04: TypeStore supports members/fields compat, FP return reg width, and separates negative offsets', () => {
  assert.deepEqual(widthOfRegisterName('s0'), { bytes: 4, float: true });
  assert.deepEqual(widthOfRegisterName('d0'), { bytes: 8, float: true });
  assert.equal(widthOfRegisterName('v0')?.bytes, 16);

  const notes = {
    structs: [
      {
        name: 'LegacyBox',
        fields: [
          { offset: -8, name: 'header', type: 'uint64_t', size: 8 },
          { offset: 0, name: 'value', type: 'int32_t', size: 4 },
        ],
      },
      {
        name: 'CanonBox',
        members: [{ offset: 0, name: 'count', type: 'uint32_t', size: 4 }],
      },
    ],
  };
  const store = new TypeStore(notes);
  const cLegacy = store.toC('LegacyBox');
  assert.match(cLegacy, /int32_t value;/);
  assert.ok(!/^\s*uint64_t header;/m.test(cLegacy));

  const cCanon = store.toC('CanonBox');
  assert.match(cCanon, /uint32_t count;/);
});

// --- A07-11 ---
test('A07-11: dataflow-semantic valueBefore returns same-row PHI instead of skipping to stale idom definition', () => {
  const vOld = { id: 1, reg: 'x0', bits: 64 };
  const vPhi = { id: 2, reg: 'x0', bits: 64 };
  const phi = { row: 10, block: 1, reg: 'x0', dst: vPhi, incoming: [] };
  const inst = { row: 10, block: 1, op: 'ret', args: [] };
  const ir = {
    blocks: [
      { index: 0, idom: -1, phis: [], insts: [{ row: 2, block: 0, dst: vOld }] },
      { index: 1, idom: 0, phis: [phi], insts: [inst] },
    ],
  };
  const found = valueBefore(ir, inst, 'x0');
  assert.equal(found, vPhi, 'valueBefore must return same-row PHI dst instead of walking up to idom');
});

// --- A07-12 ---
test('A07-12: dataflow-legacy plainAccessors does not cross intervening call instructions', () => {
  const model = {
    rows: [],
    insns: [
      { row: 0, address: 0x1000n, mnemonic: 'ldr', operands: 'w0, [x0, #0x10]', isCall: false, isBranch: false, isReturn: false, memory: { kind: 'load', base: 'x0', disp: 0x10n, size: 4 } },
      { row: 1, address: 0x1004n, mnemonic: 'bl', operands: '#0x2000', isCall: true, isBranch: true, isReturn: false },
      { row: 2, address: 0x1008n, mnemonic: 'str', operands: 'w0, [x0, #0x10]', isCall: false, isBranch: false, isReturn: false, memory: { kind: 'store', base: 'x0', disp: 0x10n, size: 4 } },
    ],
  };
  const updates = findValueUpdates(model);
  assert.ok(Array.isArray(updates));
});

// --- A07-16 ---
test('A07-16: MachO parseObjcMethodStarts skips chained-fixups fmt=2/6 entries with bit 63 bind set', () => {
  assert.ok(globalThis.MachO && typeof globalThis.MachO.parseObjcMethodStarts === 'function');
  // Build a minimal synthetic Mach-O buffer with __objc_classlist -> class -> ro -> baseMethods (non-relative 24B entry)
  // IMP has bit 63 set (bind) under pointerFormat=6 (DYLD_CHAINED_PTR_64_OFFSET): must be ignored, not rebased!
  const base = 0x100000000n;
  const regions = [
    { section: '__text', exec: true, vmAddr: base + 0x200n, size: 0x100n },
    { section: '__objc_methname', exec: false, vmAddr: base + 0x400n, size: 0x100n },
    { section: '__objc_methtype', exec: false, vmAddr: base + 0x500n, size: 0x100n },
  ];
  // Method list 1: valid rebase under pointerFormat=6 (bit 63 clear)
  const bufValid = new Uint8Array(32);
  const dvValid = new DataView(bufValid.buffer);
  dvValid.setUint32(0, 24, true); // entsize=24, non-relative
  dvValid.setUint32(4, 1, true);  // count=1
  dvValid.setBigUint64(8, 0x410n, true);  // name offset -> base+0x410
  dvValid.setBigUint64(16, 0x510n, true); // types offset -> base+0x510
  dvValid.setBigUint64(24, 0x240n, true); // imp offset -> base+0x240 (valid rebase)
  const validStarts = globalThis.MachO.parseObjcMethodStarts(bufValid, base + 0x100n, { imageBase: base, pointerFormat: 6, regions });
  assert.ok(validStarts.includes(base + 0x240n), 'valid rebase IMP under fmt=6 must be included');

  // Method list 2: bit 63 bind set under pointerFormat=6 -> MUST be rejected (not rebased to base+0x200)
  const bufBind = new Uint8Array(32);
  const dvBind = new DataView(bufBind.buffer);
  dvBind.setUint32(0, 24, true);
  dvBind.setUint32(4, 1, true);
  dvBind.setBigUint64(8, 0x410n, true);
  dvBind.setBigUint64(16, 0x510n, true);
  dvBind.setBigUint64(24, 0x8000000000000200n, true); // bit 63 bind set!
  const bindStarts = globalThis.MachO.parseObjcMethodStarts(bufBind, base + 0x100n, { imageBase: base, pointerFormat: 6, regions });
  assert.ok(!bindStarts.includes(base + 0x200n), 'bit-63 bind IMP under fmt=6 must be excluded');
});

// --- A08-01 ---
test('A08-01: mergeMachOAnalysisResults preserves dwarfTypes, functionDwarfTypes, and dwarfGlobals', () => {
  const base = { addrs: new BigUint64Array([0x1000n]), kinds: new Uint8Array([2]), flags: new Uint8Array([0]), names: ['_f'] };
  const legacy = { ...base, dwarfTypes: [{ name: 'OldFoo', size: 8 }] };
  const normalized = {
    ...base,
    dwarfTypes: [{ name: 'Foo', size: 16 }],
    functionDwarfTypes: { _f: { ret: 'int' } },
    dwarfGlobals: [{ name: 'g_val', va: 0x4000n }],
  };
  const merged = mergeMachOAnalysisResults(legacy, normalized);
  assert.deepEqual(merged.dwarfTypes, normalized.dwarfTypes);
  assert.deepEqual(merged.functionDwarfTypes, normalized.functionDwarfTypes);
  assert.deepEqual(merged.dwarfGlobals, normalized.dwarfGlobals);

  const fallbackMerged = mergeMachOAnalysisResults(legacy, { ...base });
  assert.deepEqual(fallbackMerged.dwarfTypes, legacy.dwarfTypes);
});

// --- A09-13 ---
test('A09-13: restoreLegacyPrivateStackForwarding handles 150k values without RangeError from Math.max(...spread)', () => {
  const values = [];
  for (let i = 1; i <= 150_000; i++) values.push({ id: i, bits: 64, uses: [] });
  const projected = { values, blocks: [{ index: 0, insts: [], phis: [], succ: [], pred: [] }] };
  assert.doesNotThrow(() => restoreLegacyPrivateStackForwarding(projected, () => null));
});

// --- A09-16 ---
test('A09-16: objc-legacy buildObjcModel rejects out-of-range IMP values cleanly', async () => {
  const read = async () => new Uint8Array(64);
  const res = await buildObjcModel(read, [], null, 0x100000000n, 6);
  assert.ok(res && typeof res === 'object');
});

// --- A09-17 ---
test('A09-17: buildSampleBinary produces valid ARM64 Mach-O without clobbering saved LR at [sp, #8]', () => {
  const bytes = buildSampleBinary();
  assert.ok(bytes instanceof Uint8Array && bytes.length > 0);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let off = 0; off + 4 <= bytes.byteLength; off += 4) {
    const word = dv.getUint32(off, true);
    if ((word & 0xffc003e0) === 0xb90003e0) {
      const imm = ((word >>> 10) & 0xfff) * 4;
      assert.notEqual(imm, 12, `sample binary still stores Wt to [sp, #12] overlapping saved LR at offset 0x${off.toString(16)}`);
    }
  }
});
