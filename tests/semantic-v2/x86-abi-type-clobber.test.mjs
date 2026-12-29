import assert from 'node:assert/strict';
import test from 'node:test';

import '../../js/targets/architecture/x86_64/registers-core.js';
import {
  SYSV_AMD64_ABI,
  SYSV_AMD64_ILP32_ABI,
  classifySysVAMD64Arguments,
  classifySysVAMD64CallReturn,
  classifySysVAMD64FunctionReturn,
  normalizeSysVAMD64ClobberStateIds,
} from '../../js/targets/abi/sysv-amd64.js';
import {
  MICROSOFT_X64_ABI,
  classifyMicrosoftX64Arguments,
  classifyMicrosoftX64CallReturn,
  classifyMicrosoftX64FunctionReturn,
  normalizeMicrosoftX64ClobberStateIds,
} from '../../js/targets/abi/microsoft-x64.js';
import { semanticAbiAdapter } from '../../js/analysis/semantic-function-base.js';

const x86Registers = globalThis.HexX86Registers;
const physicalRegisterIds = new Set(x86Registers.physicalRegisters.map((entry) => entry.id));
const expectedModeledFlags = x86Registers.modeledFlags.map((flag) => `RFLAGS.${flag}`);

test('x64 clobber normalization shares flag definitions but preserves profile defaults', () => {
  assert.equal(SYSV_AMD64_ABI.defaultUnknownCallEffects().flagClobbers,
    MICROSOFT_X64_ABI.defaultUnknownCallEffects().flagClobbers);
  const hostile = { toString() { throw new Error('must not coerce a non-string'); } };
  for (const normalize of [normalizeSysVAMD64ClobberStateIds, normalizeMicrosoftX64ClobberStateIds]) {
    const result = normalize([' XMM15 ', 'ymm15', hostile, 'RFLAGS.cf', 'flags', 'eflags']);
    assert.deepEqual(result, ['ymm15', 'zmmh15', 'RFLAGS.CF', 'rflags',
      ...expectedModeledFlags.filter(flag => flag !== 'RFLAGS.CF')]);
    assert.equal(Object.isFrozen(result), true);
    assert.deepEqual(normalize(null), []);
  }
  assert.equal(normalizeSysVAMD64ClobberStateIds().includes('rdi'), true);
  assert.equal(normalizeMicrosoftX64ClobberStateIds().includes('rdi'), false);
});

test('SysV AMD64 classifies f64, f32, double arguments to xmm0, xmm1, xmm2', () => {
  const result = classifySysVAMD64Arguments({
    callPrototype: {
      args: [{ type: 'f64' }, { type: 'f32' }, { type: 'double' }],
    },
  });
  assert.equal(result.partial, false);
  assert.deepEqual(
    result.arguments.map((arg) => arg.reg),
    ['xmm0', 'xmm1', 'xmm2'],
  );
  assert.deepEqual(
    result.arguments.map((arg) => arg.bits),
    [64, 32, 64],
  );
  assert.deepEqual(
    result.arguments.map((arg) => arg.abiClass),
    ['sse-scalar', 'sse-scalar', 'sse-scalar'],
  );
  assert.deepEqual(
    result.srcs.map((src) => src.reg),
    ['xmm0', 'xmm1', 'xmm2'],
  );
});

