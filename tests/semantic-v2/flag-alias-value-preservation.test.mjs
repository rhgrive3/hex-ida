import assert from 'node:assert/strict';
import test from 'node:test';

import { parseOperands } from '../../js/arm64.js';
import { createOriginSet, mergeOriginSets } from '../../js/core/identity/origin.js';
import { createSemanticCfg } from '../../js/semantics/cfg/index.js';
import { buildSemanticV2CompatibilityPipeline } from '../../js/semantics/compat/index.js';
import {
  createSemanticIrFunction,
  lowerMachineEffectBundleToSemanticIrFragment,
} from '../../js/semantics/ir/index.js';
import { createPhysicalStateVariable, createPhysicalStateVariableFromId } from '../../js/semantics/ir/normalize-effects.js';
import { buildSemanticSsa } from '../../js/semantics/ssa/build.js';
import { getDefinitionForUse } from '../../js/semantics/ssa/queries.js';
import { validateSemanticSsa } from '../../js/semantics/ssa/validate.js';
import { ARM64_ARCHITECTURE } from '../../js/targets/architecture/index.js';
import { dispatchX86MachineEffects } from '../../js/targets/architecture/x86_64/effects/index.js';
import { createCapstoneX86Session } from '../phase5/helpers/capstone-session.mjs';

function decodeX86Sequence(session, steps, baseAddress = 0x401000n) {
  let address = baseAddress;
  const decoded = [];
  for (const [label, bytes] of steps) {
    const rows = session.decode(Uint8Array.from(bytes), address);
    assert.equal(rows.length, 1, `expected single decoded instruction for ${label}`);
    const row = rows[0];
    assert.equal(row.length, bytes.length, `expected full byte consumption for ${label}`);
    decoded.push({ label, instruction: row, address });
    address += BigInt(row.length);
  }
  return decoded;
}

function buildX86SsaForSequence(session, functionId, steps) {
  const decoded = decodeX86Sequence(session, steps);
  const blockId = 'bb_entry';
  const targetBlockId = 'bb_target';
  const fallthroughBlockId = 'bb_fallthrough';
  const nodes = [];
  const values = [];
  const nodeIds = [];
  const unknowns = [];
  const extraBlocks = new Map();
  const instructionOriginIds = [];
  const bundlesByLabel = new Map();
  const nodesByLabel = new Map();
  let hasConditionalBranch = false;

  for (let index = 0; index < decoded.length; index += 1) {
    const { label, instruction } = decoded[index];
    const instructionId = `${functionId}:i${index}:${label}`;
    const { ownerId, result: bundle } = dispatchX86MachineEffects({
      ...instruction,
      instructionId,
    });
    assert.ok(bundle, `expected MachineEffects bundle for ${label}`);
    assert.notEqual(
      bundle.completeness,
      'partial',
      `expected non-partial MachineEffects for ${label} (owner=${ownerId}, reason=${bundle.unknownEffects?.reason})`,
    );
    bundlesByLabel.set(label, { ownerId, bundle, instructionId });
    instructionOriginIds.push(instructionId);

    const controlTargets = [];
    if (bundle.controlEffect?.kind === 'conditional-branch') {
      hasConditionalBranch = true;
      if (bundle.controlEffect.target != null) {
        controlTargets.push({ target: bundle.controlEffect.target, role: 'branch-0', blockId: targetBlockId });
      }
      if (bundle.controlEffect.fallthrough != null) {
        controlTargets.push({ target: bundle.controlEffect.fallthrough, role: 'fallthrough', blockId: fallthroughBlockId });
      }
    }

    const fragment = lowerMachineEffectBundleToSemanticIrFragment(bundle, {
      functionId,
      blockId,
      entryBlockId: blockId,
      addressWidthBits: 64,
      controlTargets,
    });

    nodesByLabel.set(label, fragment.nodes);
    values.push(...fragment.values);
    nodes.push(...fragment.nodes);
    for (const block of fragment.blocks) {
      if (block.id === blockId) {
        nodeIds.push(...block.nodeIds);
      } else if (!extraBlocks.has(block.id)) {
        extraBlocks.set(block.id, block);
      }
    }
    unknowns.push(...fragment.unknowns);
  }

  const origin = mergeOriginSets(
    createOriginSet({ instructionIds: instructionOriginIds }),
    ...nodes.map((node) => node.origin),
  );

  const blocks = [
    { id: blockId, nodeIds, origin },
    ...[...extraBlocks.values()],
  ];

  const ir = createSemanticIrFunction({
    functionId,
    entryBlockId: blockId,
    blocks,
    values,
    nodes,
    completeness: unknowns.length ? 'partial' : 'complete',
    unknowns,
    origin,
  });

  const cfgBlocks = hasConditionalBranch
    ? [
        {
          id: blockId,
          successors: [
            { to: targetBlockId, kind: 'conditional-true' },
            { to: fallthroughBlockId, kind: 'conditional-false' },
          ],
        },
        { id: targetBlockId, successors: [] },
        { id: fallthroughBlockId, successors: [] },
      ]
    : [{ id: blockId, successors: [] }];

  const cfg = createSemanticCfg({
    functionId,
    entryBlockId: blockId,
    blocks: cfgBlocks,
  });

  const ssa = buildSemanticSsa(ir, cfg);
  validateSemanticSsa(ssa, ir, cfg);
  return { ir, cfg, ssa, bundlesByLabel, nodesByLabel };
}

