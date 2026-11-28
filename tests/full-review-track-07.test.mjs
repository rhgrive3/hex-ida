import test from 'node:test';
import assert from 'node:assert/strict';

import { liftArm64eEffects } from '../js/targets/architecture/arm64e/effects.js';
import { architecturePluginV2 } from '../js/targets/architecture/index.js';
import {
  evalArm64Deobf,
  DEOBF_EVAL_KIND,
  OPAQUE_PREDICATE_RESULT,
} from '../js/targets/architecture/arm64/deobf-eval-arm64.js';
import { liftCilMethod } from '../js/managed/cil/lifter.js';
import { liftJvmMethod } from '../js/managed/jvm/lifter.js';
import { captureDexValidationMetadata } from '../js/managed/dex/validation-base.js';
import { adaptManagedImage } from '../js/managed/adapter.js';
import {
  classifyMicrosoftVectorcallCallReturn,
  classifyMicrosoftVectorcallFunctionReturn,
} from '../js/targets/abi/microsoft-vectorcall.js';
import { SYSV_AMD64_ILP32_ABI } from '../js/targets/abi/index.js';
import { resolveX86SwitchTables } from '../js/targets/architecture/x86_64/jump-table.js';
import { DebugAdapterError } from '../js/debug/adapter.js';
import {
  LLDBCompatibleAdapter,
  LocalFunctionSandboxAdapter,
} from '../js/adapters/index.js';

function u32le(words) {
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  words.forEach((w, i) => view.setUint32(i * 4, w >>> 0, true));
  return out;
}

function makeCilImage(bytecode, extra = {}) {
  return {
    moduleId: 'mod:cil:test',
    vmSpecEdition: 'ecma-335-6th',
    requires32Bit: true,
    requires64Bit: false,
    methodBodies: [{
      headerOffset: 0x200,
      codeOffset: 0x201,
      maxStack: 8,
      isTiny: true,
      bytecode: new Uint8Array(bytecode),
      exceptionClauses: [],
    }],
    methods: [{
      token: 0x06000001,
      name: 'TestMethod',
      bodyOffset: 0x200,
      rva: 0x2050,
    }],
    ...extra,
  };
}

function makeCilAuthority(returnValue = { stackType: 'int32', bits: 32 }, parameters = []) {
  return {
    complete: true,
    bodyOffset: 0x200,
    token: 0x06000001,
    signature: {
      hasThis: false,
      parameters,
      returnValue,
    },
  };
}

function makeJvmClass(bytecode) {
  return {
    moduleId: 'mod:jvm:test',
    vmSpecEdition: 'jvms-21',
    className: 'TestClass',
    constantPool: [],
    methods: [{
      name: 'test',
      descriptor: '()V',
      accessFlags: 0x0001,
      code: {
        offset: 0x100,
        maxStack: 8,
        maxLocals: 4,
        bytecode: new Uint8Array(bytecode),
        exceptionTable: [],
      },
    }],
  };
}

// T7-H1: ARM64e RETAASPPCR / RETABSPPCR modifier register allows xzr and rejects sp
test('T7-H1: RETAASPPCR and RETABSPPCR accept xzr and reject sp', () => {
  const arm64e = architecturePluginV2('arm64e');
  for (const mnemonic of ['retaasppcr', 'retabsppcr']) {
    const valid = arm64e.liftExact(
      { instructionId: `insn:${mnemonic}:xzr`, mnemonic, operands: [{ k: 'reg', cls: 'zr', num: 31, text: 'xzr' }], address: 0x1000n },
      { address: 0x1000n },
    );
    assert.equal(valid.completeness, 'exact-with-intrinsic', `${mnemonic} xzr must lift cleanly`);

    const invalid = liftArm64eEffects(
      { instructionId: `insn:${mnemonic}:sp`, mnemonic, operands: [{ k: 'reg', cls: 'sp', num: 31, text: 'sp' }], address: 0x1000n },
      { address: 0x1000n },
    );
    assert.equal(invalid.completeness, 'partial', `${mnemonic} sp must be rejected`);
  }
});

