import assert from 'node:assert/strict';

// Model the dedicated receiver worker realm used by the production semantic
// revalidation path so markReceiverRevalidatedX86Row can brand canonical rows.
globalThis.WorkerGlobalScope = class WorkerGlobalScope {};
Object.setPrototypeOf(globalThis, WorkerGlobalScope.prototype);
globalThis.__HEX_PROTECTED_WORKER_LOGICAL_PATH__ = 'js/targets/architecture/x86_64/semantic-revalidation-worker.js';

const { createCapstoneX86Session } = await import('../phase5/helpers/capstone-session.mjs');
const { createX86DecodedInstruction } = await import('../../js/targets/architecture/x86_64/decoded-instruction.js');
const { liftX86MachineEffects } = await import('../../js/targets/architecture/x86_64/effects/index.js');
const { classifyEvexCategory, liftEvex } = await import('../../js/targets/architecture/x86_64/effects/extended-state-evex.js');
const {
  evexInfo,
  physicalIds,
  trustedCapstoneInstruction,
  vectorIndex,
} = await import('../../js/targets/architecture/x86_64/effects/extended-state-helpers.js');
const {
  hasReceiverRevalidatedX86Row,
  markReceiverRevalidatedX86Row,
} = await import('../../js/targets/architecture/x86_64/runtime-provenance.js');
const { X86_LONG64_DECODER_WITNESSES } = await import('../../tools/validation/machine-effects/fixtures/x86-long64-decoder-witnesses.mjs');
const { bytesFromX86Long64WitnessHex } = await import('../../tools/validation/machine-effects/x86-long64-decoder-denominator.mjs');

const PROVENANCE_REASON = 'x86-evex-trusted-decoder-provenance-required';

const EXPECTED_43_FAMILIES = [
  'v4fmaddps',
  'v4fmaddss',
  'v4fnmaddps',
  'v4fnmaddss',
  'valignd',
  'vblendmpd',
  'vblendmps',
  'vbroadcastf32x4',
  'vbroadcastf32x8',
  'vbroadcastf64x4',
  'vbroadcasti32x4',
  'vbroadcasti32x8',
  'vgatherpf0dpd',
  'vgatherpf0dps',
  'vgatherpf0qpd',
  'vgatherpf0qps',
  'vgatherpf1dpd',
  'vgatherpf1dps',
  'vgatherpf1qpd',
  'vgatherpf1qps',
  'vp4dpwssd',
  'vp4dpwssds',
  'vpblendmb',
  'vpblendmd',
  'vpblendmq',
  'vpblendmw',
  'vpshufbitqmb',
  'vptestmb',
  'vptestmd',
  'vptestmq',
  'vptestmw',
  'vptestnmb',
  'vptestnmd',
  'vptestnmq',
  'vptestnmw',
  'vscatterpf0dpd',
  'vscatterpf0dps',
  'vscatterpf0qpd',
  'vscatterpf0qps',
  'vscatterpf1dpd',
  'vscatterpf1dps',
  'vscatterpf1qpd',
  'vscatterpf1qps',
];

const TRUE_FP_ARITHMETIC_43 = new Set([
  'v4fmaddps',
  'v4fmaddss',
  'v4fnmaddps',
  'v4fnmaddss',
]);

const FOUR_REG_ACCUMULATE_43 = new Set([
  'v4fmaddps',
  'v4fmaddss',
  'v4fnmaddps',
  'v4fnmaddss',
  'vp4dpwssd',
  'vp4dpwssds',
]);

const PREFETCH_43 = new Set([
  'vgatherpf0dpd', 'vgatherpf0dps', 'vgatherpf0qpd', 'vgatherpf0qps',
  'vgatherpf1dpd', 'vgatherpf1dps', 'vgatherpf1qpd', 'vgatherpf1qps',
  'vscatterpf0dpd', 'vscatterpf0dps', 'vscatterpf0qpd', 'vscatterpf0qps',
  'vscatterpf1dpd', 'vscatterpf1dps', 'vscatterpf1qpd', 'vscatterpf1qps',
]);

const MASK_OUTPUT_43 = new Set([
  'vpshufbitqmb',
  'vptestmb', 'vptestmd', 'vptestmq', 'vptestmw',
  'vptestnmb', 'vptestnmd', 'vptestnmq', 'vptestnmw',
]);