test('SysV AMD64 classifies f16/fp16/half and qualified scalar floats in args and returns', () => {
  const args = classifySysVAMD64Arguments({
    callPrototype: {
      args: [
        { type: 'f16' },
        { type: 'fp16' },
        { type: 'half' },
        { type: 'const f32' },
        { type: 'const f64' },
        { type: 'f32 *' },
      ],
    },
  });
  assert.deepEqual(
    args.arguments.map((arg) => ({ reg: arg.reg, bits: arg.bits, abiClass: arg.abiClass })),
    [
      { reg: 'xmm0', bits: 16, abiClass: 'sse-scalar' },
      { reg: 'xmm1', bits: 16, abiClass: 'sse-scalar' },
      { reg: 'xmm2', bits: 16, abiClass: 'sse-scalar' },
      { reg: 'xmm3', bits: 32, abiClass: 'sse-scalar' },
      { reg: 'xmm4', bits: 64, abiClass: 'sse-scalar' },
      { reg: 'rdi', bits: 64, abiClass: 'pointer' },
    ],
  );

  for (const [returnType, bits] of [
    ['f16', 16],
    ['fp16', 16],
    ['half', 16],
    ['f32', 32],
    ['f64', 64],
    ['float', 32],
    ['double', 64],
  ]) {
    assert.deepEqual(
      classifySysVAMD64CallReturn({ callPrototype: { returnType } }),
      { reg: 'xmm0', bits },
      `SysV call return ${returnType}`,
    );
    assert.deepEqual(
      classifySysVAMD64FunctionReturn({ functionPrototype: { returnType } }),
      { reg: 'xmm0', bits },
      `SysV function return ${returnType}`,
    );
    assert.deepEqual(
      SYSV_AMD64_ILP32_ABI.classifyCallReturn({ callPrototype: { returnType } }),
      { reg: 'xmm0', bits },
      `SysV ILP32 call return ${returnType}`,
    );
  }

  // Pointer to float must stay integer/pointer return (rax), never xmm0.
  assert.deepEqual(
    classifySysVAMD64CallReturn({ callPrototype: { returnType: 'f64 *' } }),
    { reg: 'rax', bits: 64 },
  );
});

test('SysV AMD64 vs Microsoft x64 argument, return, and callee/caller-saved differences', () => {
  const mixedPrototype = {
    args: [
      { type: 'int' },
      { type: 'f64' },
      { type: 'int' },
      { type: 'f32' },
    ],
    returnType: 'f32',
  };

  // SysV uses independent integer and SSE counters; Microsoft x64 pairs positions 0..3.
  const sysvArgs = classifySysVAMD64Arguments({ callPrototype: mixedPrototype });
  const msArgs = classifyMicrosoftX64Arguments({ callPrototype: mixedPrototype });
  assert.deepEqual(sysvArgs.arguments.map((a) => a.reg), ['rdi', 'xmm0', 'rsi', 'xmm1']);
  assert.deepEqual(msArgs.arguments.map((a) => a.reg), ['rcx', 'xmm1', 'r8', 'xmm3']);

  // Pure floating-point args (including f16/fp16/half) on Microsoft x64.
  const msFpArgs = classifyMicrosoftX64Arguments({
    callPrototype: { args: [{ type: 'f64' }, { type: 'f32' }, { type: 'f16' }, { type: 'half' }] },
  });
  assert.deepEqual(msFpArgs.arguments.map((a) => a.reg), ['xmm0', 'xmm1', 'xmm2', 'xmm3']);
  assert.deepEqual(msFpArgs.arguments.map((a) => a.bits), [64, 32, 16, 16]);

  // Both return scalar floats in xmm0.
  assert.deepEqual(classifySysVAMD64CallReturn({ callPrototype: mixedPrototype }), { reg: 'xmm0', bits: 32 });
  assert.deepEqual(classifyMicrosoftX64CallReturn({ callPrototype: mixedPrototype }), { reg: 'xmm0', bits: 32 });
  assert.deepEqual(classifyMicrosoftX64FunctionReturn({ functionPrototype: { returnType: 'f16' } }), { reg: 'xmm0', bits: 16 });
  assert.deepEqual(classifyMicrosoftX64FunctionReturn({ functionPrototype: { returnType: 'fp16' } }), { reg: 'xmm0', bits: 16 });

  // Caller-saved vs callee-saved ABI divergence.
  const sysvCaller = new Set(SYSV_AMD64_ABI.callerSaved());
  const sysvCallee = new Set(SYSV_AMD64_ABI.calleeSaved());
  const msCaller = new Set(MICROSOFT_X64_ABI.callerSaved());
  const msCallee = new Set(MICROSOFT_X64_ABI.calleeSaved());

  // rdi / rsi: caller-saved on SysV, callee-saved on Microsoft x64.
  for (const reg of ['rdi', 'rsi']) {
    assert.equal(sysvCaller.has(reg), true, `SysV callerSaved must include ${reg}`);
    assert.equal(sysvCallee.has(reg), false, `SysV calleeSaved must exclude ${reg}`);
    assert.equal(msCaller.has(reg), false, `Microsoft x64 callerSaved must exclude ${reg}`);
    assert.equal(msCallee.has(reg), true, `Microsoft x64 calleeSaved must include ${reg}`);
  }

  // xmm0-xmm5: caller-saved on both.
  for (let i = 0; i < 6; i++) {
    assert.equal(sysvCaller.has(`xmm${i}`), true);
    assert.equal(msCaller.has(`xmm${i}`), true);
    assert.equal(msCallee.has(`xmm${i}`), false);
  }

  // xmm6-xmm15: caller-saved on SysV; low 128 bits callee-saved on Microsoft x64.
  for (let i = 6; i < 16; i++) {
    assert.equal(sysvCaller.has(`xmm${i}`), true, `SysV callerSaved must include xmm${i}`);
    assert.equal(sysvCallee.has(`xmm${i}`), false);
    assert.equal(msCaller.has(`xmm${i}`), false, `Microsoft x64 callerSaved must exclude xmm${i}`);
    assert.equal(msCallee.has(`xmm${i}`), true, `Microsoft x64 calleeSaved must include xmm${i}`);
  }
});