// T7-H2: ARM64 deobf-eval writeStack clears definedMask on unknown value or unknown address
test('T7-H2: evalArm64Deobf invalidates stack slots on unknown-value and unknown-address STR', () => {
  // 1. movz x1, #0x42        (0xd2800841)
  // 2. str  x1, [sp, #8]     (0xf90007e1) -> known value 0x42 at [sp+8]
  // 3. str  x0, [sp, #8]     (0xf90007e0) -> x0 is unknown -> must clear [sp+8] definedMask
  // 4. ldr  x2, [sp, #8]     (0xf94007e2) -> must NOT read stale 0x42
  // 5. cbz  x2, +8           (0xb4000042) -> must NOT be classified as always/never taken
  const code1 = u32le([0xd2800841, 0xf90007e1, 0xf90007e0, 0xf94007e2, 0xb4000042]);
  const res1 = evalArm64Deobf(code1, { baseVa: 0x1000n });
  const resolvedPreds = res1.opaquePredicates.filter(
    (p) => p.result === OPAQUE_PREDICATE_RESULT.ALWAYS_TAKEN || p.result === OPAQUE_PREDICATE_RESULT.NEVER_TAKEN,
  );
  assert.equal(resolvedPreds.length, 0, 'stale stack value must not produce a proven opaque predicate');
  assert.equal(
    res1.records.filter((r) => r.kind === DEOBF_EVAL_KIND.STACK_LDR).length,
    0,
    'LDR after unknown-value STR must not record a concrete STACK_LDR',
  );

  // Unknown-address STR: str x1, [x0, #0] (0xf9000001) where x0 is unknown must clear stack
  const code2 = u32le([0xd2800841, 0xf90007e1, 0xf9000001, 0xf94007e2]);
  const res2 = evalArm64Deobf(code2, { baseVa: 0x2000n });
  assert.equal(
    res2.records.filter((r) => r.kind === DEOBF_EVAL_KIND.STACK_LDR).length,
    0,
    'LDR after unknown-address STR must not read stale stack bytes',
  );
});

// T7-H3: CIL switch charges value budget and checks AbortSignal
test('T7-H3: CIL switch charges value budget and honors AbortSignal', () => {
  // ldc.i4.0 (0x16), switch count=16 (0x45 + 4B count + 16*4B deltas), ret (0x2a)
  const count = 16;
  const code = new Uint8Array(1 + 1 + 4 + count * 4 + 1);
  const view = new DataView(code.buffer);
  code[0] = 0x16;
  code[1] = 0x45;
  view.setUint32(2, count, true);
  code[code.length - 1] = 0x2a;
  const image = makeCilImage(code);
  const auth = makeCilAuthority(null);

  assert.throws(
    () => liftCilMethod(0, image, { budget: { maxValues: 8 } }, auth),
    /vm-effect-resource-limit-values/,
  );

  const ac = new AbortController();
  ac.abort();
  assert.throws(
    () => liftCilMethod(0, image, { signal: ac.signal }, auth),
    /abort/i,
  );
});

// T7-H4: CIL managed-family split loop shares cumulative budget and preserves widthRun across segments
test('T7-H4: CIL managed-family split loop enforces cumulative maxOperations and propagates stack width', () => {
  // 1. Cumulative budget: 6x (nop, ldlen) + ret = 13 ops; maxOperations: 5 must fail during loop
  const manyManaged = [];
  for (let i = 0; i < 6; i++) manyManaged.push(0x00, 0x8e);
  manyManaged.push(0x2a);
  assert.throws(
    () => liftCilMethod(0, makeCilImage(manyManaged), { budget: { maxOperations: 5 } }, makeCilAuthority(null)),
    /vm-effect-resource-limit-operations/,
  );

  // 2. Stack width propagation across managed-family instruction:
  // ldarg.0 (0x02), ldc.i4.0 (0x16), ldelem.i4 (0x94), ldc.i4.1 (0x17), add (0x58), ret (0x2a)
  const seq = [0x02, 0x16, 0x94, 0x17, 0x58, 0x2a];
  const auth = makeCilAuthority({ stackType: 'int32', bits: 32 }, [{ stackType: 'object-ref' }]);
  const lifted = liftCilMethod(0, makeCilImage(seq), {}, auth);
  const addBundle = lifted.bundles.find((b) => b.mnemonic === 'add');
  assert.ok(addBundle, 'add bundle should exist');
  assert.equal(addBundle.completeness, 'exact', 'add after ldelem.i4 should remain exact via propagated widthRun');
});

