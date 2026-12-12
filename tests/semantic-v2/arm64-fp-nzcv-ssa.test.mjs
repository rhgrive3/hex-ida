import test from 'node:test';
import assert from 'node:assert/strict';

import { parseOperands } from '../../js/arm64.js';
import { ARM64_ARCHITECTURE } from '../../js/targets/architecture/index.js';
import { liftArm64MachineEffects } from '../../js/targets/architecture/arm64/effects/index.js';
import { buildSemanticV2CompatibilityPipeline } from '../../js/semantics/compat/index.js';
import { getDefinitionForUse } from '../../js/semantics/ssa/queries.js';

function buildPipeline(blocks) {
  return buildSemanticV2CompatibilityPipeline({
    architecturePlugin: ARM64_ARCHITECTURE,
    decoderSemanticVersion: 'test-arm64-fp-nzcv-ssa',
    binaryId: 'bin_arm64_fp_nzcv_ssa',
    sliceId: 'slice_arm64_fp_nzcv_ssa',
    addressWidthBits: 64,
    entryBlockKey: blocks[0].key,
    blocks: blocks.map((block) => ({
      key: block.key,
      startAddress: block.startAddress,
      successors: block.successors ?? [],
      instructions: block.instructions.map((insn) => ({
        decoded: {
          address: insn.address,
          mnemonic: insn.mnemonic,
          operands: insn.operands,
          opStr: insn.operands,
          ops: parseOperands(insn.operands),
          mode: 'a64',
          ...(insn.branchTarget != null ? { branchTarget: insn.branchTarget } : {}),
        },
      })),
    })),
  });
}

function instructionIdAtIndex(pipeline, index) {
  const bundle = pipeline.machineEffects?.[index];
  assert.ok(bundle?.instructionId, `expected machineEffects bundle at index ${index}`);
  return bundle.instructionId;
}

function flagReadNodesForInstruction(pipeline, instructionId) {
  return pipeline.semanticIr.nodes.filter((node) =>
    node.kind === 'state-read'
    && node.variable?.physicalIdentity?.kind === 'flag'
    && node.origin?.instructionIds?.includes(instructionId)
  );
}

function flagWriteNodesForInstruction(pipeline, instructionId) {
  return pipeline.semanticIr.nodes.filter((node) =>
    node.kind === 'state-write'
    && node.variable?.physicalIdentity?.kind === 'flag'
    && node.origin?.instructionIds?.includes(instructionId)
  );
}

function reachingFlagDefinitionInstructionIds(pipeline, consumerInstructionId, flagId) {
  const readNodes = flagReadNodesForInstruction(pipeline, consumerInstructionId)
    .filter((node) => node.variable.physicalIdentity.flagId === flagId);
  assert.ok(readNodes.length > 0, `expected flag-read of ${flagId} on ${consumerInstructionId}`);
  const defInstructionIds = new Set();
  for (const readNode of readNodes) {
    const uses = pipeline.ssa.uses.filter((use) =>
      use.sourceEntityId === readNode.id
      && use.proof?.variableIdentity?.key === readNode.variable.key
    );
    assert.ok(uses.length > 0, `expected SSA use for ${flagId} on node ${readNode.id}`);
    for (const use of uses) {
      const def = getDefinitionForUse(pipeline.ssa, use);
      assert.ok(def, `expected reaching SSA definition for ${flagId} use ${use.useId}`);
      assert.equal(def.variableKey, readNode.variable.key, `SSA definition variableKey must match ${flagId}`);
      for (const id of def.origin?.instructionIds ?? []) {
        defInstructionIds.add(id);
      }
    }
  }
  return [...defInstructionIds];
}

