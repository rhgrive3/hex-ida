import test from 'node:test';
import assert from 'node:assert/strict';

import { sliceIntraArm64, SLICE_EDGE_ROLE } from '../js/targets/architecture/arm64/intra-slice-arm64.js';
import {
  ARM64_IMPLICIT_BTI_LANDING_MNEMONICS,
  decorateArm64BtiGuardedPageEffects,
} from '../js/targets/architecture/arm64/effects/bti-guard-state.js';
import { liftArm64eEffects } from '../js/targets/architecture/arm64e/effects.js';
import { evexInfo } from '../js/targets/architecture/x86_64/effects/extended-state-helpers.js';
import { x86VectorEncodingInfo } from '../js/targets/architecture/x86_64/effects/simd.js';
import { parseCilMethodSignature, substituteCilMethodGeneric } from '../js/managed/cil/call-signature-types.js';
import { DARWIN_ARM64_ABI } from '../js/targets/abi/darwin-arm64.js';
import { validateWasmFunctionTypes } from '../js/managed/wasm/validator.js';

function packArm64Words(words) {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((w, idx) => view.setUint32(idx * 4, w >>> 0, true));
  return bytes;
}

// ---------------------------------------------------------------------------
// N7-1: arm64/intra-slice-arm64.js (with Gate 1 ADJUST)
// ---------------------------------------------------------------------------
test('N7-1: LDRSW/LDRSH/LDRSB Xt classified as loads, PRFM skipped, and STR XZR kills stack slot without x31 port', () => {
  // 0x1000: MOVZ X1, #7                 -> 0xd28000e1
  // 0x1004: STR  X1, [SP, #8]           -> 0xf90007e1 (dead store, killed by STR XZR below)
  // 0x1008: STR  XZR, [SP, #8]          -> 0xf90007ff (kills stack:8 via srcPort: 'imm')
  // 0x100c: PRFM PLDL1KEEP, [SP, #8]    -> 0xf98007e0 (prefetch hint — must NOT emit store/kill)
  // 0x1010: LDRSW X0, [SP, #8]          -> 0xb9800be0 (size=2, opc=2 -> STACK_LOAD into x0)
  const code = packArm64Words([
    0xd28000e1,
    0xf90007e1,
    0xf90007ff,
    0xf98007e0,
    0xb9800be0,
  ]);
  const res = sliceIntraArm64(code, 0x1000n, 'x0', 'backward');
  const vas = res.edges.map((e) => e.insnVa);

  // LDRSW at 0x1010 must be STACK_LOAD into x0
  const ldrswEdge = res.edges.find((e) => e.insnVa === 0x1010n);
  assert.ok(ldrswEdge, 'LDRSW must produce a slice edge for x0');
  assert.equal(ldrswEdge.role, SLICE_EDGE_ROLE.STACK_LOAD);
  assert.equal(ldrswEdge.dstPort, 'x0');
  assert.equal(ldrswEdge.srcPort, 'stack:8');

  // PRFM at 0x100c must be ignored completely
  assert.equal(vas.includes(0x100cn), false, 'PRFM must not emit a store edge');

  // STR XZR at 0x1008 must kill stack:8 with srcPort === 'imm' (no bogus x31 port)
  const strXzrEdge = res.edges.find((e) => e.insnVa === 0x1008n);
  assert.ok(strXzrEdge, 'STR XZR must emit a STACK_STORE edge to kill stack:8');
  assert.equal(strXzrEdge.role, SLICE_EDGE_ROLE.STACK_STORE);
  assert.equal(strXzrEdge.srcPort, 'imm');
  assert.equal(strXzrEdge.dstPort, 'stack:8');

  // Prior dead store at 0x1004 and MOVZ at 0x1000 must NOT leak past STR XZR kill
  assert.equal(vas.includes(0x1004n), false, 'dead STR X1 before STR XZR must be killed');
  assert.equal(vas.includes(0x1000n), false, 'dead MOVZ X1 before STR XZR must not leak');
  assert.equal(res.edges.some((e) => e.srcPort === 'x31' || e.dstPort === 'x31'), false);

  // LDR XZR, [SP, #8] (0xf94007ff) must emit no edge at all
  const ldrXzrCode = packArm64Words([0xf94007ff]);
  const ldrXzrRes = sliceIntraArm64(ldrXzrCode, 0x2000n, 'x31', 'backward');
  assert.equal(ldrXzrRes.edges.length, 0);
});