const VECTOR_OUTPUT_43 = new Set([
  'v4fmaddps', 'v4fmaddss', 'v4fnmaddps', 'v4fnmaddss',
  'vp4dpwssd', 'vp4dpwssds',
  'valignd',
  'vblendmpd', 'vblendmps',
  'vpblendmb', 'vpblendmd', 'vpblendmq', 'vpblendmw',
  'vbroadcastf32x4', 'vbroadcastf32x8', 'vbroadcastf64x4',
  'vbroadcasti32x4', 'vbroadcasti32x8',
]);

assert.equal(X86_LONG64_DECODER_WITNESSES.length, 1487, 'witness denominator must contain 1,487 instructions');

const capstone = await createCapstoneX86Session();
try {
  // 1. Decode all 1,487 witnesses and extract every instruction that is
  //    `partial` on the normal path and `exact-with-intrinsic` on the Worker path.
  const promoted = [];
  for (const [id, name, hex] of X86_LONG64_DECODER_WITNESSES) {
    const bytes = bytesFromX86Long64WitnessHex(hex);
    const decoded = capstone.decode(bytes, 0x100000n + BigInt(id) * 0x20n);
    assert.equal(decoded.length, 1, `witness ${id} (${name}) must decode to 1 instruction`);
    const raw = decoded[0];
    const normal = liftX86MachineEffects(raw, { instructionId: `audit43:normal:${id}` });
    const marked = markReceiverRevalidatedX86Row(raw);
    const worker = liftX86MachineEffects(marked, { instructionId: `audit43:worker:${id}` });
    if (normal.completeness === 'partial' && worker.completeness === 'exact-with-intrinsic' && worker.metadata?.terminalizedBy == null) {
      promoted.push({ id, name, hex, raw, marked, normal, worker });
    }
  }

  assert.equal(promoted.length, 43, `expected exactly 43 Worker-only promoted EVEX witnesses, got ${promoted.length}`);
  assert.deepEqual(
    promoted.map((entry) => entry.name).sort(),
    [...EXPECTED_43_FAMILIES].sort(),
    'promoted 43 families must match the audited inventory exactly',
  );

  // 2. Independently audit every one of the 43 promoted witnesses.
  for (const { id, name, raw, marked, normal, worker } of promoted) {
    const label = `${name} (#${id})`;
    const info = evexInfo(raw);
    assert.ok(info, `${label}: must carry valid EVEX prefix info`);
    const canonical = createX86DecodedInstruction({ ...raw, instructionId: `audit43:canonical:${id}` });

    // 2a. Provenance / authentication contract
    // (i) Unauthenticated normal row
    assert.equal(hasReceiverRevalidatedX86Row(raw), false, `${label}: raw row must not be branded`);
    assert.equal(normal.completeness, 'partial', `${label}: normal path must stay partial`);
    assert.equal(normal.unknownEffects?.reason, PROVENANCE_REASON, `${label}: normal path partial reason`);
    assert.deepEqual(
      normal.operations.filter((op) => op.kind === 'register-write' || op.kind === 'flag-write'),
      [],
      `${label}: normal path must not emit definite writes`,
    );

    // (ii) structuredClone transferred row (loses WeakSet receiver brand)
    const cloned = structuredClone(raw);
    assert.equal(hasReceiverRevalidatedX86Row(cloned), false, `${label}: structuredClone must not preserve brand`);
    const clonedBundle = liftX86MachineEffects(cloned, { instructionId: `audit43:clone:${id}` });
    assert.equal(clonedBundle.completeness, 'partial', `${label}: structuredClone must fail closed`);
    assert.equal(clonedBundle.unknownEffects?.reason, PROVENANCE_REASON, `${label}: structuredClone reason`);

    // (iii) Forged instructionCode (string coercion & non-positive integer)
    const forgedStringCode = markReceiverRevalidatedX86Row({ ...raw, instructionCode: String(raw.instructionCode) });
    const forgedZeroCode = markReceiverRevalidatedX86Row({ ...raw, instructionCode: 0 });
    for (const [tag, forgedSource] of [['string-code', forgedStringCode], ['zero-code', forgedZeroCode]]) {
      assert.equal(trustedCapstoneInstruction(canonical, name, forgedSource), false, `${label} (${tag}): trust predicate must reject`);
      const bundle = liftEvex(canonical, { instructionId: `audit43:${tag}:${id}` }, name, forgedSource);
      assert.equal(bundle.completeness, 'partial', `${label} (${tag}): forged instructionCode must fail closed`);
      assert.equal(bundle.unknownEffects?.reason, PROVENANCE_REASON, `${label} (${tag}): reason`);
    }

    // (iv) Forged opcodeName (mismatched string & coercing object whose toString must not run)
    const forgedMismatchName = markReceiverRevalidatedX86Row({ ...raw, opcodeName: 'vaddps_forged' });
    const forgedObjectName = markReceiverRevalidatedX86Row({
      ...raw,
      opcodeName: {
        toString() {
          throw new Error(`opcodeName-coercion-must-not-run:${name}`);
        },
      },
    });
    for (const [tag, forgedSource] of [['mismatch-name', forgedMismatchName], ['object-name', forgedObjectName]]) {
      assert.equal(trustedCapstoneInstruction(canonical, name, forgedSource), false, `${label} (${tag}): trust predicate must reject`);
      const bundle = liftEvex(canonical, { instructionId: `audit43:${tag}:${id}` }, name, forgedSource);
      assert.equal(bundle.completeness, 'partial', `${label} (${tag}): forged opcodeName must fail closed`);
      assert.equal(bundle.unknownEffects?.reason, PROVENANCE_REASON, `${label} (${tag}): reason`);
    }
    const mismatchDispatch = liftX86MachineEffects(forgedMismatchName, { instructionId: `audit43:mismatch-dispatch:${id}` });
    assert.equal(mismatchDispatch.completeness, 'partial', `${label}: mismatched opcodeName dispatch must fail closed`);
    assert.equal(mismatchDispatch.unknownEffects?.reason, PROVENANCE_REASON, `${label}: mismatched opcodeName reason`);

    // (v) Authenticated Worker row
    assert.equal(hasReceiverRevalidatedX86Row(marked), true, `${label}: marked row must carry brand`);
    assert.equal(worker.completeness, 'exact-with-intrinsic', `${label}: worker path must promote to exact-with-intrinsic`);

    // 2b. Side-effect completeness audit
    const intrinsic = worker.operations.find((op) => op.kind === 'intrinsic');
    assert.ok(intrinsic, `${label}: must emit an intrinsic operation`);
    assert.equal(intrinsic.intrinsicId, `x86.evex.${name}`, `${label}: intrinsicId`);

    const intrRead = new Set(intrinsic.effectSummary.registersRead);
    const intrWritten = new Set(intrinsic.effectSummary.registersWritten);
    const opRegReads = new Set(
      worker.operations.filter((op) => op.kind === 'register-read').map((op) => op.register.registerId),
    );
    const opRegWrites = new Set(
      worker.operations.filter((op) => op.kind === 'register-write').map((op) => op.register.registerId),
    );
    const opFlagWrites = worker.operations.filter((op) => op.kind === 'flag-write').map((op) => op.flag.flagId);

    const operands = canonical.detail?.operands || [];
    const memOperands = operands.filter((op) => op.type === 'memory');
    assert.ok(memOperands.length >= 1, `${label}: all 43 witnesses carry a memory operand`);

    // (i) Memory operand base (excluding rip) & index registers, direction, width, scope
    for (const memOp of memOperands) {
      const baseReg = memOp.memory?.base;
      const indexReg = memOp.memory?.index;
      if (baseReg && String(baseReg.id || '').toLowerCase() !== 'rip') {
        for (const pid of physicalIds(baseReg)) {
          assert.ok(intrRead.has(pid), `${label}: memory base register ${pid} must be in registersRead`);
        }
      }
      if (indexReg) {
        for (const pid of physicalIds(indexReg)) {
          assert.ok(intrRead.has(pid), `${label}: memory index/VSIB register ${pid} must be in registersRead`);
        }
      }
    }

    if (PREFETCH_43.has(name)) {
      // Prefetch: no architectural data writes, no memory read/write accesses, no faults, address + mask reads present
      assert.equal(intrinsic.effectSummary.memoryRead.scope, 'none', `${label}: prefetch memoryRead scope must be none`);
      assert.equal(intrinsic.effectSummary.memoryWrite.scope, 'none', `${label}: prefetch memoryWrite scope must be none`);
      assert.deepEqual([...intrWritten], [], `${label}: prefetch must not write registers`);
      assert.deepEqual([...opRegWrites], [], `${label}: prefetch must not emit register-write ops`);
      assert.deepEqual(opFlagWrites, [], `${label}: prefetch must not write flags`);
      assert.deepEqual(worker.possibleFaults, [], `${label}: prefetch must not emit faults`);
      assert.ok(info.maskRegister, `${label}: prefetch witness carries an opmask register`);
      assert.ok(intrRead.has(info.maskRegister), `${label}: prefetch must record opmask ${info.maskRegister} read`);
      assert.ok(opRegReads.has(info.maskRegister), `${label}: prefetch must emit register-read for ${info.maskRegister}`);
    } else {
      // Non-prefetch memory reads
      assert.equal(intrinsic.effectSummary.memoryRead.scope, 'accesses', `${label}: memoryRead scope must be accesses`);
      assert.equal(intrinsic.effectSummary.memoryRead.accesses.length, memOperands.length, `${label}: memoryRead count`);
      assert.equal(
        intrinsic.effectSummary.memoryRead.accesses[0].widthBits,
        Number(memOperands[0].widthBits),
        `${label}: memoryRead width must match operand width`,
      );
      assert.equal(intrinsic.effectSummary.memoryWrite.scope, 'none', `${label}: memoryWrite scope must be none`);
      const memFaults = worker.possibleFaults.filter((f) => f.kind === 'memory-access-fault');
      assert.ok(memFaults.length >= 1, `${label}: memory read must record memory-access-fault`);
    }

    // (ii) Vector write MAXVL 512-bit upper-lane zeroing (ymmN + zmmhN)
    if (VECTOR_OUTPUT_43.has(name)) {
      const dst = operands[0];
      const dstIdx = vectorIndex(dst);
      assert.notEqual(dstIdx, null, `${label}: vector output destination index must exist`);
      assert.ok(intrWritten.has(`ymm${dstIdx}`), `${label}: vector write must include ymm${dstIdx}`);
      assert.ok(intrWritten.has(`zmmh${dstIdx}`), `${label}: vector write must include zmmh${dstIdx} (MAXVL 512-bit zeroing)`);
      assert.ok(opRegWrites.has(`ymm${dstIdx}`), `${label}: register-write op must include ymm${dstIdx}`);
      assert.ok(opRegWrites.has(`zmmh${dstIdx}`), `${label}: register-write op must include zmmh${dstIdx}`);
      assert.deepEqual(opFlagWrites, [], `${label}: vector output instruction must not write flags`);
    }

    // (iii) 4-register accumulate instructions (v4fmadd*, v4fnmadd*, vp4dpwssd*)
    if (FOUR_REG_ACCUMULATE_43.has(name)) {
      const dstIdx = vectorIndex(operands[0]);
      assert.ok(intrRead.has(`ymm${dstIdx}`), `${label}: accumulator destination ymm${dstIdx} must be read`);
      assert.ok(opRegReads.has(`ymm${dstIdx}`), `${label}: accumulator destination ymm${dstIdx} must emit register-read`);
      if (Number(operands[0].widthBits) === 512) {
        assert.ok(intrRead.has(`zmmh${dstIdx}`), `${label}: 512-bit accumulator destination zmmh${dstIdx} must be read`);
      }
      const src1Idx = vectorIndex(operands[1]);
      const groupBase = src1Idx & ~3;
      for (let offset = 0; offset < 4; offset += 1) {
        const idx = groupBase + offset;
        const hasMember = intrRead.has(`ymm${idx}`) || intrRead.has(`xmm${idx}`);
        assert.ok(hasMember, `${label}: 4-register source group member ${idx} must be read`);
      }
    }

    // (iv) Mask-output comparison / test / bit-shuffle instructions
    if (MASK_OUTPUT_43.has(name)) {
      const dstMask = operands[0]?.registerId || operands[0]?.register?.id;
      assert.match(dstMask, /^k[0-7]$/, `${label}: destination must be an opmask register`);
      assert.deepEqual([...intrWritten], [dstMask], `${label}: must write only ${dstMask}`);
      assert.deepEqual([...opRegWrites], [dstMask], `${label}: register-write op must target ${dstMask}`);
      assert.deepEqual(opFlagWrites, [], `${label}: mask-output instruction must never write RFLAGS`);
    }

    // (v) FP vs SIMD category & MXCSR / #XM classification per Intel SDM
    const hasXmFault = worker.possibleFaults.some((f) => f.kind === 'x86-simd-floating-point-exception');
    if (TRUE_FP_ARITHMETIC_43.has(name)) {
      assert.equal(classifyEvexCategory(name), 'fp', `${label}: must classify as fp`);
      assert.equal(worker.metadata?.category, 'fp', `${label}: bundle category must be fp`);
      assert.equal(intrinsic.metadata?.fpEnvironmentDependency, 'MXCSR', `${label}: must depend on MXCSR`);
      assert.ok(intrRead.has('mxcsr'), `${label}: FP arithmetic must read mxcsr`);
      assert.ok(intrWritten.has('mxcsr'), `${label}: FP arithmetic must write mxcsr`);
      assert.equal(hasXmFault, true, `${label}: FP arithmetic must include #XM fault`);
    } else {
      assert.equal(classifyEvexCategory(name), 'simd', `${label}: non-FP-arithmetic instruction must classify as simd`);
      assert.equal(worker.metadata?.category, 'simd', `${label}: bundle category must be simd`);
      assert.equal(intrinsic.metadata?.fpEnvironmentDependency, undefined, `${label}: must not carry MXCSR dependency`);
      assert.equal(intrRead.has('mxcsr'), false, `${label}: must not read mxcsr`);
      assert.equal(intrWritten.has('mxcsr'), false, `${label}: must not write mxcsr`);
      assert.equal(hasXmFault, false, `${label}: must not emit spurious #XM fault`);
    }
  }

  // 3. Dedicated EVEX edge-case checks:
  //    - Merge vs zero masking with opmask k1..k7 + masked memory fault suppression
  //    - EVEX vaddps (MXCSR & embedded rounding/SAE), EVEX vxorps, EVEX vpaddd,
  //      EVEX vpcmpeqd (k output), EVEX vcomiss (RFLAGS output)
  const extraCases = [
    {
      label: 'vblendmps_k1_merge_mem',
      bytes: [0x62, 0xf2, 0x7d, 0x01, 0x65, 0x00], // vblendmps xmm0 {k1}, xmm16, [rax]
      check(worker, intr) {
        assert.equal(worker.metadata.category, 'simd');
        assert.equal(intr.metadata.maskRegister, 'k1');
        assert.equal(intr.metadata.maskSemantics, 'merge');
        assert.ok(intr.effectSummary.registersRead.includes('k1'), 'opmask k1 must be read');
        assert.ok(intr.effectSummary.registersRead.includes('ymm0'), 'merge-masked destination xmm0 (ymm0) must be read');
        assert.ok(intr.effectSummary.registersWritten.includes('ymm0') && intr.effectSummary.registersWritten.includes('zmmh0'));
        assert.equal(intr.effectSummary.memoryRead.detail.faultSuppression, 'inactive-mask-elements');
        const memFault = worker.possibleFaults.find((f) => f.kind === 'memory-access-fault');
        assert.equal(memFault?.condition?.kind, 'x86-evex-active-mask-memory-access');
        assert.equal(memFault?.detail?.faultSuppression, 'inactive-mask-elements-do-not-access-memory');
      },
    },
    {
      label: 'vblendmps_k1_zero_mem',
      bytes: [0x62, 0xf2, 0x7d, 0x81, 0x65, 0x00], // vblendmps xmm0 {k1}{z}, xmm16, [rax]
      check(worker, intr) {
        assert.equal(intr.metadata.maskRegister, 'k1');
        assert.equal(intr.metadata.maskSemantics, 'zero');
        assert.ok(intr.effectSummary.registersRead.includes('k1'), 'opmask k1 must be read');
        assert.equal(intr.effectSummary.registersRead.includes('ymm0'), false, 'zero-masked destination must not be read');
        assert.equal(intr.effectSummary.memoryRead.detail.faultSuppression, 'inactive-mask-elements');
      },
    },
    {
      label: 'vptestnmb_k2_k1_masked',
      bytes: [0x62, 0xf2, 0x7e, 0x01, 0x26, 0x10], // vptestnmb k2 {k1}, xmm16, [rax]
      check(worker, intr) {
        assert.equal(worker.metadata.category, 'simd');
        assert.ok(intr.effectSummary.registersRead.includes('k1'), 'opmask k1 must be read');
        assert.deepEqual(intr.effectSummary.registersWritten, ['k2']);
        assert.deepEqual(worker.operations.filter((op) => op.kind === 'flag-write'), []);
        assert.equal(intr.effectSummary.memoryRead.detail.faultSuppression, 'inactive-mask-elements');
      },
    },
    {
      label: 'vaddps_evex_mxcsr',
      bytes: [0x62, 0xf1, 0x74, 0x09, 0x58, 0xc2], // vaddps xmm0 {k1}, xmm1, xmm2
      check(worker, intr) {
        assert.equal(worker.metadata.category, 'fp');
        assert.equal(intr.metadata.fpEnvironmentDependency, 'MXCSR');
        assert.ok(intr.effectSummary.registersRead.includes('k1'));
        assert.ok(intr.effectSummary.registersRead.includes('ymm0'));
        assert.ok(intr.effectSummary.registersRead.includes('mxcsr'));
        assert.ok(intr.effectSummary.registersWritten.includes('mxcsr'));
        assert.ok(intr.effectSummary.registersWritten.includes('ymm0') && intr.effectSummary.registersWritten.includes('zmmh0'));
        assert.equal(worker.possibleFaults.some((f) => f.kind === 'x86-simd-floating-point-exception'), true);
      },
    },
    {
      label: 'vaddps_evex_embedded_rounding_sae',
      bytes: [0x62, 0xf1, 0x74, 0x18, 0x58, 0xc2], // vaddps zmm0, zmm1, zmm2, {rn-sae}
      check(worker, intr) {
        assert.equal(worker.metadata.category, 'fp');
        assert.equal(intr.metadata.embeddedRoundingOrSae, true);
        assert.equal(intr.metadata.roundingMode, 'rn');
        assert.equal(intr.metadata.suppressAllExceptions, true);
        assert.ok(intr.effectSummary.registersRead.includes('mxcsr'));
        assert.equal(worker.possibleFaults.some((f) => f.kind === 'x86-simd-floating-point-exception'), false);
      },
    },
    {
      label: 'vpcmpeqd_evex_k_output',
      bytes: [0x62, 0xf1, 0x75, 0x08, 0x76, 0xca], // vpcmpeqd k1, xmm1, xmm2
      check(worker, intr) {
        assert.equal(worker.metadata.category, 'simd');
        assert.deepEqual(intr.effectSummary.registersWritten, ['k1']);
        assert.deepEqual(worker.operations.filter((op) => op.kind === 'flag-write'), []);
        assert.equal(intr.effectSummary.registersRead.includes('mxcsr'), false);
      },
    },
    {
      label: 'vcomiss_evex_rflags_output',
      bytes: [0x62, 0xf1, 0x7c, 0x08, 0x2f, 0xc1], // vcomiss xmm0, xmm1
      check(worker, intr) {
        assert.equal(worker.metadata.category, 'fp');
        assert.equal(intr.metadata.fpEnvironmentDependency, 'MXCSR');
        assert.ok(intr.effectSummary.registersRead.includes('mxcsr'));
        assert.ok(intr.effectSummary.registersWritten.includes('mxcsr'));
        assert.deepEqual(
          worker.operations.filter((op) => op.kind === 'flag-write').map((op) => op.flag.flagId),
          ['RFLAGS.CF', 'RFLAGS.PF', 'RFLAGS.ZF', 'RFLAGS.OF', 'RFLAGS.SF', 'RFLAGS.AF'],
        );
        assert.equal(worker.possibleFaults.some((f) => f.kind === 'x86-simd-floating-point-exception'), true);
      },
    },
  ];

  for (const tc of extraCases) {
    const raw = capstone.decode(tc.bytes, 0x300000n)[0];
    assert.ok(raw, `${tc.label}: must decode`);
    const unauth = liftX86MachineEffects(raw, { instructionId: `audit43:extra:unauth:${tc.label}` });
    assert.equal(unauth.completeness, 'partial', `${tc.label}: unauthenticated row must stay partial`);
    assert.equal(unauth.unknownEffects?.reason, PROVENANCE_REASON, `${tc.label}: unauthenticated reason`);

    const worker = liftX86MachineEffects(markReceiverRevalidatedX86Row(raw), { instructionId: `audit43:extra:worker:${tc.label}` });
    assert.equal(worker.completeness, 'exact-with-intrinsic', `${tc.label}: authenticated row must promote`);
    const intr = worker.operations.find((op) => op.kind === 'intrinsic');
    assert.ok(intr, `${tc.label}: intrinsic required`);
    tc.check(worker, intr);
  }
} finally {
  capstone.close();
}

console.log('x86 EVEX 43-instruction independent audit: PASS');