test('cmp x0, x1; fcmp d0, d1; b.lt target: b.lt references fcmp NZCV.N/V, not cmp', () => {
  const pipeline = buildPipeline([
    {
      key: 'entry',
      startAddress: 0x1000n,
      successors: ['taken', 'fallthrough'],
      instructions: [
        { address: 0x1000n, mnemonic: 'cmp', operands: 'x0, x1' },
        { address: 0x1004n, mnemonic: 'fcmp', operands: 'd0, d1' },
        { address: 0x1008n, mnemonic: 'b.lt', operands: '#0x1010', branchTarget: 0x1010n },
      ],
    },
    {
      key: 'fallthrough',
      startAddress: 0x100cn,
      successors: [],
      instructions: [{ address: 0x100cn, mnemonic: 'ret', operands: '' }],
    },
    {
      key: 'taken',
      startAddress: 0x1010n,
      successors: [],
      instructions: [{ address: 0x1010n, mnemonic: 'ret', operands: '' }],
    },
  ]);

  const cmpId = instructionIdAtIndex(pipeline, 0);
  const fcmpId = instructionIdAtIndex(pipeline, 1);
  const bltId = instructionIdAtIndex(pipeline, 2);

  assert.deepEqual(
    flagWriteNodesForInstruction(pipeline, fcmpId).map((n) => n.variable.physicalIdentity.flagId).sort(),
    ['NZCV.C', 'NZCV.N', 'NZCV.V', 'NZCV.Z'],
    'fcmp must write canonical NZCV.N/Z/C/V flags',
  );

  for (const flagId of ['NZCV.N', 'NZCV.V']) {
    const defs = reachingFlagDefinitionInstructionIds(pipeline, bltId, flagId);
    assert.ok(defs.includes(fcmpId), `b.lt ${flagId} must reach fcmp`);
    assert.equal(defs.includes(cmpId), false, `b.lt ${flagId} must not reach killed cmp`);
  }
});

test('cmp x0, x1; fcsel d0, d1, d2, eq: fcsel references cmp NZCV.Z in SSA', () => {
  const pipeline = buildPipeline([
    {
      key: 'entry',
      startAddress: 0x1000n,
      successors: [],
      instructions: [
        { address: 0x1000n, mnemonic: 'cmp', operands: 'x0, x1' },
        { address: 0x1004n, mnemonic: 'fcsel', operands: 'd0, d1, d2, eq' },
      ],
    },
  ]);

  const cmpId = instructionIdAtIndex(pipeline, 0);
  const fcselId = instructionIdAtIndex(pipeline, 1);

  assert.deepEqual(
    flagReadNodesForInstruction(pipeline, fcselId).map((n) => n.variable.physicalIdentity.flagId).sort(),
    ['NZCV.C', 'NZCV.N', 'NZCV.V', 'NZCV.Z'],
    'fcsel must read canonical NZCV.N/Z/C/V flags',
  );

  const zDefs = reachingFlagDefinitionInstructionIds(pipeline, fcselId, 'NZCV.Z');
  assert.deepEqual(zDefs, [cmpId], 'fcsel NZCV.Z must reach preceding cmp');
});

test('fcmp d0, d1; csel x0, x1, x2, gt: csel references fcmp NZCV.Z/N/V in SSA', () => {
  const pipeline = buildPipeline([
    {
      key: 'entry',
      startAddress: 0x1000n,
      successors: [],
      instructions: [
        { address: 0x1000n, mnemonic: 'fcmp', operands: 'd0, d1' },
        { address: 0x1004n, mnemonic: 'csel', operands: 'x0, x1, x2, gt' },
      ],
    },
  ]);

  const fcmpId = instructionIdAtIndex(pipeline, 0);
  const cselId = instructionIdAtIndex(pipeline, 1);

  for (const flagId of ['NZCV.Z', 'NZCV.N', 'NZCV.V']) {
    const defs = reachingFlagDefinitionInstructionIds(pipeline, cselId, flagId);
    assert.deepEqual(defs, [fcmpId], `csel ${flagId} must reach preceding fcmp`);
  }
});