// T7-H5: arm64 PAC dispatch handles pacm and hint #0x27 for pacEnabled true/false
test('T7-H5: arm64 dispatch routes pacm and hint #0x27 under pacEnabled true and false', () => {
  const arm64 = architecturePluginV2('arm64');

  const pacmOn = arm64.liftExact({ instructionId: 'insn:pacm:on', mnemonic: 'pacm', operands: [], word: 0xd50324ff }, { pacEnabled: true, pacmEnabled: true });
  assert.ok(pacmOn && pacmOn.completeness !== 'unknown');
  assert.ok(pacmOn.operations.some((op) => op.intrinsicId === 'arm64e.pauth.pacm'));

  const hintOnWord = arm64.liftExact({ instructionId: 'insn:hint27:onw', mnemonic: 'hint', operands: [{ k: 'imm', value: 0x27 }], word: 0xd50324ff }, { pacEnabled: true, pacmEnabled: true });
  assert.ok(hintOnWord && hintOnWord.operations.some((op) => op.intrinsicId === 'arm64e.pauth.pacm'));
  const hintOnAlias = arm64.liftExact({ instructionId: 'insn:hint27:on', mnemonic: 'hint', operands: [{ k: 'imm', value: 0x27 }] }, { pacEnabled: true, pacmEnabled: true });
  assert.equal(hintOnAlias.metadata?.pacmAliasCandidate, true);

  const pacmOff = arm64.liftExact({ instructionId: 'insn:pacm:off', mnemonic: 'pacm', operands: [] }, { pacEnabled: false });
  assert.equal(pacmOff.completeness, 'exact');
  assert.equal(pacmOff.operations.length, 0);
  assert.equal(pacmOff.statePreservation?.proven, true);

  const hintOff = arm64.liftExact({ instructionId: 'insn:hint27:off', mnemonic: 'hint', operands: [{ k: 'imm', value: 0x27 }] }, { pacEnabled: false });
  assert.equal(hintOff.completeness, 'exact');
  assert.equal(hintOff.operations.length, 0);
  assert.equal(hintOff.statePreservation?.proven, true);
});

// T7-M1: Microsoft __vectorcall return handles prototype.vector and prototype.indirectResult
test('T7-M1: Microsoft __vectorcall return classifies vector:true and indirectResult:true', () => {
  const vec = classifyMicrosoftVectorcallCallReturn(
    { callPrototype: { returnType: 'v4f', vector: true, returnBits: 128 } },
  );
  assert.equal(vec.reg, 'xmm0');
  assert.equal(vec.bits, 128);
  assert.equal(vec.abiClass, 'vector');

  const ind = classifyMicrosoftVectorcallFunctionReturn({
    functionPrototype: { returnType: 'BigStruct', indirectResult: true, returnBytes: 64 },
  });
  assert.equal(ind.indirect, true);
  assert.equal(ind.hiddenResultPointer?.input, 'rcx');
});

