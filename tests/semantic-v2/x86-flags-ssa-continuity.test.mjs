import assert from 'node:assert/strict';
import test from 'node:test';

import { createOriginSet, mergeOriginSets } from '../../js/core/identity/origin.js';
import { createSemanticCfg } from '../../js/semantics/cfg/index.js';
import {
  createSemanticIrFunction,
  lowerMachineEffectBundleToSemanticIrFragment,
} from '../../js/semantics/ir/index.js';
import { buildSemanticSsa } from '../../js/semantics/ssa/build.js';
import { dispatchX86MachineEffects } from '../../js/targets/architecture/x86_64/effects/index.js';
import { createCapstoneX86Session } from '../phase5/helpers/capstone-session.mjs';

function decodeSequence(session, steps, baseAddress = 0x401000n) {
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

function buildSsaForSequence(session, functionId, steps) {
  const decoded = decodeSequence(session, steps);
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
    assert.notEqual(bundle.completeness, 'partial', `expected non-partial MachineEffects for ${label} (owner=${ownerId}, reason=${bundle.unknownEffects?.reason})`);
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
  return { ir, cfg, ssa, bundlesByLabel, nodesByLabel };
}

function reachingFlagDefinition(ssa, nodesByLabel, consumerLabel, flagId) {
  const consumerNodes = nodesByLabel.get(consumerLabel) || [];
  const flagReadNode = consumerNodes.find(
    (node) => node.kind === 'state-read'
      && node.variable?.physicalIdentity?.kind === 'flag'
      && node.variable?.physicalIdentity?.flagId === flagId,
  );
  assert.ok(flagReadNode, `expected ${consumerLabel} to emit state-read for ${flagId}`);

  const use = ssa.uses.find(
    (entry) => entry.sourceEntityId === flagReadNode.id
      && entry.proof?.variableIdentity?.physicalIdentity?.kind === 'flag'
      && entry.proof?.variableIdentity?.physicalIdentity?.flagId === flagId,
  );
  assert.ok(use, `expected SSA use for ${consumerLabel} reading ${flagId}`);

  const def = ssa.definitions.find((entry) => entry.valueId === use.valueId);
  assert.ok(def, `expected SSA reaching definition for ${consumerLabel} reading ${flagId}`);
  return { flagReadNode, use, def };
}

function assertFlagReachesProducer(result, consumerLabel, expectedProducerLabel, flagId) {
  const { def } = reachingFlagDefinition(result.ssa, result.nodesByLabel, consumerLabel, flagId);
  const producerNodes = new Set((result.nodesByLabel.get(expectedProducerLabel) || []).map((node) => node.id));
  assert.ok(
    producerNodes.has(def.sourceEntityId),
    `expected ${consumerLabel} reading ${flagId} to reach ${expectedProducerLabel}, but reached ${def.sourceEntityId} (kind=${def.kind})`,
  );
}

function assertNoLowercaseRflagsRegisterStrings(bundle, label) {
  for (const op of bundle.operations) {
    if (op.kind !== 'intrinsic') continue;
    const allRegs = [...(op.effectSummary.registersRead || []), ...(op.effectSummary.registersWritten || [])];
    const legacyFlagStrings = allRegs.filter((reg) => /^rflags\./i.test(String(reg)));
    assert.deepEqual(legacyFlagStrings, [], `${label} must not emit raw rflags.* strings in intrinsic register summaries`);
  }
}

test('cmp; popcnt; je: je reaches popcnt RFLAGS.ZF definition rather than cmp', async () => {
  const session = await createCapstoneX86Session();
  try {
    const result = buildSsaForSequence(session, 'fn_cmp_popcnt_je', [
      ['cmp', [0x48, 0x39, 0xd8]],             // cmp rax, rbx
      ['popcnt', [0xf3, 0x48, 0x0f, 0xb8, 0xca]], // popcnt rcx, rdx
      ['je', [0x74, 0x10]],                    // je +0x10
    ]);

    const { bundle } = result.bundlesByLabel.get('popcnt');
    assertNoLowercaseRflagsRegisterStrings(bundle, 'popcnt');
    const flagWrites = bundle.operations.filter((op) => op.kind === 'flag-write');
    assert.deepEqual(
      flagWrites.map((op) => op.flag.flagId).sort(),
      ['RFLAGS.AF', 'RFLAGS.CF', 'RFLAGS.OF', 'RFLAGS.PF', 'RFLAGS.SF', 'RFLAGS.ZF'],
    );
    assert.equal(flagWrites.find((op) => op.flag.flagId === 'RFLAGS.ZF')?.metadata.definedness, 'defined');
    for (const cleared of ['RFLAGS.CF', 'RFLAGS.OF', 'RFLAGS.SF', 'RFLAGS.AF', 'RFLAGS.PF']) {
      const write = flagWrites.find((op) => op.flag.flagId === cleared);
      assert.equal(write?.metadata.fixedValue, 0, `popcnt must clear ${cleared}`);
    }

    assertFlagReachesProducer(result, 'je', 'popcnt', 'RFLAGS.ZF');
  } finally {
    session.close();
  }
});

test('bt/bts/btr/btc -> adc/sbb/jc/setc/cmovc CF dependency and ZF preservation', async () => {
  const session = await createCapstoneX86Session();
  try {
    const producers = [
      ['bt', [0x48, 0x0f, 0xa3, 0xd8]],        // bt rax, rbx
      ['bt_imm', [0x48, 0x0f, 0xba, 0xe0, 0x03]], // bt rax, 3
      ['bts', [0x48, 0x0f, 0xab, 0xd8]],       // bts rax, rbx
      ['btr', [0x48, 0x0f, 0xb3, 0xd8]],       // btr rax, rbx
      ['btc', [0x48, 0x0f, 0xbb, 0xd8]],       // btc rax, rbx
    ];
    const consumers = [
      ['adc', [0x48, 0x11, 0xd1]],             // adc rcx, rdx
      ['sbb', [0x48, 0x19, 0xd1]],             // sbb rcx, rdx
      ['jc', [0x72, 0x10]],                    // jc +0x10
      ['setc', [0x0f, 0x92, 0xc1]],            // setc cl
      ['cmovc', [0x48, 0x0f, 0x42, 0xca]],     // cmovc rcx, rdx
    ];

    for (const [prodName, prodBytes] of producers) {
      for (const [consName, consBytes] of consumers) {
        const result = buildSsaForSequence(session, `fn_${prodName}_${consName}`, [
          ['cmp', [0x48, 0x39, 0xd8]],
          [prodName, prodBytes],
          [consName, consBytes],
        ]);
        assertNoLowercaseRflagsRegisterStrings(result.bundlesByLabel.get(prodName).bundle, prodName);
        assertFlagReachesProducer(result, consName, prodName, 'RFLAGS.CF');
      }

      // ZF is unaffected by bt/bts/btr/btc, so a subsequent je must still reach cmp's ZF.
      const zfPreserved = buildSsaForSequence(session, `fn_${prodName}_zf_preserved`, [
        ['cmp', [0x48, 0x39, 0xd8]],
        [prodName, prodBytes],
        ['je', [0x74, 0x10]],
      ]);
      assertFlagReachesProducer(zfPreserved, 'je', 'cmp', 'RFLAGS.ZF');
    }
  } finally {
    session.close();
  }
});

test('lzcnt/tzcnt -> jc/jz CF and ZF SSA dependencies', async () => {
  const session = await createCapstoneX86Session();
  try {
    const producers = [
      ['lzcnt', [0xf3, 0x48, 0x0f, 0xbd, 0xca]], // lzcnt rcx, rdx
      ['tzcnt', [0xf3, 0x48, 0x0f, 0xbc, 0xca]], // tzcnt rcx, rdx
    ];
    for (const [prodName, prodBytes] of producers) {
      const cfResult = buildSsaForSequence(session, `fn_${prodName}_jc`, [
        ['cmp', [0x48, 0x39, 0xd8]],
        [prodName, prodBytes],
        ['jc', [0x72, 0x10]],
      ]);
      const { bundle } = cfResult.bundlesByLabel.get(prodName);
      assertNoLowercaseRflagsRegisterStrings(bundle, prodName);
      const cfWrite = bundle.operations.find((op) => op.kind === 'flag-write' && op.flag.flagId === 'RFLAGS.CF');
      const zfWrite = bundle.operations.find((op) => op.kind === 'flag-write' && op.flag.flagId === 'RFLAGS.ZF');
      assert.ok(cfWrite && zfWrite, `${prodName} must write both RFLAGS.CF and RFLAGS.ZF`);
      assert.notEqual(cfWrite.value.temporaryId, zfWrite.value.temporaryId, `${prodName} CF and ZF must be distinct values`);
      assertFlagReachesProducer(cfResult, 'jc', prodName, 'RFLAGS.CF');

      const zfResult = buildSsaForSequence(session, `fn_${prodName}_jz`, [
        ['cmp', [0x48, 0x39, 0xd8]],
        [prodName, prodBytes],
        ['jz', [0x74, 0x10]],
      ]);
      assertFlagReachesProducer(zfResult, 'jz', prodName, 'RFLAGS.ZF');
    }
  } finally {
    session.close();
  }
});

test('shld/shrd -> jc/jz CF and ZF SSA dependencies (immediate nonzero, count==1, count==0, dynamic cl)', async () => {
  const session = await createCapstoneX86Session();
  try {
    const nonzeroProducers = [
      ['shld_imm4', [0x48, 0x0f, 0xa4, 0xd8, 0x04]], // shld rax, rbx, 4
      ['shld_imm1', [0x48, 0x0f, 0xa4, 0xd8, 0x01]], // shld rax, rbx, 1
      ['shld_cl', [0x48, 0x0f, 0xa5, 0xd8]],         // shld rax, rbx, cl
      ['shrd_imm4', [0x48, 0x0f, 0xac, 0xd8, 0x04]], // shrd rax, rbx, 4
      ['shrd_imm1', [0x48, 0x0f, 0xac, 0xd8, 0x01]], // shrd rax, rbx, 1
      ['shrd_cl', [0x48, 0x0f, 0xad, 0xd8]],         // shrd rax, rbx, cl
    ];
    for (const [prodName, prodBytes] of nonzeroProducers) {
      const cfResult = buildSsaForSequence(session, `fn_${prodName}_jc`, [
        ['cmp', [0x48, 0x39, 0xd8]],
        [prodName, prodBytes],
        ['jc', [0x72, 0x10]],
      ]);
      assertNoLowercaseRflagsRegisterStrings(cfResult.bundlesByLabel.get(prodName).bundle, prodName);
      assertFlagReachesProducer(cfResult, 'jc', prodName, 'RFLAGS.CF');

      const zfResult = buildSsaForSequence(session, `fn_${prodName}_jz`, [
        ['cmp', [0x48, 0x39, 0xd8]],
        [prodName, prodBytes],
        ['jz', [0x74, 0x10]],
      ]);
      assertFlagReachesProducer(zfResult, 'jz', prodName, 'RFLAGS.ZF');

      if (prodName.endsWith('_imm1')) {
        const ofWrite = cfResult.bundlesByLabel.get(prodName).bundle.operations.find(
          (op) => op.kind === 'flag-write' && op.flag.flagId === 'RFLAGS.OF',
        );
        assert.equal(ofWrite?.metadata.definedness, 'defined', `${prodName} must define OF for count==1`);
      } else if (prodName.endsWith('_imm4')) {
        const ofWrite = cfResult.bundlesByLabel.get(prodName).bundle.operations.find(
          (op) => op.kind === 'flag-write' && op.flag.flagId === 'RFLAGS.OF',
        );
        assert.equal(ofWrite?.metadata.definedness, 'undefined', `${prodName} must mark OF undefined for count>1`);
      }
    }

    // Immediate count == 0 leaves flags untouched, so je still reaches cmp.
    for (const [prodName, prodBytes] of [
      ['shld_imm0', [0x48, 0x0f, 0xa4, 0xd8, 0x00]],
      ['shrd_imm0', [0x48, 0x0f, 0xac, 0xd8, 0x00]],
    ]) {
      const zeroResult = buildSsaForSequence(session, `fn_${prodName}_je`, [
        ['cmp', [0x48, 0x39, 0xd8]],
        [prodName, prodBytes],
        ['je', [0x74, 0x10]],
      ]);
      assertFlagReachesProducer(zeroResult, 'je', 'cmp', 'RFLAGS.ZF');
    }
  } finally {
    session.close();
  }
});

test('ptest/vptest -> jz/jc ZF and CF SSA dependencies', async () => {
  const session = await createCapstoneX86Session();
  try {
    const producers = [
      ['ptest', [0x66, 0x0f, 0x38, 0x17, 0xc1]],      // ptest xmm0, xmm1
      ['vptest', [0xc4, 0xe2, 0x79, 0x17, 0xc1]],     // vptest xmm0, xmm1
    ];
    for (const [prodName, prodBytes] of producers) {
      const zfResult = buildSsaForSequence(session, `fn_${prodName}_jz`, [
        ['cmp', [0x48, 0x39, 0xd8]],
        [prodName, prodBytes],
        ['jz', [0x74, 0x10]],
      ]);
      const { bundle } = zfResult.bundlesByLabel.get(prodName);
      assertNoLowercaseRflagsRegisterStrings(bundle, prodName);
      for (const cleared of ['RFLAGS.OF', 'RFLAGS.SF', 'RFLAGS.AF', 'RFLAGS.PF']) {
        const write = bundle.operations.find((op) => op.kind === 'flag-write' && op.flag.flagId === cleared);
        assert.equal(write?.metadata.fixedValue, 0, `${prodName} must clear ${cleared}`);
      }
      assertFlagReachesProducer(zfResult, 'jz', prodName, 'RFLAGS.ZF');

      const cfResult = buildSsaForSequence(session, `fn_${prodName}_jc`, [
        ['cmp', [0x48, 0x39, 0xd8]],
        [prodName, prodBytes],
        ['jc', [0x72, 0x10]],
      ]);
      assertFlagReachesProducer(cfResult, 'jc', prodName, 'RFLAGS.CF');
    }
  } finally {
    session.close();
  }
});

test('popfq -> je/adc full-RFLAGS write aliases individual flag SSA definitions', async () => {
  const session = await createCapstoneX86Session();
  try {
    const jeResult = buildSsaForSequence(session, 'fn_popfq_je', [
      ['cmp', [0x48, 0x39, 0xd8]],
      ['popfq', [0x9d]],
      ['je', [0x74, 0x10]],
    ]);
    const { bundle } = jeResult.bundlesByLabel.get('popfq');
    assertNoLowercaseRflagsRegisterStrings(bundle, 'popfq');
    assert.ok(
      bundle.operations.some((op) => op.kind === 'register-write' && op.register.registerId === 'rflags'),
      'popfq must write full rflags register',
    );
    assertFlagReachesProducer(jeResult, 'je', 'popfq', 'RFLAGS.ZF');

    const adcResult = buildSsaForSequence(session, 'fn_popfq_adc', [
      ['cmp', [0x48, 0x39, 0xd8]],
      ['popfq', [0x9d]],
      ['adc', [0x48, 0x11, 0xd1]],
    ]);
    assertFlagReachesProducer(adcResult, 'adc', 'popfq', 'RFLAGS.CF');
  } finally {
    session.close();
  }
});