test('fccmp d0, d1, #4, ne: reads preceding NZCV flags and updates NZCV.N/Z/C/V with fallback bits', () => {
  const pipeline = buildPipeline([
    {
      key: 'entry',
      startAddress: 0x1000n,
      successors: ['taken', 'fallthrough'],
      instructions: [
        { address: 0x1000n, mnemonic: 'cmp', operands: 'x0, x1' },
        { address: 0x1004n, mnemonic: 'fccmp', operands: 'd0, d1, #4, ne' },
        { address: 0x1008n, mnemonic: 'b.eq', operands: '#0x1010', branchTarget: 0x1010n },
      ],
    },
    {
      key: 'fallthrough',
      startAddress: 0x100cn,
      successors: [],
      instructions: [{ address: 0x100cn, mnemonic: 'ret', operands: '' }],
    },
    {
      key: 'taken',
      startAddress: 0x1010n,
      successors: [],
      instructions: [{ address: 0x1010n, mnemonic: 'ret', operands: '' }],
    },
  ]);

  const cmpId = instructionIdAtIndex(pipeline, 0);
  const fccmpId = instructionIdAtIndex(pipeline, 1);
  const beqId = instructionIdAtIndex(pipeline, 2);

  assert.deepEqual(
    flagReadNodesForInstruction(pipeline, fccmpId).map((n) => n.variable.physicalIdentity.flagId).sort(),
    ['NZCV.C', 'NZCV.N', 'NZCV.V', 'NZCV.Z'],
  );
  assert.deepEqual(
    flagWriteNodesForInstruction(pipeline, fccmpId).map((n) => n.variable.physicalIdentity.flagId).sort(),
    ['NZCV.C', 'NZCV.N', 'NZCV.V', 'NZCV.Z'],
  );

  for (const flagId of ['NZCV.N', 'NZCV.Z', 'NZCV.C', 'NZCV.V']) {
    assert.deepEqual(
      reachingFlagDefinitionInstructionIds(pipeline, fccmpId, flagId),
      [cmpId],
      `fccmp read of ${flagId} must reach preceding cmp`,
    );
  }
  assert.deepEqual(
    reachingFlagDefinitionInstructionIds(pipeline, beqId, 'NZCV.Z'),
    [fccmpId],
    'b.eq NZCV.Z must reach fccmp output',
  );

  const lifted = liftArm64MachineEffects({
    instructionId: 'test:fccmp:imm4',
    mnemonic: 'fccmp',
    operands: 'd0, d1, #4, ne',
    ops: parseOperands('d0, d1, #4, ne'),
    mode: 'a64',
  });
  const selects = lifted.operations.filter((op) => op.kind === 'value' && op.opcode === 'select');
  assert.equal(selects.length, 4);
  const byFlag = Object.fromEntries(selects.map((op) => [op.metadata.flag, op.inputs[2].value]));
  assert.deepEqual(byFlag, { N: '0', Z: '1', C: '0', V: '0' }, '#4 = 0b0100 -> N=0, Z=1, C=0, V=0');
});