// T7-M2: RemoteDebugAdapter.writeRegister accepts x86_64 and RISC-V registers while rejecting invalid names
test('T7-M2: RemoteDebugAdapter writeRegister accepts x86_64 and RISC-V registers', async () => {
  const requests = [];
  const transport = { send() {} };
  const adapter = new LLDBCompatibleAdapter(transport);
  adapter.connected = true;
  adapter.protocol = {
    async request(method, params) {
      requests.push({ method, params });
      return { ok: true };
    },
  };
  await adapter.writeRegister('rax', 0x1234n);
  await adapter.writeRegister('a0', 42);
  assert.deepEqual(
    requests.filter((r) => r.method === 'writeRegister').map((r) => r.params),
    [
      { reg: 'rax', value: '4660', threadId: undefined },
      { reg: 'a0', value: '42', threadId: undefined },
    ],
  );
  assert.throws(
    () => adapter.writeRegister('bad reg!', 1n),
    (err) => err instanceof DebugAdapterError && err.code === 'invalid-register',
  );
});

// T7-M3: LocalFunctionSandboxAdapter.stepInto clears stopCode and resumable stops
test('T7-M3: LocalFunctionSandboxAdapter.stepInto clears stopCode and max-steps stop state', async () => {
  const adapter = new LocalFunctionSandboxAdapter({});
  let stepCalled = 0;
  const fakeEmulator = {
    stopped: 'max-steps',
    stopCode: 'max-steps',
    pc: 0x1000n,
    sp: 0x2000n,
    x: new BigUint64Array(31),
    trace: [],
    get(index) { return this.x[index] ?? 0n; },
  };
  const fakeSandbox = {
    emulator: fakeEmulator,
    async step() {
      stepCalled++;
      assert.equal(fakeEmulator.stopped, null, 'stopped must be cleared before step');
      assert.equal(fakeEmulator.stopCode, null, 'stopCode must be cleared before step');
      fakeEmulator.pc += 4n;
      return { ok: true, text: 'nop', reason: null };
    },
    state() { return { pc: fakeEmulator.pc }; },
  };
  adapter.sandbox = fakeSandbox;
  await adapter.stepInto();
  assert.equal(stepCalled, 1);
});