function buildArm64Pipeline(blocks) {
  const pipeline = buildSemanticV2CompatibilityPipeline({
    architecturePlugin: ARM64_ARCHITECTURE,
    decoderSemanticVersion: 'test-flag-alias-value-preservation',
    binaryId: 'bin_flag_alias_value_preservation',
    sliceId: 'slice_flag_alias_value_preservation',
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
  validateSemanticSsa(pipeline.ssa, pipeline.semanticIr, pipeline.cfg);
  return pipeline;
}

function evaluateIrValue(ir, valueId, concreteEnv, memo = new Map()) {
  if (concreteEnv.has(valueId)) return concreteEnv.get(valueId);
  if (memo.has(valueId)) return memo.get(valueId);

  const producer = ir.nodes.find((node) => node.outputs?.includes(valueId));
  assert.ok(producer, `expected IR producer node for semantic value ${valueId}`);

  let result;
  if (producer.kind === 'extract') {
    const meta = producer.attributes?.machineEffects?.operationMetadata ?? {};
    const lsb = BigInt(meta.lsb ?? 0);
    const widthBits = BigInt(meta.widthBits ?? 1);
    const mask = (1n << widthBits) - 1n;
    const base = evaluateIrValue(ir, producer.inputs[0], concreteEnv, memo);
    result = (base >> lsb) & mask;
  } else if (producer.kind === 'intrinsic' && producer.operator === 'extract-bit') {
    const meta = producer.attributes?.machineEffects?.operationMetadata ?? {};
    assert.equal(typeof meta.bit, 'number', `extract-bit node ${producer.id} must specify numeric bit index`);
    const base = evaluateIrValue(ir, producer.inputs[0], concreteEnv, memo);
    result = (base >> BigInt(meta.bit)) & 1n;
  } else if (producer.kind === 'intrinsic' && producer.operator === 'arm64.pack-nzcv') {
    const meta = producer.attributes?.machineEffects?.operationMetadata ?? {};
    const bitPositions = meta.bitPositions ?? { N: 31, Z: 30, C: 29, V: 28 };
    const flagOrder = ['N', 'Z', 'C', 'V'];
    assert.equal(producer.inputs.length, 4, 'arm64.pack-nzcv must consume 4 NZCV flag inputs');
    let packed = 0n;
    for (let i = 0; i < flagOrder.length; i += 1) {
      const bitVal = evaluateIrValue(ir, producer.inputs[i], concreteEnv, memo) & 1n;
      packed |= bitVal << BigInt(bitPositions[flagOrder[i]]);
    }
    result = packed;
  } else {
    assert.fail(`unsupported IR producer for concrete evaluation: kind=${producer.kind}, operator=${producer.operator}`);
  }

  memo.set(valueId, result);
  return result;
}

function reachingFlagDefFromX86(result, consumerLabel, flagId) {
  const consumerNodes = result.nodesByLabel.get(consumerLabel) ?? [];
  const readNode = consumerNodes.find(
    (node) => node.kind === 'state-read'
      && node.variable?.physicalIdentity?.kind === 'flag'
      && node.variable?.physicalIdentity?.flagId === flagId,
  );
  assert.ok(readNode, `expected ${consumerLabel} to emit state-read for ${flagId}`);

  const use = result.ssa.uses.find(
    (entry) => entry.sourceEntityId === readNode.id
      && entry.proof?.variableIdentity?.physicalIdentity?.kind === 'flag'
      && entry.proof?.variableIdentity?.physicalIdentity?.flagId === flagId,
  );
  assert.ok(use, `expected SSA use for ${consumerLabel} reading ${flagId}`);

  const def = getDefinitionForUse(result.ssa, use);
  assert.ok(def, `expected reaching SSA definition for ${consumerLabel} reading ${flagId}`);
  return { readNode, use, def };
}

function reachingFlagDefFromArm64(pipeline, consumerInstructionId, flagId) {
  const readNode = pipeline.semanticIr.nodes.find(
    (node) => node.kind === 'state-read'
      && node.variable?.physicalIdentity?.kind === 'flag'
      && node.variable?.physicalIdentity?.flagId === flagId
      && node.origin?.instructionIds?.includes(consumerInstructionId),
  );
  assert.ok(readNode, `expected state-read for ${flagId} on ${consumerInstructionId}`);

  const use = pipeline.ssa.uses.find(
    (entry) => entry.sourceEntityId === readNode.id
      && entry.proof?.variableIdentity?.key === readNode.variable.key,
  );
  assert.ok(use, `expected SSA use for ${flagId} on ${readNode.id}`);

  const def = getDefinitionForUse(pipeline.ssa, use);
  assert.ok(def, `expected reaching SSA definition for ${flagId} use ${use.useId}`);
  return { readNode, use, def };
}

test('Scenario 1 (x86-64 POPFQ -> je / adc): preserves exact extract definitions and evaluates concrete RFLAGS bits', async () => {
  const session = await createCapstoneX86Session();
  try {
    const jeResult = buildX86SsaForSequence(session, 'fn_popfq_value_je', [
      ['cmp', [0x48, 0x39, 0xd8]], // cmp rax, rbx
      ['popfq', [0x9d]],           // popfq
      ['je', [0x74, 0x10]],        // je +0x10
    ]);

    const popfqNodes = jeResult.nodesByLabel.get('popfq');
    const popfqNodeIds = new Set(popfqNodes.map((node) => node.id));
    const popfqRflagsWrite = popfqNodes.find(
      (node) => node.kind === 'state-write'
        && node.variable?.physicalIdentity?.kind === 'register'
        && node.variable?.physicalIdentity?.registerId === 'rflags',
    );
    assert.ok(popfqRflagsWrite, 'popfq must emit state-write for rflags');
    const nextRflagsValueId = popfqRflagsWrite.inputs[0];
    assert.ok(nextRflagsValueId, 'popfq rflags state-write must have nextRflags input');

    // Verify popfq emits NO redundant unknown SSA definitions for its explicitly defined flags or rflags.
    const popfqVarDefs = jeResult.ssa.definitions.filter(
      (def) => popfqNodeIds.has(def.sourceEntityId) && def.variableKey != null,
    );
    const popfqUnknownDefs = popfqVarDefs.filter((def) => def.kind === 'unknown');
    assert.deepEqual(
      popfqUnknownDefs,
      [],
      'popfq must not emit redundant unknown alias definitions for explicitly defined rflags or child flags',
    );

    const expectedFlags = [
      ['RFLAGS.CF', 0],
      ['RFLAGS.PF', 2],
      ['RFLAGS.AF', 4],
      ['RFLAGS.ZF', 6],
      ['RFLAGS.SF', 7],
      ['RFLAGS.DF', 10],
      ['RFLAGS.OF', 11],
    ];

    const flagDefsByName = new Map();
    for (const [flagId, expectedLsb] of expectedFlags) {
      const writeNode = popfqNodes.find(
        (node) => node.kind === 'state-write'
          && node.variable?.physicalIdentity?.kind === 'flag'
          && node.variable?.physicalIdentity?.flagId === flagId,
      );
      assert.ok(writeNode, `popfq must emit explicit state-write for ${flagId}`);

      const ssaDefs = popfqVarDefs.filter(
        (def) => def.proof?.variableIdentity?.physicalIdentity?.kind === 'flag'
          && def.proof?.variableIdentity?.physicalIdentity?.flagId === flagId,
      );
      assert.equal(ssaDefs.length, 1, `popfq must have exactly one SSA definition for ${flagId}`);
      const [ssaDef] = ssaDefs;
      assert.equal(ssaDef.kind, 'definition', `popfq ${flagId} SSA definition must have kind === 'definition'`);
      assert.equal(ssaDef.sourceEntityId, writeNode.id);

      const ssvId = ssaDef.proof?.sourceSemanticValueId;
      assert.ok(ssvId, `popfq ${flagId} SSA definition must reference sourceSemanticValueId`);
      const extractNode = jeResult.ir.nodes.find((node) => node.outputs?.includes(ssvId));
      assert.ok(extractNode, `expected IR producer for ${flagId} sourceSemanticValueId`);
      assert.equal(extractNode.kind, 'extract', `${flagId} must be produced by extract node`);
      assert.equal(extractNode.inputs[0], nextRflagsValueId, `${flagId} extract must consume nextRflags`);
      assert.equal(
        extractNode.attributes?.machineEffects?.operationMetadata?.lsb,
        expectedLsb,
        `${flagId} extract lsb must match architectural bit ${expectedLsb}`,
      );
      flagDefsByName.set(flagId, ssaDef);
    }

    // Concrete bit-level evaluation across two complementary RFLAGS bit patterns.
    const testVectors = [
      {
        nextRflags: 0x0000000000000845n,
        expected: {
          'RFLAGS.CF': 1n,
          'RFLAGS.PF': 1n,
          'RFLAGS.AF': 0n,
          'RFLAGS.ZF': 1n,
          'RFLAGS.SF': 0n,
          'RFLAGS.DF': 0n,
          'RFLAGS.OF': 1n,
        },
      },
      {
        nextRflags: 0x0000000000000490n,
        expected: {
          'RFLAGS.CF': 0n,
          'RFLAGS.PF': 0n,
          'RFLAGS.AF': 1n,
          'RFLAGS.ZF': 0n,
          'RFLAGS.SF': 1n,
          'RFLAGS.DF': 1n,
          'RFLAGS.OF': 0n,
        },
      },
    ];

    for (const { nextRflags, expected } of testVectors) {
      const env = new Map([[nextRflagsValueId, nextRflags]]);
      for (const [flagId] of expectedFlags) {
        const ssaDef = flagDefsByName.get(flagId);
        const actualBit = evaluateIrValue(jeResult.ir, ssaDef.proof.sourceSemanticValueId, env);
        assert.equal(
          actualBit,
          expected[flagId],
          `concrete evaluation mismatch for ${flagId} with nextRflags=0x${nextRflags.toString(16)}`,
        );
      }
    }

    // Downstream je (RFLAGS.ZF) reaches popfq's exact definition (not unknown, not cmp).
    const { def: jeDef } = reachingFlagDefFromX86(jeResult, 'je', 'RFLAGS.ZF');
    assert.equal(jeDef.kind, 'definition', 'je RFLAGS.ZF reaching def must be kind === "definition"');
    assert.equal(jeDef.valueId, flagDefsByName.get('RFLAGS.ZF').valueId);

    // Downstream adc (RFLAGS.CF) reaches popfq's exact definition (not unknown, not cmp).
    const adcResult = buildX86SsaForSequence(session, 'fn_popfq_value_adc', [
      ['cmp', [0x48, 0x39, 0xd8]], // cmp rax, rbx
      ['popfq', [0x9d]],           // popfq
      ['adc', [0x48, 0x11, 0xd1]], // adc rcx, rdx
    ]);
    const adcPopfqNodeIds = new Set(adcResult.nodesByLabel.get('popfq').map((node) => node.id));
    const { def: adcDef } = reachingFlagDefFromX86(adcResult, 'adc', 'RFLAGS.CF');
    assert.equal(adcDef.kind, 'definition', 'adc RFLAGS.CF reaching def must be kind === "definition"');
    assert.ok(adcPopfqNodeIds.has(adcDef.sourceEntityId), 'adc RFLAGS.CF must reach popfq');
    const adcExtract = adcResult.ir.nodes.find((node) => node.outputs?.includes(adcDef.proof?.sourceSemanticValueId));
    assert.equal(adcExtract?.kind, 'extract');
    assert.equal(adcExtract?.attributes?.machineEffects?.operationMetadata?.lsb, 0);
  } finally {
    session.close();
  }
});

test('Scenario 2 (ARM64 MSR NZCV, x0 -> B.MI/B.EQ/B.CS/B.VS): preserves exact extract-bit definitions and evaluates concrete bits', () => {
  const branches = [
    ['b.mi', 'NZCV.N', 31],
    ['b.eq', 'NZCV.Z', 30],
    ['b.cs', 'NZCV.C', 29],
    ['b.vs', 'NZCV.V', 28],
  ];

  const expectedVectors = [
    { x0: 0xA0000000n, bits: { 'NZCV.N': 1n, 'NZCV.Z': 0n, 'NZCV.C': 1n, 'NZCV.V': 0n } },
    { x0: 0x50000000n, bits: { 'NZCV.N': 0n, 'NZCV.Z': 1n, 'NZCV.C': 0n, 'NZCV.V': 1n } },
  ];

  for (const [branchMnemonic, targetFlagId, expectedBit] of branches) {
    const pipeline = buildArm64Pipeline([
      {
        key: 'entry',
        startAddress: 0x2000n,
        successors: ['taken', 'fallthrough'],
        instructions: [
          { address: 0x2000n, mnemonic: 'cmp', operands: 'x1, x2' },
          { address: 0x2004n, mnemonic: 'msr', operands: 'nzcv, x0' },
          { address: 0x2008n, mnemonic: branchMnemonic, operands: '#0x2010', branchTarget: 0x2010n },
        ],
      },
      {
        key: 'fallthrough',
        startAddress: 0x200cn,
        successors: [],
        instructions: [{ address: 0x200cn, mnemonic: 'ret', operands: '' }],
      },
      {
        key: 'taken',
        startAddress: 0x2010n,
        successors: [],
        instructions: [{ address: 0x2010n, mnemonic: 'ret', operands: '' }],
      },
    ]);

    const cmpId = pipeline.machineEffects[0].instructionId;
    const msrId = pipeline.machineEffects[1].instructionId;
    const branchId = pipeline.machineEffects[2].instructionId;

    const msrX0Read = pipeline.semanticIr.nodes.find(
      (node) => node.kind === 'state-read'
        && node.variable?.physicalIdentity?.kind === 'register'
        && node.variable?.physicalIdentity?.registerId === 'x0'
        && node.origin?.instructionIds?.includes(msrId),
    );
    assert.ok(msrX0Read, 'msr nzcv, x0 must read x0');
    const x0ValueId = msrX0Read.outputs[0];

    // All 4 NZCV.* writes from msr must be exact definitions linked to extract-bit(x0, 31/30/29/28).
    const msrFlagDefs = new Map();
    for (const [, flagId, bitPos] of branches) {
      const writeNode = pipeline.semanticIr.nodes.find(
        (node) => node.kind === 'state-write'
          && node.variable?.physicalIdentity?.kind === 'flag'
          && node.variable?.physicalIdentity?.flagId === flagId
          && node.origin?.instructionIds?.includes(msrId),
      );
      assert.ok(writeNode, `msr nzcv, x0 must emit state-write for ${flagId}`);

      const def = pipeline.ssa.definitions.find(
        (entry) => entry.sourceEntityId === writeNode.id && entry.variableKey === writeNode.variable.key,
      );
      assert.ok(def, `expected SSA definition for ${flagId} from msr`);
      assert.equal(def.kind, 'definition', `msr ${flagId} must have kind === 'definition'`);

      const ssvId = def.proof?.sourceSemanticValueId;
      const producer = pipeline.semanticIr.nodes.find((node) => node.outputs?.includes(ssvId));
      assert.equal(producer?.kind, 'intrinsic');
      assert.equal(producer?.operator, 'extract-bit');
      assert.equal(producer?.inputs[0], x0ValueId);
      assert.equal(producer?.attributes?.machineEffects?.operationMetadata?.bit, bitPos);
      msrFlagDefs.set(flagId, def);
    }

    // Concrete bit evaluation of extract-bit nodes for both 0xA0000000n and 0x50000000n.
    for (const { x0, bits } of expectedVectors) {
      const env = new Map([[x0ValueId, x0]]);
      for (const [, flagId] of branches) {
        const def = msrFlagDefs.get(flagId);
        const actualBit = evaluateIrValue(pipeline.semanticIr, def.proof.sourceSemanticValueId, env);
        assert.equal(
          actualBit,
          bits[flagId],
          `${branchMnemonic}: concrete evaluation mismatch for ${flagId} with x0=0x${x0.toString(16)}`,
        );
      }
    }

    // Branch condition reads the exact msr definition (never unknown, never killed cmp).
    const { def: reachingDef } = reachingFlagDefFromArm64(pipeline, branchId, targetFlagId);
    assert.equal(reachingDef.kind, 'definition', `${branchMnemonic} ${targetFlagId} must reach kind === 'definition'`);
    assert.equal(reachingDef.valueId, msrFlagDefs.get(targetFlagId).valueId);
    assert.ok(reachingDef.origin?.instructionIds?.includes(msrId));
    assert.equal(reachingDef.origin?.instructionIds?.includes(cmpId), false);
    const reachingExtract = pipeline.semanticIr.nodes.find(
      (node) => node.outputs?.includes(reachingDef.proof?.sourceSemanticValueId),
    );
    assert.equal(reachingExtract?.attributes?.machineEffects?.operationMetadata?.bit, expectedBit);
  }
});

test('Scenario 3 (ARM64 CMP / FCMP -> MRS x0, NZCV): reaches exact flag definitions and packs concrete NZCV values', () => {
  for (const [producerMnemonic, producerOperands] of [
    ['cmp', 'x1, x2'],
    ['fcmp', 'd0, d1'],
  ]) {
    const pipeline = buildArm64Pipeline([
      {
        key: 'entry',
        startAddress: 0x3000n,
        successors: [],
        instructions: [
          { address: 0x3000n, mnemonic: producerMnemonic, operands: producerOperands },
          { address: 0x3004n, mnemonic: 'mrs', operands: 'x0, nzcv' },
        ],
      },
    ]);

    const producerId = pipeline.machineEffects[0].instructionId;
    const mrsId = pipeline.machineEffects[1].instructionId;

    const mrsReadValueByFlag = new Map();
    for (const flagId of ['NZCV.N', 'NZCV.Z', 'NZCV.C', 'NZCV.V']) {
      const { readNode, def } = reachingFlagDefFromArm64(pipeline, mrsId, flagId);
      assert.equal(
        def.kind,
        'definition',
        `${producerMnemonic} -> mrs: ${flagId} reaching def must be kind === 'definition'`,
      );
      assert.ok(
        def.origin?.instructionIds?.includes(producerId),
        `${producerMnemonic} -> mrs: ${flagId} must reach ${producerMnemonic}`,
      );
      mrsReadValueByFlag.set(flagId, readNode.outputs[0]);
    }

    const packNode = pipeline.semanticIr.nodes.find(
      (node) => node.kind === 'intrinsic'
        && node.operator === 'arm64.pack-nzcv'
        && node.origin?.instructionIds?.includes(mrsId),
    );
    assert.ok(packNode, `${producerMnemonic} -> mrs must emit arm64.pack-nzcv node`);
    assert.deepEqual(
      packNode.inputs,
      [
        mrsReadValueByFlag.get('NZCV.N'),
        mrsReadValueByFlag.get('NZCV.Z'),
        mrsReadValueByFlag.get('NZCV.C'),
        mrsReadValueByFlag.get('NZCV.V'),
      ],
      'arm64.pack-nzcv inputs must be wired directly from the four NZCV state-reads in N, Z, C, V order',
    );

    const x0Write = pipeline.semanticIr.nodes.find(
      (node) => node.kind === 'state-write'
        && node.variable?.physicalIdentity?.kind === 'register'
        && node.variable?.physicalIdentity?.registerId === 'x0'
        && node.origin?.instructionIds?.includes(mrsId),
    );
    assert.ok(x0Write, 'mrs x0, nzcv must write x0');
    assert.equal(x0Write.inputs[0], packNode.outputs[0], 'mrs x0 write must consume arm64.pack-nzcv output');

    // Concrete ARM64 FCMP / CMP packed NZCV evaluation.
    const fcmpCases = [
      { label: 'unordered (NaN)', N: 0n, Z: 0n, C: 1n, V: 1n, expected: 0x30000000n },
      { label: 'equal (+0.0 == -0.0)', N: 0n, Z: 1n, C: 1n, V: 0n, expected: 0x60000000n },
      { label: 'less-than', N: 1n, Z: 0n, C: 0n, V: 0n, expected: 0x80000000n },
      { label: 'greater-than', N: 0n, Z: 0n, C: 1n, V: 0n, expected: 0x20000000n },
    ];

    for (const c of fcmpCases) {
      const env = new Map([
        [mrsReadValueByFlag.get('NZCV.N'), c.N],
        [mrsReadValueByFlag.get('NZCV.Z'), c.Z],
        [mrsReadValueByFlag.get('NZCV.C'), c.C],
        [mrsReadValueByFlag.get('NZCV.V'), c.V],
      ]);
      const packed = evaluateIrValue(pipeline.semanticIr, packNode.outputs[0], env);
      assert.equal(
        packed,
        c.expected,
        `${producerMnemonic} -> mrs pack-nzcv concrete value mismatch for ${c.label}: got 0x${packed.toString(16)}`,
      );
    }
  }
});

test('Scenario 4 (Parent-only clobber control case): parent register write without child flag writes propagates unknown to all child flags', () => {
  const bit1 = Object.freeze({ kind: 'bitvector', widthBits: 1 });
  const bit64 = Object.freeze({ kind: 'bitvector', widthBits: 64 });
  const rflagsRef = Object.freeze({
    key: 'state.parent.rflags',
    kind: 'physical-state',
    scope: 'function',
    physicalIdentity: { kind: 'register', registerId: 'rflags' },
  });
  const flagRef = (flagId) => Object.freeze({
    key: `state.flag.${flagId}`,
    kind: 'physical-state',
    scope: 'function',
    physicalIdentity: { kind: 'flag', flagId },
  });
  const instOrigin = (instructionId, opId) => ({
    instructionIds: [instructionId],
    operationIds: [opId],
  });

  // Case 4a: ABI call clobber writing only parent rflags (no explicit child flag writes).
  {
    const blocks = ['entry'];
    const values = [
      { id: 'v_cmp_zf', kind: 'entry', machineType: bit1, sourceEntityId: 'src_cmp_zf', origin: instOrigin('i0:cmp', 'op_cmp_zf') },
      { id: 'v_cmp_cf', kind: 'entry', machineType: bit1, sourceEntityId: 'src_cmp_cf', origin: instOrigin('i0:cmp', 'op_cmp_cf') },
      { id: 'v_call_target', kind: 'entry', machineType: bit64, sourceEntityId: 'src_call_target', origin: instOrigin('i1:call', 'op_call_target') },
      { id: 'v_read_zf', kind: 'definition', machineType: bit1, definitionNodeId: 'read_zf', sourceEntityId: 'src_read_zf', origin: instOrigin('i2:je', 'op_read_zf') },
      { id: 'v_read_cf', kind: 'definition', machineType: bit1, definitionNodeId: 'read_cf', sourceEntityId: 'src_read_cf', origin: instOrigin('i3:adc', 'op_read_cf') },
    ];
    const nodes = [
      { id: 'cmp_zf', kind: 'state-write', blockId: 'entry', inputs: ['v_cmp_zf'], outputs: [], variable: flagRef('RFLAGS.ZF'), origin: instOrigin('i0:cmp', 'op_w_zf') },
      { id: 'cmp_cf', kind: 'state-write', blockId: 'entry', inputs: ['v_cmp_cf'], outputs: [], variable: flagRef('RFLAGS.CF'), origin: instOrigin('i0:cmp', 'op_w_cf') },
      {
        id: 'abi_call',
        kind: 'call',
        blockId: 'entry',
        inputs: [],
        outputs: [],
        call: {
          targetValueIds: ['v_call_target'],
          arguments: [],
          returns: [],
          stateReads: [],
          stateWrites: [rflagsRef],
          memoryRead: { scope: 'none' },
          memoryWrite: { scope: 'none' },
          controlEffects: [],
          determinism: 'input-dependent',
          noreturn: false,
          mayThrow: false,
          summarySource: 'abi',
          completeness: 'complete',
          unknownEffects: null,
        },
        origin: instOrigin('i1:call', 'op_call'),
      },
      { id: 'read_zf', kind: 'state-read', blockId: 'entry', inputs: [], outputs: ['v_read_zf'], variable: flagRef('RFLAGS.ZF'), origin: instOrigin('i2:je', 'op_r_zf') },
      { id: 'read_cf', kind: 'state-read', blockId: 'entry', inputs: [], outputs: ['v_read_cf'], variable: flagRef('RFLAGS.CF'), origin: instOrigin('i3:adc', 'op_r_cf') },
    ];

    const ir = createSemanticIrFunction({
      functionId: 'fn_parent_call_clobber',
      entryBlockId: 'entry',
      blocks: blocks.map((id) => ({ id, nodeIds: nodes.map((n) => n.id), origin: instOrigin('i0:cmp', 'blk') })),
      values,
      nodes,
      completeness: 'complete',
      unknowns: [],
      origin: instOrigin('i0:cmp', 'fn'),
    });
    const cfg = createSemanticCfg({
      functionId: 'fn_parent_call_clobber',
      entryBlockId: 'entry',
      blocks: [{ id: 'entry', successors: [] }],
    });
    const ssa = buildSemanticSsa(ir, cfg);
    validateSemanticSsa(ssa, ir, cfg);

    for (const [readId, flagId] of [['read_zf', 'RFLAGS.ZF'], ['read_cf', 'RFLAGS.CF']]) {
      const use = ssa.uses.find((u) => u.sourceEntityId === readId && u.proof?.kind === 'renamed-use');
      assert.ok(use, `expected SSA use for ${readId}`);
      const def = getDefinitionForUse(ssa, use);
      assert.equal(def.kind, 'unknown', `${flagId} after parent-only call clobber must reach unknown`);
      assert.equal(def.sourceEntityId, 'abi_call', `${flagId} must be killed by abi_call, not reach stale cmp`);
    }
  }

  // Case 4b: Same-instruction child-before-parent ordering must STILL preserve explicit child definition.
  {
    const blocks = ['entry'];
    const values = [
      { id: 'v_new_rflags', kind: 'entry', machineType: bit64, sourceEntityId: 'src_new_rflags', origin: instOrigin('i1:restore', 'op_v_rflags') },
      { id: 'v_new_zf', kind: 'entry', machineType: bit1, sourceEntityId: 'src_new_zf', origin: instOrigin('i1:restore', 'op_v_zf') },
      { id: 'v_read_zf', kind: 'definition', machineType: bit1, definitionNodeId: 'read_zf', sourceEntityId: 'src_read_zf', origin: instOrigin('i2:je', 'op_r_zf') },
      { id: 'v_read_cf', kind: 'definition', machineType: bit1, definitionNodeId: 'read_cf', sourceEntityId: 'src_read_cf', origin: instOrigin('i3:adc', 'op_r_cf') },
      { id: 'v_cmp_cf', kind: 'entry', machineType: bit1, sourceEntityId: 'src_cmp_cf', origin: instOrigin('i0:cmp', 'op_cmp_cf') },
    ];
    const nodes = [
      { id: 'cmp_cf', kind: 'state-write', blockId: 'entry', inputs: ['v_cmp_cf'], outputs: [], variable: flagRef('RFLAGS.CF'), origin: instOrigin('i0:cmp', 'op_w_cf') },
      // Child flag ZF written BEFORE parent rflags in the same instruction: ZF must keep its exact definition,
      // while unmentioned child flag CF must still be clobbered to unknown by the parent write.
      { id: 'restore_zf', kind: 'state-write', blockId: 'entry', inputs: ['v_new_zf'], outputs: [], variable: flagRef('RFLAGS.ZF'), origin: instOrigin('i1:restore', 'op_w_zf') },
      { id: 'restore_rflags', kind: 'state-write', blockId: 'entry', inputs: ['v_new_rflags'], outputs: [], variable: rflagsRef, origin: instOrigin('i1:restore', 'op_w_rflags') },
      { id: 'read_zf', kind: 'state-read', blockId: 'entry', inputs: [], outputs: ['v_read_zf'], variable: flagRef('RFLAGS.ZF'), origin: instOrigin('i2:je', 'op_r_zf') },
      { id: 'read_cf', kind: 'state-read', blockId: 'entry', inputs: [], outputs: ['v_read_cf'], variable: flagRef('RFLAGS.CF'), origin: instOrigin('i3:adc', 'op_r_cf') },
    ];

    const ir = createSemanticIrFunction({
      functionId: 'fn_same_insn_child_before_parent',
      entryBlockId: 'entry',
      blocks: blocks.map((id) => ({ id, nodeIds: nodes.map((n) => n.id), origin: instOrigin('i0:cmp', 'blk') })),
      values,
      nodes,
      completeness: 'complete',
      unknowns: [],
      origin: instOrigin('i0:cmp', 'fn'),
    });
    const cfg = createSemanticCfg({
      functionId: 'fn_same_insn_child_before_parent',
      entryBlockId: 'entry',
      blocks: [{ id: 'entry', successors: [] }],
    });
    const ssa = buildSemanticSsa(ir, cfg);
    validateSemanticSsa(ssa, ir, cfg);

    const zfUse = ssa.uses.find((u) => u.sourceEntityId === 'read_zf' && u.proof?.kind === 'renamed-use');
    const zfDef = getDefinitionForUse(ssa, zfUse);
    assert.equal(zfDef.kind, 'definition', 'explicit child flag definition must survive later same-instruction parent write');
    assert.equal(zfDef.sourceEntityId, 'restore_zf');
    assert.equal(zfDef.proof?.sourceSemanticValueId, 'v_new_zf');

    const cfUse = ssa.uses.find((u) => u.sourceEntityId === 'read_cf' && u.proof?.kind === 'renamed-use');
    const cfDef = getDefinitionForUse(ssa, cfUse);
    assert.equal(cfDef.kind, 'unknown', 'unwritten child flag must still receive unknown from parent register write');
    assert.equal(cfDef.sourceEntityId, 'restore_rflags');
  }
});

test('x87 condition flags from legacy intrinsic summaries use the canonical flag identity', () => {
  for (const condition of ['C0', 'C1', 'C2', 'C3']) {
    const canonical = createPhysicalStateVariable({ kind: 'flag', flagId: `FPSW.${condition}` });
    assert.deepEqual(createPhysicalStateVariableFromId(`fpsw.${condition.toLowerCase()}`), canonical);
    assert.deepEqual(createPhysicalStateVariableFromId(`FPSW.${condition}`), canonical);
    assert.notEqual(createPhysicalStateVariableFromId('fpsw').key, canonical.key);
  }
  assert.deepEqual(createPhysicalStateVariableFromId('cr4.pvi').physicalIdentity,
    { kind: 'register', registerId: 'cr4.pvi' });
});
