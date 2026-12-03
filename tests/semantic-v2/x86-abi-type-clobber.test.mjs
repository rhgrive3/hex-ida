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