// T7-M4: x86_64 jump-table invalidates destination register on non-immediate sub and stack on memory-dest add
test('T7-M4: x86_64 jump-table invalidates stale register/stack state on sub reg,reg and add [mem],reg', () => {
  const regOp = (id, physicalId = id, viewBits = 64, physicalBits = 64, lsb = 0, access = 'read-write') => ({
    type: 'register',
    access,
    register: { id, physicalId, viewBits, physicalBits, lsb },
  });
  const immOp = (value) => ({ type: 'immediate', access: 'read', value: BigInt(value) });
  const memOp = ({ base = null, index = null, scale = 1, displacement = 0n, widthBits = 64, addressSizeBits = 64, access = 'read' }) => ({
    type: 'memory',
    access,
    widthBits,
    memory: { base, index, scale, displacement: BigInt(displacement), segment: null, addressSizeBits },
  });
  const makeInsn = (address, length, mnemonic, operands) => ({
    address,
    length,
    mnemonic,
    instructionFamily: mnemonic,
    detailStatus: 'complete',
    detail: { operands },
  });
  const int32LEHex = (vals) => {
    const buf = new ArrayBuffer(vals.length * 4);
    const view = new DataView(buf);
    vals.forEach((v, i) => view.setInt32(i * 4, v, true));
    return Buffer.from(buf).toString('hex');
  };
  const rax = regOp('rax');
  const rbx = regOp('rbx');
  const rcx = regOp('rcx');
  const rdx = regOp('rdx');
  const rbp = { id: 'rbp', physicalId: 'rbp', viewBits: 64, physicalBits: 64, lsb: 0 };
  const rip = { id: 'rip', physicalId: 'rip', viewBits: 64, physicalBits: 64, lsb: 0 };

  function buildSequence(mode) {
    const insns = [];
    let pc = 0x1000n;
    insns.push(makeInsn(pc, 4, 'cmp', [rax, immOp(1n)])); pc += 4n;
    const jaIdx = insns.length;
    insns.push(makeInsn(pc, 2, 'ja', [immOp(0n)])); pc += 2n;
    if (mode === 'stack-baseline' || mode === 'stack-clobber') {
      insns.push(makeInsn(pc, 4, 'mov', [memOp({ base: rbp, displacement: -8n, access: 'write' }), rax])); pc += 4n;
      if (mode === 'stack-clobber') {
        insns.push(makeInsn(pc, 4, 'add', [memOp({ base: rbp, displacement: -8n, access: 'read-write' }), rcx])); pc += 4n;
      }
      insns.push(makeInsn(pc, 4, 'mov', [rax, memOp({ base: rbp, displacement: -8n, access: 'read' })])); pc += 4n;
    } else if (mode === 'sub-clobber') {
      insns.push(makeInsn(pc, 3, 'sub', [rax, rbx])); pc += 3n;
    }
    insns.push(makeInsn(pc, 7, 'lea', [rdx, memOp({ base: rip, displacement: 0x200n })]));
    const tableAddr = pc + 7n + 0x200n;
    pc += 7n;
    insns.push(makeInsn(pc, 4, 'movsxd', [rcx, memOp({ base: rdx.register, index: rax.register, scale: 4, widthBits: 32 })])); pc += 4n;
    insns.push(makeInsn(pc, 3, 'add', [rcx, rdx])); pc += 3n;
    insns.push(makeInsn(pc, 2, 'jmp', [rcx])); pc += 2n;
    const case0Addr = pc; insns.push(makeInsn(pc, 1, 'ret', [])); pc += 1n;
    const case1Addr = pc; insns.push(makeInsn(pc, 1, 'ret', [])); pc += 1n;
    const defaultAddr = pc; insns.push(makeInsn(pc, 1, 'ret', []));
    insns[jaIdx].detail.operands[0] = immOp(defaultAddr);
    const tableBytes = int32LEHex([Number(case0Addr - tableAddr), Number(case1Addr - tableAddr)]);
    const segments = [{ relativeAddress: (tableAddr - 0x1000n).toString(), bytes: tableBytes }];
    return { insns, segments };
  }

  const base = buildSequence('baseline');
  assert.equal(resolveX86SwitchTables(base.insns, base.segments).length, 1, 'baseline switch table must resolve');

  const subClobber = buildSequence('sub-clobber');
  assert.equal(resolveX86SwitchTables(subClobber.insns, subClobber.segments).length, 0, 'sub rax, rbx must invalidate bounded index register');

  const stackBase = buildSequence('stack-baseline');
  assert.equal(resolveX86SwitchTables(stackBase.insns, stackBase.segments).length, 1, 'stack-spilled index baseline must resolve');

  const stackClobber = buildSequence('stack-clobber');
  assert.equal(resolveX86SwitchTables(stackClobber.insns, stackClobber.segments).length, 0, 'add [rbp-8], rcx must invalidate spilled stack slot');
});

// T7-M5: JVM dup preserves category-1 for pop2 and rejects category-2 top
test('T7-M5: JVM dup preserves category-1 for subsequent pop2 and flags category-2 top as partial', () => {
  const valid = liftJvmMethod(0, makeJvmClass([0x04, 0x59, 0x58, 0xb1]));
  const pop2 = valid.bundles.find((b) => b.mnemonic === 'pop2');
  assert.equal(pop2.completeness, 'exact', 'pop2 after iconst_1; dup must be exact');

  const invalid = liftJvmMethod(0, makeJvmClass([0x09, 0x59, 0xb1]));
  const dup = invalid.bundles.find((b) => b.mnemonic === 'dup');
  assert.equal(dup.completeness, 'partial', 'dup on category-2 long must be partial');
  assert.ok(dup.unknownEffects.some((e) => e.reason === 'jvm-dup-category2-top-invalid'));
});