test('SysV AMD64 and Microsoft x64 clobbers align with x86_64 physical state IDs (ymmN, zmmhN, RFLAGS.*)', () => {
  for (const [label, abi] of [
    ['sysv-amd64', SYSV_AMD64_ABI],
    ['sysv-amd64-ilp32', SYSV_AMD64_ILP32_ABI],
    ['microsoft-x64', MICROSOFT_X64_ABI],
  ]) {
    const callerSaved = abi.callerSaved();
    const callerSet = new Set(callerSaved);
    const effects = abi.defaultUnknownCallEffects();
    const physicalSet = new Set(effects.physicalStateClobbers);

    assert.deepEqual(effects.registerClobbers, callerSaved, `${label} registerClobbers matches callerSaved`);
    assert.deepEqual(effects.flagClobbers, expectedModeledFlags, `${label} flagClobbers matches registers-core modeledFlags`);

    // rflags + all modeled RFLAGS.* flags must be present.
    assert.equal(callerSet.has('rflags'), true, `${label} callerSaved has rflags`);
    assert.equal(physicalSet.has('rflags'), true, `${label} physicalStateClobbers has rflags`);
    for (const flagId of expectedModeledFlags) {
      assert.equal(callerSet.has(flagId), true, `${label} callerSaved has ${flagId}`);
      assert.equal(physicalSet.has(flagId), true, `${label} physicalStateClobbers has ${flagId}`);
    }

    // All 16 ymmN and zmmhN upper/vector physical states must be clobbered.
    for (let i = 0; i < 16; i++) {
      const desc = x86Registers.registerDescriptor(`xmm${i}`);
      assert.equal(desc.physicalId, `ymm${i}`);
      assert.equal(callerSet.has(`ymm${i}`), true, `${label} callerSaved has ymm${i}`);
      assert.equal(callerSet.has(`zmmh${i}`), true, `${label} callerSaved has zmmh${i}`);
      assert.equal(physicalSet.has(`ymm${i}`), true, `${label} physicalStateClobbers has ymm${i}`);
      assert.equal(physicalSet.has(`zmmh${i}`), true, `${label} physicalStateClobbers has zmmh${i}`);
    }

    // Every entry in physicalStateClobbers must be a canonical physical register or modeled RFLAGS.* flag.
    for (const id of effects.physicalStateClobbers) {
      const valid = physicalRegisterIds.has(id) || expectedModeledFlags.includes(id);
      assert.equal(valid, true, `${label} physicalStateClobbers entry ${id} must match x86_64 physical state`);
    }
  }

  // Microsoft x64 explicitly describes partial low-128 preservation for xmm6-xmm15 / ymm6-ymm15.
  const msEffects = MICROSOFT_X64_ABI.defaultUnknownCallEffects();
  assert.equal(msEffects.vectorUpperEffects, 'clobbered');
  assert.equal(msEffects.partialVectorClobbers.length, 10);
  assert.deepEqual(msEffects.partialVectorClobbers[0], {
    architecturalReg: 'xmm6',
    physicalId: 'ymm6',
    preservedLowBits: 128,
    clobberedUpperLsb: 128,
    clobberedUpperBits: 128,
  });

  // Normalization helpers map architectural xmmN and rflags to physical state IDs.
  const normalizedSysV = normalizeSysVAMD64ClobberStateIds(['rax', 'xmm0', 'rflags']);
  assert.ok(normalizedSysV.includes('rax'));
  assert.ok(normalizedSysV.includes('ymm0'));
  assert.ok(normalizedSysV.includes('zmmh0'));
  assert.ok(!normalizedSysV.includes('xmm0'));
  assert.ok(normalizedSysV.includes('rflags'));
  for (const flagId of expectedModeledFlags) assert.ok(normalizedSysV.includes(flagId));

  const normalizedMs = normalizeMicrosoftX64ClobberStateIds(['rcx', 'xmm5', 'rflags']);
  assert.ok(normalizedMs.includes('rcx'));
  assert.ok(normalizedMs.includes('ymm5'));
  assert.ok(normalizedMs.includes('zmmh5'));
  assert.ok(!normalizedMs.includes('xmm5'));
  for (const flagId of expectedModeledFlags) assert.ok(normalizedMs.includes(flagId));
});