test('mrs x0, nzcv / msr nzcv, x0 connect SSA reaching definitions with cmp, fcmp, and b.eq', () => {
  // 1. cmp -> mrs x0, nzcv
  {
    const pipeline = buildPipeline([
      {
        key: 'entry',
        startAddress: 0x1000n,
        successors: [],
        instructions: [
          { address: 0x1000n, mnemonic: 'cmp', operands: 'x1, x2' },
          { address: 0x1004n, mnemonic: 'mrs', operands: 'x0, nzcv' },
        ],
      },
    ]);
    const cmpId = instructionIdAtIndex(pipeline, 0);
    const mrsId = instructionIdAtIndex(pipeline, 1);
    for (const flagId of ['NZCV.N', 'NZCV.Z', 'NZCV.C', 'NZCV.V']) {
      assert.deepEqual(
        reachingFlagDefinitionInstructionIds(pipeline, mrsId, flagId),
        [cmpId],
        `mrs nzcv ${flagId} must reach preceding cmp`,
      );
    }
  }

  // 2. fcmp -> mrs x0, nzcv
  {
    const pipeline = buildPipeline([
      {
        key: 'entry',
        startAddress: 0x1000n,
        successors: [],
        instructions: [
          { address: 0x1000n, mnemonic: 'fcmp', operands: 'd0, d1' },
          { address: 0x1004n, mnemonic: 'mrs', operands: 'x0, nzcv' },
        ],
      },
    ]);
    const fcmpId = instructionIdAtIndex(pipeline, 0);
    const mrsId = instructionIdAtIndex(pipeline, 1);
    for (const flagId of ['NZCV.N', 'NZCV.Z', 'NZCV.C', 'NZCV.V']) {
      assert.deepEqual(
        reachingFlagDefinitionInstructionIds(pipeline, mrsId, flagId),
        [fcmpId],
        `mrs nzcv ${flagId} must reach preceding fcmp`,
      );
    }
  }

  // 3. cmp -> msr nzcv, x0 -> b.eq target
  {
    const pipeline = buildPipeline([
      {
        key: 'entry',
        startAddress: 0x1000n,
        successors: ['taken', 'fallthrough'],
        instructions: [
          { address: 0x1000n, mnemonic: 'cmp', operands: 'x1, x2' },
          { address: 0x1004n, mnemonic: 'msr', operands: 'nzcv, x0' },
          { address: 0x1008n, mnemonic: 'b.eq', operands: '#0x1010', branchTarget: 0x1010n },
        ],
      },
      {
        key: 'fallthrough',
        startAddress: 0x100cn,
        successors: [],
        instructions: [{ address: 0x100cn, mnemonic: 'ret', operands: '' }],
      },
      {
        key: 'taken',
        startAddress: 0x1010n,
        successors: [],
        instructions: [{ address: 0x1010n, mnemonic: 'ret', operands: '' }],
      },
    ]);
    const cmpId = instructionIdAtIndex(pipeline, 0);
    const msrId = instructionIdAtIndex(pipeline, 1);
    const beqId = instructionIdAtIndex(pipeline, 2);
    const defs = reachingFlagDefinitionInstructionIds(pipeline, beqId, 'NZCV.Z');
    assert.deepEqual(defs, [msrId], 'b.eq NZCV.Z must reach msr nzcv');
    assert.equal(defs.includes(cmpId), false, 'msr nzcv must kill preceding cmp NZCV.Z');
  }
});

test('fcmp / fcmpe metadata documents IEEE-754 / ARM64 FP comparison rules and quiet NaN signaling', () => {
  const fcmp = liftArm64MachineEffects({
    instructionId: 'test:fcmp:rules',
    mnemonic: 'fcmp',
    operands: 'd0, d1',
    ops: parseOperands('d0, d1'),
    mode: 'a64',
  });
  const fcmpe = liftArm64MachineEffects({
    instructionId: 'test:fcmpe:rules',
    mnemonic: 'fcmpe',
    operands: 'd0, d1',
    ops: parseOperands('d0, d1'),
    mode: 'a64',
  });

  const fcmpRules = fcmp.operations.find((op) => op.kind === 'intrinsic')?.metadata?.fpComparisonRules;
  const fcmpeRules = fcmpe.operations.find((op) => op.kind === 'intrinsic')?.metadata?.fpComparisonRules;
  assert.ok(fcmpRules && fcmpeRules);
  assert.deepEqual(fcmpRules.outcomes.unorderedNaN, { N: 0, Z: 0, C: 1, V: 1 });
  assert.deepEqual(fcmpRules.outcomes.equal, { N: 0, Z: 1, C: 1, V: 0 });
  assert.deepEqual(fcmpRules.outcomes.lessThan, { N: 1, Z: 0, C: 0, V: 0 });
  assert.deepEqual(fcmpRules.outcomes.greaterThan, { N: 0, Z: 0, C: 1, V: 0 });
  assert.equal(fcmpRules.signedZeroEquality.positiveZeroEqualsNegativeZero, true);
  assert.deepEqual(fcmpRules.signedZeroEquality.nzcv, { N: 0, Z: 1, C: 1, V: 0 });
  assert.deepEqual(fcmpRules.infinityComparison.posInfEqPosInf, { N: 0, Z: 1, C: 1, V: 0 });
  assert.deepEqual(fcmpRules.infinityComparison.negInfLtFiniteAndPosInf, { N: 1, Z: 0, C: 0, V: 0 });
  assert.equal(fcmpRules.quietNaNInvalidOperationException, false);
  assert.equal(fcmpeRules.quietNaNInvalidOperationException, true);
  assert.equal(fcmpeRules.signalingNaNInvalidOperationException, true);
});