// ---------------------------------------------------------------------------
// N7-2: arm64/effects/bti-guard-state.js
// ---------------------------------------------------------------------------
test('N7-2: paciasppc and pacibsppc are recognized as implicit BTI landing pads', () => {
  assert.equal(ARM64_IMPLICIT_BTI_LANDING_MNEMONICS.has('paciasppc'), true);
  assert.equal(ARM64_IMPLICIT_BTI_LANDING_MNEMONICS.has('pacibsppc'), true);

  for (const [mnemonic, rawBytes] of [
    ['paciasppc', new Uint8Array([0x9f, 0x25, 0x03, 0xd5])],
    ['pacibsppc', new Uint8Array([0xdf, 0x25, 0x03, 0xd5])],
  ]) {
    const insn = {
      instructionId: `test:${mnemonic}`,
      address: 0x1000n,
      length: 4,
      mnemonic,
      opStr: '',
      rawBytes,
      operands: [],
    };
    const lifted = liftArm64eEffects(insn, { instructionId: insn.instructionId, featPauthLr: true });
    const decorated = decorateArm64BtiGuardedPageEffects(insn, lifted, {
      instructionId: insn.instructionId,
      btiGuardedPage: { state: 'guarded' },
      featBti: true,
    });
    const serialized = JSON.stringify(decorated);
    assert.equal(serialized.includes('implicit-cj'), true, `${mnemonic} must receive implicit-cj BTI landing decoration`);
    assert.equal(serialized.includes('branch-target-exception'), true, `${mnemonic} must carry branch-target-exception on guarded page`);
  }
});

// ---------------------------------------------------------------------------
// N7-3: x86_64/effects/extended-state-helpers.js & simd.js
// ---------------------------------------------------------------------------
test('N7-3: EVEX L\'L=11 with b=1 rejects memory operands stored in detail.operands', () => {
  const evexBytes = [0x62, 0xf1, 0x7c, 0x78]; // L'L=3 (0b11), b=1 (0x10)
  const rawBytes = new Uint8Array([...evexBytes, 0x58, 0x00]);
  const memInsn = {
    mnemonic: 'vaddps',
    rawBytes,
    detail: {
      prefixes: { vector: { kind: 'evex', bytes: evexBytes, offset: 0 } },
      operands: [
        { type: 'reg', reg: 'zmm0' },
        { type: 'reg', reg: 'zmm0' },
        { type: 'memory', mem: { base: 'rax' } },
      ],
    },
  };
  assert.equal(evexInfo(memInsn), null, 'evexInfo must reject EVEX L\'L=3 b=1 with memory operand in detail.operands');
  const vecMem = x86VectorEncodingInfo(memInsn);
  assert.equal(vecMem.valid, false, 'x86VectorEncodingInfo must reject EVEX L\'L=3 b=1 with memory operand in detail.operands');

  // Register-only rounding control (L'L=3, b=1, no memory operand) remains valid
  const regInsn = {
    ...memInsn,
    detail: {
      ...memInsn.detail,
      operands: [
        { type: 'reg', reg: 'zmm0' },
        { type: 'reg', reg: 'zmm0' },
        { type: 'reg', reg: 'zmm1' },
      ],
    },
  };
  assert.notEqual(evexInfo(regInsn), null);
  assert.equal(x86VectorEncodingInfo(regInsn).valid, true);
  assert.equal(x86VectorEncodingInfo(regInsn).vectorWidthBits, 512);
});