test('semanticAbiAdapter publishes physical state clobbers through classifyCall for SysV and Microsoft x64', () => {
  const sysvAdapter = semanticAbiAdapter(SYSV_AMD64_ABI, { architecture: 'x86_64', platform: 'linux' });
  const sysvCall = sysvAdapter.classifyCall({
    call: {
      target: '0x401000',
      callPrototype: {
        args: [{ type: 'f64' }, { type: 'f32' }, { type: 'double' }],
        returnType: 'f64',
      },
    },
  });
  assert.equal(sysvCall.partial, false);
  assert.deepEqual(sysvCall.arguments.map((a) => a.reg), ['xmm0', 'xmm1', 'xmm2']);
  assert.equal(sysvCall.returnReg, 'xmm0');
  assert.ok(sysvCall.clobbers.includes('ymm0'));
  assert.ok(sysvCall.clobbers.includes('zmmh15'));
  assert.ok(sysvCall.clobbers.includes('RFLAGS.ZF'));
  assert.ok(sysvCall.clobbers.includes('rdi'));

  const msAdapter = semanticAbiAdapter(MICROSOFT_X64_ABI, { architecture: 'x86_64', platform: 'windows' });
  const msCall = msAdapter.classifyCall({
    call: {
      target: '0x140001000',
      callPrototype: {
        args: [{ type: 'f64' }, { type: 'f32' }],
        returnType: 'f32',
      },
    },
  });
  assert.equal(msCall.partial, false);
  assert.deepEqual(msCall.arguments.map((a) => a.reg), ['xmm0', 'xmm1']);
  assert.equal(msCall.returnReg, 'xmm0');
  assert.ok(msCall.clobbers.includes('ymm0'));
  assert.ok(msCall.clobbers.includes('ymm6'));
  assert.ok(msCall.clobbers.includes('zmmh6'));
  assert.ok(msCall.clobbers.includes('RFLAGS.CF'));
  assert.ok(!msCall.clobbers.includes('xmm6'));
  assert.ok(!msCall.clobbers.includes('rdi'));
  assert.ok(!msCall.clobbers.includes('rsi'));
});