// T7-M6: CIL dup preserves stack-top width and integral/float authority
test('T7-M6: CIL dup preserves stack width/type for subsequent add and ceq', () => {
  const liftedAdd = liftCilMethod(0, makeCilImage([0x1b, 0x25, 0x58, 0x2a]), {}, makeCilAuthority());
  const addBundle = liftedAdd.bundles.find((b) => b.mnemonic === 'add');
  assert.equal(addBundle.completeness, 'exact', 'add after ldc.i4.5; dup must be exact');

  const liftedCeq = liftCilMethod(0, makeCilImage([0x1b, 0x25, 0xfe, 0x01, 0x2a]), {}, makeCilAuthority());
  const ceqBundle = liftedCeq.bundles.find((b) => b.mnemonic === 'ceq');
  assert.equal(ceqBundle.completeness, 'exact', 'ceq after ldc.i4.5; dup must be exact');
});

// T7-M7: DEX validation-base rejects 5th-byte 32-bit ULEB128 overflow via shared leb128.js
test('T7-M7: DEX validation-base rejects 5th-byte ULEB128 32-bit overflow', () => {
  const raw = new Uint8Array(80);
  const view = new DataView(raw.buffer);
  const codeOff = 16;
  view.setUint16(codeOff + 0, 1, true);
  view.setUint16(codeOff + 2, 0, true);
  view.setUint16(codeOff + 4, 0, true);
  view.setUint16(codeOff + 6, 1, true);
  view.setUint32(codeOff + 8, 0, true);
  view.setUint32(codeOff + 12, 1, true);
  view.setUint32(codeOff + 20, 0, true);
  view.setUint16(codeOff + 24, 1, true);
  view.setUint16(codeOff + 26, 0, true);
  raw.set([0x80, 0x80, 0x80, 0x80, 0x10], codeOff + 28);

  const image = {
    rawBytes: raw,
    methods: [{ classType: 'LT;', name: 'f', proto: { returnType: 'V', parameters: [] } }],
    classes: [{
      classType: 'LT;',
      directMethods: [{ methodIdx: 0, accessFlags: 0x0008, codeOff }],
      virtualMethods: [],
    }],
    types: ['LT;'],
    fields: [],
    strings: [],
  };
  const decoded = captureDexValidationMetadata(0, image);
  assert.equal(decoded.exceptionComplete, false, '5th-byte ULEB128 overflow must mark exceptionComplete false');
  assert.ok(
    decoded.structuralErrors.some((e) => String(e.detail || e.code || '').includes('dex-validation-malformed-uleb128')),
    'structuralErrors must report dex-validation-malformed-uleb128',
  );
});

// T7-L1: SYSV_AMD64_ILP32_ABI is exported from js/targets/abi/index.js
test('T7-L1: SYSV_AMD64_ILP32_ABI is exported from js/targets/abi/index.js', () => {
  assert.ok(SYSV_AMD64_ILP32_ABI);
  assert.equal(SYSV_AMD64_ILP32_ABI.id, 'sysv-amd64-ilp32');
});

// T7-L2: adaptManagedImage handles cil and jvm explicitly with proper endianness
test('T7-L2: adaptManagedImage supports cil/jvm with accurate endianness and rejects unknown frontends', () => {
  const jvmImg = adaptManagedImage(makeJvmClass([0xb1]), { frontendId: 'jvm', bytes: new Uint8Array([0xca, 0xfe, 0xba, 0xbe]) });
  assert.equal(jvmImg.endian, 'big');
  assert.equal(jvmImg.platform, 'jvm');
  assert.equal(jvmImg.functions.length, 1);
  assert.equal(jvmImg.functions[0].name, 'TestClass.test');

  const cilImg = adaptManagedImage(makeCilImage([0x2a], { requires64Bit: true, requires32Bit: false }), { frontendId: 'cil', bytes: new Uint8Array([0x4d, 0x5a]) });
  assert.equal(cilImg.endian, 'little');
  assert.equal(cilImg.bits, 64);
  assert.equal(cilImg.platform, 'dotnet');
  assert.equal(cilImg.functions.length, 1);

  assert.throws(
    () => adaptManagedImage({}, { frontendId: 'unknown-vm', bytes: new Uint8Array(0) }),
    /managed-adapter-unsupported-frontend/,
  );
});
