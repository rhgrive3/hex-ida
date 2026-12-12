import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SYSV_AMD64_ABI, SYSV_AMD64_ILP32_ABI,
  classifySysVAMD64Arguments, classifySysVAMD64CallReturn, classifySysVAMD64FunctionReturn,
} from '../../js/targets/abi/sysv-amd64.js';
import {
  MICROSOFT_X64_ABI,
  classifyMicrosoftX64Arguments, classifyMicrosoftX64CallReturn, classifyMicrosoftX64FunctionReturn,
} from '../../js/targets/abi/microsoft-x64.js';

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


test('Microsoft x64 keeps pointers and integer spellings in integer registers and recognizes all scalar float widths', () => {
  const args = classifyMicrosoftX64Arguments({ callPrototype: { args: [
    { type: 'const f32' }, { type: 'f64 *' }, { type: 'uint16_t' }, { type: 'fp16' }
  ] } });
  assert.deepEqual(args.arguments.map(a => a.reg), ['xmm0', 'rdx', 'r8', 'xmm3']);
  assert.deepEqual(args.arguments.map(a => a.bits), [32, 64, 16, 16]);
  for (const [returnType, bits] of [['f16',16],['fp16',16],['half',16],['f32',32],['f64',64],['float',32],['double',64]]) {
    assert.deepEqual(classifyMicrosoftX64CallReturn({ callPrototype: { returnType } }), { reg:'xmm0', bits });
    assert.deepEqual(classifyMicrosoftX64FunctionReturn({ functionPrototype: { returnType } }), { reg:'xmm0', bits });
  }
  assert.deepEqual(classifyMicrosoftX64CallReturn({ callPrototype: { returnType:'f64 *' } }), { reg:'rax', bits:64 });
});


test('explicit scalar return metadata overrides inherited floating hint', () => {
  for (const [call, fn] of [[classifySysVAMD64CallReturn, classifySysVAMD64FunctionReturn], [classifyMicrosoftX64CallReturn, classifyMicrosoftX64FunctionReturn]]) {
    const prototype = { returnType:'double', floating:true };
    for (const options of [{returnType:'int',returnClass:'integer',returnBits:32}, {returnType:'int',returnClass:'integer',returnBits:32,floating:false}]) {
      assert.equal(call({callPrototype:prototype}, options).reg, 'rax');
      assert.equal(fn({functionPrototype:prototype,...options}).reg, 'rax');
    }
    assert.equal(call({callPrototype:prototype}).reg, 'xmm0');
  }
});

test('#10045: scalar-width override does not coerce a string to a register width', () => {
  const prototype = { returnType:'__m256', returnBits:256, vector:true };
  for (const classify of [classifySysVAMD64CallReturn, classifyMicrosoftX64CallReturn]) {
    const input = { callPrototype:prototype };
    assert.equal(classify(input, { returnType:'int', returnBits:'32' }).partial, true);
    assert.deepEqual(classify(input, { returnType:'int', returnBits:32 }), { reg:'rax', bits:32 });
  }
});

test('#10045: resubmitting a vector typedef name keeps its proven vector return bank', () => {
  const prototype = { returnType:'AliasV', returnBits:128, vector:true };
  for (const classify of [classifySysVAMD64CallReturn, classifyMicrosoftX64CallReturn]) {
    assert.equal(classify({ callPrototype:prototype }, { returnType:'AliasV' }).reg, 'xmm0');
  }
});

test('#10045: floating return class selects the FP bank', () => {
  const prototype = { returnType:'double', returnBits:64 };
  for (const classify of [classifySysVAMD64CallReturn, classifyMicrosoftX64CallReturn]) {
    assert.deepEqual(classify({ callPrototype:prototype }, { returnClass:'floating' }), { reg:'xmm0', bits:64 });
  }
});


test('#10045: repeated explicit integer type overrides stale prototype FP/vector evidence', () => {
  for (const classify of [classifySysVAMD64CallReturn, classifyMicrosoftX64CallReturn]) {
    for (const hint of [{ floating:true }, { vector:true }, { returnClass:'floating' }]) {
      const prototype = { returnType:'uint64_t', returnBits:64, ...hint };
      assert.deepEqual(classify({ callPrototype:prototype }, { returnType:'uint64_t' }), { reg:'rax', bits:64 });
    }
    const alias = { returnType:'AliasV', returnBits:128, vector:true };
    assert.equal(classify({ callPrototype:alias }, { returnType:'AliasV' }).reg, 'xmm0');
  }
});


test('#10045: qualified vector typedefs retain their independently proven bank and width', () => {
  for (const classify of [classifySysVAMD64CallReturn, classifyMicrosoftX64CallReturn]) {
    for (const name of ['project::u32', 'project::uint64_t', 'project::i16']) {
      const prototype = { returnType:name, returnBits:128, vector:true };
      const result = classify({ callPrototype:prototype }, { returnType:name });
      assert.equal(result.reg, 'xmm0');
      assert.equal(result.bits, 128);
    }
  }
});

test('#10045: explicit scalar return type replaces inherited pointer bank evidence', () => {
  for (const [call, fn] of [[classifySysVAMD64CallReturn, classifySysVAMD64FunctionReturn],
    [classifyMicrosoftX64CallReturn, classifyMicrosoftX64FunctionReturn]]) {
    for (const hint of [{pointer:true}, {isPointer:true}, {returnClass:'pointer'}, {abiClass:'ptr'}]) {
      const prototype = {returnType:'void *',returnBits:64,...hint};
      assert.deepEqual(call({callPrototype:prototype}, {returnType:'float'}), {reg:'xmm0',bits:32});
      assert.deepEqual(fn({functionPrototype:prototype,returnType:'float'}), {reg:'xmm0',bits:32});
      assert.deepEqual(call({callPrototype:prototype}), {reg:'rax',bits:64});
    }
    const alias = {returnType:'OpaquePtr',returnBits:64,pointer:true};
    assert.deepEqual(call({callPrototype:alias}, {returnType:'OpaquePtr'}), {reg:'rax',bits:64});
    assert.deepEqual(call({callPrototype:{returnType:'float',returnBits:32}}, {returnType:'float *',returnBits:64}), {reg:'rax',bits:64});
  }
});

test('#10045: whitespace differences preserve opaque pointer and vector return evidence', () => {
  for (const [call, fn] of [[classifySysVAMD64CallReturn, classifySysVAMD64FunctionReturn],
    [classifyMicrosoftX64CallReturn, classifyMicrosoftX64FunctionReturn]]) {
    for (const [alias, hint, reg, bits] of [['VectorPtr', {pointer:true}, 'rax', 64],
      ['Vec4', {vector:true}, 'xmm0', 128]]) {
      const spellings = [`const  ${alias}`, `const\t${alias}`, `const ${alias}`];
      for (const name of spellings) {
        const prototype = {returnType:name,returnBits:bits,...hint};
        for (const returnType of spellings) {
          for (const result of [call({callPrototype:prototype}, {returnType}),
            fn({functionPrototype:prototype,returnType})]) {
            assert.equal(result.reg, reg);
            assert.equal(result.bits, bits);
          }
        }
      }
    }
  }
});