test('Win64 call clobbers preserve xmm6-xmm15 low 128 bits while invalidating volatile ymm6-ymm15 upper lanes', async () => {
  const { createCapstoneX86Session } = await import('../phase5/helpers/capstone-session.mjs');
  const { dispatchX86MachineEffects } = await import('../../js/targets/architecture/x86_64/effects/index.js');
  const { createOriginSet, mergeOriginSets } = await import('../../js/core/identity/origin.js');
  const { createSemanticCfg } = await import('../../js/semantics/cfg/index.js');
  const {
    createSemanticIrFunction,
    lowerMachineEffectBundleToSemanticIrFragment,
  } = await import('../../js/semantics/ir/index.js');
  const { buildSemanticSsa } = await import('../../js/semantics/ssa/build.js');
  const { projectSemanticIrV2ToLegacyV1 } = await import('../../js/semantics/compat/semantic-ir-v2-to-v1.js');
  const { restoreCanonicalPreservedStateReads } = await import('../../js/ir-core.js');
  const { MICROSOFT_X64_ABI } = await import('../../js/targets/abi/microsoft-x64.js');
  const { SYSV_AMD64_ABI } = await import('../../js/targets/abi/sysv-amd64.js');
  const { semanticAbiAdapter } = await import('../../js/analysis/semantic-function-base.js');

  const win64 = semanticAbiAdapter(MICROSOFT_X64_ABI, { architecture: 'x86_64', platform: 'windows' });
  const sysv = semanticAbiAdapter(SYSV_AMD64_ABI, { architecture: 'x86_64', platform: 'linux' });

  assert.equal(win64.partialVectorClobbers().length, 10);
  assert.deepEqual(win64.partialVectorClobbers()[0], {
    architecturalReg: 'xmm6',
    physicalId: 'ymm6',
    preservedLowBits: 128,
    clobberedUpperLsb: 128,
    clobberedUpperBits: 128,
  });
  assert.equal(sysv.partialVectorClobbers().length, 0);

  const session = await createCapstoneX86Session();
  function projectAndRestore(name, steps, abiAdapter) {
    let addr = 0x140000000n;
    const blockId = 'bb_entry';
    const nodes = [];
    const values = [];
    const nodeIds = [];
    const instIds = [];
    const unknowns = [];
    for (let i = 0; i < steps.length; i += 1) {
      const [label, bytes] = steps[i];
      const [row] = session.decode(Uint8Array.from(bytes), addr);
      addr += BigInt(row.length);
      const instructionId = `${name}:i${i}:${label}`;
      const { result: bundle } = dispatchX86MachineEffects({ ...row, instructionId });
      instIds.push(instructionId);
      const frag = lowerMachineEffectBundleToSemanticIrFragment(bundle, {
        functionId: name,
        blockId,
        entryBlockId: blockId,
        addressWidthBits: 64,
      });
      values.push(...frag.values);
      nodes.push(...frag.nodes);
      unknowns.push(...frag.unknowns);
      for (const b of frag.blocks) if (b.id === blockId) nodeIds.push(...b.nodeIds);
    }
    const origin = mergeOriginSets(createOriginSet({ instructionIds: instIds }), ...nodes.map((n) => n.origin));
    const ir = createSemanticIrFunction({
      functionId: name,
      entryBlockId: blockId,
      blocks: [{ id: blockId, origin, nodeIds }],
      values,
      nodes,
      completeness: unknowns.length ? 'partial' : 'complete',
      unknowns,
      origin,
    });
    const cfg = createSemanticCfg({
      functionId: name,
      entryBlockId: blockId,
      blocks: [{ id: blockId, successors: [] }],
    });
    const ssa = buildSemanticSsa(ir, cfg);
    const v1 = projectSemanticIrV2ToLegacyV1(ir, { cfg, ssa, abiAdapter });
    // The normal projection must preserve a low-only value without a
    // separate facade restoration pass.
    const rawRead = v1.instructions.find((i) => i.row > (v1.instructions.find((j) => j.op === 'call')?.row ?? Infinity)
      && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
    const rawReadValue = rawRead?.args?.[0]?.value;
    const observer = restoreCanonicalPreservedStateReads(v1, abiAdapter);
    return { v1, observer, rawReadValue };
  }

  try {
    // 1. Win64: xmm6 value kept across call -> low 128 bits preserved.
    {
      const { v1, rawReadValue } = projectAndRestore('win64_xmm6_preserved', [
        ['movaps xmm6, xmm0', [0x0f, 0x28, 0xf0]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['movaps xmm0, xmm6', [0x0f, 0x28, 0xc6]],
        ['ret', [0xc3]],
      ], win64);
      const call = v1.instructions.find((i) => i.op === 'call');
      assert.equal(call.partialVectorClobbers.length, 10);
      const preWrite = v1.instructions.find((i) => i.row < call.row && i.extra?.stateWrite?.physicalIdentity?.registerId === 'ymm6');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
      assert.equal(postRead.args[0].value.id, preWrite.dst.id);
      assert.equal(postRead.extra.abiPreservedState, true);
      assert.equal(rawReadValue.id, preWrite.dst.id, 'ordinary projection preserves the low lane');
    }

    // 2. Win64: full 256-bit ymm6 read across call -> upper lanes volatile, must stay UNDEF.
    {
      const { v1 } = projectAndRestore('win64_ymm6_upper_clobbered', [
        ['vmovaps ymm6, ymm0', [0xc5, 0xfc, 0x28, 0xf0]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['vmovaps ymm0, ymm6', [0xc5, 0xfc, 0x28, 0xc6]],
        ['ret', [0xc3]],
      ], win64);
      const call = v1.instructions.find((i) => i.op === 'call');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
      assert.equal(postRead.args[0].value.kind, 'undef');
      assert.equal(postRead.args[0].value.def?.row, call.row);
      assert.notEqual(postRead.extra.abiPreservedState, true);
    }

    // 3. Win64: vmovaps ymm6 before call, movaps xmm0, xmm6 after call -> low 128 bits preserved.
    {
      const { v1 } = projectAndRestore('win64_ymm6_to_xmm6_low_preserved', [
        ['vmovaps ymm6, ymm0', [0xc5, 0xfc, 0x28, 0xf0]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['movaps xmm0, xmm6', [0x0f, 0x28, 0xc6]],
        ['ret', [0xc3]],
      ], win64);
      const call = v1.instructions.find((i) => i.op === 'call');
      const preWrite = v1.instructions.find((i) => i.row < call.row && i.extra?.stateWrite?.physicalIdentity?.registerId === 'ymm6');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
      assert.equal(postRead.args[0].value.id, preWrite.dst.id);
    }

    // 4. Win64: caller-saved xmm1 must remain clobbered.
    {
      const { v1 } = projectAndRestore('win64_xmm1_clobbered', [
        ['movaps xmm1, xmm0', [0x0f, 0x28, 0xc8]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['movaps xmm0, xmm1', [0x0f, 0x28, 0xc1]],
        ['ret', [0xc3]],
      ], win64);
      const call = v1.instructions.find((i) => i.op === 'call');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm1');
      assert.equal(postRead.args[0].value.kind, 'undef');
    }

    // 5. SysV AMD64: xmm6 is caller-saved and must remain clobbered.
    {
      const { v1 } = projectAndRestore('sysv_xmm6_clobbered', [
        ['movaps xmm6, xmm0', [0x0f, 0x28, 0xf0]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['movaps xmm0, xmm6', [0x0f, 0x28, 0xc6]],
        ['ret', [0xc3]],
      ], sysv);
      const call = v1.instructions.find((i) => i.op === 'call');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
      assert.equal(postRead.args[0].value.kind, 'undef');
    }
  } finally {
    session.close?.();
  }
});


test('Win64 partialVectorClobbers enforces low-128 vs upper-128 extract boundaries in direct-arg restoration', async () => {
  const { restoreCanonicalPreservedStateReads } = await import('../../js/ir-core.js');
  const { MICROSOFT_X64_ABI } = await import('../../js/targets/abi/microsoft-x64.js');
  const { semanticAbiAdapter } = await import('../../js/analysis/semantic-function-base.js');

  const win64 = semanticAbiAdapter(MICROSOFT_X64_ABI, { architecture: 'x86_64', platform: 'windows' });

  const preVal = { id: 1, reg: 'ymm6', kind: 'def', bits: 256, uses: [], def: null };
  const preWrite = { id: 1, op: 'mov', sub: null, block: 0, row: 0, dst: preVal, args: [], extra: {} };
  preVal.def = preWrite;

  const callInst = { id: 2, op: 'call', sub: null, block: 0, row: 1, dst: null, args: [], clobbers: [...win64.callerSaved()], extra: {} };
  const undefVal = { id: 2, reg: 'ymm6', kind: 'undef', bits: 256, uses: [], def: callInst };

  const lowOut = { id: 3, reg: null, kind: 'def', bits: 128, uses: [], def: null };
  const lowExtract = {
    id: 3, op: 'bfx', sub: 'extract', block: 0, row: 2, dst: lowOut,
    args: [{ value: undefVal, bits: 256 }],
    extra: { lsb: 0, width: 128 },
  };
  lowOut.def = lowExtract;

  const highOut = { id: 4, reg: null, kind: 'def', bits: 128, uses: [], def: null };
  const highExtract = {
    id: 4, op: 'bfx', sub: 'extract', block: 0, row: 3, dst: highOut,
    args: [{ value: undefVal, bits: 256 }],
    extra: { lsb: 128, width: 128 },
  };
  highOut.def = highExtract;
  undefVal.uses.push(lowExtract, highExtract);

  const projected = {
    blocks: [{ index: 0, insts: [preWrite, callInst, lowExtract, highExtract], phis: [] }],
    instructions: [preWrite, callInst, lowExtract, highExtract],
    values: [preVal, undefVal, lowOut, highOut],
    dominators: { 0: new Set([0]) },
  };

  const observer = restoreCanonicalPreservedStateReads(projected, win64);
  assert.equal(lowExtract.args[0].value.id, preVal.id, 'low [0..127] extract must restore pre-call ymm6');
  assert.equal(lowExtract.extra.abiPreservedState, true);
  assert.equal(highExtract.args[0].value.id, undefVal.id, 'upper [128..255] extract must stay call-clobbered undef');
  assert.notEqual(highExtract.extra.abiPreservedState, true);
  assert.equal(observer.count, 1);
});


test('Win64 partialVectorClobbers direct-arg rejects upper-lane BFX extract with argBits<=128 and preserves low bit width on non-BFX uses', async () => {
  const { restoreCanonicalPreservedStateReads } = await import('../../js/ir-core.js');
  const { MICROSOFT_X64_ABI } = await import('../../js/targets/abi/microsoft-x64.js');
  const { semanticAbiAdapter } = await import('../../js/analysis/semantic-function-base.js');

  const win64 = semanticAbiAdapter(MICROSOFT_X64_ABI, { architecture: 'x86_64', platform: 'windows' });

  // 1A: Non-BFX direct-arg reading low 128 bits of 256-bit ymm6 must keep argument.bits === 128 (not widen to 256)
  {
    const preVal = { id: 1, reg: 'ymm6', kind: 'def', bits: 256, uses: [], def: null };
    const preWrite = { id: 1, op: 'mov', sub: null, block: 0, row: 0, dst: preVal, args: [], extra: {} };
    preVal.def = preWrite;
    const callInst = { id: 2, op: 'call', sub: null, block: 0, row: 1, dst: null, args: [], clobbers: [...win64.callerSaved()], extra: {} };
    const undefVal = { id: 2, reg: 'ymm6', kind: 'undef', bits: 256, uses: [], def: callInst };
    const addOut = { id: 3, reg: null, kind: 'def', bits: 128, uses: [], def: null };
    const addInst = {
      id: 3, op: 'add', sub: null, block: 0, row: 2, dst: addOut,
      args: [{ value: undefVal, bits: 128 }],
      extra: {},
    };
    addOut.def = addInst;
    undefVal.uses.push(addInst);
    const projected = {
      blocks: [{ index: 0, insts: [preWrite, callInst, addInst], phis: [] }],
      instructions: [preWrite, callInst, addInst],
      values: [preVal, undefVal, addOut],
      dominators: { 0: new Set([0]) },
    };
    const observer = restoreCanonicalPreservedStateReads(projected, win64);
    assert.equal(observer.count, 1);
    assert.equal(addInst.args[0].value.id, preVal.id);
    assert.equal(addInst.args[0].bits, 128, 'non-BFX partial direct-arg must not widen argument.bits to 256');
    assert.equal(observer.records[0].afterBits, 128);
  }

  // 1B: Upper-lane BFX extract (lsb=128, width=128) with argument.bits=128 must NOT fall back to argBits<=128
  {
    const preVal = { id: 1, reg: 'ymm6', kind: 'def', bits: 256, uses: [], def: null };
    const preWrite = { id: 1, op: 'mov', sub: null, block: 0, row: 0, dst: preVal, args: [], extra: {} };
    preVal.def = preWrite;
    const callInst = { id: 2, op: 'call', sub: null, block: 0, row: 1, dst: null, args: [], clobbers: [...win64.callerSaved()], extra: {} };
    const undefVal = { id: 2, reg: 'ymm6', kind: 'undef', bits: 256, uses: [], def: callInst };
    const highOut = { id: 3, reg: null, kind: 'def', bits: 128, uses: [], def: null };
    const highExtract = {
      id: 3, op: 'bfx', sub: 'extract', block: 0, row: 2, dst: highOut,
      args: [{ value: undefVal, bits: 128 }],
      extra: { lsb: 128, width: 128 },
    };
    highOut.def = highExtract;
    undefVal.uses.push(highExtract);
    const projected = {
      blocks: [{ index: 0, insts: [preWrite, callInst, highExtract], phis: [] }],
      instructions: [preWrite, callInst, highExtract],
      values: [preVal, undefVal, highOut],
      dominators: { 0: new Set([0]) },
    };
    const observer = restoreCanonicalPreservedStateReads(projected, win64);
    assert.equal(observer.count, 0, 'upper-lane BFX extract must never be restored via argBits<=128 fallback');
    assert.equal(highExtract.args[0].value.id, undefVal.id);
  }
});

test('#10045: explicit call state writes block all low-lane facade restoration', async () => {
  const { restoreCanonicalPreservedStateReads } = await import('../../js/ir-core.js');
  const adapter = semanticAbiAdapter(MICROSOFT_X64_ABI, {architecture:'x86_64',platform:'windows'});
  for (const explicitlyWritten of [true,false]) {
    const before = {id:1,reg:'ymm6',kind:'def',bits:256,uses:[],def:null};
    const pre = {id:1,op:'mov',row:0,block:0,dst:before,args:[],extra:{}};
    before.def=pre;
    const call = {id:2,op:'call',row:1,block:0,dst:null,args:[],
      clobbers:[...adapter.callerSaved()],extra:{explicitStateWrites:explicitlyWritten?['ymm6']:['ymm7']}};
    const unknown = {id:2,reg:'ymm6',kind:'undef',bits:256,uses:[],def:call};
    const out = {id:3,reg:null,kind:'def',bits:128,uses:[],def:null};
    const low = {id:3,op:'bfx',sub:'extract',row:2,block:0,dst:out,
      args:[{value:unknown,bits:256}],extra:{lsb:0,width:128}};
    out.def=low; unknown.uses.push(low);
    const projected={blocks:[{index:0,insts:[pre,call,low],phis:[]}],
      instructions:[pre,call,low],values:[before,unknown,out],dominators:{0:new Set([0])}};
    const observer=restoreCanonicalPreservedStateReads(projected,adapter);
    assert.equal(low.args[0].value,explicitlyWritten?unknown:before);
    assert.equal(observer.count,explicitlyWritten?0:1);
  }
});

test('#10045: an opaque call cannot restore a Win64 lane overwritten by an earlier call', async () => {
  const { restoreCanonicalPreservedStateReads } = await import('../../js/ir-core.js');
  const adapter = semanticAbiAdapter(MICROSOFT_X64_ABI, {architecture:'x86_64',platform:'windows'});
  for (const writesYmm6 of [true, false]) {
    for (const layout of ['one-block', 'diamond', 'loop', 'unrelated']) {
      const before = {id:1,reg:'ymm6',kind:'def',bits:256,uses:[],def:null};
      const pre = {id:1,op:'mov',row:0,block:0,dst:before,args:[],extra:{}};
      before.def = pre;
      const overwrite = {id:2,op:'call',row:1,block:0,dst:null,args:[],
        extra:{explicitStateWrites:[writesYmm6 ? 'ymm6' : 'ymm7']}};
      const opaque = {id:3,op:'call',row:2,block:0,dst:null,args:[],extra:{}};
      const unknown = {id:2,reg:'ymm6',kind:'undef',bits:256,uses:[],def:opaque};
      const out = {id:3,reg:null,kind:'def',bits:128,uses:[],def:null};
      const low = {id:4,op:'bfx',sub:'extract',row:3,block:0,dst:out,
        args:[{value:unknown,bits:256}],extra:{lsb:0,width:128}};
      out.def = low;
      unknown.uses.push(low);
      let blocks = [{index:0,insts:[pre,overwrite,opaque,low],pred:[],phis:[]}];
      let dominators = {0:new Set([0])};
      if (layout !== 'one-block') {
        overwrite.block = 1;
        opaque.block = low.block = 2;
        blocks = [{index:0,insts:[pre],pred:[],phis:[]},
          {index:1,insts:[overwrite],pred:layout === 'loop' ? [2] : [0],phis:[]},
          {index:2,insts:[opaque,low],pred:layout === 'unrelated' ? [0] : [0,1],phis:[]}];
        dominators = {0:new Set([0]),1:new Set([0,1]),2:new Set([0,2])};
      }
      const projected = {blocks, instructions:[pre,overwrite,opaque,low],values:[before,unknown,out],dominators};
      const blocked = writesYmm6 && layout !== 'unrelated';
      const observer = restoreCanonicalPreservedStateReads(projected,adapter);
      assert.equal(low.args[0].value.id, blocked ? unknown.id : before.id, layout);
      assert.equal(observer.count, blocked ? 0 : 1, layout);
    }
  }
});