// ---------------------------------------------------------------------------
// N7-4: managed/cil/call-signature-types.js
// ---------------------------------------------------------------------------
test('N7-4: substituteCilMethodGeneric preserves shadowed MVAR scope inside nested generic fnPtr', () => {
  // Outer generic method (1 generic param) taking a generic fnPtr (2 generic params) whose param0 is !!1
  const sigBlob1 = new Uint8Array([
    0x10, 0x01, 0x01, 0x01,
    0x1b,
    0x10, 0x02, 0x01, 0x01,
    0x1e, 0x01,
  ]);
  const parsed1 = parseCilMethodSignature(sigBlob1);
  const sub1 = substituteCilMethodGeneric(parsed1.parameters[0], [{ stackType: 'int32', bits: 32, primitive: 'i4' }]);
  assert.equal(sub1.fnPtr.parameters[0].stackType, 'method-generic');
  assert.equal(sub1.fnPtr.parameters[0].genericIndex, 1);

  // Nested generic fnPtr (1 generic param) whose param0 is !!0 must NOT be replaced by outer arg0
  const sigBlob2 = new Uint8Array([
    0x10, 0x01, 0x01, 0x01,
    0x1b,
    0x10, 0x01, 0x01, 0x01,
    0x1e, 0x00,
  ]);
  const parsed2 = parseCilMethodSignature(sigBlob2);
  const sub2 = substituteCilMethodGeneric(parsed2.parameters[0], [{ stackType: 'int32', bits: 32, primitive: 'i4' }]);
  assert.equal(sub2.fnPtr.parameters[0].stackType, 'method-generic');
  assert.equal(sub2.fnPtr.parameters[0].genericIndex, 0);
});

// ---------------------------------------------------------------------------
// N7-5: targets/abi/darwin-arm64.js (with Gate 1 ADJUST)
// ---------------------------------------------------------------------------
test('N7-5: DARWIN_ARM64_ABI.classifyCallReturn accepts functionPrototype for non-long-double returns', () => {
  const proto = { returnType: 'u64', params: [] };
  const viaFunctionPrototype = DARWIN_ARM64_ABI.classifyCallReturn({ functionPrototype: proto });
  const viaCallPrototype = DARWIN_ARM64_ABI.classifyCallReturn({ callPrototype: proto });
  assert.deepEqual(viaFunctionPrototype, viaCallPrototype);
  assert.equal(viaFunctionPrototype.reg, 'x0');
  assert.equal(viaFunctionPrototype.bits, 64);

  // Absent prototype still cleanly returns null without fabricating metadata
  assert.equal(DARWIN_ARM64_ABI.classifyCallReturn({}), null);
});

// ---------------------------------------------------------------------------
// N7-6: managed/wasm/validator.js
// ---------------------------------------------------------------------------
test('N7-6: br_if constrains polymorphic stack after unreachable by popping and re-pushing label types', () => {
  // Invalid: block (result i32); unreachable; br_if 0; local.set 0 (i64); i32.const 0; end; end
  // After br_if 0, top of stack is concrete i32, so local.set 0 (i64) must fail with type mismatch.
  const invalidMod = {
    types: [{ params: [0x7e], results: [0x7f] }],
    functions: [0],
    codeBodies: [{
      locals: [],
      bytecode: new Uint8Array([
        0x02, 0x7f, // block (result i32)
        0x00,       // unreachable
        0x0d, 0x00, // br_if 0
        0x21, 0x00, // local.set 0 (i64) -> type mismatch against concrete i32!
        0x41, 0x00, // i32.const 0
        0x0b,       // end block
        0x0b,       // end func
      ]),
    }],
    imports: [], globals: [], memories: [], tables: [],
  };
  assert.throws(
    () => validateWasmFunctionTypes(0, invalidMod),
    /wasm-stack-type-mismatch/,
  );

  // Valid: block (result i32); unreachable; br_if 0; end; end
  const validMod = {
    types: [{ params: [], results: [0x7f] }],
    functions: [0],
    codeBodies: [{
      locals: [],
      bytecode: new Uint8Array([
        0x02, 0x7f, // block (result i32)
        0x00,       // unreachable
        0x0d, 0x00, // br_if 0 -> leaves concrete i32 on stack
        0x0b,       // end block (consumes i32, pushes i32)
        0x0b,       // end func
      ]),
    }],
    imports: [], globals: [], memories: [], tables: [],
  };
  const validRes = validateWasmFunctionTypes(0, validMod);
  assert.equal(validRes.complete, true);
});
